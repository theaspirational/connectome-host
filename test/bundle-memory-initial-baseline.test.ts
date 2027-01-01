// Acceptance of an existing main as the initial confirmed baseline (initial-baseline.ts).
// Fictional bundle in a real Git repository and a real Chronicle store only: no
// provider, OKFy, network or credentials. A "Host start" is a fresh coordinator
// and strategy over the reopened store, as in the owner adoption tests.
import { PROGRAMS } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { BundleStore } from '../extensions/bundle-memory/bundle-store.js';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import {
  acceptInitialBaseline, storedBaselineState,
  type ConfirmedMainPrior, type InitialBaseline, type InitialBaselineResult, type InitialBaselineState,
} from '../extensions/bundle-memory/initial-baseline.js';
import { digest, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import { BundleMemoryStrategy } from '../extensions/bundle-memory/strategy.js';
import { resolveBundleMemoryConfig, type OwnerAdoptionConfig, type PersistedBundleStrategyState, type ReviewWriteJournal } from '../extensions/bundle-memory/types.js';

const NS = 'initial-baseline';
const STATE_ID = `${NS}/bundle-memory:okfy-state`;
const concept = (title: string, body: string) => `---\ntype: Memory\ntitle: ${title}\ndescription: Synthetic.\n---\n${body}\n`;
/** File permissions stop no one with uid 0. */
const asUser = process.getuid?.() !== 0;

let root: string;
let bundle: string;
let storePath: string;
let pin: string;
let seed: string;

function git(...args: string[]): string {
  return execFileSync('git', ['-C', bundle, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid',
    '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...PROGRAMS, PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}
const commit = (message: string) => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
const write = (rel: string, text: string) => { mkdirSync(dirname(join(bundle, rel)), { recursive: true }); writeFileSync(join(bundle, rel), text); };
const prior = (at = git('rev-parse', 'refs/heads/main'), branch = 'main'): ConfirmedMainPrior =>
  ({ branch, commit: at, tree: git('rev-parse', `${at}^{tree}`), writersExcluded: true });
const bundleStore = (dna = pin) => new BundleStore({ bundlePath: bundle, dnaSha256: dna });
const coreSha = () => {
  const dna = bundleStore().loadVerifiedDna();
  if (!dna.ok) throw new Error(dna.reason);
  return bundleStore().loadCoreSnapshot(dna.text).sha256;
};

function withStore<T>(run: (store: JsStore) => T): T {
  const store = JsStore.open({ path: storePath });
  try { return run(store); } finally { store.close(); }
}
const stored = () => withStore(s => s.getStateJson(STATE_ID) as PersistedBundleStrategyState);
const setStored = (state: unknown) => withStore(s => s.setStateJson(STATE_ID, state));

/** Accept against the closed Host's store. */
const accept = (over: { prior?: ConfirmedMainPrior; expect?: 'fresh' | 'existing'; bundle?: BundleStore; locksAllowed?: boolean } = {}): InitialBaselineResult =>
  withStore(s => acceptInitialBaseline({
    prior: over.prior ?? prior(), bundle: over.bundle ?? bundleStore(), state: storedBaselineState(s, NS, over.expect ?? 'existing'),
    ...(over.locksAllowed ? { locksAllowed: true } : {}),
  }));
/** Accept with a state source of the test's own. */
const acceptState = (state: InitialBaselineState, at = prior()) => acceptInitialBaseline({ prior: at, bundle: bundleStore(), state });
const verdict = (r: InitialBaselineResult) => r.status === 'accepted' ? 'accepted' : `${r.status}:${r.code}`;
function accepted(r: InitialBaselineResult): Readonly<InitialBaseline> {
  if (r.status !== 'accepted') throw new Error(`${r.status}:${r.code}: ${r.reason}`);
  return r.baseline;
}

/** One Host start over the reopened store; `during` runs while it is up. */
async function start<T>(during: (h: { strategy: BundleMemoryStrategy; coordinator: BundleMemoryCoordinator; store: JsStore }) => T | Promise<T>,
  ownerAdoption?: OwnerAdoptionConfig, gitPublication = false): Promise<T> {
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({ bundlePath: bundle, dnaSha256: pin, ...(ownerAdoption ? { ownerAdoption } : {}), gitPublication }));
  coordinator.bindRuntime('Synthetic', () => {});
  const strategy = new BundleMemoryStrategy(coordinator, 'synthetic-model');
  const store = JsStore.open({ path: storePath });
  const warn = console.warn;
  console.warn = () => {};
  try {
    await strategy.initialize({ store, namespace: NS, messageStore: { getAll: () => [] } } as never);
    return await during({ strategy, coordinator, store });
  } finally {
    console.warn = warn;
    strategy.detach();
    store.close();
  }
}
/** Commit a core version and have a real Host start stage it as the next pending generation. */
async function stage(body: string): Promise<string> {
  const from = coreSha();
  write('core/identity.md', concept('Identity', body));
  const head = commit(`core: ${body}`);
  await start(() => {}, { generation: stored().activeGeneration.tag, core: { from, to: coreSha(), commit: head } });
  expect(stored().pendingGeneration?.gitCommit).toBe(head);
  return head;
}
/** Seeded stand-in for a real rollover (tested elsewhere): the state that activation saves. */
function activate(): void {
  const s = stored();
  const p = s.pendingGeneration!;
  const dna = bundleStore().loadVerifiedDna();
  if (!dna.ok) throw new Error(dna.reason);
  const active = { gen: p.gen, tag: p.tag, gitCommit: p.gitCommit, coreSha256: p.coreSha256,
    reviewedThroughSequence: p.reviewedThroughSequence, activatedAt: 1, provenanceCount: p.provenance.length };
  setStored({ ...s, activeFiles: bundleStore().loadCoreSnapshot(dna.text).files, activeGeneration: active, pendingGeneration: null,
    generations: [...s.generations, active] });
}
/** gen.1 active at its own commit, gen.2 pending at a later one, and a later commit of a note only as main. */
async function twoGenerations(): Promise<{ first: string; second: string; main: string }> {
  await start(() => {});
  const first = await stage('Core v1.');
  activate();
  const second = await stage('Core v2.');
  write('notes/tea.md', concept('Tea', 'Later note.'));
  return { first, second, main: commit('note only') };
}

/** Every path, mode and byte under a directory, `.git` included. */
function fingerprint(dir: string): string {
  const hash = createHash('sha256');
  const walk = (at: string) => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      const st = lstatSync(path);
      hash.update(`${path}\0${st.mode}\0${st.mtimeMs}\0`);
      if (st.isDirectory()) walk(path); else if (st.isFile()) hash.update(readFileSync(path));
    }
  };
  walk(dir);
  return hash.digest('hex');
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-initial-baseline-')));
  bundle = join(root, 'bundle');
  storePath = join(root, 'store');
  write('dna/10-rules.md', '# Rules\nRule one.\n');
  write('core/identity.md', concept('Identity', 'Core v0.'));
  write('meta/memory.jsonl', '');
  git('init', '-q', '-b', 'main');
  seed = commit('seed');
  pin = readDnaManifest(bundle).sha256;
  const store = JsStore.create({ path: storePath });
  try { for (let i = 0; i < 6; i++) store.appendJson('synthetic-message', { text: `row ${i}` }); } finally { store.close(); }
});
afterEach(() => {
  execFileSync('chmod', ['-R', 'u+rwX', root]);
  rmSync(root, { recursive: true, force: true });
});

