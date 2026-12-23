// The Review writer over OKFy's Git publication (publication-link.ts, `gitPublication`), interrupted and restarted.
// A fictional bundle in a real Git repository, a real Chronicle store, the Host's own Review client, and a scripted
// stdio child that runs the real okfy core. Runs only with OKFY_CORE_SRC (the `core/src` of OKFy b6ed8e2f) given.
// No provider, network or credentials. A "Host start" is a fresh coordinator and strategy over the reopened store.
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { digest, OkfyWriteRefusedError, openReviewMemory } from '../extensions/bundle-memory/okfy.js';
import { settlePublications } from '../extensions/bundle-memory/publication-link.js';
import { PublicationJournal, type PublicationIntent } from '../extensions/bundle-memory/publication-journal.js';
import { BundleMemoryStrategy } from '../extensions/bundle-memory/strategy.js';
import { resolveBundleMemoryConfig, type PersistedBundleStrategyState, type ReviewWriteJournal } from '../extensions/bundle-memory/types.js';

const CORE = process.env.OKFY_CORE_SRC ?? '';
const HAS_CORE = CORE !== '' && existsSync(join(CORE, 'okfy/publication.py'));
const SERVER = join(import.meta.dir, 'fixtures/okfy-publication-stdio.py');
const SAMPLE = resolve(import.meta.dir, '../extensions/bundle-memory/pilots');
const NS = 'git-publication';
const STATE_ID = `${NS}/bundle-memory:okfy-state`;
const NOTE = 'notes/meetings';
const page = (body: string) => `---\ntype: Memory\ntitle: Meetings\ndescription: Synthetic.\n---\n${body}\n`;

let root: string;
let bundle: string;
let storePath: string;
let env: Record<string, string>;
const open: Array<() => Promise<void>> = [];

const git = (...args: string[]) => execFileSync('git', ['-C', bundle, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const main = () => git('rev-parse', 'refs/heads/main');
const commits = () => Number(git('rev-list', '--count', 'main'));
const interruptAt = (where: string) => writeFileSync(env.FAULT_FILE!, where);
const text = (id: string) => readFileSync(join(bundle, `${id}.md`), 'utf8');

interface HostRun {
  coordinator: BundleMemoryCoordinator; strategy: BundleMemoryStrategy; store: JsStore; notices: string[];
  journal: PublicationJournal; stop: () => Promise<void>;
}

async function start(over: { env?: Record<string, string>; rows?: number } = {}): Promise<HostRun> {
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath: bundle, dnaSha256: readDnaManifest(bundle).sha256, gitPublication: true }));
  const notices: string[] = [];
  coordinator.bindRuntime('Synthetic', (kind, _agent, message) => { notices.push(`${kind}: ${message}`); });
  const strategy = new BundleMemoryStrategy(coordinator, 'synthetic-model');
  const store = existsSync(storePath) ? JsStore.open({ path: storePath }) : JsStore.create({ path: storePath });
  for (let i = 0; i < (over.rows ?? 0); i++) store.appendJson('synthetic-message', { text: `row ${i}` });
  coordinator.reviewOpener = () => openReviewMemory({
    id: 'memory', command: '/usr/bin/python3', args: ['-B', SERVER, 'serve', bundle], env: { ...env, ...over.env }, requestTimeoutMs: 30_000,
  }, () => coordinator.publications);
  await strategy.initialize({ store, namespace: NS, messageStore: messages(store) } as never);
  coordinator.reviewMemory = await coordinator.reviewOpener();
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    coordinator.setStopped(true);
    await strategy.releasePublications();
    strategy.detach();
    await coordinator.closeReviewWriter();
    store.close();
  };
  open.push(stop);
  return { coordinator, strategy, store, notices, journal: coordinator.publications!, stop };
}

const stored = (h: HostRun) => h.store.getStateJson(STATE_ID) as PersistedBundleStrategyState;

/** The stored rows as the strategy sees them. */
const messages = (store: JsStore) => ({ getAll: () => store.getRecordIdsByType('synthetic-message').map((id, i) => ({
  id, sequence: i + 1, participant: 'Owner', content: [], timestamp: new Date(0) })) });

