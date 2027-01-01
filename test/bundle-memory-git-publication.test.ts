// The Review writer over OKFy's Git publication (publication-plan.ts, publication-link.ts, `gitPublication`), interrupted and
// restarted. A fictional bundle in a real Git repository, a real Chronicle store, the Host's own Review client and plan
// runner, and OKFy's real MCP adapter over private stdio (fixtures/okfy-publication-stdio.py only interrupts it).
// Runs only with OKFY_PUBLICATION_PYTHON: an executable that runs Python with the core/src and adapters/mcp/src of OKFy
// f3c5eafd and the adapter's locked dependencies on its path. No provider, network or credentials.
//
// Known to fail on Host c902f766, and left failing until the Host is corrected: a client killed in the middle of a ledger row
// while a Review is under way, or since the last look (2 cases, "another client killed in the middle of a proposal ..."). The
// Host settles the ledger only ahead of `okfy_plan_publish`; OKFy refuses such a ledger at `okfy_plan_begin` already, so the
// plan is refused instead of published. Nothing is lost or held, but its Review is not credited and not run again by itself.
//
// A "Host start" is a fresh coordinator and strategy over the reopened store.
import { PROGRAMS, PYTHON } from './fixtures/programs.js';
import { extensionRequestHooks } from './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AgentFramework, type Module, type ProcessEvent } from '@animalabs/agent-framework';
import { JsStore } from '@animalabs/chronicle';
import { Membrane, type ProviderAdapter, type ProviderRequest, type ProviderResponse } from '@animalabs/membrane';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { BundleMemoryModule } from '../extensions/bundle-memory/module.js';
import { digest, openReviewMemory, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import {
  ledgerFault, missingProposalsText, readLedgerReconciliation, readPublicationLedger, settlePublications, type PublicationLedger,
} from '../extensions/bundle-memory/publication-link.js';
import { PublicationJournal, type PublicationIntent } from '../extensions/bundle-memory/publication-journal.js';
import { applyConfirmedReviewWrites, type ConfirmedReviewWrite, type RunMemoryReviewOptions } from '../extensions/bundle-memory/review-runner.js';
import { BundleMemoryStrategy } from '../extensions/bundle-memory/strategy.js';
import { resolveBundleMemoryConfig, type PersistedBundleStrategyState, type ReviewWriteJournal } from '../extensions/bundle-memory/types.js';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import {
  hostMembraneRegistry, PRIVATE_COMPLETION_EVIDENCE, registerPrivateAttemptView,
  type DeclaresPrivateCompletionEvidence, type PrivateCompletionEvidence,
} from '../src/private-provider-attempt.js';
import { recipeFormatter } from '../src/recipe-formatter.js';
import { validateRecipe } from '../src/recipe.js';

const PYTHON = process.env.OKFY_PUBLICATION_PYTHON ?? '';
const HAS_OKFY = PYTHON !== '';
if (HAS_OKFY && !existsSync(PYTHON)) throw new Error('OKFY_PUBLICATION_PYTHON names no file');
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
  /** Runs ahead of the Host's look at the ledger, when its plan is staged and not yet published. */
  look: { ahead: (() => Promise<unknown>) | null };
}

async function start(over: { env?: Record<string, string>; rows?: number; timeoutMs?: number; unlooked?: true; launcher?: string } = {}): Promise<HostRun> {
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath: bundle, dnaSha256: readDnaManifest(bundle).sha256, gitPublication: true }));
  const notices: string[] = [];
  coordinator.bindRuntime('Synthetic', (kind, _agent, message) => { notices.push(`${kind}: ${message}`); });
  const strategy = new BundleMemoryStrategy(coordinator, 'synthetic-model');
  const first = !existsSync(storePath);
  const store = first ? JsStore.create({ path: storePath }) : JsStore.open({ path: storePath });
  for (let i = 0; i < (over.rows ?? 0); i++) store.appendJson('synthetic-message', { text: `row ${i}` });
  const look: HostRun['look'] = { ahead: null };
  coordinator.reviewOpener = () => openReviewMemory({
    id: 'memory', command: over.launcher ?? PYTHON, args: over.launcher ? ['serve', bundle] : ['-B', SERVER, 'serve', bundle],
    env: { ...env, ...over.env }, requestTimeoutMs: over.timeoutMs ?? 30_000,
  }, { journal: () => coordinator.publications, scratch: join(root, 'scratch'), ledgerBeforeWrite: async () => {
    const { ahead } = look;
    look.ahead = null;
    await ahead?.();
    return await coordinator.ledgerBeforeWrite?.() ?? null;
  } });
  await strategy.initialize({ store, namespace: NS, messageStore: messages(store) } as never);
  coordinator.reviewMemory = await coordinator.reviewOpener();
  // The first start of a session confirms the bundle ahead of any plan, as the module's start does. A later start looks where its case says so.
  if (first && !over.unlooked) {
    await strategy.releasePublications();
    // That look's own request for a whole ledger is none of the case's.
    rmSync(join(root, 'reconciliations'), { force: true });
  }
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
  return { coordinator, strategy, store, notices, journal: coordinator.publications!, stop, look };
}

const stored = (h: HostRun) => h.store.getStateJson(STATE_ID) as PersistedBundleStrategyState;

/** The stored rows as the strategy sees them. */
const messages = (store: JsStore) => ({ getAll: () => store.getRecordIdsByType('synthetic-message').map((id, i) => ({
  id, sequence: i + 1, participant: 'Owner', content: [], timestamp: new Date(0) })) });

const saveJournal = (h: HostRun, journal: ReviewWriteJournal | null) =>
  (h.strategy as unknown as { saveReviewWriteJournal(j: ReviewWriteJournal | null): void }).saveReviewWriteJournal(journal);

/**
 * One plan as the runner applies it once its writes are resolved. `effect`: `landed`, `refused` (nothing was published, and
 * nothing is held), or `unknown` (held). A plan that landed is taken off the record as its caller does, with no credit for it.
 * `planId` and `operationId` (of its first write) are '' where the plan ended before its record was made.
 */
async function review(h: HostRun, writes: ConfirmedReviewWrite[], options: Partial<RunMemoryReviewOptions> = {}) {
  const dna = h.coordinator.refreshAndVerifyDna();
  if (!dna.ok) throw new Error(dna.reason);
  let [planId, operationId] = ['', ''];
  const outcome = await applyConfirmedReviewWrites({
    coordinator: h.coordinator, dnaText: dna.text, currentGen: h.coordinator.getActiveGeneration(), pending: h.coordinator.getPendingGeneration(),
    sharedNote: undefined, maxSafeSequence: h.store.currentSequence(), sourceDigest: digest('source'), reviewedCount: 1, writes, provenance: [],
    zeroEffectRefusal: {}, options: { messages: [], reviewedThroughSequence: h.strategy.getReviewedThroughSequence(), anchor: 0,
      membrane: null as never, model: 'synthetic-model', estimateTokens: () => 1,
      writeJournal: { save: (journal) => { if (journal) [planId, operationId] = [journal.planId, journal.ops[0]!.operationId]; saveJournal(h, journal); } }, ...options },
  });
  if (outcome.ok) saveJournal(h, null);
  return { planId, operationId, outcome, effect: outcome.ok ? 'landed' as const : outcome.writeOutcome ?? 'refused' as const, reason: outcome.ok ? '' : outcome.reason };
}
const wanted = (id: string, content: string, base = 'absent'): ConfirmedReviewWrite =>
  ({ path: id, mode: base === 'absent' ? 'create' : 'update', content, base });
/** A plan of one page. */
const reviewWrite = (h: HostRun, id: string, content: string, base = 'absent', options?: Partial<RunMemoryReviewOptions>) =>
  review(h, [wanted(id, content, base)], options);
