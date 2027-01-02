// Owner-authorized adoption of a DNA/core edit at startup (ownerAdoption).
// Tiny synthetic bundle and Chronicle store only: no provider, OKFy, network
// or credentials. A "restart" is a fresh coordinator and strategy over the
// reopened store, which is what a Host stop/start does to this state.
import { PROGRAMS } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { BundleMemoryStrategy } from '../extensions/bundle-memory/strategy.js';
import {
  resolveBundleMemoryConfig,
  validOwnerAdoptions,
  type OwnerAdoptionConfig,
  type PersistedBundleStrategyState,
} from '../extensions/bundle-memory/types.js';

const NS = 'owner-adoption';
const STATE_ID = `${NS}/bundle-memory:okfy-state`;
const concept = (title: string, body: string) => `---\ntype: Memory\ntitle: ${title}\ndescription: Synthetic.\n---\n${body}\n`;
const HELPER = join(import.meta.dir, '../extensions/bundle-memory/scripts/core-digest.ts');

let root: string;
let bundle: string;
let storePath: string;

function git(...args: string[]): string {
  return execFileSync('git', ['-C', bundle, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid',
    '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8', env: { ...PROGRAMS, PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}
const commit = (message: string) => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
const write = (rel: string, text: string) => writeFileSync(join(bundle, rel), text);

/** The on-disk core digest under the bundle's current DNA, as the Host reads it. */
function coreSha(pin: string): string {
  const c = new BundleMemoryCoordinator(resolveBundleMemoryConfig({ bundlePath: bundle, dnaSha256: pin }));
  const dna = c.refreshAndVerifyDna();
  if (!dna.ok) throw new Error(dna.reason);
  return c.loadDiskCore(dna.text).sha256;
}
/** The owner's helper: the core digest of a commit's tree (or of the disk) under the bundle's current DNA. */
const helper = (...args: string[]) => execFileSync(process.execPath, [HELPER, bundle, ...args], { encoding: 'utf8' }).trim();

type Hooks = {
  /** Patch the coordinator (its bundle store) before the start. */
  coordinator?: (c: BundleMemoryCoordinator) => void;
  /** Wrap the Chronicle store handed to the strategy. */
  store?: (s: JsStore) => JsStore;
};

/** One Host start: fresh coordinator and strategy over the reopened store. Closes the store either way. */
async function start(pin: string, ownerAdoption?: OwnerAdoptionConfig, hooks: Hooks = {}) {
  const config = resolveBundleMemoryConfig({ bundlePath: bundle, dnaSha256: pin, ...(ownerAdoption ? { ownerAdoption } : {}) });
  const coordinator = new BundleMemoryCoordinator(config);
  const alerts: string[] = [];
  coordinator.bindRuntime('Synthetic', kind => alerts.push(kind));
  hooks.coordinator?.(coordinator);
  const strategy = new BundleMemoryStrategy(coordinator, 'synthetic-model');
  const store = JsStore.open({ path: storePath });
  const logs: string[] = [];
  const [warn, error] = [console.warn, console.error];
  console.warn = (...a: unknown[]) => { logs.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { logs.push(a.join(' ')); };
  try {
    await strategy.initialize({ store: hooks.store ? hooks.store(store) : store, namespace: NS, messageStore: { getAll: () => [] } } as never);
    return { coordinator, strategy, alerts, logs, state: structuredClone(strategy.getState()) as PersistedBundleStrategyState };
  } finally {
    [console.warn, console.error] = [warn, error];
    strategy.detach();
    store.close();
  }
}

function stored(): PersistedBundleStrategyState {
  const store = JsStore.open({ path: storePath });
  try { return store.getStateJson(STATE_ID) as PersistedBundleStrategyState; } finally { store.close(); }
}
function setStored(state: unknown): void {
  const store = JsStore.open({ path: storePath });
  try { store.setStateJson(STATE_ID, state); } finally { store.close(); }
}
function history(): { count: number; texts: string[] } {
  const store = JsStore.open({ path: storePath });
  try {
    const ids = store.getRecordIdsByType('synthetic-message');
    return { count: ids.length, texts: store.getRecords(ids).map(r => JSON.parse(Buffer.from(r!.payload).toString('utf8')).text) };
  } finally { store.close(); }
}
/**
 * Seeded stand-in for a real rollover (the rollover itself is tested
 * elsewhere): the stored pending generation becomes active with the on-disk
 * core files, as activateGeneration saves it.
 */
function activatePending(pin: string): void {
  const s = stored();
  const p = s.pendingGeneration!;
  const c = new BundleMemoryCoordinator(resolveBundleMemoryConfig({ bundlePath: bundle, dnaSha256: pin }));
  const dna = c.refreshAndVerifyDna();
  if (!dna.ok) throw new Error(dna.reason);
  const core = c.loadDiskCore(dna.text);
  expect(core.sha256).toBe(p.coreSha256);
  const active = { gen: p.gen, tag: p.tag, gitCommit: p.gitCommit, coreSha256: p.coreSha256,
    reviewedThroughSequence: p.reviewedThroughSequence, activatedAt: 1, provenanceCount: p.provenance.length };
  setStored({ ...s, activeFiles: core.files, activeGeneration: active, pendingGeneration: null, generations: [...s.generations, active] });
}
/** A store whose methods are the real ones except `override`. */
function wrapStore(s: JsStore, override: Partial<Record<'sync' | 'setStateJson', (...a: unknown[]) => unknown>>): JsStore {
  return new Proxy(s, {
    get(target, prop) {
      if (prop in override) return override[prop as 'sync'];
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

let pin0: string;
let core0: string;
let baseline: PersistedBundleStrategyState;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-owner-adoption-')));
  bundle = join(root, 'bundle');
  storePath = join(root, 'store');
  mkdirSync(join(bundle, 'dna'), { recursive: true });
  mkdirSync(join(bundle, 'core'));
  write('dna/10-rules.md', '# Rules\nRule one.\n');
  write('core/identity.md', concept('Identity', 'Owner core v0.'));
  git('init', '-q', '-b', 'main');
  commit('seed');
  pin0 = readDnaManifest(bundle).sha256;
  core0 = coreSha(pin0);
  // Chronicle history the resident already has, then its state: a first
  // start, and a frontier and anchor inside that history.
  const store = JsStore.create({ path: storePath });
  try { for (let i = 0; i < 6; i++) store.appendJson('synthetic-message', { text: `row ${i}` }); } finally { store.close(); }
  await start(pin0);
  setStored({ ...stored(), anchor: 2, reviewedThroughSequence: 4 });
  baseline = stored();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('ownerAdoption: an owner DNA/core edit at stop/start', () => {
  test('the last file of the DNA may go, and a first one may come, each by the same exact grant', async () => {
    rmSync(join(bundle, 'dna'), { recursive: true });
    commit('no DNA');
    const none = readDnaManifest(bundle).sha256;
    await expect(start(pin0)).rejects.toThrow(/protected DNA is missing/);
    await expect(start(none)).rejects.toThrow(/Incompatible stored generation or DNA binding/);
    await start(none, { generation: 'gen.0', dna: { from: pin0, to: none } });
    expect(stored()).toMatchObject({ dnaSha256: none, activeFiles: baseline.activeFiles });
    await start(none);
    mkdirSync(join(bundle, 'dna'));
    write('dna/10-rules.md', '# Rules\nRule one.\n');
    commit('DNA again');
    await expect(start(none)).rejects.toThrow(/manifest mismatch/);
    await start(pin0, { generation: 'gen.0', dna: { from: none, to: pin0 } });
    expect(stored().dnaSha256).toBe(pin0);
  });

  test('without authorization a mismatch is refused; with the exact grant it is adopted once and then inert', async () => {
    const before = history();
    write('dna/10-rules.md', '# Rules\nRule one.\nRule two (owner edit).\n');
    write('core/identity.md', concept('Identity', 'Owner core v1.'));
    const head = commit('owner edit');
    const pin1 = readDnaManifest(bundle).sha256;
    const core1 = coreSha(pin1);
    // The owner's helper prints the digests the Host compares: the disk's, and the commit's.
    expect(helper()).toBe(core1);
    expect(helper(head)).toBe(core1);

    // Legacy refusals keep their reason and name the binding to adopt.
    await expect(start(pin0)).rejects.toThrow(/manifest mismatch/);
    const noAuth = start(pin1);
    await expect(noAuth).rejects.toThrow(/Incompatible stored generation or DNA binding/);
    await expect(noAuth).rejects.toThrow(`stored DNA ${pin0}, recipe pin ${pin1}`);
    // DNA granted, core not: refused at the core, nothing saved (not even the DNA part).
    const dnaOnly = start(pin1, { generation: 'gen.0', dna: { from: pin0, to: pin1 } });
    await expect(dnaOnly).rejects.toThrow(/On-disk core differs from confirmed generation/);
    await expect(dnaOnly).rejects.toThrow(`confirmed ${core0}, on disk ${core1}`);
    expect(stored()).toEqual(baseline);

    const grant: OwnerAdoptionConfig = { generation: 'gen.0', dna: { from: pin0, to: pin1 }, core: { from: core0, to: core1, commit: head } };
    const a = await start(pin1, grant);
    const s = stored();
    expect(a.state).toEqual(s);
    expect(s.dnaSha256).toBe(pin1);
    // The active generation, its files, anchor, frontier and generation list
    // are untouched; the edit is the next pending generation.
    expect(s.activeGeneration).toEqual(baseline.activeGeneration);
    expect(s.activeFiles).toEqual(baseline.activeFiles);
    expect(s.generations).toEqual(baseline.generations);
    expect([s.anchor, s.reviewedThroughSequence]).toEqual([2, 4]);
    expect(s.pendingGeneration).toMatchObject({
      gen: 1, tag: 'gen.1', gitCommit: head, coreSha256: core1, reviewedThroughSequence: 4,
      provenance: [{ sourceType: 'external', id: `owner-adoption:${head}` }],
    });
    expect(s.ownerAdoptions).toEqual([
      { kind: 'dna', from: pin0, to: pin1, activeGeneration: 'gen.0', at: expect.any(String) },
      { kind: 'core', from: core0, to: core1, commit: head, activeGeneration: 'gen.0', stagedGeneration: 'gen.1', at: expect.any(String) },
    ]);
    expect(validOwnerAdoptions(s.ownerAdoptions, 0)).toBe(true);
    expect(history()).toEqual(before);
    expect(a.coordinator.pack()).toContain('Rule two (owner edit).');
    expect(a.coordinator.pack()).toContain('Owner core v0.');
    expect(a.coordinator.getPendingGeneration()?.tag).toBe('gen.1');
    expect(a.coordinator.pack(true)).toContain('Owner core v1.');
    // Receipts: stderr and the stored record; the notice reaches a sink only
    // when one is bound before the strategy starts (as here, not at a cold Host start).
    expect(a.logs.join('\n')).toContain('Owner edit adopted and saved');
    expect(a.alerts).toContain('bundle-owner-edit-adopted');

    // A state that matches the bundle leaves the grant inert, and says so.
    const again = await start(pin1, grant);
    expect(again.state).toEqual(s);
    expect(stored()).toEqual(s);
    expect(again.logs.join('\n')).toMatch(/ownerAdoption is inert: .*adopted at /);
  }, 30_000);

  test('the core is proved from the named commit: an omitted file restored before HEAD is read is refused', async () => {
    // Reviewer's reproduction: commit an edit plus later.md at H, remove
    // later.md without committing, name the disk digest P and H, and put
    // later.md back right after the disk core was read (before the first
    // Git read: the commit's core, or HEAD).
    write('core/identity.md', concept('Identity', 'Owner core v1.'));
    write('core/later.md', concept('Later', 'Committed at H.'));
    const head = commit('owner edit with later');
    unlinkSync(join(bundle, 'core/later.md'));
    const p = coreSha(pin0);
    expect(p).not.toBe(helper(head));
    let restored = false;
    const race: Hooks = {
      coordinator: c => {
        const restore = () => {
          if (!restored) { restored = true; write('core/later.md', concept('Later', 'Committed at H.')); }
        };
        const [head, files] = [c.store.gitHead.bind(c.store), c.store.committedCoreFiles.bind(c.store)];
        c.store.gitHead = () => { restore(); return head(); };
        c.store.committedCoreFiles = (at: string) => { restore(); return files(at); };
      },
    };
    const raced = start(pin0, { generation: 'gen.0', core: { from: core0, to: p, commit: head } }, race);
    await expect(raced).rejects.toThrow(`the core committed at ${head} is ${helper(head)} under the verified DNA, not ownerAdoption.core.to`);
    expect(restored).toBe(true);
    expect(stored()).toEqual(baseline);
    // Without the race the disk is simply not the commit.
    unlinkSync(join(bundle, 'core/later.md'));
    await expect(start(pin0, { generation: 'gen.0', core: { from: core0, to: helper(head), commit: head } }))
      .rejects.toThrow(/the on-disk core is .* not ownerAdoption.core.to/);
    expect(stored()).toEqual(baseline);
    // Once the disk holds exactly H, the commit's digest adopts.
    write('core/later.md', concept('Later', 'Committed at H.'));
    const a = await start(pin0, { generation: 'gen.0', core: { from: core0, to: helper(head), commit: head } });
    expect(a.state.pendingGeneration?.coreSha256).toBe(helper(head));
    expect(() => a.coordinator.pack(true)).not.toThrow();
  }, 30_000);

  test('every raw core/ file counts: untracked DNA copy, dot file, ignored file, uncommitted edit or deletion', async () => {
    write('core/identity.md', concept('Identity', 'Owner core v1.'));
    write('.gitignore', 'core/ignored.md\n');
    const head = commit('owner edit');
    const edited = helper(head);
    const grant: OwnerAdoptionConfig = { generation: 'gen.0', core: { from: core0, to: edited, commit: head } };
    const dnaText = readDnaManifest(bundle).text;
    const cases: Array<[string, () => void, () => void]> = [
      // Left out of the core snapshot (a copy of the full DNA), and never listed by Git.
      ['core/extra.md', () => write('core/extra.md', `${dnaText}\n`), () => unlinkSync(join(bundle, 'core/extra.md'))],
      ['core/.hidden.md', () => write('core/.hidden.md', 'hidden\n'), () => unlinkSync(join(bundle, 'core/.hidden.md'))],
      // Ignored by Git (so no status check sees it) and a DNA copy.
      ['core/ignored.md', () => write('core/ignored.md', `${dnaText}\n`), () => unlinkSync(join(bundle, 'core/ignored.md'))],
    ];
    for (const [path, add, remove] of cases) {
      add();
      expect(coreSha(pin0)).toBe(edited); // invisible to the core snapshot
      await expect(start(pin0, grant)).rejects.toThrow(`core/ on disk is not exactly the core committed at ${head} (${path} is not committed`);
      expect(stored()).toEqual(baseline);
      remove();
    }
    // An uncommitted edit, even when the grant names its digest.
    write('core/identity.md', concept('Identity', 'Owner core v2, not committed.'));
    await expect(start(pin0, { ...grant, core: { ...grant.core!, to: coreSha(pin0) } }))
      .rejects.toThrow(/the core committed at .* not ownerAdoption.core.to/);
    write('core/identity.md', concept('Identity', 'Owner core v1.'));
    // A committed core file deleted without a commit.
    write('core/extra.md', concept('Extra', 'Committed.'));
    const withExtra = commit('extra');
    unlinkSync(join(bundle, 'core/extra.md'));
    await expect(start(pin0, { ...grant, core: { ...grant.core!, commit: withExtra } })).rejects.toThrow(/not ownerAdoption.core.to/);
    await expect(start(pin0, { ...grant, core: { ...grant.core!, to: helper(withExtra), commit: withExtra } }))
      .rejects.toThrow(/the on-disk core is .* not ownerAdoption.core.to/);
    write('core/extra.md', concept('Extra', 'Committed.'));
    git('rm', '-q', 'core/extra.md');
    git('commit', '-q', '-m', 'drop extra');
    // A later commit than the one named (even one outside core/).
    writeFileSync(join(bundle, 'README.md'), 'later\n');
    const later = commit('intervening change');
    await expect(start(pin0, grant)).rejects.toThrow(`the bundle HEAD is ${later}, not ownerAdoption.core.commit`);
    expect(stored()).toEqual(baseline);
    expect((await start(pin0, { ...grant, core: { ...grant.core!, commit: later } })).state.pendingGeneration?.coreSha256).toBe(edited);
  }, 30_000);

  test('changed DNA changes which core files are DNA copies; the commit is read under the new DNA', async () => {
    // A committed core file holding the full current DNA is not core.
    write('core/old-copy.md', `${readDnaManifest(bundle).text}\n`);
    commit('old DNA copy');
    expect(coreSha(pin0)).toBe(core0);
    // DNA edit: the old copy is no longer a copy of the DNA, so it becomes
    // core; a copy of the new DNA is not core.
    write('dna/10-rules.md', '# Rules\nRule one, edited.\n');
    const pin1 = readDnaManifest(bundle).sha256;
    write('core/new-copy.md', `${readDnaManifest(bundle).text}\n`);
    const head = commit('owner DNA edit');
    const core1 = coreSha(pin1);
    expect(core1).not.toBe(core0);
    expect(helper(head)).toBe(core1);
    const dnaOnly = start(pin1, { generation: 'gen.0', dna: { from: pin0, to: pin1 } });
    await expect(dnaOnly).rejects.toThrow(`confirmed ${core0}, on disk ${core1}`);
    expect(stored()).toEqual(baseline);
    const a = await start(pin1, { generation: 'gen.0', dna: { from: pin0, to: pin1 }, core: { from: core0, to: core1, commit: head } });
    expect(a.coordinator.pack(true)).toContain('old-copy');
    expect(a.coordinator.pack(true)).not.toContain('new-copy');
  }, 30_000);

  test('DNA only: an excluded DNA copy leaves the core unchanged; DNA drift before the save is refused', async () => {
    write('dna/10-rules.md', '# Rules\nRule one, edited.\n');
    const pin1 = readDnaManifest(bundle).sha256;
    write('core/new-copy.md', `${readDnaManifest(bundle).text}\n`);
    commit('owner DNA edit');
    expect(coreSha(pin1)).toBe(core0);
    const grant: OwnerAdoptionConfig = { generation: 'gen.0', dna: { from: pin0, to: pin1 } };
    // The DNA changes between the decision and the save.
    let calls = 0;
    const drift: Hooks = {
      coordinator: c => {
        const real = c.store.loadVerifiedDna.bind(c.store);
        c.store.loadVerifiedDna = () => {
          if (++calls === 2) write('dna/10-rules.md', '# Rules\nRule one, edited twice.\n');
          return real();
        };
      },
    };
    await expect(start(pin1, grant, drift)).rejects.toThrow(/the DNA changed during the start; hold the bundle still/);
    expect(calls).toBe(2);
    expect(stored()).toEqual(baseline);
    write('dna/10-rules.md', '# Rules\nRule one, edited.\n');
    const a = await start(pin1, grant);
    expect(a.state.dnaSha256).toBe(pin1);
    expect(a.state.pendingGeneration).toBeNull();
    expect(a.state.ownerAdoptions).toEqual([{ kind: 'dna', from: pin0, to: pin1, activeGeneration: 'gen.0', at: expect.any(String) }]);
  });

  test('one grant is one transition: another generation, a pending generation or an owed move is refused; never replayed', async () => {
    write('core/identity.md', concept('Identity', 'Owner core B.'));
    const h = commit('A -> B');
    const coreB = helper(h);
    const grantAB: OwnerAdoptionConfig = { generation: 'gen.0', core: { from: core0, to: coreB, commit: h } };
    await expect(start(pin0, { ...grantAB, generation: 'gen.1' }))
      .rejects.toThrow('Owner edit not adopted: the stored active generation is gen.0, not ownerAdoption.generation gen.1');

    // A pending generation is never overwritten or extended, also when a
    // notes-only Review left the confirmed core digest unchanged.
    for (const coreSha256 of [core0, 'e'.repeat(64)]) {
      const reviewPending = {
        gen: 1, tag: 'gen.1' as const, gitCommit: git('rev-parse', 'HEAD~1'), coreSha256, reviewedThroughSequence: 4,
        createdAt: 1, provenance: [{ sourceType: 'chronicle-message' as const, id: 'row-3', sequence: 3 }],
      };
      const withReview = { ...baseline, pendingGeneration: reviewPending };
      setStored(withReview);
      await expect(start(pin0, { ...grantAB, core: { ...grantAB.core!, from: coreSha256 } }))
        .rejects.toThrow(/Owner edit not adopted: gen.1 is pending \(staged, not yet activated\)/);
      expect(stored()).toEqual(withReview);
    }
    const owed = { ...baseline, v1WindowMove: { throughSequence: 4 } };
    setStored(owed);
    await expect(start(pin0, grantAB)).rejects.toThrow(/Owner edit not adopted: a v1 window move is owed/);
    expect(stored()).toEqual(owed);
    setStored(baseline);

    // Reviewer's replay: A->B@H staged and activated as gen.1, an explicit
    // B->A at a revert commit staged and activated as gen.2, then H checked
    // out again and started with the original grant.
    await start(pin0, grantAB);
    activatePending(pin0);
    write('core/identity.md', concept('Identity', 'Owner core v0.'));
    const r = commit('B -> A');
    await start(pin0, { generation: 'gen.1', core: { from: coreB, to: core0, commit: r } });
    activatePending(pin0);
    const settled = stored();
    expect(settled.activeGeneration.tag).toBe('gen.2');
    git('checkout', '-q', h);
    await expect(start(pin0, grantAB))
      .rejects.toThrow('the stored active generation is gen.2, not ownerAdoption.generation gen.0');
    expect(stored()).toEqual(settled);
    expect(settled.ownerAdoptions?.map(a => [a.activeGeneration, a.kind === 'core' && a.stagedGeneration]))
      .toEqual([['gen.0', 'gen.1'], ['gen.1', 'gen.2']]);
  }, 30_000);

  test('an identical grant already adopted is refused, not re-applied', async () => {
    write('dna/10-rules.md', '# Rules\nRule one, edited.\n');
    commit('A -> B');
    const pinB = readDnaManifest(bundle).sha256;
    const grantAB: OwnerAdoptionConfig = { generation: 'gen.0', dna: { from: pin0, to: pinB } };
    await start(pinB, grantAB);
    write('dna/10-rules.md', '# Rules\nRule one.\n');
    commit('B -> A');
    await start(pin0, { generation: 'gen.0', dna: { from: pinB, to: pin0 } });
    const back = stored();
    write('dna/10-rules.md', '# Rules\nRule one, edited.\n');
    await expect(start(pinB, grantAB)).rejects.toThrow(/this dna grant was already adopted at .*; an identical grant is applied once/);
    expect(stored()).toEqual(back);
  });

  test('an unresolved Review write hold or a standing v1 pressure episode refuses adoption', async () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ reviewWriteJournal: { version: 2, planId: 'p' } }, /a Review write hold is recorded/],
      [{ v1Pressure: { boundary: 4, attempts: 1, actualTokens: 9, capTokens: 7, limitTokens: 10,
        startedAt: new Date(0).toISOString() } }, /a v1 pressure episode is held/],
    ];
    write('dna/10-rules.md', '# Rules\nRule one, edited.\n');
    commit('owner dna edit');
    const pin1 = readDnaManifest(bundle).sha256;
    for (const [extra, why] of cases) {
      const held = { ...baseline, ...extra };
      setStored(held);
      await expect(start(pin1, { generation: 'gen.0', dna: { from: pin0, to: pin1 } }))
        .rejects.toThrow(new RegExp('Owner edit not adopted: ' + why.source));
      expect(stored()).toEqual(held);
    }
    write('dna/10-rules.md', '# Rules\nRule one.\n');
    write('core/identity.md', concept('Identity', 'Owner core v1.'));
    const head = commit('dna back, owner core edit');
    for (const [extra, why] of cases) {
      const held = { ...baseline, ...extra };
      setStored(held);
      await expect(start(pin0, { generation: 'gen.0', core: { from: core0, to: helper(head), commit: head } }))
        .rejects.toThrow(new RegExp('Owner edit not adopted: ' + why.source));
      expect(stored()).toEqual(held);
    }
  });

  test('a stale DNA binding is refused; unknown state versions are refused as before', async () => {
    write('dna/10-rules.md', '# Rules\nRule one, edited.\n');
    commit('owner dna edit');
    const pin1 = readDnaManifest(bundle).sha256;
    const other = 'f'.repeat(64);
    await expect(start(pin1, { generation: 'gen.0', dna: { from: other, to: pin1 } }))
      .rejects.toThrow(`Owner edit not adopted: the stored DNA binding is ${pin0}, not ownerAdoption.dna.from (stale)`);
    const legacy: unknown = { ...baseline, version: 2 };
    setStored(legacy);
    await expect(start(pin1, { generation: 'gen.0', dna: { from: pin0, to: pin1 } })).rejects.toThrow(/Incompatible stored generation or DNA binding/);
    expect(stored()).toEqual(legacy as PersistedBundleStrategyState);
  });
});

describe('ownerAdoption: save failure is indeterminate, not "nothing adopted"', () => {
  async function edited() {
    write('core/identity.md', concept('Identity', 'Owner core v1.'));
    const head = commit('owner edit');
    return { generation: 'gen.0', core: { from: core0, to: helper(head), commit: head } } as OwnerAdoptionConfig;
  }

  test('sync throws after the real state write: reported indeterminate; a reopened store holds it and the next start finds it inert', async () => {
    const grant = await edited();
    const failing = start(pin0, grant, { store: s => wrapStore(s, { sync: () => { throw new Error('injected sync failure'); } }) });
    await expect(failing).rejects.toThrow(/save failed after the state write was attempted \(injected sync failure\); whether it was stored is indeterminate/);
    await expect(failing).rejects.not.toThrow(/nothing was (adopted|changed)/);
    // A fresh reader of the reopened store.
    const reopened = stored();
    expect(reopened.pendingGeneration?.coreSha256).toBe(grant.core!.to);
    expect(reopened.ownerAdoptions).toHaveLength(1);
    const next = await start(pin0, grant);
    expect(next.logs.join('\n')).toMatch(/ownerAdoption is inert: .*adopted at /);
    expect(stored()).toEqual(reopened);
  });

  test('the state write throws before writing: reported indeterminate; the reopened store is unchanged and the next start adopts once', async () => {
    const grant = await edited();
    const failing = start(pin0, grant, { store: s => wrapStore(s, { setStateJson: () => { throw new Error('injected write failure'); } }) });
    await expect(failing).rejects.toThrow(/whether it was stored is indeterminate/);
    expect(stored()).toEqual(baseline);
    const next = await start(pin0, grant);
    expect(next.state.ownerAdoptions).toHaveLength(1);
    expect(stored().ownerAdoptions).toHaveLength(1);
  });
});

describe('ownerAdoption: shapes', () => {
  test('stored audit records are strict; a state without the field stays readable', async () => {
    const at = new Date(0).toISOString();
    const dna = { kind: 'dna', from: 'a'.repeat(64), to: 'b'.repeat(64), activeGeneration: 'gen.0', at };
    const core = { kind: 'core', from: 'a'.repeat(64), to: 'b'.repeat(64), commit: 'c'.repeat(40), activeGeneration: 'gen.0',
      stagedGeneration: 'gen.1', at };
    expect(validOwnerAdoptions(undefined, 0)).toBe(true);
    expect(validOwnerAdoptions([dna, core, { ...core, commit: 'c'.repeat(64) }], 0)).toBe(true);
    for (const bad of [
      { ...core, to: core.from }, { ...core, commit: 'c'.repeat(41) }, { ...core, at: '2020' }, { ...core, activeGeneration: 'gen.00' },
      { ...core, extra: 1 }, { ...core, stagedGeneration: 'gen.2' }, { ...core, activeGeneration: 'gen.1', stagedGeneration: 'gen.2' },
      { ...dna, commit: 'c'.repeat(40) }, { ...dna, kind: 'other' }, { ...dna, from: 'A'.repeat(64) },
    ]) {
      expect(validOwnerAdoptions([bad], 0)).toBe(false);
    }
    expect(validOwnerAdoptions(null, 0)).toBe(false);
    // With a grant in the recipe the reviewer's malformed record is refused at start, and the state stays as it was; without
    // one it decides nothing and is left out.
    const malformed = { ...baseline, ownerAdoptions: [{ kind: 'core', from: core0, to: core0, commit: 'c'.repeat(41), at: '2020',
      generation: 'gen.00', unexpected: true }] };
    setStored(malformed);
    await expect(start(pin0, { generation: 'gen.0', dna: { from: 'a'.repeat(64), to: pin0 } })).rejects.toThrow(/Invalid stored owner adoption record/);
    expect(stored()).toEqual(malformed as unknown as PersistedBundleStrategyState);
    expect((await start(pin0)).state).toEqual({ ...baseline, ownerAdoptions: [] });
    setStored(baseline);
    expect(baseline.ownerAdoptions).toBeUndefined();
    expect((await start(pin0)).state).toEqual(baseline);
  });

  test('the recipe grant is exact', () => {
    const pin = 'a'.repeat(64);
    const cfg = (ownerAdoption: unknown) => () => resolveBundleMemoryConfig({ bundlePath: '/b', dnaSha256: pin, ownerAdoption });
    const dna = { from: 'b'.repeat(64), to: pin };
    expect(cfg({ dna })).toThrow(/ownerAdoption.generation must name the stored active generation/);
    expect(cfg({ generation: 'gen.01', dna })).toThrow(/ownerAdoption.generation/);
    expect(cfg({ generation: 'gen.0', dna: { from: 'b'.repeat(64), to: 'c'.repeat(64) } })).toThrow(/must equal the recipe dnaSha256 pin/);
    expect(cfg({ generation: 'gen.0', dna: { from: pin, to: pin } })).toThrow(/must differ/);
    expect(cfg({ generation: 'gen.0', dna: { from: 'B'.repeat(64), to: pin } })).toThrow(/lowercase hex/);
    expect(cfg({ generation: 'gen.0', core: { from: 'b'.repeat(64), to: 'c'.repeat(64) } })).toThrow(/takes exactly from, to, commit/);
    expect(cfg({ generation: 'gen.0', core: { from: 'b'.repeat(64), to: 'c'.repeat(64), commit: 'abc' } })).toThrow(/full bundle commit ID/);
    expect(cfg({ generation: 'gen.0' })).toThrow(/dna and\/or core/);
    expect(cfg({ generation: 'gen.0', dna, auto: true })).toThrow(/dna and\/or core/);
    expect(cfg(undefined)().ownerAdoption).toBeUndefined();
    expect(cfg({ generation: 'gen.3', dna })().ownerAdoption).toEqual({ generation: 'gen.3', dna });
  });
});