/** One Review write as the runner makes it: its plan's journal saved first, then the client's write, then the hold on failure. */
async function reviewWrite(h: HostRun, id: string, content: string, base = 'absent', later: string[] = []) {
  const state = stored(h);
  const core = h.coordinator.confirmedDiskCore();
  const op = (conceptId: string, status: 'in-flight' | 'planned') => ({ conceptId, mode: base === 'absent' ? 'create' as const : 'update' as const,
    operationId: randomUUID(), baseSha256: base, requestSha256: digest(content), status });
  const journal: ReviewWriteJournal = {
    version: 2, planId: randomUUID(), createdAt: Date.now(), activeGeneration: state.activeGeneration.tag,
    reviewedThroughSequence: state.reviewedThroughSequence, proposedThroughSequence: h.store.currentSequence(),
    coreBefore: core.files.map(f => ({ relativePath: f.relativePath, sha256: digest(f.content) })), coreBeforeSha256: core.sha256,
    writer: h.coordinator.reviewWriterIdentity()!, state: 'writing',
    ops: [op(id, 'in-flight'), ...later.map(conceptId => op(conceptId, 'planned'))],
  };
  const save = (value: ReviewWriteJournal | null) =>
    (h.strategy as unknown as { saveReviewWriteJournal(j: ReviewWriteJournal | null): void }).saveReviewWriteJournal(value);
  save(journal);
  const operationId = journal.ops[0]!.operationId;
  try {
    const receipt = await h.coordinator.reviewMemory!.write(id, content, base, [], operationId);
    save(null);
    return { operationId, receipt, error: null };
  } catch (error) {
    if (error instanceof OkfyWriteRefusedError) save(null);
    else {
      journal.ops[0]!.status = 'uncertain';
      save({ ...journal, state: 'blocked', blockedReason: 'uncertain-effect' });
      h.coordinator.recordUnreconciledWrite({ conceptId: id, operationId, reviewedThroughSequence: state.reviewedThroughSequence,
        durable: true, cause: 'uncertain-effect' });
    }
    return { operationId, receipt: null, error: error as Error };
  }
}
const attemptOf = (h: HostRun, operationId: string) => h.journal.of(operationId)[0]!;