describe('initial baseline: accepted', () => {
  test('fresh: main is accepted with no generation, nothing is written, and the first real start makes the generation it names', async () => {
    const before = fingerprint(bundle);
    const b = accepted(accept({ expect: 'fresh' }));
    expect(b).toMatchObject({ version: 1, branch: 'main', commit: seed, tree: git('rev-parse', 'HEAD^{tree}'), dnaSha256: pin,
      origin: 'fresh', confirmedBy: null, active: null, pending: null, state: null });
    expect(b.core.files.map(f => f.relativePath)).toEqual(['core/identity.md']);
    expect(fingerprint(bundle)).toBe(before);
    expect(withStore(s => s.listStates())).toEqual([]);
    expect(Object.isFrozen(b) && Object.isFrozen(b.core.files[0])).toBe(true);

    const gen0 = await start(h => h.strategy.getActiveGeneration());
    expect(gen0.coreSha256).toBe(b.core.sha256);
    expect(accepted(accept())).toMatchObject({ commit: seed, origin: 'existing', confirmedBy: 'active', pending: null,
      active: { tag: 'gen.0', gitCommit: null, coreFoundAt: seed, coreSha256: b.core.sha256 } });
  }, 30_000);

  test('two generations: main holds the pending core; the active one is proven at its own commit; neither changes', async () => {
    const { first, second, main } = await twoGenerations();
    const state = stored();
    const before = [fingerprint(bundle), state] as const;
    const b = accepted(accept());
    expect(b).toMatchObject({ commit: main, confirmedBy: 'pending',
      active: { gen: 1, tag: 'gen.1', gitCommit: first, coreFoundAt: first, coreSha256: state.activeGeneration.coreSha256 },
      pending: { gen: 2, tag: 'gen.2', gitCommit: second, coreFoundAt: second, coreSha256: b.core.sha256 } });
    expect(b.active!.coreSha256).not.toBe(b.pending!.coreSha256);
    expect([fingerprint(bundle), stored()]).toEqual([...before]);

    // The next start still runs on gen.1, with gen.2 only pending.
    const pack = await start(h => [h.strategy.getActiveGeneration().tag, h.coordinator.getPendingGeneration()?.tag, h.coordinator.pack()]);
    expect(pack.slice(0, 2)).toEqual(['gen.1', 'gen.2']);
    expect(pack[2]).toContain('Core v1.');
    expect(pack[2]).not.toContain('Core v2.');
    expect(stored()).toEqual(state);
    expect(accepted(accept())).toEqual(b);
  }, 30_000);

  test('a first generation without a recorded commit is found in the history before the pending one, also when it had no core', async () => {
    await start(() => {});
    const next = await stage('Core v1.');
    expect(accepted(accept())).toMatchObject({ active: { tag: 'gen.0', gitCommit: null, coreFoundAt: seed }, pending: { tag: 'gen.1', coreFoundAt: next } });

    rmSync(storePath, { recursive: true });
    JsStore.create({ path: storePath }).close();
    unlinkSync(join(bundle, 'core/identity.md'));
    git('checkout', '-q', '--orphan', 'again');
    const empty = commit('no core yet');
    git('branch', '-M', 'main');
    await start(() => {});
    write('core/identity.md', concept('Identity', 'First core.'));
    const head = commit('first core');
    await start(() => {}, { generation: 'gen.0', core: { from: stored().activeGeneration.coreSha256, to: coreSha(), commit: head } });
    expect(accepted(accept())).toMatchObject({ active: { tag: 'gen.0', coreFoundAt: empty }, pending: { tag: 'gen.1', coreFoundAt: head } });
  }, 30_000);

  test('old debt that does not block is handed on as unconfirmed, not settled', async () => {
    await start(() => {});
    const gap = { fromSequence: 1, throughSequence: 2, at: new Date(0).toISOString(), attempts: 1, cause: 'write-unknown' };
    setStored({ ...stored(), reviewedThroughSequence: 3, v1WindowMove: { throughSequence: 3 },
      v1Gaps: [{ ...gap, reason: 'write-unconfirmed' }, { ...gap, fromSequence: 3, throughSequence: 3, reason: 'review-failed' }] });
    const state = stored();
    const b = accepted(accept());
    expect(b.unconfirmed).toEqual({ writeUnconfirmedGaps: [{ fromSequence: 1, throughSequence: 2 }], unreviewedGaps: 1,
      pressureEpisode: false, windowMoveOwed: true, timelineEntriesOwed: 0 });
    expect(b.state?.reviewedThroughSequence).toBe(3);
    expect(b.active?.reviewedThroughSequence).toBe(0);
    expect(stored()).toEqual(state);
  }, 30_000);

  test('a running Host: accepted when settled; a stop only this process knows, a running Review or a detached store is not', async () => {
    await twoGenerations();
    const from = (h: { strategy: BundleMemoryStrategy }) => verdict(acceptState(h.strategy.initialBaselineState()));
    expect(await start(from)).toBe('accepted');
    expect(await start(h => {
      h.coordinator.recordUnreconciledWrite({ conceptId: 'notes/tea', reviewedThroughSequence: 0 });
      expect(h.store.getStateJson(STATE_ID).reviewWriteJournal).toBeUndefined();
      return from(h);
    })).toBe('refused:state-unsettled');
    expect(await start(h => { h.coordinator.setReviewInFlight(true); return from(h); })).toBe('refused:state-unsettled');
    expect(await start(h => { h.coordinator.setPendingGeneration(null); return from(h); })).toBe('refused:state-unsettled');
    expect(await start(h => { h.strategy.detach(); return from(h); })).toBe('unavailable:state-unavailable');
  }, 30_000);
});

