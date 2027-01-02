// The first start with `gitPublication` over a bundle and session that never published by Git: the checked-out branch is
// validated once as the first confirmed version, and nothing else changes. Real Host processes (fixtures/publication-host-process.ts),
// Chronicle, Git and OKFy's core and MCP adapter; only the model is scripted. Those need OKFY_PUBLICATION_PYTHON (see
// bundle-memory-publication-interruptions.test.ts); the last part runs without it. Fictional data; no provider, network or credentials.
import { PROGRAMS, program } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import type { PublicationAttempt } from '../extensions/bundle-memory/publication-journal.js';
import type { PersistedBundleStrategyState } from '../extensions/bundle-memory/types.js';
import { provisionBundleMemory } from '../extensions/bundle-memory/scripts/provision-bundle-memory.js';
import { create, page as planPage, provision, startHost as startPlanHost } from './fixtures/publication-plan-host.js';

const PYTHON = process.env.OKFY_PUBLICATION_PYTHON ?? '';
if (PYTHON && !existsSync(PYTHON)) throw new Error('OKFY_PUBLICATION_PYTHON names no file');
const HOST = join(import.meta.dir, 'fixtures/publication-host-process.ts');
const LEDGER = 'meta/memory.jsonl';

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-first-'))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe.skipIf(!PYTHON)('the first start over a bundle that never published by Git, real Host, Chronicle, OKFy MCP and Git', () => {
  let bundle: string;
  let recipe: string;
  let launcher: string;
  let env: Record<string, string>;
  const children: Array<{ kill(signal?: number): void; exited: Promise<number> }> = [];
  const git = (...args: string[]) => execFileSync('git', ['-C', bundle, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  const lines = (text: string) => text === '' ? [] : text.split('\n');
  const head = () => git('rev-parse', 'HEAD');
  const doc = (title: string, body: string) => `---\ntype: Memory\ntitle: ${title}\ndescription: Synthetic.\n---\n${body}\n`;
  const page = (id: string, body: string) => [{ path: id, content: doc(id.split('/')[1]!, body) }];
  const lostAt = () => join(root, 'lost-at');

  interface Seen {
    outcomes: string[]; notices: string[]; rows: string[]; reviews: number; ordinary: number; attempts: PublicationAttempt[];
    outstanding: number; fault: string | null; stop: { publication?: string } | null; planHeld: boolean; reviewed: number; last: number;
  }
  class HostLost extends Error {}

  async function startHost(extra: Record<string, string> = {}) {
    const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', HOST, recipe, join(root, 'store')], {
      stdin: 'pipe', stdout: 'pipe', stderr: Bun.file(join(root, 'host.log')), cwd: root,
      env: { ...env, MEMORY_BUNDLE_PATH: bundle, OKFY_MEMORY_COMMAND: launcher, PUBLICATION_HOST_LOST_AT: lostAt(), ...extra } });
    children.push(child);
    const answers = (async function* () {
      let rest = '';
      const decode = new TextDecoder();
      for await (const chunk of child.stdout) {
        const parts = (rest + decode.decode(chunk, { stream: true })).split('\n');
        rest = parts.pop()!;
        for (const part of parts) if (part.startsWith('@@')) yield JSON.parse(part.slice(2));
      }
    })();
    const next = async () => {
      const { value, done } = await answers.next();
      if (done) {
        // Its output ends before it does, and the store is locked until then.
        await child.exited;
        throw new HostLost(readFileSync(join(root, 'host.log'), 'utf8').slice(-2000));
      }
      return value;
    };
    const send = async (command: string, rest: object = {}): Promise<Seen> => {
      try {
        child.stdin.write(`${JSON.stringify({ command, ...rest })}\n`);
        await child.stdin.flush();
      } catch (error) {
        if ((error as { code?: string }).code !== 'EPIPE') throw error;
      }
      const answer = await next();
      if (answer.error) throw new Error(answer.error);
      return answer.ok as Seen;
    };
    await next();
    return {
      send, exited: child.exited,
      /** Until the look at the start is over: it noted the version or says what stands. */
      looked: async () => {
        for (let i = 0; i < 200; i++) {
          const seen = await send('observe');
          if (seen.notices.some(n => n.startsWith('bundle-publication-held')) || (await noted()) !== null) return seen;
          await Bun.sleep(50);
        }
        throw new Error('the start never ended its look');
      },
      /** A turn that gives Review something to read, then one Review with these writes, until it ended. */
      write: async (updates: Array<{ path: string; content: string }>) => {
        const { outcomes } = await send('observe');
        await send('arm', { updates });
        await send('say', { text: `Fictional harbor news about ${updates.map(u => u.path).join(', ')}.` });
        let seen = await send('tick');
        for (let i = 0; seen.outcomes.length === outcomes.length && i < 100; i++) { await Bun.sleep(100); seen = await send('observe'); }
        return seen;
      },
      stop: async () => { await send('stop'); await child.exited; },
    };
    /** The Host's own store is locked while it runs, so the running Host is asked. */
    async function noted() { return ((await send('state')) as unknown as PersistedBundleStrategyState).confirmedMain ?? null; }
  }

  /** What the stopped Host left in Chronicle: the memory state, and every other record as it is. */
  function stored() {
    const store = JsStore.open({ path: join(root, 'store') });
    try {
      const id = store.listStates().map(s => s.id).find(s => s.endsWith('/bundle-memory:okfy-state'))!;
      return { state: store.getStateJson(id) as PersistedBundleStrategyState,
        publications: store.getRecordIdsByType(id.replace('okfy-state', 'publication')).length };
    } finally { store.close(); }
  }
  /** Every ref, HEAD, the index, the status and every live file that is not Git's own. */
  const bundleNow = () => [git('for-each-ref'), readFileSync(join(bundle, '.git/HEAD'), 'utf8'), git('ls-files', '-s'), git('status', '--porcelain'),
    ...lines(git('ls-files')).map(f => readFileSync(join(bundle, f), 'utf8'))];
  const here = () => ({ branch: git('symbolic-ref', '--short', 'HEAD'), commit: head(), tree: git('rev-parse', 'HEAD^{tree}') });
  const heldFor = () => /reconcile-diagnostic code=main-not-validated detail=(\S+)/.exec(readFileSync(join(root, 'host.log'), 'utf8'))?.[1];

  /** One start and stop, with nothing asked of any model. */
  async function onlyStart(extra?: Record<string, string>) {
    const host = await startHost(extra);
    const seen = extra ? await host.send('observe') : await host.looked();
    expect([seen.reviews, seen.ordinary, seen.outcomes]).toEqual([0, 0, []]);
    await host.stop();
    return seen;
  }

  /**
   * The bundle and session an earlier Host leaves: Reviews that OKFy committed in place, one write a commit. gen.1 is active,
   * another core is pending as gen.2, a stretch was passed over with a write unconfirmed, and nothing of the new format is there.
   */
  async function earlierHost() {
    for (const [id, body] of [['core/standing', 'The fictional crew meets on Tuesdays.'], ['notes/tea', 'Tea.']] as const) {
      mkdirSync(join(bundle, id.split('/')[0]!), { recursive: true });
      writeFileSync(join(bundle, `${id}.md`), doc(id.split('/')[1]!, body));
    }
    git('add', '-A');
    git('commit', '--no-verify', '-qm', 'Synthetic seed');
    const host = await startHost({ PUBLICATION_HOST_IN_PLACE: '1' });
    for (const [i, day] of ['Wednesdays', 'Thursdays'].entries()) {
      const seen = await host.write([...page('core/standing', `The fictional crew meets on ${day}.`), ...page(`notes/early-${i}`, `Early ${day}.`)]);
      expect(seen.outcomes.at(-1)).toBe('credited');
    }
    await host.stop();
    const { state } = stored();
    const store = JsStore.open({ path: join(root, 'store') });
    try {
      const id = store.listStates().map(s => s.id).find(s => s.endsWith('/bundle-memory:okfy-state'))!;
      const at = state.reviewedThroughSequence;
      store.setStateJson(id, { ...state, v1Gaps: [{ fromSequence: 1, throughSequence: Math.min(2, at), reason: 'write-unconfirmed',
        cause: 'uncertain-write', at: '2026-12-01T00:00:00.000Z', attempts: 1 }] });
    } finally { store.close(); }
    const left = stored();
    expect(left.state).toMatchObject({ activeGeneration: { tag: 'gen.1' }, pendingGeneration: { tag: 'gen.2' }, v1Gaps: [{ reason: 'write-unconfirmed' }] });
    expect(left.state.pendingGeneration!.coreSha256).not.toBe(left.state.activeGeneration.coreSha256);
    expect([left.publications, git('for-each-ref', 'refs/okfy'), 'confirmedMain' in left.state]).toEqual([0, '', false]);
    return left.state;
  }

  /** The state is the earlier one with the note and the DNA in use, which that Host had from the files, and nothing else; no publication was recorded; the bundle is as it was. */
  function onlyNoted(before: PersistedBundleStrategyState, files: string[], at: object) {
    const { state: { activeDna, ...state }, publications } = stored();
    expect({ state, publications }).toEqual({ state: { ...before, confirmedMain: at } as never, publications: 0 });
    expect([activeDna?.sha256, activeDna?.files.map(file => file.path)]).toEqual([before.dnaSha256, ['dna/10-discipline.md', 'dna/20-disclosure.md']]);
    expect(bundleNow()).toEqual(files);
  }
  function nothingNoted(before: PersistedBundleStrategyState, files: string[]) {
    expect(stored()).toEqual({ state: before, publications: 0 });
    expect(bundleNow()).toEqual(files);
  }

  /** The first independent Review plan of this session: one commit, one attempt, one credit. */
  async function publishesOnce(reviewedBefore: number) {
    const from = head();
    const host = await startHost();
    await host.looked();
    const seen = await host.write([...page('notes/first', 'First by Git.'), ...page('notes/second', 'In the same plan.')]);
    expect(seen).toMatchObject({ outcomes: ['credited'], stop: null, planHeld: false, outstanding: 0, fault: null });
    expect(seen.reviewed).toBeGreaterThan(reviewedBefore);
    expect(git('rev-list', '--count', `${from}..HEAD`)).toBe('1');
    expect(git('rev-parse', 'HEAD^')).toBe(from);
    expect(seen.attempts).toHaveLength(1);
    expect(seen.attempts[0]!.intent).toMatchObject({ phase: 'settled', outcome: 'published', old: from, new: head() });
    expect(git('log', '-1', '--format=%(trailers:key=Okfy-Operation,valueonly)').trim()).toBe(seen.attempts[0]!.operationId);
    expect(lines(git('diff-tree', '-r', '--no-commit-id', '--name-only', 'HEAD')).sort()).toEqual(['log.md', LEDGER, 'notes/first.md', 'notes/second.md']);
    expect(git('status', '--porcelain')).toBe('');
    await host.stop();
    return from;
  }

  beforeEach(() => {
    for (const dir of ['home', 'tmp']) mkdirSync(join(root, dir));
    env = { ...PROGRAMS, HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), LANG: 'C.UTF-8',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', BUN_OPTIONS: '--no-install --no-env-file' };
    const made = provisionBundleMemory({ targetDir: join(root, 'agent'), okfyPython: PYTHON, hostEnv: env });
    bundle = made.bundleDir;
    recipe = made.recipePath;
    launcher = join(root, 'okfy-mcp');
    program(launcher, PYTHON, '-B', '-m', 'okfy_mcp');
  });
  afterEach(async () => {
    for (const child of children.splice(0)) { child.kill(9); await child.exited; }
  });

  test('active and pending core, credit and gaps stay; a second start changes nothing; the first plan is one commit', async () => {
    const before = await earlierHost();
    const [files, at] = [bundleNow(), here()];
    // The branch HEAD names, whatever its name.
    expect(await onlyStart()).toMatchObject({ stop: null, notices: [], attempts: [] });
    onlyNoted(before, files, at);
    expect(await onlyStart()).toMatchObject({ stop: null, notices: [], attempts: [] });
    onlyNoted(before, files, at);
    await publishesOnce(before.reviewedThroughSequence);
    // The note is the first version, not the latest, and the old gap is still one.
    expect(stored().state).toMatchObject({ confirmedMain: at, v1Gaps: before.v1Gaps });
    expect(await onlyStart()).toMatchObject({ stop: null, notices: [], outstanding: 0 });
  }, 120_000);

  for (const point of ['before-check', 'before-save', 'before-sync', 'after-sync'] as const) {
    test(`the first start is lost ${point}: the next one completes it, and the first plan is one commit`, async () => {
      const before = await earlierHost();
      const [files, at] = [bundleNow(), here()];
      writeFileSync(lostAt(), point);
      const host = await startHost().catch(error => { if (error instanceof HostLost) return null; throw error; });
      if (host) await expect(host.looked()).rejects.toBeInstanceOf(HostLost);
      expect(readFileSync(`${lostAt()}.hit`, 'utf8')).toBe(point);
      // Whole or absent, never a part of it.
      const { confirmedMain, activeDna: _dna, ...rest } = stored().state;
      expect([rest, bundleNow()]).toEqual([before as never, files]);
      expect([undefined, at]).toContainEqual(confirmedMain as never);
      if (point === 'before-check' || point === 'before-save') expect(confirmedMain).toBeUndefined();
      if (point === 'after-sync') expect(confirmedMain).toEqual(at);
      expect(await onlyStart()).toMatchObject({ stop: null, notices: [], attempts: [] });
      onlyNoted(before, files, at);
      await publishesOnce(before.reviewedThroughSequence);
    }, 120_000);
  }

  test('a new agent with an empty, initialized bundle starts, and its first plan is one commit', async () => {
    const [files, at] = [bundleNow(), here()];
    expect(lines(git('ls-files', 'core', 'notes')).filter(f => !f.endsWith('index.md'))).toEqual([]);
    expect(await onlyStart()).toMatchObject({ stop: null, notices: [], attempts: [], reviewed: 0 });
    expect(stored()).toMatchObject({ publications: 0, state: { confirmedMain: at, activeGeneration: { tag: 'gen.0' }, pendingGeneration: null, anchor: 0, reviewedThroughSequence: 0 } });
    expect(bundleNow()).toEqual(files);
    await publishesOnce(0);
  }, 60_000);

  test('without gitPublication nothing is validated or noted, and OKFy commits in place as before', async () => {
    const before = await earlierHost();
    const files = bundleNow();
    // Something the check would refuse.
    writeFileSync(join(bundle, '.git/MERGE_HEAD'), `${head()}\n`);
    expect(await onlyStart({ PUBLICATION_HOST_IN_PLACE: '1' })).toMatchObject({ stop: null, notices: [] });
    rmSync(join(bundle, '.git/MERGE_HEAD'));
    nothingNoted(before, files);
    const host = await startHost({ PUBLICATION_HOST_IN_PLACE: '1' });
    const from = head();
    expect(await host.write([...page('notes/a', 'A.'), ...page('notes/b', 'B.')])).toMatchObject({ outcomes: ['credited'], stop: null });
    await host.stop();
    expect(git('rev-list', '--count', `${from}..HEAD`)).toBe('2');
    expect([stored().publications, stored().state.confirmedMain, git('for-each-ref', 'refs/okfy')]).toEqual([0, undefined, '']);
  }, 60_000);

  /** Held: Review writes nothing, an ordinary turn is answered, and neither the state's record nor the bundle says otherwise. */
  async function staysHeld(why: string) {
    const files = bundleNow();
    const host = await startHost();
    const seen = await host.looked();
    expect(seen).toMatchObject({ stop: { publication: 'main-not-validated' }, attempts: [], reviews: 0 });
    expect(heldFor()).toBe(why);
    const after = await host.send('say', { text: 'A fictional question.' });
    expect(after.ordinary).toBe(1);
    expect(await host.send('tick')).toMatchObject({ reviews: 0, attempts: [], stop: { publication: 'main-not-validated' } });
    await host.stop();
    expect(bundleNow()).toEqual(files);
    expect(stored().publications).toBe(0);
  }

  test('ambiguous or foreign history is refused and said, nothing is noted or reset; once it is gone the next start confirms', async () => {
    const before = await earlierHost();
    const at = here();
    const kept = () => { const { state } = stored(); expect(state).toMatchObject({ reviewedThroughSequence: before.reviewedThroughSequence,
      generations: before.generations, activeGeneration: before.activeGeneration, pendingGeneration: before.pendingGeneration }); expect(state.confirmedMain).toBeUndefined(); };

    writeFileSync(join(bundle, '.git/MERGE_HEAD'), `${at.commit}\n`);
    await staysHeld('refused:repository-busy');
    kept();
    rmSync(join(bundle, '.git/MERGE_HEAD'));

    // Another session published here: its epoch, and no attempt of this one.
    const blob = execFileSync('git', ['-C', bundle, 'hash-object', '-w', '--stdin'], { env, encoding: 'utf8',
      input: JSON.stringify({ attempt: crypto.randomUUID(), epoch: '0'.repeat(40), outcome: 'published', commit: at.commit }) }).trim();
    git('update-ref', 'refs/okfy/epoch', blob);
    await staysHeld('refused:published-by-another');
    kept();
    git('update-ref', '-d', 'refs/okfy/epoch');

    // The same files, as a history that never had the commits of the stored generations.
    const other = git('commit-tree', at.tree, '-m', 'Rewritten');
    git('update-ref', `refs/heads/${at.branch}`, other);
    await staysHeld('refused:generation-unproven');
    kept();
    git('update-ref', `refs/heads/${at.branch}`, at.commit);

    expect(await onlyStart()).toMatchObject({ stop: null, attempts: [] });
    expect(stored().state.confirmedMain).toEqual(at);
  }, 120_000);

  test('lock files of a killed git do not keep the version from being noted; writes wait for them, and go on once they are gone', async () => {
    const before = await earlierHost();
    const at = here();
    // As old as they need to be only for OKFy, whose own tests move them aside; here they stay until their owner is done.
    const locks = ['index.lock', 'HEAD.lock', `refs/heads/${at.branch}.lock`].map(name => join(bundle, '.git', name));
    for (const lock of locks) writeFileSync(lock, '');
    expect(await onlyStart()).toMatchObject({ attempts: [] });
    expect(stored().state.confirmedMain).toEqual(at);
    expect(locks.every(existsSync)).toBe(true);
    for (const lock of locks) rmSync(lock);
    await publishesOnce(before.reviewedThroughSequence);
  }, 120_000);

  test('once noted: a commit on top leaves the note as it is', async () => {
    await earlierHost();
    const at = here();
    await onlyStart();
    writeFileSync(join(bundle, 'notes/tea.md'), doc('tea', 'The owner\'s own edit.'));
    git('commit', '--no-verify', '-qam', 'Owner edit');
    expect(await onlyStart()).toMatchObject({ stop: null, attempts: [] });
    expect(stored().state.confirmedMain).toEqual(at);
    const from = await publishesOnce(stored().state.reviewedThroughSequence);
    expect(git('rev-parse', `${from}^`)).toBe(at.commit);
    expect(stored().state.confirmedMain).toEqual(at);
  }, 120_000);
});