/** Another client of the bundle, killed after half of its proposal's ledger row. */
function killedProposal(name: string): void {
  let signal: unknown;
  try {
    execFileSync(PYTHON, ['-B', SERVER, 'propose-killed', bundle, name], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  } catch (err) {
    signal = (err as { signal?: unknown }).signal;
  }
  expect(signal).toBe('SIGKILL');
}
/** What the runner does after every pass, then a write of a plan that has nothing to do with the one before. */
async function laterWrite(h: HostRun, id = 'notes/room') {
  await h.strategy.releasePublications();
  return reviewWrite(h, id, page('North room.'));
}
/** The next look of the tick, as if its pause were over. */
async function nextLook(h: HostRun) {
  (h.strategy as unknown as { publicationRetry: { at: number } }).publicationRetry.at = 1;
  await h.strategy.tick({ messageStore: messages(h.store) } as never).catch(() => {});
  await h.strategy.releasePublications();
}
const held = (h: HostRun, code: string) => h.notices.filter(n => n.startsWith('bundle-publication-held:') && n.includes(`(${code})`)).length;
const attemptOf = (h: HostRun, planId: string) => h.journal.of(planId)[0]!;
/** What the Host answered this OKFy, in order: `ready`, `stored` or `refused`. */
const answered = () => existsSync(env.HOST_LOG!) ? readFileSync(env.HOST_LOG!, 'utf8').trim().split('\n') : [];

/** Another OKFy client that has the review lock and does nothing wrong, for `ms`. */
async function busy(ms: number) {
  const lock = join(bundle, git('ls-files', '-o').split('\n').find(name => name.endsWith('review.lock'))!);
  const holder = Bun.spawn([PYTHON, '-Ic',
    'import fcntl, sys, time; f = open(sys.argv[1], "a"); fcntl.flock(f, fcntl.LOCK_EX); print("held", flush=True); time.sleep(float(sys.argv[2]))',
    lock, String(ms / 1000)], { env, stdin: 'ignore', stdout: 'pipe' });
  open.push(async () => { holder.kill('SIGKILL'); await holder.exited; });
  await holder.stdout.getReader().read();
  return holder;
}

beforeEach(() => {
  if (!HAS_OKFY) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-git-publication-')));
  bundle = join(root, 'pack', 'bundle');
  storePath = join(root, 'store');
  for (const dir of ['home', 'tmp', 'pack']) mkdirSync(join(root, dir));
  env = {
    ...PROGRAMS, HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', FAULT_FILE: join(root, 'fault'), RECONCILE_LOG: join(root, 'reconciliations'), HOST_LOG: join(root, 'answers'),
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  execFileSync(PYTHON, ['-B', SERVER, 'provision', bundle, SAMPLE], { env, stdio: ['ignore', 'ignore', 'inherit'] });
});
afterEach(async () => {
  while (open.length) await open.pop()!();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!HAS_OKFY)('gitPublication: a write', () => {
  test('is announced and recorded twice, settled, and answered with its receipt; core, an update, a delete and a move go the same way', async () => {
    const h = await start();
    const first = await reviewWrite(h, NOTE, page('Thursdays.'));
    expect(first.effect).toBe('landed');
    expect(answered()).toEqual(['ready', 'stored', 'stored']);
    expect(attemptOf(h, first.planId).intent).toMatchObject({ outcome: 'published', phase: 'settled', new: main(), ref: 'refs/heads/main' });
    expect(first.outcome).toMatchObject({ ok: true, gitCommit: main(), pendingGeneration: { sharedNote: { id: NOTE, sha256: digest(text(NOTE)) } } });
    expect(git('status', '--porcelain')).toBe('');
    const before = commits();
    const second = await review(h, [
      wanted('core/identity', page('A new fictional identity.'), digest(text('core/identity'))), wanted(NOTE, page('Fridays.'), digest(text(NOTE))),
      { path: 'notes/tea', mode: 'move', content: '', base: digest(text('notes/tea')), destination: 'notes/drinks' },
      { path: 'notes/draft', mode: 'delete', content: '', base: digest(text('notes/draft')) },
    ]);
    // All four in one commit, under one attempt.
    expect([second.effect, commits(), h.journal.of(second.planId).length]).toEqual(['landed', before + 1, 1]);
    expect([text('core/identity').includes('A new fictional identity.'), text(NOTE).includes('Fridays.')]).toEqual([true, true]);
    expect(h.journal.held()).toEqual([]);
    expect(git('status', '--porcelain')).toBe('');
    expect(git('ls-tree', '-r', '--name-only', 'main', 'notes/').split('\n')).toEqual(['notes/drinks.md', `${NOTE}.md`]);
    // Nothing of the page is in what the store keeps for it.
    expect(JSON.stringify(h.journal.of(first.planId))).not.toContain('Thursdays');
  }, 60_000);

  test('an adapter without the contract gets no write at all, and Review stops visibly', async () => {
    const h = await start({ env: { NO_PUBLICATION: '1' } });
    const before = main();
    const result = await reviewWrite(h, NOTE, page('Thursdays.'));
    expect(result.effect).toBe('refused');
    expect(main()).toBe(before);
    expect(existsSync(join(bundle, `${NOTE}.md`))).toBe(false);
    await h.strategy.releasePublications();
    expect(h.notices.join('\n')).toContain('bundle-publication-held: Memory Review writes stay stopped (adapter-unsupported)');
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
  }, 60_000);

  test('an OKFy that cannot be started, at the start and later: Review waits and says so, turns go on, and both end by themselves', async () => {
    const launcher = join(root, 'okfy');
    const there = () => writeFileSync(launcher, `#!/bin/sh\nexec '${PYTHON}' -B '${SERVER}' "$@"\n`, { mode: 0o700 });
    const h = await start({ launcher, unlooked: true });
    await h.strategy.releasePublications();
    expect(h.notices.join('\n')).toContain('bundle-publication-held: Memory Review writes stay stopped (adapter-unknown)');
    expect([h.coordinator.hasUnreconciledWrite(), h.coordinator.isOrdinaryTurnsPaused()]).toEqual([true, false]);
    there();
    await nextLook(h);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect((await reviewWrite(h, NOTE, page('Thursdays.'))).effect).toBe('landed');
    // Away after its process ended for being idle, or was killed: nothing is sent, and nothing is held for it.
    rmSync(launcher);
    await h.coordinator.closeReviewWriter();
    await h.coordinator.reopenReviewWriter();
    expect(await reviewWrite(h, 'notes/room', page('North room.'))).toMatchObject({ effect: 'refused', reason: expect.stringContaining('nothing was sent') });
    there();
    expect((await laterWrite(h)).effect).toBe('landed');
  }, 60_000);

  test('a refusal by OKFy is final and leaves no hold; a page somebody edits is not touched', async () => {
    const h = await start();
    const moved = await reviewWrite(h, 'notes/tea', page('Coffee.'), digest('another base'));
    expect(moved.effect).toBe('refused');
    // Refused as a step: OKFy asked for no attempt, and nothing is held.
    expect([h.journal.last(), h.coordinator.hasUnreconciledWrite(), stored(h).reviewWriteJournal ?? null]).toEqual([undefined, false, null]);
    appendFileSync(join(bundle, 'notes/draft.md'), 'A draft nobody committed.\n');
    git('add', 'notes/draft.md');
    const draft = text('notes/draft');
    // The staged draft of another page stays staged through a publication.
    expect((await reviewWrite(h, NOTE, page('Thursdays.'))).effect).toBe('landed');
    expect(text('notes/draft')).toBe(draft);
    expect(git('diff', '--cached', '--name-only')).toBe('notes/draft.md');
  }, 60_000);

  test('a write that OKFy made without announcing it is never taken as confirmed', async () => {
    const h = await start();
    interruptAt('ignore-attempt');
    const result = await reviewWrite(h, NOTE, page('Thursdays.'));
    expect(result.effect).toBe('unknown');
    expect(result.reason).toContain('did not announce');
    // The commit is there without an attempt that says so: nothing is taken as landed by the Host itself.
    for (let i = 0; i < 2; i++) await h.strategy.releasePublications();
    expect([h.coordinator.hasUnreconciledWrite(), h.journal.last()]).toEqual([true, undefined]);
    // There is no attempt that could settle it: the stop is the operator's, and told once as such.
    expect(h.notices.filter(n => n.startsWith('bundle-review-write-uncertain:'))).toHaveLength(1);
    expect(h.notices.some(n => n.includes('-clear'))).toBe(false);
  }, 60_000);
});

describe.skipIf(!HAS_OKFY)('gitPublication: interrupted', () => {
  test('before the intent: the write is refused as proven without effect, no hold', async () => {
    const h = await start();
    const before = main();
    interruptAt('before-intent');
    const result = await reviewWrite(h, NOTE, page('Thursdays.'));
    expect(result.effect).toBe('refused');
    expect(attemptOf(h, result.planId)).toMatchObject({ withdrawn: true, intent: null, because: 'lost' });
    expect(main()).toBe(before);
    // The child is replaced after the pass, so later plans work; nothing is held.
    expect((await laterWrite(h)).effect).toBe('landed');
    expect((await laterWrite(h, 'notes/garden')).effect).toBe('landed');
    expect(h.notices).toEqual([]);
  }, 60_000);

  test('a child that ended between two plans is replaced by the tick; one that ends again at once is replaced after a pause', async () => {
    const h = await start();
    interruptAt('before-intent');
    await reviewWrite(h, NOTE, page('Thursdays.'));
    await h.strategy.tick({ messageStore: messages(h.store) } as never).catch(() => {});
    await h.strategy.releasePublications();
    expect(h.coordinator.reviewWriterIdentity()?.epoch).toBe(2);
    interruptAt('before-intent');
    await reviewWrite(h, NOTE, page('Thursdays.'));
    await h.strategy.releasePublications();
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ publication: 'review-client-lost' });
    expect(held(h, 'review-client-lost')).toBe(1);
    (h.strategy as unknown as { publicationReopen: { at: number } }).publicationReopen.at = 1;
    await nextLook(h);
    expect(h.coordinator.reviewWriterIdentity()?.epoch).toBe(3);
    expect((await laterWrite(h)).effect).toBe('landed');
  }, 60_000);

  test('a call that got no answer is not taken as cancelled: its late intent is refused, no ref moves, and the child is replaced', async () => {
    const h = await start({ timeoutMs: 8_000 });
    const before = main();
    interruptAt('stall-before-intent');
    const result = await reviewWrite(h, NOTE, page('Thursdays.'));
    expect(result.effect).toBe('refused');
    expect(attemptOf(h, result.planId)).toMatchObject({ withdrawn: true, because: 'lost' });
    writeFileSync(`${env.FAULT_FILE}.go`, '');
    for (let i = 0; i < 100 && answered().length < 2; i++) await Bun.sleep(50);
    expect(answered()).toEqual(['ready', 'refused']);
    expect(attemptOf(h, result.planId).intent).toBeNull();
    expect((await laterWrite(h)).effect).toBe('landed');
    expect(answered().slice(2)).toEqual(['ready', 'stored', 'stored']);
    expect(git('rev-parse', 'main^')).toBe(before);
    expect(existsSync(join(bundle, `${NOTE}.md`))).toBe(false);
  }, 60_000);

  test('interruptions that repeat wait longer, in the end a day; a write that goes through starts the count again', async () => {
    const h = await start();
    const repeats = (h.strategy as unknown as { publicationRepeats: { count: number; at: number }; publicationReopen: { at: number } });
    const interrupted = async (id: string) => { interruptAt('after-refs'); await reviewWrite(h, id, page('Thursdays.'));
      repeats.publicationReopen.at = 1; await h.strategy.releasePublications(); };
    await interrupted('notes/a');
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    await interrupted('notes/b');
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(held(h, 'publication-repeated')).toBe(1);
    // Published and in its files already, though the stop waits.
    expect(h.journal.outstanding()).toEqual([]);
    expect(git('status', '--porcelain')).toBe('');
    repeats.publicationRepeats.at = 1;
    await nextLook(h);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect((await laterWrite(h)).effect).toBe('landed');
    await h.strategy.releasePublications();
    expect(repeats.publicationRepeats.count).toBe(0);
    repeats.publicationRepeats.count = 5;
    await interrupted('notes/c');
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(repeats.publicationRepeats.at - Date.now()).toBeGreaterThan(23 * 3_600_000);
    repeats.publicationRepeats.at = 1;
    await nextLook(h);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect((await laterWrite(h, 'notes/d')).effect).toBe('landed');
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
        expect(result.effect).toBe('unknown');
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
        expect(attemptOf(h, result.planId).intent).toMatchObject(lands
          ? { phase: 'settled', outcome: 'published' } : { phase: 'fenced', outcome: 'not-published' });
        expect(commits()).toBe(before + (lands ? 1 : 0));
        expect(existsSync(join(bundle, `${NOTE}.md`))).toBe(lands);
        expect(git('status', '--porcelain')).toBe('');
        expect(stored(h)).toMatchObject({ reviewedThroughSequence: 0 });
        expect(stored(h).v1Gaps ?? []).toEqual([]);
        // A client is open again, and the next plan goes through.
        expect((await reviewWrite(h, 'notes/room', page('North room.'))).effect).toBe('landed');
      }, 60_000);
    }
  }

  test('a plan of a core page and a note, interrupted once the refs moved: both are there in one commit, the core is staged, not credited', async () => {
    const h = await start();
    const before = commits();
    interruptAt('after-refs');
    expect((await review(h, [wanted('core/identity', page('A new fictional identity.'), digest(text('core/identity'))), wanted(NOTE, page('Thursdays.'))])).effect)
      .toBe('unknown');
    await h.stop();
    const again = await start();
    await again.strategy.releasePublications();
    expect(again.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(stored(again).pendingGeneration).toMatchObject({ gen: 1, gitCommit: main(), reviewedThroughSequence: 0 });
    expect(stored(again).activeGeneration.gen).toBe(0);
    expect([commits(), text(NOTE).includes('Thursdays.'), text('core/identity').includes('A new fictional identity.')]).toEqual([before + 1, true, true]);
  }, 60_000);

  test('a hold that is not a publication stays for the operator', async () => {
    const h = await start();
    interruptAt('after-intent');
    const { planId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    const journal = stored(h).reviewWriteJournal!;
    journal.planId = randomUUID();
    saveJournal(h, journal);
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(stored(h).reviewWriteJournal).toEqual(journal);
    expect(h.journal.of(planId)).toHaveLength(1);
  }, 60_000);

  test('a stop the publications did not raise is never lifted, though the attempts are settled', async () => {
    const h = await start();
    interruptAt('after-refs');
    const { planId, operationId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    // As a non-native Review leaves it: a stop in memory alone, first beside an open attempt, then beside none.
    saveJournal(h, null);
    for (let i = 0; i < 3; i++) await h.strategy.releasePublications();
    expect(attemptOf(h, planId).intent?.phase).toBe('settled');
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ operationId });
    expect(h.coordinator.getUnreconciledWrite()?.publication).toBeUndefined();
    expect(h.notices.some(n => n.includes('-clear'))).toBe(false);
  }, 60_000);

  test('a stop for an incomplete plan recorded beside a settled publication stays for the operator', async () => {
    const h = await start();
    const done = await reviewWrite(h, 'core/identity', page('A new fictional identity.'), digest(text('core/identity')));
    expect(done.effect).toBe('landed');
    h.coordinator.recordUnreconciledWrite({ conceptId: 'core/identity', operationId: done.operationId, reviewedThroughSequence: 0, cause: 'incomplete-plan' });
    for (let i = 0; i < 2; i++) await h.strategy.releasePublications();
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ cause: 'incomplete-plan' });
  }, 60_000);

  for (const lost of [true, false]) {
    test(`a plan stopped after its core step, ${lost ? 'by a lost child' : 'by a plain refusal'}: nothing of it is there, nothing is staged, credited or held`, async () => {
      const h = await start();
      const [at, core] = [main(), text('core/identity')];
      if (lost) interruptAt('before-intent');
      const result = await review(h, [wanted('core/identity', page('A new fictional identity.'), digest(core)),
        wanted(NOTE, page('Thursdays.'), lost ? 'absent' : digest('another base'))]);
      expect(result.effect).toBe('refused');
      for (let i = 0; i < 2; i++) await h.strategy.releasePublications();
      expect([h.coordinator.hasUnreconciledWrite(), stored(h).reviewWriteJournal ?? null, stored(h).pendingGeneration]).toEqual([false, null, null]);
      expect([main(), text('core/identity'), existsSync(join(bundle, `${NOTE}.md`))]).toEqual([at, core, false]);
      expect(stored(h).reviewedThroughSequence).toBe(0);
      expect((await laterWrite(h)).effect).toBe('landed');
    }, 60_000);
  }

  test('a stop of the publications gives way to any other, and hides none', async () => {
    const h = await start();
    const hold = h.strategy as unknown as { stopForPublications(code: string): void };
    hold.stopForPublications('adapter-unknown');
    expect(h.notices).toEqual([]);
    h.coordinator.recordUnreconciledWrite({ conceptId: NOTE, reviewedThroughSequence: 0 });
    hold.stopForPublications('adapter-unknown');
    await h.strategy.releasePublications();
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ conceptId: NOTE });
    expect(h.notices.filter(n => n.startsWith('bundle-review-write-uncertain:'))).toHaveLength(1);
  }, 60_000);

  test('a store cut back past the plan still knows the attempt, stops Review at once, and settles it', async () => {
    const h = await start();
    interruptAt('after-refs');
    const { planId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    saveJournal(h, null);
    await h.stop();
    const again = await start();
    expect(again.coordinator.getUnreconciledWrite()).toMatchObject({ operationId: planId, durable: true });
    await again.strategy.releasePublications();
    expect(again.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(attemptOf(again, planId).intent?.phase).toBe('settled');
    expect(existsSync(join(bundle, `${NOTE}.md`))).toBe(true);
  }, 60_000);

  test('while another writer holds the lock nothing is decided; the tick settles it later', async () => {
    let h = await start();
    interruptAt('after-intent');
    const { planId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    await h.stop();
    const lock = join(bundle, execFileSync('git', ['-C', bundle, 'ls-files', '-o'], { encoding: 'utf8', env })
      .split('\n').find(name => name.endsWith('review.lock'))!);
    const holder = Bun.spawn([PYTHON, '-Ic',
      'import fcntl, sys; f = open(sys.argv[1], "a"); fcntl.flock(f, fcntl.LOCK_EX); print("held", flush=True); sys.stdin.read()', lock],
    { env, stdin: 'pipe', stdout: 'pipe' });
    try {
      await holder.stdout.getReader().read();
      h = await start();
      await h.strategy.releasePublications();
      expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
      expect(attemptOf(h, planId).intent?.outcome).toBe('unknown');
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

describe.skipIf(!HAS_OKFY)('gitPublication: a lock file of git in the bundle', () => {
  // Younger than ten minutes: OKFy cannot take it for a dead git's. On macOS and in a container it never does.
  test('a plan that met one says so; then no Review is asked for, the file is named once, and Reviews go on by themselves when it is gone', async () => {
    const h = await start();
    const [lock, before] = [join(bundle, '.git/index.lock'), commits()];
    writeFileSync(lock, '');
    const met = await reviewWrite(h, 'notes/room', page('North room.'));
    expect([met.effect, h.journal.of(met.planId).map(a => a.intent?.phase)]).toEqual(['refused', ['fenced']]);
    expect(met.reason).toContain('.git/index.lock could not be taken');
    await h.strategy.releasePublications();
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ publication: 'git-locked' });
    await nextLook(h);
    await nextLook(h);
    expect(held(h, 'git-locked')).toBe(1);
    expect(h.notices.find(n => n.includes('(git-locked)'))).toContain('Lock files: .git/index.lock.');
    expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: false, reason: expect.stringContaining('git-locked') });
    expect(commits()).toBe(before);
    rmSync(lock);
    await nextLook(h);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(h.notices.some(n => n.startsWith('bundle-publication-held-clear'))).toBe(true);
    expect((await laterWrite(h)).effect).toBe('landed');
  }, 60_000);

  test('one that a git holds for a moment holds nothing', async () => {
    const h = await start();
    const lock = join(bundle, '.git/index.lock');
    writeFileSync(lock, '');
    const gone = Bun.sleep(1_000).then(() => rmSync(lock));
    await h.strategy.releasePublications();
    await gone;
    expect([h.coordinator.hasUnreconciledWrite(), h.notices.filter(n => n.startsWith('bundle-publication-held'))]).toEqual([false, []]);
  }, 60_000);
});

describe.skipIf(!HAS_OKFY)('gitPublication: evidence that does not settle it', () => {
  test('main rewritten below the last publication: one write fails, then OKFy takes main as it is and writes go on, also after main has the commit again', async () => {
    let h = await start();
    expect((await reviewWrite(h, NOTE, page('Thursdays.'))).effect).toBe('landed');
    const [published, epoch] = [main(), git('rev-parse', 'refs/okfy/epoch')];
    git('commit', '--no-verify', '-q', '--amend', '-m', 'Rewritten by the owner');
    const at = main();
    const result = await reviewWrite(h, 'notes/room', page('North room.'));
    expect(result.effect).toBe('refused');
    // OKFy opens no plan over such a main, so there is no attempt of it.
    expect(h.journal.of(result.planId)).toEqual([]);
    await nextLook(h);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(main()).toBe(at);
    expect(JSON.parse(git('cat-file', 'blob', 'refs/okfy/epoch'))).toMatchObject({ epoch, outcome: 'not-published', commit: null });
    expect((await laterWrite(h)).effect).toBe('landed');
    expect(git('rev-parse', 'main^')).toBe(at);
    await h.stop();
    git('reset', '-q', '--hard', published);
    h = await start();
    await h.strategy.releasePublications();
    expect((await laterWrite(h, 'notes/garden')).effect).toBe('landed');
    expect(git('rev-parse', 'main^')).toBe(published);
  }, 60_000);

  test('an epoch of an attempt this Chronicle does not know, over a main without its commit: this conversation published here, so main is taken as it is and writes go on', async () => {
    let h = await start();
    expect((await reviewWrite(h, NOTE, page('Thursdays.'))).effect).toBe('landed');
    await h.stop();
    const last = JSON.parse(git('cat-file', 'blob', 'refs/okfy/epoch')) as object;
    const file = join(root, 'epoch.json');
    writeFileSync(file, JSON.stringify({ ...last, attempt: randomUUID() }));
    git('update-ref', 'refs/okfy/epoch', git('hash-object', '-w', file));
    git('commit', '--no-verify', '-q', '--amend', '-m', 'Rewritten by the owner');
    const at = main();
    h = await start();
    for (let i = 0; i < 3; i++) await nextLook(h);
    expect([h.coordinator.hasUnreconciledWrite(), main()]).toEqual([false, at]);
    expect((await laterWrite(h)).effect).toBe('landed');
    expect(git('rev-parse', 'main^')).toBe(at);
  }, 60_000);

  test('an uncertain answer about the bundle that is not the epoch: OKFy opened no attempt, so nothing is held, also after a restart, and the bytes stay', async () => {
    let h = await start();
    const [at, log] = [main(), text('log')];
    // Bytes in log.md that nobody committed: OKFy calls that uncertain, and says nothing of an earlier write by it.
    appendFileSync(join(bundle, 'log.md'), 'Somebody\'s own line.\n');
    const result = await reviewWrite(h, NOTE, page('Thursdays.'));
    expect(result.effect).toBe('refused');
    expect(result.reason).toContain('log.md differs from committed bytes');
    await h.strategy.releasePublications();
    await h.stop();
    h = await start();
    for (let i = 0; i < 2; i++) await nextLook(h);
    expect([h.coordinator.hasUnreconciledWrite(), h.journal.last(), main(), text('log')]).toEqual([false, undefined, at, `${log}Somebody's own line.\n`]);
    writeFileSync(join(bundle, 'log.md'), log);
    expect((await laterWrite(h)).effect).toBe('landed');
  }, 60_000);

  test('a tools/list that fails once: refused as such, nothing sent, no stop, and the next plan goes through', async () => {
    const h = await start({ unlooked: true });
    interruptAt('list-fails');
    const refused = await reviewWrite(h, NOTE, page('Thursdays.'));
    expect(refused.effect).toBe('refused');
    expect(refused.reason).toContain('could not be asked');
    expect(h.journal.last()).toBeUndefined();
    interruptAt('list-fails');
    await h.strategy.releasePublications();
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ publication: 'adapter-unknown' });
    expect(h.notices).toEqual([expect.stringContaining('(adapter-unknown): the connected OKFy could not be asked')]);
    await nextLook(h);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect((await laterWrite(h)).effect).toBe('landed');
  }, 60_000);

  test('a core write whose commit is there against the epoch: not staged as core, and main without it is not validated', async () => {
    let h = await start({ rows: 5 });
    interruptAt('after-intent');
    const { planId } = await reviewWrite(h, 'core/identity', page('A new fictional identity.'), digest(text('core/identity')));
    const intent = attemptOf(h, planId).intent!;
    await h.stop();
    git('update-ref', 'refs/heads/main', intent.new);
    git('reset', '-q', '--hard', 'main');
    h = await start();
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(stored(h).pendingGeneration).toBeNull();
    expect(stored(h).reviewWriteJournal).toBeDefined();
    expect(attemptOf(h, planId).intent).toEqual(intent);
    expect(held(h, 'core-not-confirmed')).toBe(1);
  }, 60_000);

  test('contradicted with no plan on record: closed with the stretch up to its attempt as the gap', async () => {
    let h = await start({ rows: 5 });
    interruptAt('after-intent');
    const { planId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    const intent = attemptOf(h, planId).intent!;
    saveJournal(h, null);
    const opened = h.journal.openedAt(intent.attempt)!;
    await h.stop();
    git('update-ref', 'refs/heads/main', intent.new);
    git('reset', '-q', '--hard', 'main');
    h = await start();
    expect(h.journal.openedAt(intent.attempt)).toBe(opened);
    await h.strategy.releasePublications();
    expect(attemptOf(h, planId).unclear).toBe('commit-without-epoch');
    expect(stored(h).v1Gaps).toMatchObject([{ fromSequence: 1, throughSequence: opened, cause: 'publication-unclear' }]);
    expect(stored(h)).toMatchObject({ reviewedThroughSequence: 0, pendingGeneration: null });
    expect((await laterWrite(h)).effect).toBe('landed');
  }, 60_000);

  test('contradictory evidence closes the attempt as unclear: a gap, no credit, no replay, the intent kept; a new plan may follow', async () => {
    let h = await start({ rows: 5 });
    interruptAt('after-intent');
    const { planId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    const intent = attemptOf(h, planId).intent!;
    const proposed = stored(h).reviewWriteJournal!.proposedThroughSequence;
    await h.stop();
    // The branch gets the commit, the epoch does not: what a torn ref transaction would leave.
    git('update-ref', 'refs/heads/main', intent.new);
    git('reset', '-q', '--hard', 'main');
    const at = main();
    h = await start();
    // The commit is on main, and still nothing is credited for it: the stretch is a gap.
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(attemptOf(h, planId)).toMatchObject({ intent: { outcome: 'unknown' }, unclear: 'commit-without-epoch' });
    expect(stored(h)).toMatchObject({ reviewedThroughSequence: 0, pendingGeneration: null });
    expect(stored(h).v1Gaps).toMatchObject([{ fromSequence: 1, throughSequence: proposed, cause: 'publication-unclear' }]);
    expect(h.notices.join('\n')).toContain('0 of 1 recorded writes landed, one closed as unclear');
    expect(main()).toBe(at);
    expect(proposed).toBeGreaterThan(0);
    expect(() => h.journal.open(randomUUID(), planId)).toThrow('closed as unclear');
    expect((await reviewWrite(h, 'notes/room', page('North room.'))).effect).toBe('landed');
  }, 60_000);

  test('a main without the attempt\'s base: unclear with the stretch as a gap, and it stays so after a restart', async () => {
    let h = await start({ rows: 5 });
    expect((await reviewWrite(h, 'notes/room', page('North room.'))).effect).toBe('landed');
    interruptAt('after-intent');
    const { planId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    const proposed = stored(h).reviewWriteJournal!.proposedThroughSequence;
    const { intent } = attemptOf(h, planId);
    await h.stop();
    // The owner rewrote the last commit, and Git dropped the unpublished one.
    git('commit', '--no-verify', '-q', '--amend', '-m', 'Rewritten by the owner');
    git('reflog', 'expire', '--expire=now', '--all');
    rmSync(join(bundle, '.git/objects', intent!.new.slice(0, 2), intent!.new.slice(2)), { force: true });
    const at = main();
    h = await start();
    await h.strategy.releasePublications();
    const closed = attemptOf(h, planId);
    if (!closed.unclear) {
      // Whatever OKFy says of it, nothing is credited and nothing written.
      throw new Error(`not closed: ${h.notices.join(' | ')}`);
    }
    expect(closed).toEqual({ attempt: closed.attempt, operationId: planId, intent, withdrawn: false, unclear: 'base-left-history' });
    expect(stored(h).v1Gaps).toMatchObject([{ fromSequence: 1, throughSequence: proposed, reason: 'write-unconfirmed', cause: 'publication-unclear' }]);
    expect(stored(h).reviewedThroughSequence).toBe(0);
    expect(main()).toBe(at);
    // The epoch names the commit the owner rewrote: once the plan is closed, OKFy takes main as it is, and writes go on.
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    await h.stop();
    h = await start();
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(attemptOf(h, planId).unclear).toBe('base-left-history');
    expect([stored(h).v1Gaps!.length, main()]).toEqual([1, at]);
    expect((await laterWrite(h, 'notes/garden')).effect).toBe('landed');
  }, 60_000);

  test('the same with an uncommitted core edit: main is not validated, so nothing is closed, released or overwritten', async () => {
    let h = await start({ rows: 5 });
    expect((await reviewWrite(h, 'notes/room', page('North room.'))).effect).toBe('landed');
    interruptAt('after-intent');
    const { planId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    const { intent } = attemptOf(h, planId);
    await h.stop();
    git('commit', '--no-verify', '-q', '--amend', '-m', 'Rewritten by the owner');
    git('reflog', 'expire', '--expire=now', '--all');
    rmSync(join(bundle, '.git/objects', intent!.new.slice(0, 2), intent!.new.slice(2)), { force: true });
    writeFileSync(join(bundle, 'core/.owner-draft.md'), 'An owner draft.\n');
    h = await start();
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(attemptOf(h, planId).unclear).toBeUndefined();
    expect(h.notices.join('\n')).toContain('(main-not-validated)');
    expect(readFileSync(join(bundle, 'core/.owner-draft.md'), 'utf8')).toBe('An owner draft.\n');
    // The owner settles the draft; the next look closes it.
    rmSync(join(bundle, 'core/.owner-draft.md'));
    await h.strategy.releasePublications();
    expect(attemptOf(h, planId).unclear).toBe('base-left-history');
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
  }, 60_000);

  test('damaged Git: writes stay stopped with a reason, ordinary turns go on, nothing is guessed', async () => {
    let h = await start();
    interruptAt('after-refs');
    const { planId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    const { intent } = attemptOf(h, planId);
    await h.stop();
    const object = join(bundle, '.git/objects', intent!.new.slice(0, 2), intent!.new.slice(2));
    rmSync(object, { force: true });
    writeFileSync(object, 'damaged');
    h = await start();
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    expect(attemptOf(h, planId)).toEqual({ attempt: intent!.attempt, operationId: planId, intent, withdrawn: false });
    expect(h.notices.filter(n => n.startsWith('bundle-publication-held'))).toHaveLength(1);
    await h.strategy.releasePublications();
    expect(h.notices.filter(n => n.startsWith('bundle-publication-held'))).toHaveLength(1);
    expect(stored(h).reviewWriteJournal).toBeDefined();
  }, 60_000);
});

describe.skipIf(!HAS_OKFY)('gitPublication: what the ledger holds beyond main', () => {
  const LEDGER = 'meta/memory.jsonl';
  const ledger = () => readFileSync(join(bundle, LEDGER), 'utf8');
  const propose = (name: string) => execFileSync(PYTHON, ['-B', SERVER, 'propose', bundle, name], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  /** How often the proposal of `name` is in ledger bytes. */
  const filed = (bytes: string, name: string) => bytes.split('\n').filter(line => {
    try { const row = JSON.parse(line); return row.event === 'propose' && row.target === `notes/${name}`; } catch { return false; }
  }).length;
  /** Every request to reconcile, and those of them that could change a byte. */
  const requests = (): PublicationLedger[] => existsSync(env.RECONCILE_LOG!)
    ? readFileSync(env.RECONCILE_LOG!, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const mends = () => requests().filter(expected => expected.state !== 'valid');
  const told = (h: HostRun, kind: string) => h.notices.filter(n => n.startsWith(`${kind}:`));
  /** A plan whose child died when its commit was on main and its files were not; the Host is stopped. */
  async function lost(before: () => void = () => {}, id = NOTE, content = page('Thursdays.'), base = 'absent') {
    const h = await start({ rows: 5 });
    before();
    interruptAt('after-refs');
    const { planId } = await reviewWrite(h, id, content, base);
    await h.stop();
    return planId;
  }
  /** OKFy has put the lost publication's rows in place, and `tail` is then left at the end of the ledger. */
  async function lostWithTail(tail: string) {
    const planId = await lost();
    // The files go forward, as at a first look that was cut off, so that the tail comes after the published rows.
    const h = await start();
    await settlePublications(h.journal, h.coordinator.reviewMemory!.publications!);
    await h.stop();
    appendFileSync(join(bundle, LEDGER), tail);
    return { planId, bytes: ledger() };
  }
  const nothingCredited = (h: HostRun) => {
    expect(stored(h).reviewedThroughSequence).toBe(0);
    expect(stored(h).v1Gaps ?? []).toEqual([]);
  };
  const isStopped = (h: HostRun, code: string) => {
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(stored(h).reviewWriteJournal).toBeDefined();
    expect(held(h, code)).toBe(1);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    nothingCredited(h);
  };

  for (const { at, lands, names } of [
    { at: 'after-refs', lands: true, names: ['before', 'after'] },
    { at: 'propose-after-refs', lands: true, names: ['before', 'during', 'after'] },
    { at: 'propose-after-intent', lands: false, names: ['before', 'during', 'after'] },
  ]) {
    test(`proposals filed ${names.join(', ')} an interruption (${at}) hold nothing up and are each there once, pending still after the next write`, async () => {
      let h = await start({ rows: 5 });
      propose('before');
      const before = commits();
      interruptAt(at);
      const { planId, effect } = await reviewWrite(h, NOTE, page('Thursdays.'));
      expect(effect).toBe('unknown');
      for (let i = 0; i < 200 && names.includes('during') && filed(ledger(), 'during') === 0; i++) await Bun.sleep(50);
      await h.stop();
      propose('after');
      h = await start();
      await h.strategy.releasePublications();
      expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
      expect(attemptOf(h, planId).intent).toMatchObject(lands ? { phase: 'settled' } : { phase: 'fenced' });
      expect(commits()).toBe(before + (lands ? 1 : 0));
      nothingCredited(h);
      for (const name of names) expect([name, filed(ledger(), name)]).toEqual([name, 1]);
      // Not committed by the recovery.
      expect(git('diff', '--no-ext-diff', 'HEAD', '--', LEDGER) !== '' || git('ls-files', '-o', '--', LEDGER) !== '').toBe(true);
      expect((await laterWrite(h)).effect).toBe('landed');
      expect(commits()).toBe(before + (lands ? 2 : 1));
      // Nor by the publication: the rows follow the committed ones in the file, and only there.
      for (const name of names) expect([name, filed(ledger(), name), filed(git('show', `main:${LEDGER}`), name)]).toEqual([name, 1, 0]);
      expect(ledger().startsWith(`${git('show', `main:${LEDGER}`)}\n`)).toBe(true);
      expect(git('status', '--porcelain', '--', 'proposals').split('\n')).toHaveLength(1);
    }, 60_000);
  }

  for (const interrupted of [true, false]) {
    test(`a whole proposal that lacks only its LF, ${interrupted ? 'after an interruption' : 'with nothing interrupted'}: no request for it, no stop, the next write keeps it, and the next proposal ends its line`, async () => {
      if (interrupted) await lost();
      propose('torn');
      const bytes = ledger().replace(/\n$/, '');
      writeFileSync(join(bundle, LEDGER), bytes);
      const h = await start();
      await h.strategy.releasePublications();
      expect(await h.coordinator.reviewMemory!.publications!.ledger()).toMatchObject({ state: 'torn', torn: { kind: 'proposal' } });
      expect([h.coordinator.hasUnreconciledWrite(), h.notices.filter(n => n.startsWith('bundle-publication-held')), requests()]).toEqual([false, [], []]);
      expect(ledger().endsWith('\n')).toBe(false);
      expect(filed(ledger(), 'torn')).toBe(1);
      expect((await laterWrite(h)).effect).toBe('landed');
      expect([filed(ledger(), 'torn'), filed(git('show', `main:${LEDGER}`), 'torn')]).toEqual([1, 0]);
      propose('next');
      expect([filed(ledger(), 'torn'), filed(ledger(), 'next'), ledger().endsWith('\n')]).toEqual([1, 1, true]);
      expect(mends()).toEqual([]);
      nothingCredited(h);
    }, 60_000);
  }

  test('a landed core write beside a pending proposal is staged without credit; an uncommitted core draft still stops it', async () => {
    await lost(() => propose('before'), 'core/identity', page('A new fictional identity.'), digest(text('core/identity')));
    writeFileSync(join(bundle, 'core/stray.md'), page('A stray fictional file.'));
    const h = await start();
    await h.strategy.releasePublications();
    isStopped(h, 'core-uncommitted');
    expect(stored(h).pendingGeneration).toBeNull();
    rmSync(join(bundle, 'core/stray.md'));
    await nextLook(h);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(stored(h).pendingGeneration).toMatchObject({ gen: 1, gitCommit: main() });
    expect(filed(ledger(), 'before')).toBe(1);
    nothingCredited(h);
  }, 60_000);

  for (const plan of [true, false]) {
    test(`contradictory evidence beside pending proposals, ${plan ? 'with the plan' : 'with no plan on record'}: closed as unclear with its gap, the proposals kept`, async () => {
      let h = await start({ rows: 5 });
      interruptAt('after-intent');
      const { planId } = await reviewWrite(h, NOTE, page('Thursdays.'));
      if (!plan) saveJournal(h, null);
      const intent = attemptOf(h, planId).intent!;
      await h.stop();
      git('update-ref', 'refs/heads/main', intent.new);
      git('reset', '-q', '--hard', 'main');
      propose('after');
      if (!plan) appendFileSync(join(bundle, LEDGER), '{"action": "cre');
      h = await start();
      await h.strategy.releasePublications();
      expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
      expect(attemptOf(h, planId).unclear).toBe('commit-without-epoch');
      expect(stored(h)).toMatchObject({ reviewedThroughSequence: 0, pendingGeneration: null, v1Gaps: [{ cause: 'publication-unclear' }] });
      expect(mends()).toHaveLength(plan ? 0 : 1);
      expect((await laterWrite(h)).effect).toBe('landed');
      expect([filed(ledger(), 'after'), filed(git('show', `main:${LEDGER}`), 'after')]).toEqual([1, 0]);
    }, 60_000);
  }

  test('an OKFy that offers no reconciliation gets no write, and no byte is changed', async () => {
    const { bytes } = await lostWithTail('{"action": "cre');
    const h = await start({ env: { NO_RECONCILE: '1' } });
    await h.strategy.releasePublications();
    isStopped(h, 'adapter-unsupported');
    expect([ledger(), requests()]).toEqual([bytes, []]);
  }, 60_000);

  test('a fragment is taken out by OKFy once, on its own complete answer, told as not recorded, and the plan is then settled', async () => {
    const { bytes } = await lostWithTail('{"action": "cre');
    const h = await start();
    const answer = await h.coordinator.reviewMemory!.publications!.ledger();
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    if (answer.state === 'valid') throw new Error('Expected a ledger in need of repair');
    expect(mends()).toEqual([answer]);
    expect(answer).toMatchObject({ state: 'torn', torn: { kind: 'fragment', length: 15 }, reason: expect.any(String) });
    expect(ledger()).toBe(bytes.slice(0, -15));
    expect(told(h, 'bundle-ledger-row-incomplete')).toEqual([expect.stringContaining('is not recorded and does not count as done')]);
    expect(h.notices.join('\n')).not.toContain('"cre');
    expect((await laterWrite(h)).effect).toBe('landed');
    nothingCredited(h);
  }, 60_000);

  // `reconcile-lost` and `reconcile-other`: OKFy did it, and the Host does not know. Then the same request is made again,
  // after a new look at the ledger, so that what was not recorded is still told.
  for (const at of ['reconcile-refused', 'reconcile-uncertain', 'reconcile-other', 'reconcile-lost']) {
    test(`a reconciliation that is not confirmed (${at}): nothing is asked again before the ledger is read again`, async () => {
      const { bytes } = await lostWithTail('{"action": "cre');
      const h = await start();
      interruptAt(at);
      await h.strategy.releasePublications();
      isStopped(h, 'ledger-fragment');
      expect(mends()).toHaveLength(1);
      expect(told(h, 'bundle-ledger-row-incomplete')).toEqual([]);
      await nextLook(h);
      expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
      expect(mends()).toHaveLength(2);
      expect(mends()[1]).toEqual(mends()[0]!);
      expect(ledger()).toBe(bytes.slice(0, -15));
      expect(told(h, 'bundle-ledger-row-incomplete')).toHaveLength(1);
      // Kept once, by OKFy, however often it was asked.
      expect(readFileSync(join(bundle, 'log.md'), 'utf8').split('%22cre')).toHaveLength(2);
      expect((await laterWrite(h)).effect).toBe('landed');
      nothingCredited(h);
    }, 60_000);
  }

  test('the known limit: a Host that ends too, between the cut and its answer, cannot tell it any more; the bytes are in log.md', async () => {
    await lostWithTail('{"action": "cre');
    let h = await start();
    interruptAt('reconcile-lost');
    await h.strategy.releasePublications();
    await h.stop();
    h = await start();
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(mends()).toHaveLength(1);
    expect(told(h, 'bundle-ledger-row-incomplete')).toEqual([]);
    expect(readFileSync(join(bundle, 'log.md'), 'utf8')).toContain('%22cre');
    nothingCredited(h);
  }, 60_000);

  /** One write that went through, and then a ledger of which only the first `keep` bytes are left. The Host is stopped. */
  async function settledThenCut(keep: (length: number) => number) {
    const h = await start({ rows: 5 });
    const { planId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    expect(attemptOf(h, planId).intent?.phase).toBe('settled');
    await h.stop();
    const whole = ledger();
    writeFileSync(join(bundle, LEDGER), whole.slice(0, keep(whole.length)));
    return { planId, whole };
  }
  for (const [what, keep] of [['in its last row', (n: number) => n - 20], ['to nothing', () => 0]] as const) {
    test(`a settled publication and a ledger cut ${what} afterwards: completed from HEAD before any write, no commit, no credit`, async () => {
      const { planId, whole } = await settledThenCut(keep);
      const at = main();
      const h = await start();
      const answer = await h.coordinator.reviewMemory!.publications!.ledger();
      await h.strategy.releasePublications();
      expect(ledger()).toBe(whole);
      if (answer.state === 'valid') throw new Error('Expected a ledger in need of repair');
      expect(mends()).toEqual([answer]);
      expect([main(), h.coordinator.hasUnreconciledWrite(), h.notices]).toEqual([at, false, []]);
      expect(attemptOf(h, planId).intent?.phase).toBe('settled');
      nothingCredited(h);
      expect((await laterWrite(h)).effect).toBe('landed');
    }, 60_000);
  }

  test('a cut that happens while the Host runs is found by the look before the next Review', async () => {
    const h = await start({ rows: 5 });
    expect((await reviewWrite(h, NOTE, page('Thursdays.'))).effect).toBe('landed');
    const whole = ledger();
    writeFileSync(join(bundle, LEDGER), whole.slice(0, -20));
    await h.strategy.triggerMemoryReview().catch(() => {});
    expect(ledger()).toBe(whole);
  }, 60_000);

  test('another client killed in the middle of a proposal while the Host is up and holds nothing: the next write settles the ledger first and goes through', async () => {
    const h = await start({ rows: 5 });
    expect((await reviewWrite(h, NOTE, page('Thursdays.'))).effect).toBe('landed');
    killedProposal('garden');
    expect(ledger().endsWith('\n')).toBe(false);
    const at = main();
    const result = await reviewWrite(h, 'notes/room', page('North room.'));
    expect(result.effect).toBe('landed');
    expect(attemptOf(h, result.planId).intent?.phase).toBe('settled');
    expect(git('rev-parse', 'main^')).toBe(at);
    expect(mends()).toHaveLength(1);
    expect(told(h, 'bundle-ledger-row-incomplete')).toHaveLength(1);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(filed(ledger(), 'garden')).toBe(0);
    nothingCredited(h);
  }, 60_000);

  /** A plan whose OKFy finds the row of a client that was killed after the Host's look and before OKFy had the lock. */
  async function met(h: HostRun, writes: ConfirmedReviewWrite[] = [wanted('notes/room', page('North room.'))]) {
    const last = h.journal.last();
    interruptAt('killed-ahead-of-lock');
    const result = await review(h, writes);
    // OKFy found it before it asked for an attempt: that alone proves that nothing was published, so nothing is held.
    expect(result).toMatchObject({ effect: 'refused', reason: expect.stringContaining('unreadable') });
    expect([h.journal.last(), h.coordinator.hasUnreconciledWrite(), stored(h).reviewWriteJournal ?? null]).toEqual([last, false, null]);
    expect([ledger().endsWith('\n'), mends()]).toEqual([false, []]);
    return result;
  }
  for (const restart of [false, true]) {
    test(`a client killed between the look and OKFy's lock, ${restart ? 'cold' : 'same Host'}: proven without effect, settled with no operator, not sent again; a later write lands`, async () => {
      let h = await start({ rows: 5 });
      expect((await reviewWrite(h, NOTE, page('Thursdays.'))).effect).toBe('landed');
      const at = main();
      await met(h);
      if (restart) {
        await h.stop();
        h = await start();
      }
      await h.strategy.releasePublications();
      expect([h.coordinator.hasUnreconciledWrite(), held(h, 'okfy-uncertain'), main()]).toEqual([false, 0, at]);
      // At this start, or by the look that the end of the first Host makes.
      expect(mends()).toHaveLength(1);
      expect(told(h, 'bundle-ledger-row-incomplete')).toHaveLength(1);
      expect(existsSync(join(bundle, 'notes/room.md'))).toBe(false);
      nothingCredited(h);
      expect((await laterWrite(h, 'notes/garden')).effect).toBe('landed');
      expect(git('rev-parse', 'main^')).toBe(at);
    }, 60_000);
  }

  test('the same beside uncommitted bytes of the page: they are not needed as proof and not touched, and a plan for that page is refused while they are there', async () => {
    const h = await start({ rows: 5 });
    await met(h);
    const own = page('Somebody\'s own text.');
    writeFileSync(join(bundle, 'notes/room.md'), own);
    for (let i = 0; i < 2; i++) await nextLook(h);
    expect([h.coordinator.hasUnreconciledWrite(), mends().length, text('notes/room')]).toEqual([false, 1, own]);
    const at = main();
    expect((await reviewWrite(h, 'notes/room', page('North room.'))).effect).toBe('refused');
    expect([main(), text('notes/room'), h.coordinator.hasUnreconciledWrite()]).toEqual([at, own, false]);
    expect((await laterWrite(h, 'notes/garden')).effect).toBe('landed');
    expect(text('notes/room')).toBe(own);
    nothingCredited(h);
  }, 60_000);

  for (const verb of ['move', 'remove'] as const) {
    test(`a ${verb} asks right before it is published too: withdrawn during the wait nothing is published; a killed client's row is met like by a write`, async () => {
      const h = await start({ rows: 5 });
      // The first write makes the lock's file.
      expect((await reviewWrite(h, NOTE, page('Thursdays.'))).effect).toBe('landed');
      const [at, last] = [main(), h.journal.last()];
      const write: ConfirmedReviewWrite = { path: 'notes/draft', content: '', base: digest(text('notes/draft')),
        ...(verb === 'move' ? { mode: 'move' as const, destination: 'notes/moved' } : { mode: 'delete' as const }) };
      const asked: Array<number | null> = [];
      const lock: { holder?: Awaited<ReturnType<typeof busy>> } = {};
      h.look.ahead = async () => { lock.holder = await busy(800); };
      const withdrawn = await review(h, [write], { revalidateAtDispatch: () => {
        asked.push(lock.holder!.exitCode);
        return { ok: false, reason: 'the resident goes first', withdrawn: true, code: 'ordinary-priority' };
      } });
      expect(withdrawn).toMatchObject({ effect: 'refused', outcome: { withdrawn: true } });
      // Asked once, with the lock free again.
      expect([asked, h.journal.last()]).toEqual([[0], last]);
      await met(h, [write]);
      expect([main(), existsSync(join(bundle, 'notes/draft.md')), existsSync(join(bundle, 'notes/moved.md'))]).toEqual([at, true, false]);
    }, 60_000);
  }

  for (const ms of [800, 2_000]) {
    test(`a healthy client that has the lock for ${ms} ms ahead of a write is waited for: the write is sent once and lands`, async () => {
      const h = await start({ rows: 5 });
      expect((await reviewWrite(h, NOTE, page('Thursdays.'))).effect).toBe('landed');
      const at = main();
      const lock: { holder?: Awaited<ReturnType<typeof busy>> } = {};
      h.look.ahead = async () => { lock.holder = await busy(ms); };
      const result = await reviewWrite(h, 'notes/room', page('North room.'));
      expect([result.effect, lock.holder!.exitCode]).toEqual(['landed', 0]);
      expect(h.journal.of(result.planId)).toHaveLength(1);
      expect([git('rev-parse', 'main^'), h.notices]).toEqual([at, []]);
    }, 60_000);
  }

  test('one that keeps the lock is waited for only so long: nothing is sent, and a later write lands once it is gone', async () => {
    const h = await start({ rows: 5 });
    expect((await reviewWrite(h, NOTE, page('Thursdays.'))).effect).toBe('landed');
    const at = main();
    const lock: { holder?: Awaited<ReturnType<typeof busy>>; from: number } = { from: 0 };
    h.look.ahead = async () => { lock.holder = await busy(50_000); lock.from = performance.now(); };
    const last = h.journal.last();
    const result = await reviewWrite(h, 'notes/room', page('North room.'));
    const waited = performance.now() - lock.from;
    expect(result.effect).toBe('refused');
    expect(waited).toBeWithin(4_500, 9_000);
    // No attempt was opened for it.
    expect([h.journal.last(), main(), lock.holder!.exitCode]).toEqual([last, at, null]);
    lock.holder!.kill('SIGKILL');
    await lock.holder!.exited;
    await nextLook(h);
    expect((await laterWrite(h)).effect).toBe('landed');
  }, 60_000);

  test('a ledger only the owner can settle, met ahead of a write: nothing is sent, the stop says so, and it goes by itself afterwards', async () => {
    const h = await start({ rows: 5 });
    expect((await reviewWrite(h, NOTE, page('Thursdays.'))).effect).toBe('landed');
    const [bytes, at] = [ledger(), main()];
    const last = h.journal.last();
    // After OKFy has opened the plan, or it would refuse that already.
    h.look.ahead = async () => { appendFileSync(join(bundle, LEDGER), '{"action": "cre\n'); };
    const refused = await reviewWrite(h, 'notes/room', page('North room.'));
    expect(refused.effect).toBe('refused');
    expect(refused.reason).toContain('(ledger-invalid); nothing was sent');
    expect(h.journal.last()).toEqual(last);
    expect(new PublicationJournal(h.store, NS).fault).toBeNull();
    await h.strategy.releasePublications();
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ publication: 'ledger-invalid' });
    expect([main(), mends()]).toEqual([at, []]);
    writeFileSync(join(bundle, LEDGER), bytes);
    await nextLook(h);
    expect((await laterWrite(h)).effect).toBe('landed');
  }, 60_000);

  test('a shorter ledger that is no first part of HEAD\'s: refused, the stop stays with a reason, no byte changed', async () => {
    const { whole } = await settledThenCut(n => n);
    const altered = whole.slice(0, -20).replace('"event"', '"evenT"');
    writeFileSync(join(bundle, LEDGER), altered);
    const h = await start();
    for (let i = 0; i < 2; i++) await nextLook(h);
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ publication: 'ledger-short' });
    expect([held(h, 'ledger-short'), ledger(), h.coordinator.isOrdinaryTurnsPaused()]).toEqual([1, altered, false]);
    expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: false, reason: expect.stringContaining('ledger-short') });
    writeFileSync(join(bundle, LEDGER), whole);
    await nextLook(h);
    expect((await laterWrite(h)).effect).toBe('landed');
  }, 60_000);

  test('a completion that died halfway is read again first, and the rest is asked for with the new answer', async () => {
    const { whole } = await settledThenCut(() => 0);
    const h = await start();
    interruptAt('reconcile-partial');
    await h.strategy.releasePublications();
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ publication: 'ledger-short' });
    expect(mends()).toHaveLength(1);
    expect(ledger().length).toBeGreaterThan(0);
    await nextLook(h);
    expect(ledger()).toBe(whole);
    expect(mends().map(expected => expected.file!.length)).toEqual([0, Math.floor(whole.length / 2)]);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
  }, 60_000);

  test('an outstanding publication whose ledger was cut below its base: diverged, completed, and settled only on OKFy\'s new answer', async () => {
    const first = await start({ rows: 5 });
    expect((await reviewWrite(first, 'notes/room', page('North room.'))).effect).toBe('landed');
    await first.stop();
    const planId = await lost();
    writeFileSync(join(bundle, LEDGER), ledger().slice(0, 10));
    let h = await start();
    const phases: string[] = [];
    const record = h.journal.record.bind(h.journal);
    h.journal.record = (attempt, value) => { record(attempt, value); phases.push(`${attemptOf(h, planId).intent!.phase}/${mends().length}`); };
    await h.strategy.releasePublications();
    expect(phases).toEqual(['diverged/0', 'settled/1']);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(ledger()).toBe(`${git('show', `main:${LEDGER}`)}\n`);
    nothingCredited(h);
    await h.stop();
    h = await start();
    expect(attemptOf(h, planId).intent?.phase).toBe('settled');
  }, 60_000);

  test('the same beside a page somebody edited: it stays diverged and stopped, and the ledger is not asked about', async () => {
    const first = await start({ rows: 5 });
    expect((await reviewWrite(first, NOTE, page('Wednesdays.'))).effect).toBe('landed');
    await first.stop();
    const planId = await lost(() => {}, NOTE, page('Thursdays.'), digest(text(NOTE)));
    writeFileSync(join(bundle, `${NOTE}.md`), page('The owner\'s own text.'));
    writeFileSync(join(bundle, LEDGER), ledger().slice(0, 10));
    const h = await start();
    await h.strategy.releasePublications();
    isStopped(h, 'diverged');
    expect(attemptOf(h, planId).intent?.phase).toBe('diverged');
    expect([mends(), ledger().length]).toEqual([[], 10]);
  }, 60_000);

  test('a publication that is not settled, and a stop that is the operator\'s: OKFy is not asked to reconcile', async () => {
    const { whole } = await settledThenCut(n => n - 20);
    let h = await start();
    h.coordinator.recordUnreconciledWrite({ conceptId: NOTE, reviewedThroughSequence: 0 });
    await h.strategy.releasePublications();
    expect(requests()).toEqual([]);
    await h.stop();
    writeFileSync(join(bundle, LEDGER), whole);
    const planId = await lost(() => {}, 'notes/room');
    writeFileSync(join(bundle, LEDGER), whole.slice(0, -20));
    const asked = requests().length;
    h = await start();
    h.coordinator.reviewMemory!.publications!.recover = async () => { throw new Error('no answer'); };
    await h.strategy.releasePublications();
    isStopped(h, 'publication-unsettled');
    expect(attemptOf(h, planId).intent?.outcome).toBe('unknown');
    expect(requests()).toHaveLength(asked);
    expect(ledger()).toBe(whole.slice(0, -20));
  }, 60_000);

  test('contradictory evidence beside a cut ledger: nothing is completed from a HEAD in question', async () => {
    let h = await start({ rows: 5 });
    interruptAt('after-intent');
    const { planId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    const intent = attemptOf(h, planId).intent!;
    await h.stop();
    git('update-ref', 'refs/heads/main', intent.new);
    git('reset', '-q', '--hard', 'main');
    writeFileSync(join(bundle, LEDGER), ledger().slice(0, -20));
    h = await start();
    await h.strategy.releasePublications();
    isStopped(h, 'ledger-short');
    expect([requests(), attemptOf(h, planId).unclear]).toEqual([[], undefined]);
  }, 60_000);

  test('a tracked proposal that is gone is named with its status only: once, no text, no restoration; its return is told', async () => {
    propose('garden');
    const file = git('ls-files', '-o', '--exclude-standard', '--', 'proposals').split('\n')[0]!;
    git('add', '--', file, LEDGER);
    git('commit', '--no-verify', '-qm', 'Proposal kept');
    const body = readFileSync(join(bundle, file), 'utf8');
    rmSync(join(bundle, file));
    const h = await start({ rows: 5 });
    for (let i = 0; i < 3; i++) await h.strategy.releasePublications();
    const [notice, ...more] = told(h, 'bundle-proposal-missing');
    expect(more).toEqual([]);
    expect(notice).toContain(`${file} (no decision recorded)`);
    expect(notice).toContain('Why is not known');
    expect(notice).not.toContain('A fictional proposal');
    expect(existsSync(join(bundle, file))).toBe(false);
    // It stops no write: other pages can be written.
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect((await laterWrite(h)).effect).toBe('landed');
    writeFileSync(join(bundle, file), body);
    await h.strategy.releasePublications();
    expect(told(h, 'bundle-proposal-missing-clear')).toHaveLength(1);
    nothingCredited(h);
  }, 60_000);

  test('a fragment is left alone while anything else stands against the settlement', async () => {
    const { bytes } = await lostWithTail('{"action": "cre');
    appendFileSync(join(bundle, `${NOTE}.md`), 'A draft nobody committed.\n');
    const h = await start();
    await h.strategy.releasePublications();
    isStopped(h, 'diverged');
    expect(mends()).toEqual([]);
    expect(ledger()).toBe(bytes);
  }, 60_000);

  const row = (over: object) => JSON.stringify({ v: 1, at: '2026-01-01T00:00:00Z', event: 'accept', actor: 'agent:fixture', ...over });
  for (const [what, tail] of [
    ['a whole row of another event', `${row({ target: 'notes/x' })}\n`], ['an unreadable whole row', '{"action": "cre\n'],
    ['whole JSON without its LF that is no proposal', '{"fictional": true}'],
  ] as const) {
    test(`${what} is no pending proposal: the stop stays, no salvage, no byte changed`, async () => {
      const { bytes } = await lostWithTail(tail);
      const h = await start();
      await h.strategy.releasePublications();
      isStopped(h, 'ledger-invalid');
      expect([mends(), ledger()]).toEqual([[], bytes]);
    }, 60_000);
  }

  test('committed rows that are gone, and an answer not of the known form, are told apart and hold; a stale answer is asked for again', async () => {
    const { bytes } = await lostWithTail('');
    writeFileSync(join(bundle, LEDGER), bytes.replace('"event"', '"evenT"'));
    const h = await start();
    await h.strategy.releasePublications();
    isStopped(h, 'ledger-changed');
    writeFileSync(join(bundle, LEDGER), bytes);
    interruptAt('ledger-malformed');
    await nextLook(h);
    isStopped(h, 'ledger-unknown');
    interruptAt('ledger-stale');
    await nextLook(h);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(filed(ledger(), 'meanwhile')).toBe(1);
    expect(mends()).toEqual([]);
  }, 60_000);

  test('a bundle on master: published, interrupted and settled on the branch that HEAD names', async () => {
    git('branch', '-M', 'main', 'master');
    const at = () => git('rev-parse', 'refs/heads/master');
    let h = await start({ rows: 5 });
    expect((await reviewWrite(h, 'notes/room', page('North room.'))).effect).toBe('landed');
    interruptAt('after-refs');
    const { planId } = await reviewWrite(h, NOTE, page('Thursdays.'));
    await h.stop();
    propose('after');
    h = await start();
    await h.strategy.releasePublications();
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(attemptOf(h, planId).intent).toMatchObject({ ref: 'refs/heads/master', new: at(), phase: 'settled' });
    expect((await laterWrite(h, 'notes/garden')).effect).toBe('landed');
    expect([filed(ledger(), 'after'), filed(git('show', `master:${LEDGER}`), 'after')]).toEqual([1, 0]);
  }, 60_000);
});

describe('gitPublication: OKFy\'s ledger answer', () => {
  const hex = (c: string, n = 64) => c.repeat(n);
  const none = { length: 0, sha256: digest('') };
  const valid = { version: 1, path: 'meta/memory.jsonl', state: 'valid', reason: null, head: hex('1', 40),
    file: { length: 9, sha256: hex('a') }, committed: { length: 5, sha256: hex('b') }, pending: { length: 4, sha256: hex('c'), rows: 1 }, torn: null };
  const torn = (kind: string) => ({ ...valid, state: 'torn', reason: 'x', file: { length: 12, sha256: hex('a') }, torn: { length: 3, sha256: hex('d'), kind } });
  const nothing = { head: null, file: null, committed: null, pending: null, torn: null };

  test('each state is what it is, and the answer is handed on as it came', () => {
    const cases: Array<[object, ReturnType<typeof ledgerFault>]> = [
      [valid, null], [{ ...valid, committed: none, file: none, pending: { ...none, rows: 0 } }, null],
      [torn('proposal'), null], [torn('fragment'), 'ledger-fragment'], [torn('other'), 'ledger-invalid'],
      [{ ...valid, state: 'invalid', reason: 'x', pending: null }, 'ledger-invalid'],
      [{ ...valid, state: 'changed', reason: 'x', pending: null }, 'ledger-changed'],
      [{ ...valid, state: 'changed', reason: 'x', pending: null, file: { length: 4, sha256: hex('a') } }, 'ledger-short'],
      [{ ...valid, state: 'unknown', reason: 'x', ...nothing }, 'ledger-unknown'],
    ];
    for (const [answer, fault] of cases) {
      const read = readPublicationLedger(answer);
      expect(read as object).toBe(answer);
      expect(ledgerFault(read)).toBe(fault);
    }
    expect(ledgerFault(null)).toBe('ledger-unknown');
  });

  test('anything of another form is no answer', () => {
    const { torn: _torn, ...short } = valid;
    for (const answer of [
      null, [], 'valid', { error: 'E_X' }, short, { ...valid, extra: 1 }, { ...valid, version: 2 }, { ...valid, path: 'log.md' },
      { ...valid, state: 'fine' }, { ...valid, reason: 'x' }, { ...valid, head: 'HEAD' }, { ...valid, head: null },
      { ...valid, file: { length: 10, sha256: hex('a') } }, { ...valid, file: { length: 9, sha256: 'a' } }, { ...valid, file: { length: '9', sha256: hex('a') } },
      { ...valid, pending: { length: 4, sha256: hex('c') } }, { ...valid, pending: null }, { ...valid, pending: { length: 4, sha256: hex('c'), rows: -1 } },
      { ...valid, committed: { length: 9, sha256: hex('b') }, pending: { ...none, rows: 0 } }, { ...valid, committed: { length: 0, sha256: hex('b') } },
      { ...valid, torn: torn('fragment').torn }, { ...torn('fragment'), reason: null }, torn('half'), { ...torn('fragment'), torn: null },
      { ...valid, state: 'invalid', reason: 'x' }, { ...valid, state: 'unknown', reason: 'x' },
    ]) expect(() => readPublicationLedger(answer)).toThrow('known form');
  });

  test('an answer about a reconciliation is taken only for exactly what was asked; only OKFy\'s refusal is a refusal', () => {
    const short = { ...valid, state: 'changed', reason: 'x', pending: null, file: { length: 2, sha256: hex('e') } } as PublicationLedger;
    const whole = { ...valid, file: valid.committed, pending: { ...none, rows: 0 } } as PublicationLedger;
    const fragment = torn('fragment') as PublicationLedger;
    const interrupted = { command: null, missing_proposals: [{ path: 'proposals/a.md', decision: 'unknown' }] };
    const unchanged = { version: 1, effect: 'unchanged', replayed: false, reason: null, completed: null, fragment: null, ledger: valid, interrupted };
    const completed = { ...unchanged, effect: 'completed', completed: { length: 3, sha256: hex('f') }, ledger: whole };
    const cut = { ...unchanged, effect: 'salvaged', replayed: true, fragment: { length: 3, sha256: hex('d') }, interrupted: { ...interrupted, command: 'not-recorded' } };
    expect(readLedgerReconciliation(unchanged, valid as PublicationLedger))
      .toEqual({ effect: 'unchanged', ledger: valid as PublicationLedger, missingProposals: [{ path: 'proposals/a.md', decision: 'unknown' }], locks: [] });
    expect(readLedgerReconciliation({ ...unchanged, locks: ['index.lock', '../x'] }, valid as PublicationLedger))
      .toMatchObject({ locks: ['index.lock', '(name not shown)'] });
    expect(readLedgerReconciliation(completed, short)).toMatchObject({ effect: 'completed' });
    expect(readLedgerReconciliation(cut, fragment)).toMatchObject({ effect: 'salvaged' });
    const refusal = { version: 1, error: 'E_LEDGER_RECONCILE', effect: 'refused', replayed: false, reason: 'x', completed: null, fragment: null,
      ledger: null, interrupted: null, way_out: 'x' };
    expect(readLedgerReconciliation(refusal, short)).toBe('refused');
    for (const [answer, asked] of [
      [null, valid], [{ ...refusal, effect: 'uncertain', error: 'E_MEMORY_UNCERTAIN' }, short], [{ ...refusal, error: 'E_MCP_REFUSAL' }, short],
      [unchanged, short], [completed, valid], [completed, fragment], [cut, short], [{ ...unchanged, extra: 1 }, valid], [{ ...unchanged, locks: null, extra: 1 }, valid], [{ ...unchanged, locks: 'index.lock' }, valid],
      [{ ...unchanged, replayed: true }, valid], [{ ...unchanged, ledger: whole }, valid], [{ ...unchanged, ledger: { ...valid, head: hex('2', 40) } }, valid],
      [{ ...completed, completed: { length: 2, sha256: hex('f') } }, short], [{ ...cut, fragment: { length: 3, sha256: hex('e') } }, fragment],
      [{ ...cut, interrupted }, fragment], [{ ...unchanged, interrupted: null }, valid],
      [{ ...unchanged, interrupted: { command: null, missing_proposals: [{ path: 'proposals/a.md', decision: 'lost' }] } }, valid],
      [{ ...unchanged, interrupted: { command: null, missing_proposals: [{ path: 'proposals/a.md', decision: 'unknown', body: 'x' }] } }, valid],
    ] as Array<[unknown, PublicationLedger]>) expect(() => readLedgerReconciliation(answer, asked)).toThrow('known form');
  });

  test('missing proposals are told by plain paths and statuses, those that need a look first, and never a cause', () => {
    expect(missingProposalsText([])).toBeNull();
    expect(missingProposalsText([{ path: 'proposals/a.md', decision: 'recorded' }])).toBeNull();
    const said = missingProposalsText([
      { path: 'proposals/decided.md', decision: 'recorded' }, { path: 'proposals/we meet on Thursdays\n.md', decision: 'not-recorded' },
      ...Array.from({ length: 9 }, (_, i) => ({ path: `proposals/n${i}.md`, decision: 'unknown' as const })),
    ])!;
    expect(said).toContain('proposals/(name not shown) (no decision recorded), proposals/n0.md (the ledger cannot say whether it was decided)');
    expect(said).toContain('and 3 more');
    expect(said).not.toMatch(/Thursdays|decided\.md|crash|deleted/);
  });
});

/** Ordinary turns answer 'Acknowledged.'; a private Review round takes the next scripted reply, or changes nothing. */
class Scripted implements ProviderAdapter, DeclaresPrivateCompletionEvidence {
  readonly name = 'scripted-git-publication';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly plans: string[] = [];
  reviews = 0;
  ordinary = 0;
  duringTurn: (() => void) | null = null;
  /** Runs while a Review with a plan waits for its last scripted reply: after the look before it, ahead of its writes. */
  duringReview: (() => void) | null = null;
  /** While set, every Review with no scripted reply creates this page, however many of them are withdrawn first. */
  standing: string | null = null;
  [PRIVATE_COMPLETION_EVIDENCE](response: ProviderResponse): PrivateCompletionEvidence | undefined {
    return typeof response.providerStopReason === 'string' ? { protocol: 'anthropic-messages', token: response.providerStopReason } : undefined;
  }
  supportsModel(): boolean { return true; }
  async complete(): Promise<ProviderResponse> { throw new Error('not used'); }
  async stream(request: ProviderRequest, callbacks: Parameters<ProviderAdapter['stream']>[1], options?: Parameters<ProviderAdapter['stream']>[2]): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    let reply = 'Acknowledged.';
    if (JSON.stringify(request.messages).includes('[Memory Review: private pass]')) {
      this.reviews++;
      if (this.plans.length === 1 || (this.plans.length === 0 && this.standing !== null &&
        JSON.stringify(request.messages).includes('Private OKFy read-only lookup results'))) this.duringReview?.();
      reply = this.plans.shift() ?? (this.standing === null ? JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: [] })
        : Scripted.create(this.standing)[JSON.stringify(request.messages).includes('Private OKFy read-only lookup results') ? 1 : 0]!);
    } else {
      this.ordinary++;
      this.duringTurn?.();
    }
    callbacks.onChunk?.(reply);
    return { content: [{ type: 'text', text: reply }], stopReason: 'end_turn', providerStopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 10 }, model: request.model, rawRequest: request, raw: {} };
  }
  /** One Review that creates `id`: its read of the page, then its plan. */
  creates(id: string): void {
    this.plans.push(...Scripted.create(id));
  }
  static create(id: string): string[] {
    return [
      JSON.stringify({ action: 'lookup', queries: [{ text: 'meetings' }], shows: [id] }),
      JSON.stringify({ action: 'plan', summary: 'a new note', candidates: ['a fact'],
        updates: [{ path: id, mode: 'create', baseSha256: 'absent', content: page(`Fictional ${id}.`) }] })];
  }
}