describe('initial baseline: refused', () => {
  test('a prior that is stale, elsewhere, of another tree or not fully stated', async () => {
    await start(() => {});
    const old = prior();
    write('notes/tea.md', concept('Tea', 'New note.'));
    const head = commit('note');
    expect(verdict(accept({ prior: old }))).toBe('refused:main-moved');
    expect(verdict(accept({ prior: { ...prior(), tree: old.tree } }))).toBe('refused:tree-mismatch');
    const ahead = prior();
    git('reset', '-q', '--hard', seed);
    expect(verdict(accept({ prior: ahead }))).toBe('refused:main-diverged');
    git('reset', '-q', '--hard', head);
    for (const bad of [{ writersExcluded: false }, { branch: '' }, { commit: 'HEAD' }, { commit: head.slice(0, 12) }, { tree: '' }]) {
      expect(verdict(accept({ prior: { ...prior(), ...bad } as never }))).toBe('refused:prior-invalid');
    }
    expect(verdict(accept({ prior: { ...prior(), commit: git('rev-parse', 'HEAD^{tree}') } }))).toBe('refused:prior-invalid');
    expect(verdict(accept())).toBe('accepted');
  }, 30_000);

  test('a repository not at rest on main, or that can show other history', async () => {
    await start(() => {});
    const at = prior();
    git('checkout', '-q', '--detach');
    expect(verdict(accept({ prior: at }))).toBe('refused:not-on-branch');
    git('checkout', '-q', '-b', 'other');
    expect(verdict(accept({ prior: at }))).toBe('refused:not-on-branch');
    git('checkout', '-q', 'main');
    for (const [name, code] of [['index.lock', 'busy'], ['MERGE_HEAD', 'busy'], ['shallow', 'ambiguous'], ['info/grafts', 'ambiguous'],
      ['objects/info/alternates', 'ambiguous'], ['objects/pack/pack-x.promisor', 'ambiguous']] as const) {
      const path = join(bundle, '.git', name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '');
      expect([name, verdict(accept({ prior: at }))]).toEqual([name, `refused:repository-${code}`]);
      // Ahead of a session's first publication a lock alone is no such thing: only a plan has OKFy move a dead git's aside.
      expect([name, verdict(accept({ prior: at, locksAllowed: true }))]).toEqual([name, name === 'index.lock' ? 'accepted' : `refused:repository-${code}`]);
      unlinkSync(path);
    }
    // A replacement object does not change what is read.
    write('core/identity.md', concept('Identity', 'Replaced.'));
    const other = commit('other');
    git('reset', '-q', '--hard', seed);
    git('replace', seed, other);
    expect(accepted(accept({ prior: at })).commit).toBe(seed);
  }, 30_000);

  test('an uncommitted file the memory never reads does not stand in the way: it is named, stays, and a committed one still counts', async () => {
    await start(() => {});
    expect(accepted(accept()).stray).toEqual([]);
    write('core/.DS_Store', 'fictional\0bytes');
    mkdirSync(join(bundle, 'core/deep'));
    write('core/deep/.DS_Store', 'x');
    const before = fingerprint(bundle);
    const baseline = accepted(accept());
    expect(baseline.stray).toEqual(expect.arrayContaining(['core/.DS_Store', 'core/deep/.DS_Store']));
    expect(baseline.core.files.map(f => f.relativePath)).toEqual(['core/identity.md']);
    expect(fingerprint(bundle)).toBe(before);
    expect(git('status', '--porcelain', '--untracked-files=all').split('\n')).toHaveLength(2);
    // Markdown beside it is still held to the commit, and so is such a file once it is committed.
    write('core/late.md', concept('Late', 'x'));
    expect(verdict(accept())).toBe('refused:core-mismatch');
    unlinkSync(join(bundle, 'core/late.md'));
    commit('with stray files');
    expect(accepted(accept()).stray).toEqual([]);
    write('core/.DS_Store', 'other');
    expect(verdict(accept())).toBe('refused:core-mismatch');
    // DNA takes no other file at all.
    write('core/.DS_Store', 'fictional\0bytes');
    write('dna/.DS_Store', 'x');
    expect(verdict(accept())).toBe('refused:dna-invalid');
  }, 30_000);

  test('DNA, core or ledger that is not the committed one', async () => {
    await start(() => {});
    const text = readFileSync(join(bundle, 'core/identity.md'), 'utf8');
    const dna = readFileSync(join(bundle, 'dna/10-rules.md'), 'utf8');
    const cases: Array<[string, () => void, () => void, string]> = [
      ['core edit', () => write('core/identity.md', `${text}more`), () => write('core/identity.md', text), 'core-mismatch'],
      ['core gone', () => unlinkSync(join(bundle, 'core/identity.md')), () => write('core/identity.md', text), 'core-mismatch'],
      ['untracked dot Markdown', () => write('core/.draft.md', 'x'), () => rmSync(join(bundle, 'core/.draft.md'), { recursive: true }), 'core-mismatch'],
      ['its other names', () => write('core/._Identity.MD', 'x'), () => rmSync(join(bundle, 'core/._Identity.MD'), { recursive: true }), 'core-mismatch'],
      ['untracked file the core would read', () => write('core/draft.txt', 'x'), () => rmSync(join(bundle, 'core/draft.txt'), { recursive: true }), 'core-mismatch'],
      ['a file Git reads', () => write('core/.gitattributes', 'x'), () => rmSync(join(bundle, 'core/.gitattributes'), { recursive: true }), 'core-mismatch'],
      ['a dot directory', () => write('core/.trash/x', 'x'), () => rmSync(join(bundle, 'core/.trash'), { recursive: true }), 'core-mismatch'],
      ['dot link', () => symlinkSync('identity.md', join(bundle, 'core/.DS_Store')), () => unlinkSync(join(bundle, 'core/.DS_Store')), 'bundle-invalid'],
      ['core link', () => symlinkSync('identity.md', join(bundle, 'core/link.md')), () => unlinkSync(join(bundle, 'core/link.md')), 'bundle-invalid'],
      ['dna edit', () => write('dna/10-rules.md', `${dna}Rule two.\n`), () => write('dna/10-rules.md', dna), 'dna-invalid'],
      ['ledger row', () => write('meta/memory.jsonl', '{"event":"accept"}\n'), () => write('meta/memory.jsonl', ''), 'ledger-uncommitted'],
    ];
    for (const [name, spoil, restore, code] of cases) {
      spoil();
      expect([name, verdict(accept())]).toEqual([name, `refused:${code}`]);
      restore();
      expect([name, verdict(accept())]).toEqual([name, 'accepted']);
    }
    expect(verdict(accept({ bundle: bundleStore('0'.repeat(64)) }))).toBe('refused:dna-invalid');

    // Disk DNA is the pin, but main committed other DNA; then main and disk agree on DNA the state is not bound to.
    write('dna/10-rules.md', `${dna}Rule two.\n`);
    commit('dna edit');
    write('dna/10-rules.md', dna);
    expect(verdict(accept())).toBe('refused:dna-mismatch');
    git('checkout', '-q', '--', '.');
    pin = readDnaManifest(bundle).sha256;
    expect(verdict(accept())).toBe('refused:dna-mismatch');
    expect(verdict(accept({ expect: 'fresh' }))).toBe('refused:state-present');
  }, 30_000);

  test('a recorded write journal, readable or not, even with a clean bundle whose main holds the landed write', async () => {
    await start(() => {});
    write('notes/tea.md', concept('Tea', 'Landed.'));
    commit('note\n\nOkfy-Operation: 11111111-1111-4111-8111-111111111111');
    const state = stored();
    for (const journal of [{ version: 2, state: 'blocked', blockedReason: 'uncertain-effect' }, 'unreadable', {}]) {
      setStored({ ...state, reviewWriteJournal: journal });
      expect(verdict(accept())).toBe('refused:unresolved-write');
      expect(stored().reviewWriteJournal as unknown).toEqual(journal);
    }
    setStored(state);
    expect(verdict(accept())).toBe('accepted');
  }, 30_000);

  test('generations that the state or the history of main does not support', async () => {
    const { first, second, main } = await twoGenerations();
    const state = stored();
    const active = state.activeGeneration;
    const pending = state.pendingGeneration!;
    // The same core as the pending generation, on another branch: only its place in history is wrong.
    git('checkout', '-q', '-b', 'side', second);
    write('notes/side.md', concept('Side', 'Elsewhere.'));
    const side = commit('side');
    git('checkout', '-q', 'main');
    const withActive = (over: object) => {
      const next = { ...active, ...over };
      return { activeGeneration: next, generations: [state.generations[0], next] };
    };
    const cases: Array<[string, object, string]> = [
      ['pending at a commit outside main', { pendingGeneration: { ...pending, gitCommit: side } }, 'generation-unproven'],
      ['pending at the active commit: its core is not there', { pendingGeneration: { ...pending, gitCommit: first } }, 'generation-unproven'],
      ['active at the pending commit: premature', withActive({ gitCommit: second }), 'generation-unproven'],
      ['active newer than pending', withActive({ gitCommit: main }), 'generation-unproven'],
      ['pending without a commit', { pendingGeneration: { ...pending, gitCommit: null } }, 'state-invalid'],
      ['active without a commit', withActive({ gitCommit: null }), 'state-invalid'],
      ['pending dropped: main is not the active core', { pendingGeneration: null }, 'core-mismatch'],
      ['pending of another core', { pendingGeneration: { ...pending, coreSha256: 'a'.repeat(64) } }, 'core-mismatch'],
      ['pending skips a number', { pendingGeneration: { ...pending, gen: 3, tag: 'gen.3' } }, 'state-invalid'],
      ['pending credited past the state', { pendingGeneration: { ...pending, reviewedThroughSequence: 5 } }, 'state-invalid'],
      ['pending provenance malformed', { pendingGeneration: { ...pending, provenance: [{ sourceType: 'guess', id: 'x' }] } }, 'state-invalid'],
      ['history does not end at the active one', { generations: [state.generations[0], { ...active, gitCommit: second }] }, 'state-invalid'],
      ['history without its start', { generations: [active] }, 'state-invalid'],
      ['active files changed', { activeFiles: [{ relativePath: 'core/identity.md', content: 'other' }] }, 'state-invalid'],
      ['other state version', { version: 2 }, 'state-invalid'],
    ];
    for (const [name, over, code] of cases) {
      setStored({ ...state, ...over });
      expect([name, verdict(accept())]).toEqual([name, `refused:${code}`]);
    }
    setStored(state);
    expect(verdict(accept())).toBe('accepted');
  }, 60_000);

  test('main put back to the active core while a generation is pending, and a core that came back later', async () => {
    const { second } = await twoGenerations();
    const state = stored();
    const v2 = readFileSync(join(bundle, 'core/identity.md'), 'utf8');
    write('core/identity.md', concept('Identity', 'Core v1.'));
    const back = commit('core put back');
    expect(coreSha()).toBe(state.activeGeneration.coreSha256);
    expect(verdict(accept())).toBe('refused:core-mismatch');
    // main holds the pending core again; an active generation recorded after the pending one is out of order.
    write('core/identity.md', v2);
    commit('core v2 again');
    expect(accepted(accept())).toMatchObject({ confirmedBy: 'pending', pending: { gitCommit: second } });
    const active = { ...state.activeGeneration, gitCommit: back };
    setStored({ ...state, activeGeneration: active, generations: [state.generations[0], active] });
    expect(verdict(accept())).toBe('refused:generation-unproven');
  }, 30_000);

  test('an input that changes while it is checked', async () => {
    await start(() => {});
    const at = prior();
    const value = stored();
    const twice = (second: () => unknown): InitialBaselineState => {
      let reads = 0;
      return { expect: 'existing', read: () => ({ registered: true, value: reads++ === 0 ? value : second(), currentSequence: 10 + reads }) };
    };
    expect(verdict(acceptState(twice(() => value), at))).toBe('accepted');
    expect(verdict(acceptState(twice(() => ({ ...value, anchor: 1 })), at))).toBe('refused:changed');
    // Each second read below comes after that round's disk read, so the change is made in the first.
    const early = (change: () => void): InitialBaselineState => {
      let done = false;
      return { expect: 'existing', read: () => { if (!done) { done = true; change(); } return { registered: true, value, currentSequence: 10 }; } };
    };
    const text = readFileSync(join(bundle, 'core/identity.md'), 'utf8');
    expect(verdict(acceptState(early(() => write('core/identity.md', `${text}more`)), at))).toBe('refused:changed');
    write('core/identity.md', text);
    expect(verdict(acceptState(early(() => { write('notes/new.md', concept('New', 'n')); commit('raced'); }), at))).toBe('refused:changed');
  }, 30_000);
});