// Over a scripted OKFy child: what the moment of the check itself can meet.
describe('the moment of the check', () => {
  type Inner = { observeLedger(): Promise<unknown>; state: PersistedBundleStrategyState; publicationRetry: { at: number } };
  const without = (state: PersistedBundleStrategyState) => ({ ...state, confirmedMain: undefined });
  /** A session whose version is not noted yet, with the Host running. */
  async function unnoted() {
    const w = provision(root);
    const h = await startPlanHost(w);
    expect(h.strategy.getState().confirmedMain).toEqual({ branch: 'main', commit: w.head(), tree: w.git('rev-parse', 'HEAD^{tree}') });
    const inner = h.strategy as unknown as Inner;
    inner.state = without(inner.state);
    return { w, h, inner };
  }
  const review = [create('notes/new', 'New.')];

  test('the owner takes another branch, or rewrites main with another core, before anything was published: the version as it is now is noted, its core is the next one, and writes go on', async () => {
    const w = provision(root);
    const h = await startPlanHost(w);
    const noted = () => h.strategy.getState().confirmedMain;
    const first = noted();
    w.git('checkout', '-qb', 'elsewhere');
    await h.look();
    expect(noted()).toEqual({ ...first!, branch: 'elsewhere' });
    w.git('checkout', '-q', 'main');
    await h.look();
    expect(noted()).toEqual(first);
    writeFileSync(join(w.bundle, 'core/another.md'), planPage('The fictional crew meets on Fridays.'));
    w.git('add', '-A');
    w.git('commit', '-q', '--amend', '-m', 'Rewritten');
    await h.look();
    expect([noted()!.commit, h.strategy.getState().pendingGeneration!.gitCommit, h.held()]).toEqual([w.head(), w.head(), false]);
    expect(noted()!.commit).not.toBe(first!.commit);
    expect(await h.review(review)).toMatchObject({ ok: true });
    expect(w.git('rev-parse', 'main^')).toBe(noted()!.commit);
    await h.stop();
  }, 30_000);

  test('another writer commits between OKFy\'s answer and the check: not confirmed, no plan is sent, and the next look confirms what is there', async () => {
    const { w, h, inner } = await unnoted();
    const observe = inner.observeLedger.bind(h.strategy);
    let calls = 0;
    inner.observeLedger = async () => {
      const answer = await observe();
      if (++calls === 2) {
        writeFileSync(join(w.bundle, LEDGER), '{"event":"another"}\n');
        writeFileSync(join(w.bundle, 'notes/plain.md'), planPage('Somebody else.'));
        w.git('commit', '-qam', 'Another writer');
      }
      return answer;
    };
    await h.strategy.releasePublications();
    expect(calls).toBe(2);
    expect([h.coordinator.getUnreconciledWrite(), h.strategy.getState().confirmedMain]).toMatchObject([{ publication: 'main-not-validated' }, undefined]);
    expect(await h.review(review)).toMatchObject({ ok: false });
    expect([h.attempts(), w.commits()]).toEqual([[], 2]);
    writeFileSync(join(w.bundle, LEDGER), '');
    w.git('commit', '-qam', 'Taken back');
    await h.look();
    expect([h.held(), h.strategy.getState().confirmedMain?.commit]).toEqual([false, w.head()]);
    await h.stop();
  }, 30_000);

  test('somebody commits a core during the first look: that look takes it and confirms the version, and Review goes on', async () => {
    const { w, h, inner } = await unnoted();
    const observe = inner.observeLedger.bind(h.strategy);
    let committed = false;
    inner.observeLedger = async () => {
      if (!committed) {
        committed = true;
        writeFileSync(join(w.bundle, 'core/by-hand.md'), planPage('The fictional owner added this line.'));
        w.git('add', 'core/by-hand.md');
        w.git('commit', '-qm', 'Owner edit of core');
      }
      return observe();
    };
    await h.strategy.releasePublications();
    expect([h.coordinator.getUnreconciledWrite(), h.strategy.getState().confirmedMain?.commit, h.strategy.getState().pendingGeneration?.gitCommit])
      .toEqual([null, w.head(), w.head()]);
    expect(await h.review(review)).toMatchObject({ ok: true });
    await h.stop();
  }, 30_000);

  test('the note cannot be stored: Review writes stay stopped, and nothing of the state is lost', async () => {
    const { h, inner } = await unnoted();
    const before = structuredClone(inner.state);
    const store = (h.strategy as unknown as { store: JsStore }).store;
    (h.strategy as unknown as { store: unknown }).store = new Proxy(store, { get: (target, key) => {
      if (key === 'sync') return () => { throw new Error('fixture: disk'); };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    await h.strategy.releasePublications();
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ publication: 'save-failed' });
    expect(inner.state).toEqual(before);
    (h.strategy as unknown as { store: unknown }).store = store;
    await h.look();
    expect([h.held(), h.strategy.getState().confirmedMain?.branch]).toEqual([false, 'main']);
    await h.stop();
  }, 30_000);

  test('no plan is sent while the version is not confirmed, whoever starts it', async () => {
    const { w, h } = await unnoted();
    expect(await h.review(review)).toMatchObject({ ok: false, reason: expect.stringContaining('(main-not-validated); nothing was sent') });
    expect([h.attempts(), w.commits(), w.calls().filter(c => c.call === 'okfy_plan_begin')]).toEqual([[], 1, []]);
    await h.look();
    expect(await h.review(review)).toMatchObject({ ok: true });
    expect(w.commits()).toBe(2);
    await h.stop();
  }, 30_000);

  test('a stored note that is malformed is left out, and the version the bundle holds is validated and noted anew', async () => {
    const { w, h, inner } = await unnoted();
    const { stateId } = h.strategy as unknown as { stateId: string };
    h.store.setStateJson(stateId, { ...inner.state, confirmedMain: { branch: 'main', commit: 'abc', tree: 'def' } });
    await h.stop();
    const again = await startPlanHost(w);
    expect(again.notices.join('\n')).toContain('held confirmedMain in a form this Host does not know');
    expect([again.held(), again.strategy.getState().confirmedMain?.commit]).toEqual([false, w.head()]);
    await again.stop();
  }, 30_000);
});