beforeEach(() => {
  if (!HAS_CORE) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-git-publication-')));
  bundle = join(root, 'pack', 'bundle');
  storePath = join(root, 'store');
  for (const dir of ['home', 'tmp', 'pack']) mkdirSync(join(root, dir));
  env = {
    PATH: '/usr/bin:/bin', HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), LANG: 'C.UTF-8', PYTHONPATH: CORE, PYTHONDONTWRITEBYTECODE: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', FAULT_FILE: join(root, 'fault'),
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  execFileSync('/usr/bin/python3', ['-B', SERVER, 'provision', bundle, SAMPLE], { env, stdio: ['ignore', 'ignore', 'inherit'] });
});
afterEach(async () => {
  while (open.length) await open.pop()!();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!HAS_CORE)('gitPublication: a write', () => {
  test('is announced and recorded twice, settled, and answered with its receipt; core, an update, a delete and a move go the same way', async () => {
    const h = await start();
    const first = await reviewWrite(h, NOTE, page('Thursdays.'));
    expect(first.error).toBeNull();
    expect(attemptOf(h, first.operationId).intent).toMatchObject({ outcome: 'published', phase: 'settled', new: main(), ref: 'refs/heads/main' });
    expect(first.receipt).toEqual({ commit: main(), sha256: digest(text(NOTE)) });
    expect(git('status', '--porcelain')).toBe('');
    const memory = h.coordinator.reviewMemory!;
    await memory.write(NOTE, page('Fridays.'), digest(text(NOTE)), [], randomUUID());
    await memory.move!('notes/tea', { 'notes/tea': digest(text('notes/tea')), 'notes/drinks': 'absent' }, randomUUID(), 'notes/drinks');
    await memory.remove!('notes/draft', { 'notes/draft': digest(text('notes/draft')) }, randomUUID());
    expect(h.journal.held()).toEqual([]);
    expect(git('status', '--porcelain')).toBe('');
    expect(git('ls-tree', '-r', '--name-only', 'main', 'notes/').split('\n')).toEqual(['notes/drinks.md', `${NOTE}.md`]);
    // Nothing of the page is in what the store keeps for it.
    expect(JSON.stringify(h.journal.of(first.operationId))).not.toContain('Thursdays');
  }, 60_000);

  test('an adapter without the contract gets no write at all, and Review stops visibly', async () => {
    const h = await start({ env: { NO_PUBLICATION: '1' } });
    const before = main();
    const result = await reviewWrite(h, NOTE, page('Thursdays.'));
    expect(result.error).toBeInstanceOf(OkfyWriteRefusedError);
    expect(main()).toBe(before);
    expect(existsSync(join(bundle, `${NOTE}.md`))).toBe(false);
    await h.strategy.releasePublications();
    expect(h.notices.join('\n')).toContain('bundle-publication-held: Memory Review writes stay stopped (adapter-unsupported)');
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
  }, 60_000);

  test('a refusal by OKFy is final and leaves no hold; a page somebody edits is not touched', async () => {
    const h = await start();
    const moved = await reviewWrite(h, 'notes/tea', page('Coffee.'), digest('another base'));
    expect(moved.error).toBeInstanceOf(OkfyWriteRefusedError);
    expect(attemptOf(h, moved.operationId)).toMatchObject({ withdrawn: true, intent: null });
    appendFileSync(join(bundle, 'notes/draft.md'), 'A draft nobody committed.\n');
    git('add', 'notes/draft.md');
    const draft = text('notes/draft');
    // The staged draft of another page stays staged through a publication.
    expect((await reviewWrite(h, NOTE, page('Thursdays.'))).error).toBeNull();
    expect(text('notes/draft')).toBe(draft);
    expect(git('diff', '--cached', '--name-only')).toBe('notes/draft.md');
  }, 60_000);

  test('a write that OKFy made without announcing it is never taken as confirmed', async () => {
    const h = await start();
    interruptAt('ignore-attempt');
    const result = await reviewWrite(h, NOTE, page('Thursdays.'));
    expect(result.error).not.toBeInstanceOf(OkfyWriteRefusedError);
    expect(result.error?.message).toContain('did not announce');
  }, 60_000);
});

describe.skipIf(!HAS_CORE)('gitPublication: interrupted', () => {
  test('before the intent: the write is refused as proven without effect, no hold', async () => {
    const h = await start();
    const before = main();
    interruptAt('before-intent');
    const result = await reviewWrite(h, NOTE, page('Thursdays.'));
    expect(result.error).toBeInstanceOf(OkfyWriteRefusedError);
    expect(attemptOf(h, result.operationId)).toMatchObject({ withdrawn: true, intent: null });
    expect(main()).toBe(before);
  }, 60_000);

  // Where the child dies, and what the evidence then says.
  const cases = [
    { at: 'after-intent', lands: false }, { at: 'after-refs', lands: true },
    { at: 'before-outcome', lands: true }, { at: 'lose-answer', lands: true }, { at: 'outcome-unrecorded', lands: true },
  ];
  for (const { at, lands } of cases) {
    for (const restart of [false, true]) {
      test(`${at}, ${restart ? 'cold' : 'same Host'}: settled without an operator or the request; ${lands ? 'landed once' : 'fenced'}, no credit`, async () => {
        let h = await start({ rows: 5 });
        const before = commits();
        interruptAt(at);
        const result = await reviewWrite(h, NOTE, page('Thursdays.'));
        expect(result.error).not.toBeNull();
        expect(result.error).not.toBeInstanceOf(OkfyWriteRefusedError);
        expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
        if (restart) {
          await h.stop();
          h = await start();
          expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
          expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
        }
        await h.strategy.releasePublications();
        expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
        expect(stored(h).reviewWriteJournal ?? null).toBeNull();
        expect(attemptOf(h, result.operationId).intent).toMatchObject(lands
          ? { phase: 'settled', outcome: 'published' } : { phase: 'fenced', outcome: 'not-published' });
        expect(commits()).toBe(before + (lands ? 1 : 0));
        expect(existsSync(join(bundle, `${NOTE}.md`))).toBe(lands);
        expect(git('status', '--porcelain')).toBe('');
        expect(stored(h)).toMatchObject({ reviewedThroughSequence: 0 });
        expect(stored(h).v1Gaps ?? []).toEqual([]);
        // A client is open again, and the next plan goes through.
        expect((await reviewWrite(h, 'notes/room', page('North room.'))).error).toBeNull();
      }, 60_000);
    }
  }

  test('a plan whose later writes were never sent, and a landed core write: staged, not credited', async () => {
    const h = await start();
    interruptAt('after-refs');
    await reviewWrite(h, 'core/identity', page('A new fictional identity.'), digest(text('core/identity')), [NOTE]);
    // Both operations of this plan share the base here, so the note's is not a create the reader accepts: rebuild it.
    const state = stored(h);
    state.reviewWriteJournal!.ops[1] = { ...state.reviewWriteJournal!.ops[1]!, mode: 'create', baseSha256: 'absent' };
    (h.strategy as unknown as { saveReviewWriteJournal(j: unknown): void }).saveReviewWriteJournal(state.reviewWriteJournal);
    await h.stop();
    const again = await start();
    await again.strategy.releasePublications();
    expect(again.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(stored(again).pendingGeneration).toMatchObject({ gen: 1, gitCommit: main(), reviewedThroughSequence: 0 });
    expect(stored(again).activeGeneration.gen).toBe(0);
    expect(existsSync(join(bundle, `${NOTE}.md`))).toBe(false);
  }, 60_000);

  test('a hold that is not a publication stays for the operator', async () => {
    const h = await start();
    interruptAt('after-intent');
    const { operationId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    const journal = stored(h).reviewWriteJournal!;
    journal.ops[0]!.operationId = randomUUID();
    (h.strategy as unknown as { saveReviewWriteJournal(j: unknown): void }).saveReviewWriteJournal(journal);
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(stored(h).reviewWriteJournal).toEqual(journal);
    expect(h.journal.of(operationId)).toHaveLength(1);
  }, 60_000);

  test('a store cut back past the plan still knows the attempt, stops Review at once, and settles it', async () => {
    const h = await start();
    interruptAt('after-refs');
    const { operationId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    (h.strategy as unknown as { saveReviewWriteJournal(j: null): void }).saveReviewWriteJournal(null);
    await h.stop();
    const again = await start();
    expect(again.coordinator.getUnreconciledWrite()).toMatchObject({ operationId, durable: true });
    await again.strategy.releasePublications();
    expect(again.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(attemptOf(again, operationId).intent?.phase).toBe('settled');
    expect(existsSync(join(bundle, `${NOTE}.md`))).toBe(true);
  }, 60_000);

  test('while another writer holds the lock nothing is decided; the tick settles it later', async () => {
    let h = await start();
    interruptAt('after-intent');
    const { operationId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    await h.stop();
    const lock = join(bundle, execFileSync('git', ['-C', bundle, 'ls-files', '-o'], { encoding: 'utf8', env })
      .split('\n').find(name => name.endsWith('review.lock'))!);
    const holder = Bun.spawn(['/usr/bin/python3', '-Ic',
      'import fcntl, sys; f = open(sys.argv[1], "a"); fcntl.flock(f, fcntl.LOCK_EX); print("held", flush=True); sys.stdin.read()', lock],
    { env, stdin: 'pipe', stdout: 'pipe' });
    try {
      await holder.stdout.getReader().read();
      h = await start();
      await h.strategy.releasePublications();
      expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
      expect(attemptOf(h, operationId).intent?.outcome).toBe('unknown');
      expect(h.notices.join('\n')).toContain('(publication-unsettled)');
      expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    } finally {
      holder.kill('SIGKILL');
      await holder.exited;
    }
    (h.strategy as unknown as { publicationRetry: { at: number } }).publicationRetry.at = 1;
    await h.strategy.tick({ messageStore: messages(h.store) } as never).catch(() => {});
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
  }, 60_000);
});

describe.skipIf(!HAS_CORE)('gitPublication: evidence that does not settle it', () => {
  test('contradictory evidence closes the attempt as unclear: a gap, no credit, no replay, the intent kept; a new plan may follow', async () => {
    let h = await start({ rows: 5 });
    interruptAt('after-intent');
    const { operationId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    const intent = attemptOf(h, operationId).intent!;
    const proposed = stored(h).reviewWriteJournal!.proposedThroughSequence;
    await h.stop();
    // The branch gets the commit, the epoch does not: what a torn ref transaction would leave.
    git('update-ref', 'refs/heads/main', intent.new);
    git('reset', '-q', '--hard', 'main');
    const at = main();
    h = await start();
    // The receipt is on main, so this is "landed" by the commit's own proof, whatever became of the attempt.
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(attemptOf(h, operationId)).toMatchObject({ intent: { outcome: 'unknown' }, unclear: 'commit-without-epoch' });
    expect(stored(h)).toMatchObject({ reviewedThroughSequence: 0 });
    expect(main()).toBe(at);
    expect(proposed).toBeGreaterThan(0);
    expect(() => h.journal.open(randomUUID(), operationId)).toThrow('closed as unclear');
    expect((await reviewWrite(h, 'notes/room', page('North room.'))).error).toBeNull();
  }, 60_000);

  test('a main without the attempt\'s base: unclear with the stretch as a gap, and it stays so after a restart', async () => {
    let h = await start({ rows: 5 });
    expect((await reviewWrite(h, 'notes/room', page('North room.'))).error).toBeNull();
    interruptAt('after-intent');
    const { operationId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    const proposed = stored(h).reviewWriteJournal!.proposedThroughSequence;
    const { intent } = attemptOf(h, operationId);
    await h.stop();
    // The owner rewrote the last commit, and Git dropped the unpublished one.
    git('commit', '--no-verify', '-q', '--amend', '-m', 'Rewritten by the owner');
    git('reflog', 'expire', '--expire=now', '--all');
    rmSync(join(bundle, '.git/objects', intent!.new.slice(0, 2), intent!.new.slice(2)), { force: true });
    const at = main();
    h = await start();
    await h.strategy.releasePublications();
    const closed = attemptOf(h, operationId);
    if (!closed.unclear) {
      // Whatever OKFy says of it, nothing is credited and nothing written.
      throw new Error(`not closed: ${h.notices.join(' | ')}`);
    }
    expect(closed).toEqual({ attempt: closed.attempt, operationId, intent, withdrawn: false, unclear: 'base-left-history' });
    expect(stored(h).v1Gaps).toMatchObject([{ fromSequence: 1, throughSequence: proposed, reason: 'write-unconfirmed', cause: 'publication-unclear' }]);
    expect(stored(h).reviewedThroughSequence).toBe(0);
    expect(main()).toBe(at);
    await h.stop();
    h = await start();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(attemptOf(h, operationId).unclear).toBe('base-left-history');
  }, 60_000);

  test('the same with an uncommitted core edit: main is not validated, so nothing is closed, released or overwritten', async () => {
    let h = await start({ rows: 5 });
    expect((await reviewWrite(h, 'notes/room', page('North room.'))).error).toBeNull();
    interruptAt('after-intent');
    const { operationId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    const { intent } = attemptOf(h, operationId);
    await h.stop();
    git('commit', '--no-verify', '-q', '--amend', '-m', 'Rewritten by the owner');
    git('reflog', 'expire', '--expire=now', '--all');
    rmSync(join(bundle, '.git/objects', intent!.new.slice(0, 2), intent!.new.slice(2)), { force: true });
    writeFileSync(join(bundle, 'core/.owner-draft.md'), 'An owner draft.\n');
    h = await start();
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(attemptOf(h, operationId).unclear).toBeUndefined();
    expect(h.notices.join('\n')).toContain('(main-not-validated)');
    expect(readFileSync(join(bundle, 'core/.owner-draft.md'), 'utf8')).toBe('An owner draft.\n');
    // The owner settles the draft; the next look closes it.
    rmSync(join(bundle, 'core/.owner-draft.md'));
    await h.strategy.releasePublications();
    expect(attemptOf(h, operationId).unclear).toBe('base-left-history');
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
  }, 60_000);

  test('damaged Git: writes stay stopped with a reason, ordinary turns go on, nothing is guessed', async () => {
    let h = await start();
    interruptAt('after-refs');
    const { operationId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    const { intent } = attemptOf(h, operationId);
    await h.stop();
    const object = join(bundle, '.git/objects', intent!.new.slice(0, 2), intent!.new.slice(2));
    rmSync(object, { force: true });
    writeFileSync(object, 'damaged');
    h = await start();
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    expect(attemptOf(h, operationId)).toEqual({ attempt: intent!.attempt, operationId, intent, withdrawn: false });
    expect(h.notices.filter(n => n.startsWith('bundle-publication-held'))).toHaveLength(1);
    await h.strategy.releasePublications();
    expect(h.notices.filter(n => n.startsWith('bundle-publication-held'))).toHaveLength(1);
    expect(stored(h).reviewWriteJournal).toBeDefined();
  }, 60_000);
});

describe('gitPublication: only known contradictions close an attempt', () => {
  test('unknown text, a held lock, another operation, damage and a lost answer leave it outstanding', async () => {
    const at = mkdtempSync(join(tmpdir(), 'bm-git-publication-journal-'));
    const store = JsStore.create({ path: join(at, 'store') });
    try {
      const journal = new PublicationJournal(store, NS);
      const [attempt, operation] = [randomUUID(), randomUUID()];
      const hex = (c: string, n: number) => c.repeat(n);
      const intent = {
        version: 1, attempt, operation_id: operation, request: hex('a', 64), ref: 'refs/heads/main', old: hex('1', 40), new: hex('2', 40),
        epoch: { old: hex('0', 40), new: hex('3', 40) }, memory: { length: 0, sha256: hex('b', 64) }, log: { length: 0, sha256: hex('b', 64) },
        plan: hex('c', 64), phase: 'intent', outcome: 'unknown' } as PublicationIntent;
      journal.open(attempt, operation);
      journal.record(attempt, intent);
      const held = (message: string, over = {}) => ({ error: 'E_MEMORY_UNCERTAIN', operation_id: operation, outcome: 'unknown', message, ...over });
      const known = 'contradictory evidence: the epoch names this attempt with another commit';
      const answers: Array<() => unknown> = [
        () => held('a writer, or a git child that outlived one, still holds the review lock'), () => held(`${known} (or so)`),
        () => held(known, { operation_id: randomUUID() }), () => held(known, { error: 'E_MEMORY_OPERATION' }),
        () => held("damaged: git has the intent's commit, or a part of it, but cannot read it"),
        () => held("mixed refs: the epoch says published, the branch's first-parent history lacks the commit"),
        () => null, () => { throw new Error('no answer'); },
        () => ({ outcome: 'published', intent: { ...intent, plan: hex('d', 64), phase: 'settled', outcome: 'published' } }),
      ];
      for (const answer of answers) {
        const found = await settlePublications(journal, { supported: async () => true, recover: async () => answer() });
        expect([found.size, journal.outstanding().length]).toEqual([0, 1]);
      }
      expect(await settlePublications(journal, { supported: async () => true, recover: async () => held(known) }))
        .toEqual(new Map([[attempt, 'epoch-names-other-commit']]));
      // Another request under the same operation is never recorded.
      const second = randomUUID();
      journal.open(second, operation);
      expect(() => journal.record(second, { ...intent, attempt: second, request: hex('e', 64) })).toThrow('another request');
      journal.withdraw(second);
      journal.unclear(attempt, 'epoch-names-other-commit');
      expect(() => journal.record(attempt, { ...intent, phase: 'settled', outcome: 'published' })).toThrow('closed as unclear');
      const reopened = new PublicationJournal(store, NS);
      expect(reopened.fault).toBeNull();
      expect(reopened.held()).toEqual([]);
      expect(reopened.get(attempt)).toEqual({ attempt, operationId: operation, intent, withdrawn: false, unclear: 'epoch-names-other-commit' });
    } finally {
      store.close();
      rmSync(at, { recursive: true, force: true });
    }
  });
});