describe('initial baseline: unavailable is not lost', () => {
  test('memory state: a store that cannot answer, against a readable one without the state', async () => {
    const at = prior();
    // Never registered: fresh only when the caller says so.
    expect(verdict(accept({ expect: 'fresh' }))).toBe('accepted');
    expect(verdict(accept())).toBe('lost:state-lost');
    // Registered with no value: lost, whatever the caller expects.
    withStore(s => s.registerState({ id: STATE_ID, strategy: 'snapshot' }));
    expect(verdict(accept())).toBe('lost:state-lost');
    expect(verdict(accept({ expect: 'fresh' }))).toBe('lost:state-lost');
    const closed = JsStore.open({ path: storePath });
    closed.close();
    for (const expectState of ['fresh', 'existing'] as const) {
      expect(verdict(acceptState(storedBaselineState(closed, NS, expectState), at))).toBe('unavailable:state-unavailable');
    }
  }, 30_000);

  test('commits: missing from a readable repository is lost; out of reach or half there is unavailable', async () => {
    const { first, main } = await twoGenerations();
    const at = prior();
    const object = (id: string) => join(bundle, '.git/objects', id.slice(0, 2), id.slice(2));
    const away = join(root, 'away');
    const without = (path: string, check: () => void) => { renameSync(path, away); try { check(); } finally { renameSync(away, path); } };
    const note = git('rev-parse', `${main}:notes/tea.md`);
    for (const id of [main, first, note, git('rev-parse', `${first}:core/identity.md`)]) {
      without(object(id), () => expect([id, verdict(accept({ prior: at }))]).toEqual([id, 'lost:commit-lost']));
    }
    expect(verdict(accept({ prior: { ...at, commit: 'b'.repeat(40) } }))).toBe('lost:commit-lost');

    if (asUser) {
      for (const path of [object(main), dirname(object(main)), join(bundle, '.git/objects')]) {
        const mode = lstatSync(path).mode & 0o777;
        chmodSync(path, 0);
        const got = verdict(accept({ prior: at }));
        chmodSync(path, mode);
        expect([path, got.split(':')[0]]).toEqual([path, 'unavailable']);
      }
    }
    git('repack', '-q', '-a', '-d');
    expect(verdict(accept({ prior: at }))).toBe('accepted');
    const packs = join(bundle, '.git/objects/pack');
    const idx = join(packs, readdirSync(packs).find(n => n.endsWith('.idx'))!);
    without(idx, () => expect(verdict(accept({ prior: at })).split(':')[0]).toBe('unavailable'));
    expect(verdict(accept({ prior: at }))).toBe('accepted');
  }, 60_000);

  test('main and the bundle: a missing branch is lost; a bundle or a directory that cannot be read is unavailable', async () => {
    await start(() => {});
    const at = prior();
    if (asUser) {
      for (const dir of ['', '.git', '.git/refs/heads', 'core', 'dna', 'meta']) {
        const path = join(bundle, dir);
        chmodSync(path, 0);
        const got = verdict(accept({ prior: at }));
        chmodSync(path, 0o755);
        expect([dir, got.split(':')[0]]).toEqual([dir, 'unavailable']);
      }
    }
    expect(verdict(accept({ prior: at }))).toBe('accepted');
    git('update-ref', '-d', 'refs/heads/main');
    expect(verdict(accept({ prior: at }))).toBe('lost:main-lost');
    renameSync(join(bundle, '.git'), join(root, 'git-away'));
    expect(verdict(accept({ prior: at }))).toBe('unavailable:bundle-unavailable');
    renameSync(bundle, join(root, 'bundle-away'));
    expect(verdict(accept({ prior: at }))).toBe('unavailable:bundle-unavailable');
    mkdirSync(bundle);
    expect(verdict(accept({ prior: at }))).toBe('unavailable:bundle-unavailable');
  }, 30_000);
});