// Nothing below calls the strategy's tick or releasePublications: only agent-framework's own maintenance does.
describe.skipIf(!HAS_OKFY)('gitPublication: looked at again by the framework\'s maintenance', () => {
  let clock = 0;
  const AGENT = 'Synthetic';
  /** A whole Host over `storePath`: the framework, the module that opens the Review client, and native Review. */
  async function boot(over: { maintenanceIntervalMs?: number; afterWrite?: () => void; native?: object } = {}) {
    const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
      bundlePath: bundle, dnaSha256: readDnaManifest(bundle).sha256, gitPublication: true, readBeforeWrite: { enabled: true },
      nativeReview: { enabled: true, startHeadroomTokens: 500_000, reviewCeilingTokens: 400_000, ...over.native } }));
    const strategy = new BundleMemoryStrategy(coordinator, 'gpt-5.4', () => Date.now() + clock);
    /** Runs ahead of the look before a write: the pass's gate has let the write go, and the look has not begun. */
    const look: { ahead: (() => Promise<void>) | null } = { ahead: null };
    let ticks = 0;
    const tick = strategy.tick.bind(strategy);
    strategy.tick = ctx => { ticks++; return tick(ctx); };
    const module = new BundleMemoryModule(coordinator, async (): Promise<ReviewMemory> => {
      const memory = await openReviewMemory({ id: 'memory', command: PYTHON, args: ['-B', SERVER, 'serve', bundle],
        env, requestTimeoutMs: 30_000 }, { journal: () => coordinator.publications, scratch: join(root, 'scratch'), ledgerBeforeWrite: async () => {
        await look.ahead?.();
        return await coordinator.ledgerBeforeWrite?.() ?? null;
      } });
      return {
        ...memory,
        openPlan: async (...args) => {
          const plan = await memory.openPlan!(...args);
          const publish: typeof plan.publish = async (...how) => {
            const published = await plan.publish(...how);
            over.afterWrite?.();
            return published;
          };
          return Object.create(plan, { publish: { value: publish } }) as typeof plan;
        },
      };
    });
    const inbox: Module = {
      name: 'inbox', start: async () => {}, stop: async () => {}, getTools: () => [],
      handleToolCall: async () => ({ success: false, error: 'none' }),
      onProcess: async (event: ProcessEvent) => event.type !== 'external-message' ? {} : {
        addMessages: [{ participant: 'User', content: [{ type: 'text', text: String((event as { content?: unknown }).content) }] }],
        requestInference: true },
    };
    const recipe = validateRecipe({ name: 'git-publication', agent: { name: AGENT, model: 'gpt-5.4', provider: 'anthropic', systemPrompt: '', clock: false } });
    const adapter = new Scripted();
    const membrane = new Membrane(new LoggingProviderAdapter(adapter, join(root, 'calls.jsonl')), {
      ...extensionRequestHooks({ requestGuards: [raw => coordinator.assertProviderPack(raw)] }),
      formatter: recipeFormatter(recipe, 'anthropic', 'gpt-5.4'), assistantParticipant: AGENT, registry: hostMembraneRegistry() });
    registerPrivateAttemptView(membrane);
    const fw = await AgentFramework.create({
      storePath, membrane, maintenanceIntervalMs: over.maintenanceIntervalMs ?? 10, modules: [module, inbox],
      agents: [{ ...buildFrameworkAgentConfig(recipe, AGENT, 'gpt-5.4', strategy), contextBudgetTokens: 100_000 }] });
    const notices: string[] = [];
    const sink = fw.notifyOps.bind(fw);
    fw.notifyOps = (kind, agent, message, data) => { notices.push(`${kind}: ${message}`); sink(kind, agent, message, data); };
    module.setFramework(fw);
    let stopped = false;
    const stop = async () => { if (!stopped) { stopped = true; await fw.stop(); } };
    open.push(stop);
    fw.start();
    const say = async (content: string) => {
      const before = adapter.ordinary;
      fw.pushEvent({ type: 'external-message', source: 'fixture', content } as ProcessEvent);
      await until(() => adapter.ordinary > before && fw.getHostModeStatus().activeTurns === 0);
    };
    return { coordinator, strategy, module, fw, cm: fw.getAgent(AGENT)!.getContextManager(), adapter, notices, stop, say, look, ticks: () => ticks };
  }
  type Booted = Awaited<ReturnType<typeof boot>>;

  /** Long enough for a start of OKFy on a busy machine as well. */
  async function until(done: () => boolean, each: () => void = () => {}) {
    for (let i = 0; i < 2_000; i++) {
      if (done()) return;
      each();
      await Bun.sleep(10);
    }
    throw new Error('it did not happen');
  }
  const isHeld = (h: Booted) => h.coordinator.hasUnreconciledWrite();
  const heldAs = (h: Booted, code: string) => h.notices.some(n => n.startsWith('bundle-publication-held:') && n.includes(`(${code})`));
  /** Many maintenance passes at the present time. */
  const passes = () => Bun.sleep(150);
  /** Time goes on, in steps longer than the first pause, until the Host has lifted its stop. */
  const lifted = (h: Booted) => until(() => !isHeld(h), () => { clock += 1_000; });
  const reconcile = (h: Booted) => {
    const hold = h.strategy.describeReviewWriteHold()!;
    return h.strategy.reconcileReviewWriteHold({ agentName: hold.agentName, bundleDnaSha256: hold.bundleDnaSha256, operationId: hold.openOperationId! });
  };
  /** An independent Review write, started by maintenance over new history, credited. */
  async function writes(h: Booted, id: string) {
    h.adapter.standing = id;
    const before = h.strategy.getReviewedThroughSequence();
    await h.say(`Something fictional about ${id}.`);
    await until(() => h.strategy.getReviewedThroughSequence() > before && git('ls-tree', '--name-only', 'main', `${id}.md`) !== '');
    h.adapter.standing = null;
    expect(git('show', `main:${id}.md`)).toContain(`Fictional ${id}.`);
    expect(isHeld(h)).toBe(false);
  }
  beforeEach(() => { clock = 0; });

  for (const during of [false, true]) {
    test(`another client killed in the middle of a proposal ${during ? 'during a Review' : 'between two Reviews'}: the Review's write lands, with no restart, no operator and no stop`, async () => {
      const h = await boot();
      await writes(h, 'notes/a');
      if (during) h.adapter.duringReview = () => { h.adapter.duringReview = null; killedProposal('garden'); };
      else killedProposal('garden');
      await writes(h, 'notes/b');
      expect(h.adapter.duringReview).toBeNull();
      expect(h.notices.filter(n => n.startsWith('bundle-ledger-row-incomplete:'))).toHaveLength(1);
      expect(h.notices.filter(n => n.startsWith('bundle-publication-held:') || n.startsWith('bundle-review-write-uncertain:'))).toEqual([]);
      expect(readFileSync(join(bundle, 'log.md'), 'utf8')).toContain('percent-encoded');
    }, 60_000);
  }

  test('another client killed between the look and OKFy\'s lock, in a Review: nothing is held for it, and an independent Review write lands once', async () => {
    const h = await boot();
    await writes(h, 'notes/a');
    const at = commits();
    h.adapter.creates('notes/b');
    // Its last reply is on the way: the look before the Review is over.
    h.adapter.duringReview = () => { h.adapter.duringReview = null; interruptAt('killed-ahead-of-lock'); };
    await h.say('We meet on Thursdays.');
    await until(() => h.notices.some(n => n.startsWith('bundle-ledger-row-incomplete:')));
    await lifted(h);
    expect(h.notices.filter(n => n.startsWith('bundle-review-write-uncertain:'))).toEqual([]);
    expect(heldAs(h, 'okfy-uncertain')).toBe(false);
    expect([commits(), existsSync(join(bundle, 'notes/b.md'))]).toEqual([at, false]);
    await writes(h, 'notes/c');
    expect(commits()).toBe(at + 1);
  }, 60_000);

  /** One plan of new pages: a lookup of each, then their creation in one plan. */
  function plans(h: Booted, ids: string[]) {
    h.adapter.plans.push(
      JSON.stringify({ action: 'lookup', queries: [{ text: 'meetings' }], shows: ids }),
      JSON.stringify({ action: 'plan', summary: 'new pages', candidates: ['a fact'],
        updates: ids.map(id => ({ path: id, mode: 'create', baseSha256: 'absent', content: page(`Fictional ${id}.`) })) }));
  }
  const pass = (h: Booted) => (h.strategy as unknown as { activeReviewHold: { signal: AbortSignal } | null }).activeReviewHold;
  const LONG = 60_000;
  /** What withdraws a pass, the native options it takes, and how long the other client has the lock. */
  const WITHDRAWALS: Array<[string, { native?: object; ms: number; event: (h: Booted) => Promise<void> }]> = [
    ['its hold on ordinary turns ends (v1)', { native: { v1Window: true, v1HoldTimeoutMs: 2_000 }, ms: 4_000, event: async h => {
      expect(pass(h)!.signal.aborted).toBe(false);
      await until(() => pass(h)?.signal.aborted === true);
    } }],
    ['an ordinary turn arrives', { ms: 2_000, event: async h => { await h.say('A question while the lock is held.'); } }],
    ['the Host is quiesced', { ms: 2_000, event: async h => {
      void h.fw.quiesce({ reason: 'fixture' });
      await until(() => h.coordinator.isHostQuiesced());
    } }],
  ];
  /** The next look waits for another client's lock, and `event` is over before that lock is free. */
  function duringTheWait(h: Booted, ms: number, event: () => Promise<void>) {
    const seen: { free: boolean | null } = { free: null };
    h.look.ahead = async () => {
      h.look.ahead = null;
      const holder = await busy(ms);
      void event().then(() => { seen.free = holder.exitCode !== null; });
    };
    return seen;
  }
  const settledPass = (h: Booted) => until(() => !h.coordinator.isReviewInFlight());
  const stops = (h: Booted) => h.notices.filter(n => n.startsWith('bundle-review-write-uncertain:') || n.startsWith('bundle-publication-held:'));
  const attempts = (h: Booted) => h.coordinator.publications!.last()?.attempt;

  for (const [what, { native, ms, event }] of WITHDRAWALS) {
    test(`${what} while a write waits for the ledger: the write is not sent, nothing is credited or held, and a later Review's write lands`, async () => {
      const h = await boot({ native });
      await writes(h, 'notes/a');
      const [at, last, reviewed] = [commits(), attempts(h), h.strategy.getReviewedThroughSequence()];
      const inFlight = h.coordinator.setReviewInFlight.bind(h.coordinator);
      let atEnd: number | null = null;
      h.coordinator.setReviewInFlight = on => { inFlight(on); if (!on && atEnd === null) atEnd = h.strategy.getReviewedThroughSequence(); };
      const outcomes: string[] = [];
      const record = h.coordinator.recordNativeReviewPass.bind(h.coordinator);
      h.coordinator.recordNativeReviewPass = (...args) => { outcomes.push(args[0]); record(...args); };
      h.adapter.creates('notes/b');
      const seen = duringTheWait(h, ms, () => event(h));
      void h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'We meet on Thursdays.' } as ProcessEvent);
      await until(() => seen.free !== null);
      await settledPass(h);
      expect(seen.free).toBe(false);
      expect<[string, number | null]>([outcomes[0], atEnd]).toEqual(['withdrawn', reviewed]);
      // No attempt was opened, so nothing was sent; nothing is held for it either.
      expect([commits(), attempts(h), existsSync(join(bundle, 'notes/b.md'))]).toEqual([at, last, false]);
      expect([isHeld(h), h.strategy.getState().reviewWriteJournal ?? null, stops(h)]).toEqual([false, null, []]);
      if (h.coordinator.isHostQuiesced()) h.fw.resume();
      await writes(h, 'notes/c');
      expect([commits(), stops(h)]).toEqual([at + 1, []]);
    }, LONG);
  }

  test('a wait with no withdrawal: the write is sent once and credited', async () => {
    const h = await boot({ native: { v1Window: true, v1HoldTimeoutMs: 20_000 } });
    const at = commits();
    const seen = duringTheWait(h, 2_000, () => Bun.sleep(100));
    await writes(h, 'notes/a');
    expect([seen.free, commits(), stops(h)]).toEqual([false, at + 1, []]);
  }, LONG);

  for (const ids of [['notes/a', 'notes/b'], ['core/a', 'notes/b']]) {
    test(`withdrawn while a plan of ${ids.join(' and ')} waits: neither is published, nothing is staged, credited or held, and a later Review's write lands`, async () => {
      const h = await boot();
      const at = commits();
      plans(h, ids);
      const reviewed = h.strategy.getReviewedThroughSequence();
      let atEnd: number | null = null;
      const inFlight = h.coordinator.setReviewInFlight.bind(h.coordinator);
      h.coordinator.setReviewInFlight = on => { inFlight(on); if (!on && atEnd === null) atEnd = h.strategy.getReviewedThroughSequence(); };
      const seen = duringTheWait(h, 2_000, () => h.say('A question while the lock is held.'));
      void h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'We meet on Thursdays.' } as ProcessEvent);
      await until(() => seen.free !== null);
      await settledPass(h);
      expect<[boolean | null, number | null]>([seen.free, atEnd]).toEqual([false, reviewed]);
      expect([commits(), attempts(h), ...ids.map(id => existsSync(join(bundle, `${id}.md`)))]).toEqual([at, undefined, false, false]);
      expect([isHeld(h), h.strategy.getState().reviewWriteJournal ?? null, h.strategy.getState().pendingGeneration, stops(h)]).toEqual([false, null, null, []]);
      await writes(h, 'notes/c');
    }, LONG);
  }

  test('two interruptions in a row: the second waits, chat goes on, then the stop goes by itself and an independent write lands', async () => {
    const h = await boot();
    const before = commits();
    h.adapter.creates('notes/a');
    interruptAt('after-refs');
    await h.say('We meet on Thursdays.');
    // The first is settled at once. The same span is then reviewed again by itself, and interrupted again.
    await until(() => h.adapter.reviews >= 3 && h.adapter.plans.length === 0 && !isHeld(h));
    h.adapter.creates('notes/b');
    interruptAt('after-refs');
    await h.say('And on Fridays.');
    await until(() => isHeld(h) && h.adapter.plans.length === 0);
    await until(() => heldAs(h, 'review-client-lost') || heldAs(h, 'publication-repeated'));
    const [reviews, ticks] = [h.adapter.reviews, h.ticks()];
    await passes();
    expect(isHeld(h)).toBe(true);
    // Nothing is due yet: maintenance asks for no tick, and no Review is sent.
    expect([h.adapter.reviews, h.ticks()]).toEqual([reviews, ticks]);
    await h.say('A question while Review is stopped.');
    expect(isHeld(h)).toBe(true);
    await lifted(h);
    expect(h.ticks()).toBeGreaterThan(ticks);
    expect(heldAs(h, 'publication-repeated')).toBe(true);
    expect(h.notices.some(n => n.startsWith('bundle-publication-held-clear'))).toBe(true);
    await writes(h, 'notes/c');
    // Each landed once.
    expect(commits()).toBe(before + 3);
    expect(git('status', '--porcelain')).toBe('');
  }, 60_000);

  test('a rewritten main, and an adapter that answers again, are found without a restart or an operator', async () => {
    let h = await boot();
    await writes(h, 'notes/a');
    await h.stop();
    git('commit', '--no-verify', '-q', '--amend', '-m', 'Rewritten by the owner');
    h = await boot();
    await writes(h, 'notes/c');
    await h.stop();
    interruptAt('list-fails');
    h = await boot();
    await until(() => heldAs(h, 'adapter-unknown'));
    await passes();
    expect(isHeld(h)).toBe(true);
    await lifted(h);
    await writes(h, 'notes/b');
  }, 60_000);

  test('before each Review: a main rewritten since the last look is taken as it is, and the Review is paid for once', async () => {
    const h = await boot();
    await writes(h, 'notes/a');
    git('commit', '--no-verify', '-q', '--amend', '-m', 'Rewritten by the owner');
    const at = main();
    const reviews = h.adapter.reviews;
    h.adapter.creates('notes/b');
    await h.say('We meet on Thursdays.');
    // The look that ends just as main is rewritten may say so first; the next one, after its pause, settles it.
    await until(() => git('ls-tree', '--name-only', 'main', 'notes/b.md') !== '', () => { clock += 1_000; });
    await lifted(h);
    expect(git('rev-parse', 'main^')).toBe(at);
    expect(h.adapter.reviews - reviews).toBe(2);
  }, 60_000);

  test('a due look is work for maintenance only between turns, so no ordinary turn can be held for it; one tick does it', async () => {
    interruptAt('list-fails');
    const h = await boot({ maintenanceIntervalMs: 0 });
    await until(() => heldAs(h, 'adapter-unknown'));
    expect(h.cm.isReady()).toBe(true);
    clock += 20_000;
    expect(h.cm.getPendingWork()).toMatchObject({ description: 'Check of held Memory Review writes due' });
    const during: boolean[] = [];
    h.adapter.duringTurn = () => { during.push(h.cm.isReady()); };
    await h.say('A question.');
    expect(during).toEqual([true]);
    expect(isHeld(h)).toBe(true);
    // The look is not waited for by the pass, and does not ask for a second tick.
    const { ran, history } = await h.fw.maintenanceTick();
    expect([ran, history[0]?.agents[0]?.ticks, h.ticks()]).toEqual([true, 1, 1]);
    await until(() => !isHeld(h));
  }, 60_000);

  for (const restart of [false, true]) {
    test(`a write that OKFy answered and the Host's own check refused (the core on disk is not the confirmed one) stays while it is another one${restart ? ', also after a restart' : ''}; once exactly the published core is back the Host lifts it with no operator, no credit and no replay`, async () => {
      const stray = join(bundle, 'core/stray.md');
      // Once: the next publication meets the core as it is.
      let drifts = true;
      let h = await boot({ afterWrite: () => { if (drifts) writeFileSync(stray, page('A stray fictional file.')); drifts = false; } });
      h.adapter.creates('notes/a');
      await h.say('We meet on Thursdays.');
      await until(() => isHeld(h));
      expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ durable: true, cause: 'credit-not-finalized' });
      const [at, count] = [main(), commits()];
      if (restart) { await h.stop(); h = await boot(); }
      const { reviews } = h.adapter;
      for (let i = 0; i < 3; i++) { clock += 6 * 3_600_000; await passes(); }
      expect(isHeld(h)).toBe(true);
      expect(h.strategy.describeReviewWriteHold()).toMatchObject({ state: 'blocked', blockedReason: 'credit-not-finalized', ops: [{ status: 'confirmed' }] });
      // The Review that maintenance starts by itself once the stop is gone: its write is the next independent one.
      h.adapter.creates('notes/b');
      rmSync(stray);
      await lifted(h);
      expect([h.strategy.getReviewedThroughSequence(), main(), h.strategy.getState().reviewWriteJournal ?? null]).toEqual([0, at, null]);
      await until(() => h.strategy.getReviewedThroughSequence() > 0);
      await passes();
      expect([h.adapter.reviews, h.adapter.plans.length, isHeld(h)]).toEqual([reviews + 2, 0, false]);
      expect([git('rev-parse', 'main^'), commits()]).toEqual([at, count + 1]);
      expect(git('diff', '--name-only', at, 'main', '--', 'notes', 'core')).toBe('notes/b.md');
      // Two plans asked to publish, ever.
      expect(answered().filter(answer => answer === 'ready')).toHaveLength(2);
    }, 60_000);
  }

  test('a write that OKFy answered with another commit than the published one: the Host takes the commit on record, lifts the stop by itself and replays nothing', async () => {
    const h = await boot();
    const before = commits();
    h.adapter.creates('notes/a');
    interruptAt('wrong-commit');
    await h.say('We meet on Thursdays.');
    await until(() => h.adapter.plans.length === 0 && commits() === before + 1);
    await lifted(h);
    await writes(h, 'notes/b');
    expect([commits(), git('diff', '--name-only', `main~2`, 'main', '--', 'notes', 'core').split('\n')]).toEqual([before + 2, ['notes/a.md', 'notes/b.md']]);
  }, 60_000);

  test('an operator\'s reconciliation over a rewritten main: the Host has OKFy take that main, and writes go on', async () => {
    const h = await boot();
    await writes(h, 'notes/a');
    git('commit', '--no-verify', '-q', '--amend', '-m', 'Rewritten by the owner');
    // A hold with no attempt on record, as one made before `gitPublication` was on.
    const state = h.strategy.getState();
    const core = h.coordinator.confirmedDiskCore();
    const operationId = randomUUID();
    (h.strategy as unknown as { saveReviewWriteJournal(j: ReviewWriteJournal): void }).saveReviewWriteJournal({
      version: 2, planId: randomUUID(), createdAt: Date.now(), activeGeneration: state.activeGeneration.tag,
      reviewedThroughSequence: state.reviewedThroughSequence, proposedThroughSequence: state.reviewedThroughSequence,
      coreBefore: core.files.map(f => ({ relativePath: f.relativePath, sha256: digest(f.content) })), coreBeforeSha256: core.sha256,
      writer: h.coordinator.reviewWriterIdentity()!, state: 'blocked', blockedReason: 'uncertain-effect',
      ops: [{ conceptId: 'notes/b', mode: 'create', operationId, baseSha256: 'absent', requestSha256: digest('b'), status: 'uncertain' }],
    });
    h.coordinator.recordUnreconciledWrite({ conceptId: 'notes/b', operationId, reviewedThroughSequence: state.reviewedThroughSequence,
      durable: true, cause: 'uncertain-effect' });
    expect(await reconcile(h)).toMatchObject({ resolved: true, ops: [{ outcome: 'not-landed' }] });
    await lifted(h);
    await writes(h, 'notes/b');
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
        version: 2, attempt, operation_id: operation, request: hex('a', 64), ref: 'refs/heads/main', old: hex('1', 40), new: hex('2', 40),
        epoch: { old: hex('0', 40), new: hex('3', 40) }, memory: { length: 0, sha256: hex('b', 64) }, log: { length: 0, sha256: hex('b', 64) },
        plan: hex('c', 64), phase: 'intent', outcome: 'unknown' } as PublicationIntent;
      journal.open(attempt, operation);
      journal.record(attempt, intent);
      const held = (message: string, over = {}) => ({ error: 'E_MEMORY_UNCERTAIN', operation_id: operation, outcome: 'unknown', message, ...over });
      const known = 'contradictory evidence: the epoch names this attempt with another commit';
      const idle = { supported: async () => true, lost: () => false, status: async () => null, ledger: async () => { throw new Error('not asked'); }, reconcile: async () => 'refused' as const };
      const answers: Array<() => unknown> = [
        () => held('a writer, or a git child that outlived one, still holds the review lock'), () => held(`${known} (or so)`),
        () => held(known, { operation_id: randomUUID() }), () => held(known, { error: 'E_MEMORY_OPERATION' }),
        () => held("damaged: git has the intent's commit, or a part of it, but cannot read it"),
        () => held("mixed refs: the epoch says published, the branch's first-parent history lacks the commit"),
        () => null, () => { throw new Error('no answer'); },
        () => ({ outcome: 'published', intent: { ...intent, plan: hex('d', 64), phase: 'settled', outcome: 'published' } }),
      ];
      for (const answer of answers) {
        const found = await settlePublications(journal, { ...idle, recover: async () => answer() });
        expect([found.size, journal.outstanding().length]).toEqual([0, 1]);
      }
      expect(await settlePublications(journal, { ...idle, recover: async () => held(known) }))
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