describe('initial baseline: the checked-out branch, whatever its name', () => {
  const NESTED = 'память/ветка-é';
  const lock = (ref: string) => join(bundle, '.git', `${ref}.lock`);
  const spoiled = (path: string, check: () => void) => { writeFileSync(path, ''); try { check(); } finally { unlinkSync(path); } };

  for (const branch of ['master', NESTED]) {
    test(`${branch}: accepted as itself, loose or packed, with nothing written; its own lock is refused, another branch's is not`, async () => {
      git('branch', '-m', branch);
      await start(() => {});
      const at = prior(seed, branch);
      const before = fingerprint(bundle);
      expect(accepted(accept({ prior: at }))).toMatchObject({ branch, commit: seed, confirmedBy: 'active' });
      for (const other of ['main', `${branch}x`, `refs/heads/${branch}`, '']) {
        expect([other, verdict(accept({ prior: { ...at, branch: other } }))]).toEqual([other, other ? 'refused:not-on-branch' : 'refused:prior-invalid']);
      }
      expect(fingerprint(bundle)).toBe(before);
      expect(git('for-each-ref', '--format=%(objectname)')).toBe(seed);

      spoiled(lock(`refs/heads/${branch}`), () => {
        const held = accept({ prior: at });
        expect(held).toMatchObject({ status: 'refused', code: 'repository-busy', reason: expect.stringContaining(`refs/heads/${branch}.lock`) });
        expect(lstatSync(lock(`refs/heads/${branch}`)).size).toBe(0);
      });
      spoiled(lock('refs/heads/main'), () => expect(verdict(accept({ prior: at }))).toBe('accepted'));
      git('pack-refs', '--all');
      expect(verdict(accept({ prior: at }))).toBe('accepted');
    }, 30_000);
  }

  test('main: its own lock is refused; the lock of another branch is not', async () => {
    await start(() => {});
    spoiled(lock('refs/heads/main'), () => expect(verdict(accept())).toBe('refused:repository-busy'));
    spoiled(lock('refs/heads/master'), () => expect(verdict(accept())).toBe('accepted'));
  }, 30_000);

  test('a detached, unborn or non-UTF-8 HEAD is refused for every name', async () => {
    git('branch', '-m', 'master');
    await start(() => {});
    git('checkout', '-q', '--detach');
    for (const branch of ['master', 'main', 'HEAD']) expect(verdict(accept({ prior: prior(seed, branch) }))).toBe('refused:not-on-branch');
    git('symbolic-ref', 'HEAD', 'refs/heads/unborn/branch');
    const before = fingerprint(bundle);
    expect(verdict(accept({ prior: prior(seed, 'master') }))).toBe('refused:not-on-branch');
    expect(verdict(accept({ prior: prior(seed, 'unborn/branch') }))).toBe('lost:main-lost');
    expect(fingerprint(bundle)).toBe(before);
    writeFileSync(join(bundle, '.git/HEAD'), Buffer.concat([Buffer.from('ref: refs/heads/'), Buffer.from([0xff]), Buffer.from('\n')]));
    expect(verdict(accept({ prior: prior(seed, '\ufffd') }))).toBe('refused:not-on-branch');
  }, 30_000);

  test('a switch to another branch at the same commit, a detached HEAD or a commit during the check', async () => {
    git('branch', '-m', 'master');
    git('branch', 'twin');
    await start(() => {});
    const value = stored();
    const at = prior(seed, 'master');
    const during = (change: () => void) => {
      let reads = 0;
      return verdict(acceptState({ expect: 'existing', read: () => {
        if (reads++ === 0) change();
        return { registered: true, value, currentSequence: 10 };
      } }, at));
    };
    expect(during(() => {})).toBe('accepted');
    expect(during(() => git('symbolic-ref', 'HEAD', 'refs/heads/twin'))).toBe('refused:not-on-branch');
    git('symbolic-ref', 'HEAD', 'refs/heads/master');
    expect(during(() => git('checkout', '-q', '--detach'))).toBe('refused:not-on-branch');
    git('checkout', '-q', 'master');
    expect(during(() => { write('notes/new.md', concept('New', 'n')); commit('raced'); })).toBe('refused:changed');
  }, 30_000);

  // The Host's two callers, over a scripted recovery answer: OKFy itself is not run.
  for (const planned of [false, true]) {
    for (const [branch, name, change] of [
      ['main', null, () => {}], ['master', null, () => {}], [NESTED, null, () => {}],
      ['main', 'another branch checked out', () => { git('checkout', '-q', '-b', 'other'); }],
      ['master', 'HEAD detached', () => { git('checkout', '-q', '--detach'); }],
      ['master', 'the branch locked', () => { writeFileSync(lock('refs/heads/master'), ''); }],
    ] as Array<[string, string | null, () => void]>) {
      const closes = name === null;
      test(`contradicted publication ${planned ? 'with' : 'without'} a plan, intent on ${branch}, ${closes ? 'still checked out: closed' : `then ${name}: stays held`}`, async () => {
        if (branch !== 'main') git('branch', '-m', branch);
        await start(async ({ strategy, coordinator, store }) => {
          const [attempt, operationId] = [randomUUID(), randomUUID()];
          const client = () => ({
            close: async () => {},
            publications: { supported: async () => true, lost: () => false, recover: async () => ({ error: 'E_MEMORY_UNCERTAIN',
              operation_id: operationId, message: 'mixed refs: the branch has the commit, the epoch does not' }),
              status: async () => ({}),
              // What OKFy says of a ledger with nothing pending: the branch, not the ledger, is what these cases are about.
              ledger: async () => {
                const file = join(bundle, 'meta/memory.jsonl');
                const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
                const all = { length: Buffer.byteLength(text), sha256: digest(text) };
                return { version: 1, path: 'meta/memory.jsonl', state: 'valid', reason: null, head: git('rev-parse', 'HEAD'),
                  file: all, committed: all, pending: { length: 0, sha256: digest(''), rows: 0 }, torn: null };
              },
              reconcile: async (expected: unknown) => ({ effect: 'unchanged', ledger: expected, missingProposals: [], locks: [] }) },
          }) as unknown as ReviewMemory;
          coordinator.reviewOpener = async () => client();
          coordinator.reviewMemory = client();
          const journal = coordinator.publications!;
          journal.open(attempt, operationId);
          const prefix = { length: 0, sha256: digest('') };
          journal.record(attempt, { version: 2, attempt, operation_id: operationId, request: digest('request'), ref: `refs/heads/${branch}`,
            old: '1'.repeat(40), new: seed, epoch: { old: '2'.repeat(40), new: '3'.repeat(40) }, memory: prefix, log: prefix,
            plan: digest('plan'), phase: 'intent', outcome: 'unknown' });
          if (planned) {
            const core = coordinator.confirmedDiskCore();
            const state = store.getStateJson(STATE_ID) as PersistedBundleStrategyState;
            const plan: ReviewWriteJournal = {
              version: 2, planId: randomUUID(), createdAt: 1, activeGeneration: state.activeGeneration.tag,
              reviewedThroughSequence: state.reviewedThroughSequence, proposedThroughSequence: store.currentSequence(),
              coreBefore: core.files.map(f => ({ relativePath: f.relativePath, sha256: digest(f.content) })), coreBeforeSha256: core.sha256,
              writer: coordinator.reviewWriterIdentity()!, state: 'blocked', blockedReason: 'uncertain-effect',
              ops: [{ conceptId: 'notes/tea', mode: 'create', operationId, baseSha256: 'absent', requestSha256: digest('x'), status: 'uncertain' }],
            };
            (strategy as unknown as { saveReviewWriteJournal(j: ReviewWriteJournal): void }).saveReviewWriteJournal(plan);
            coordinator.recordUnreconciledWrite({ conceptId: 'notes/tea', operationId, reviewedThroughSequence: 0, durable: true, cause: 'uncertain-effect' });
          }
          change();
          const before = fingerprint(bundle);
          await strategy.releasePublications();
          expect(journal.get(attempt)!.unclear).toBe(closes ? 'commit-without-epoch' : undefined);
          expect(coordinator.hasUnreconciledWrite()).toBe(!closes);
          expect((strategy as unknown as { publicationsHeldCode: string | null }).publicationsHeldCode).toBe(closes ? null : 'main-not-validated');
          expect(fingerprint(bundle)).toBe(before);
        }, undefined, true);
      }, 30_000);
    }
  }
});
