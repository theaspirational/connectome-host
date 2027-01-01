// OKFy's private directory (okfy.ts, publicationScratchPath) taken away while the Host runs: between two Reviews, while a plan is
// staged, and after its attempt was opened. A real framework with its own maintenance and v1 pressure, a real Chronicle store, and
// OKFy's real core and MCP adapter; only the provider is scripted. Needs OKFY_PUBLICATION_PYTHON (as
// bundle-memory-publication-scratch.test.ts). Fictional data only; no provider, network or credentials.
import { PROGRAMS } from './fixtures/programs.js';
import { extensionRequestHooks } from './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { AgentFramework, type Module, type ProcessEvent } from '@animalabs/agent-framework';
import { Membrane, type ProviderAdapter, type ProviderRequest, type ProviderResponse } from '@animalabs/membrane';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { BundleMemoryModule } from '../extensions/bundle-memory/module.js';
import { openReviewMemory, publicationScratchPath } from '../extensions/bundle-memory/okfy.js';
import type { PublicationAttempt } from '../extensions/bundle-memory/publication-journal.js';
import { BundleMemoryStrategy } from '../extensions/bundle-memory/strategy.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/types.js';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import {
  hostMembraneRegistry, PRIVATE_COMPLETION_EVIDENCE, registerPrivateAttemptView,
  type DeclaresPrivateCompletionEvidence, type PrivateCompletionEvidence,
} from '../src/private-provider-attempt.js';
import { recipeFormatter } from '../src/recipe-formatter.js';
import { validateRecipe } from '../src/recipe.js';

const PYTHON = process.env.OKFY_PUBLICATION_PYTHON ?? '';
if (PYTHON && !existsSync(PYTHON)) throw new Error('OKFY_PUBLICATION_PYTHON names no file');
const AGENT = 'Synthetic';
const MODEL = 'gpt-5.4';
const page = (body: string) => `---\ntype: Memory\ntitle: Synthetic\ndescription: Synthetic.\n---\n${body}\n`;
/** Two of them do not fit in one window: the second is the pressure under which the first is reviewed. */
const long = (mark: string) => `${mark}: ` + 'the fictional team moved the weekly meeting to the north room. '.repeat(6_000).slice(0, 110_000);

let root: string;
let bundle: string;
let scratch: string;
let clock = 0;
let realTmp: string | undefined, realTemp: string | undefined;
const open: Array<() => Promise<void>> = [];
/** What a case does at a point of a plan: once, or at each plan where it says so again itself. */
const at: { begun?: () => void; staged?: () => void; intent?: () => void; outcome?: () => void } = {};
const once = (point: keyof typeof at) => { const act = at[point]; delete at[point]; act?.(); return act !== undefined; };
/** The commits that provisioning made. */
let seeded = 0;

const env = () => ({ ...PROGRAMS, ...(process.platform === 'win32' ? { TEMP: join(root, 'tmp'), TMP: join(root, 'tmp') } : {}), HOME: root, TMPDIR: join(root, 'tmp'), LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
const git = (...args: string[]) => execFileSync('git', ['-C', bundle, ...args], { encoding: 'utf8', env: env(), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commits = () => Number(git('rev-list', '--count', 'main')) - seeded;
const has = (id: string) => existsSync(join(bundle, `${id}.md`));
const mode = (path: string) => lstatSync(path).mode & 0o7777;
const lose = () => rmSync(scratch, { recursive: true });
const child = () => Number(readFileSync(join(root, 'child'), 'utf8'));

/** The Review client as the extension opens it, and the points of a plan at which a case acts. */
async function reviewClient(coordinator: BundleMemoryCoordinator) {
  const memory = await openReviewMemory({ id: 'memory', command: '/bin/sh',
    args: ['-c', 'echo $$ > "$0"; exec "$@"', join(root, 'child'), PYTHON, '-B', '-m', 'okfy_mcp', 'serve', bundle], env: env(), requestTimeoutMs: 20_000 },
  { journal: () => coordinator.publications, scratch: publicationScratchPath(bundle), ledgerBeforeWrite: async () => await coordinator.ledgerBeforeWrite?.() ?? null });
  const openPlan = memory.openPlan!;
  memory.openPlan = async (...args) => {
    const plan = await openPlan(...args);
    // There is exactly this plan's clone.
    expect(readdirSync(scratch)).toEqual([expect.stringMatching(/^okfy-plan-[0-9a-f]{32}$/)]);
    once('begun');
    const { publish } = plan;
    plan.publish = (...rest) => { once('staged'); return publish(...rest); };
    return plan;
  };
  return memory;
}

/** Ordinary turns answer 'Acknowledged.'; a private Review round takes the next scripted reply. */
class Scripted implements ProviderAdapter, DeclaresPrivateCompletionEvidence {
  readonly name = 'scripted-scratch-loss';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly plans: string[] = [];
  ordinary = 0;
  normalized: unknown = null;
  /** The Host's own price of a request, once the Host is made. */
  estimate: (request: never) => number = () => 10;
  [PRIVATE_COMPLETION_EVIDENCE](response: ProviderResponse): PrivateCompletionEvidence | undefined {
    return typeof response.providerStopReason === 'string' ? { protocol: 'anthropic-messages', token: response.providerStopReason } : undefined;
  }
  supportsModel(): boolean { return true; }
  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    return this.answer(request, JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: ['none'] }));
  }
  async stream(request: ProviderRequest, callbacks: Parameters<ProviderAdapter['stream']>[1], options?: Parameters<ProviderAdapter['stream']>[2]): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    let reply = 'Acknowledged.';
    if (JSON.stringify(request.messages).includes('[Memory Review: private pass]')) {
      reply = this.plans.shift() ?? JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: [] });
    } else this.ordinary++;
    callbacks.onChunk?.(reply);
    return this.answer(request, reply);
  }
  private answer(request: ProviderRequest, reply: string): ProviderResponse {
    return { content: [{ type: 'text', text: reply }], stopReason: 'end_turn', providerStopReason: 'end_turn',
      usage: { inputTokens: this.normalized ? this.estimate(this.normalized as never) : 10, outputTokens: 10 }, model: request.model, rawRequest: request, raw: {} };
  }
  /** One Review that creates these pages: its read of them, then its plan. */
  creates(...ids: string[]): void {
    this.plans.push(
      JSON.stringify({ action: 'lookup', queries: [{ text: 'meetings' }], shows: ids }),
      JSON.stringify({ action: 'plan', summary: 'new notes', candidates: ['a fact'],
        updates: ids.map(path => ({ path, mode: 'create', baseSha256: 'absent', content: page(`Fictional ${path}.`) })) }));
  }
}

async function until(done: () => boolean, what: string, each: () => void = () => {}) {
  for (let i = 0; i < 1_500; i++) {
    if (done()) return;
    each();
    await Bun.sleep(10);
  }
  throw new Error(`it did not happen: ${what}`);
}

async function boot(nativeReview: Record<string, unknown> = {}) {
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath: bundle, dnaSha256: readDnaManifest(bundle).sha256, gitPublication: true, readBeforeWrite: { enabled: true },
    nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, v1Timeline: true, lookupReserveTokens: 0,
      reviewCeilingTokens: 100_000, ...nativeReview } }));
  const strategy = new BundleMemoryStrategy(coordinator, MODEL, () => Date.now() + clock);
  let opened = 0;
  const module = new BundleMemoryModule(coordinator, () => { opened++; return reviewClient(coordinator); });
  const inbox: Module = {
    name: 'inbox', start: async () => {}, stop: async () => {}, getTools: () => [],
    handleToolCall: async () => ({ success: false, error: 'none' }),
    onProcess: async (event: ProcessEvent) => event.type !== 'external-message' ? {} : {
      addMessages: [{ participant: 'User', content: [{ type: 'text', text: String((event as { content?: unknown }).content) }] }], requestInference: true },
  };
  const recipe = validateRecipe({ name: 'scratch-loss', agent: { name: AGENT, model: MODEL, provider: 'anthropic', systemPrompt: '', clock: false } });
  const adapter = new Scripted();
  adapter.estimate = request => (strategy as unknown as { nativeRequestEstimator: (r: never) => number }).nativeRequestEstimator(request);
  // As the extension sets it at tool isolation from the recipe's provider.
  coordinator.provider = 'anthropic';
  const guards = extensionRequestHooks({ requestGuards: [(raw, normalized) => coordinator.assertProviderPack(raw, normalized)] }) as
    { hooks: { beforeRequest(normalized: unknown, formatted: unknown): void } };
  const membrane = new Membrane(new LoggingProviderAdapter(adapter, join(root, 'calls.jsonl')), {
    hooks: { beforeRequest(normalized: unknown, formatted: unknown) { adapter.normalized = normalized; return guards.hooks.beforeRequest(normalized, formatted); } } as never,
    formatter: recipeFormatter(recipe, 'anthropic', MODEL), assistantParticipant: AGENT, registry: hostMembraneRegistry() });
  registerPrivateAttemptView(membrane);
  const errors: string[] = [];
  const fw = await AgentFramework.create({
    storePath: join(root, 'store'), membrane, maintenanceIntervalMs: 10, modules: [module, inbox],
    errorPolicy: { maxRetries: 0, onInferenceError: (e: Error) => { errors.push(e.message); return { retry: false as const }; } },
    agents: [{ ...buildFrameworkAgentConfig(recipe, AGENT, MODEL, strategy), contextBudgetTokens: 87_500, maxTokens: 13_125 }] });
  module.setFramework(fw);
  let stopped = false;
  open.push(async () => { if (!stopped) { stopped = true; await fw.stop(); } });
  const cm = fw.getAgent(AGENT)!.getContextManager();
  const journal = coordinator.publications!;
  const record = journal.record.bind(journal);
  journal.record = (attempt, value) => {
    const outcome = (value as { outcome?: unknown } | null)?.outcome !== 'unknown';
    if (outcome && once('outcome')) throw new Error('fixture: the outcome did not reach the store');
    record(attempt, value);
    if (!outcome) once('intent');
  };
  // OKFy has started, on the directory as it is, before a case does something to it.
  await coordinator.releasePublications?.();
  fw.start();
  const say = async (content: string, each?: () => void) => {
    const before = adapter.ordinary;
    fw.pushEvent({ source: 'fixture', type: 'external-message', content } as unknown as ProcessEvent);
    await until(() => adapter.ordinary > before && fw.getHostModeStatus().activeTurns === 0, 'the turn was answered', each);
  };
  return { coordinator, strategy, cm, adapter, errors, say, journal, opened: () => opened, held: () => coordinator.hasUnreconciledWrite(),
    attempts: () => [...(journal as unknown as { attempts: Map<string, PublicationAttempt> }).attempts.values()],
    row: (mark: string) => cm.getAllMessages().find(m => JSON.stringify(m.content).includes(`${mark}: `))!,
    kinds: () => strategy.getV1Timeline().map(e => e.kind) };
}
type Host = Awaited<ReturnType<typeof boot>>;

/** One explicit Review, asked again while maintenance is assessing one of its own. */
async function review(h: Host) {
  for (;;) {
    const outcome = await h.strategy.triggerMemoryReview();
    if (outcome.ok || !outcome.reason.includes('another native assessment is in progress')) return outcome;
    await Bun.sleep(10);
  }
}
/** The next Review, about something else, is one commit on what is there, credited, and in a directory as it should be. */
async function nextReviewWorks(h: Host) {
  const [before, old] = [commits(), git('rev-parse', 'main')];
  await h.say('LATER: another fictional day.');
  h.adapter.creates('notes/next');
  expect(await review(h)).toMatchObject({ ok: true, gitCommit: git('rev-parse', 'main') });
  expect([commits(), git('rev-parse', 'main^'), has('notes/next'), h.held(), h.journal.outstanding()]).toEqual([before + 1, old, true, false, []]);
  expect([mode(scratch), readdirSync(scratch)]).toEqual([0o700, []]);
  expect(git('status', '--porcelain')).toBe('');
}
/** The first long exchange, reviewed under the pressure of the second; `reviews`: how many Reviews ask for the same page. */
async function underPressure(h: Host, reviews = 1) {
  await h.say(long('HISTORY'));
  const [history, through] = [h.row('HISTORY'), h.cm.getAllMessages().at(-1)!.sequence];
  for (let i = 0; i < reviews; i++) h.adapter.creates('notes/a');
  // Time goes on, or the pause between two attempts would not end.
  await h.say(long('WAKE'), () => { clock += 100; });
  // The original is stored as it was, and the turn that waited was answered.
  expect(h.cm.getMessage(history.id)).toEqual(history);
  expect(h.errors).toEqual([]);
  return { fromSequence: history.sequence, throughSequence: through };
}

beforeEach(() => {
  if (!PYTHON) return;
  clock = 0;
  for (const point of Object.keys(at)) delete at[point as keyof typeof at];
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-scratch-loss-')));
  // The system's temporary directory is one of this case, and hands its setgid bit on.
  mkdirSync(join(root, 'tmp'), { mode: 0o700 });
  chmodSync(join(root, 'tmp'), 0o2700);
  realTmp = process.env.TMPDIR;
  realTemp = process.env.TEMP;
  process.env.TMPDIR = join(root, 'tmp');
  if (process.platform === 'win32') process.env.TEMP = process.env.TMP = process.env.TMPDIR;
  bundle = join(root, 'pack/bundle');
  mkdirSync(dirname(bundle));
  execFileSync(PYTHON, ['-B', join(import.meta.dir, 'fixtures/okfy-publication-stdio.py'), 'provision', bundle, resolve(import.meta.dir, '../extensions/bundle-memory/pilots')],
    { env: env(), stdio: ['ignore', 'ignore', 'inherit'] });
  scratch = publicationScratchPath(bundle);
  seeded = 0;
  seeded = commits();
  expect(dirname(scratch)).toBe(join(root, 'tmp'));
});
afterEach(async () => {
  if (!PYTHON) return;
  for (const stop of open.splice(0)) await stop().catch(() => {});
  if (realTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = realTmp;
  if (process.platform === 'win32') process.env.TEMP = process.env.TMP = realTemp;
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!PYTHON)('OKFy\'s private directory is lost, with the real OKFy', () => {
  test('between two Reviews: the second makes it again and publishes once, with the same Host and the same child', async () => {
    const h = await boot({ v1AutoStart: false, v1Timeline: false });
    await h.say('FIRST: a fictional day.');
    h.adapter.creates('notes/a');
    expect(await review(h)).toMatchObject({ ok: true });
    // The clone went with its plan, and the empty directory stays.
    expect([commits(), mode(scratch), readdirSync(scratch)]).toEqual([1, 0o700, []]);
    const [pid, opened] = [child(), h.opened()];
    lose();
    await nextReviewWorks(h);
    expect([child(), h.opened(), commits()]).toEqual([pid, opened, 2]);
    expect(h.attempts().map(a => a.intent?.phase)).toEqual(['settled', 'settled']);
    expect(git('log', '--format=%(trailers:key=Okfy-Operation,valueonly,separator=%x2C)', 'main').split('\n').filter(Boolean).sort())
      .toEqual(h.attempts().map(a => a.operationId).sort());
    expect([mode(join(root, 'tmp')), readdirSync(join(root, 'tmp'))]).toEqual([0o2700, [scratch.slice(join(root, 'tmp').length + 1)]]);
  }, 60_000);

  test('something else in its place is refused as it is, with nothing published; the next Review works once it is gone', async () => {
    const h = await boot({ v1AutoStart: false, v1Timeline: false });
    const [elsewhere, tip, pid] = [join(root, 'elsewhere'), git('rev-parse', 'main'), child()];
    mkdirSync(elsewhere, { mode: 0o700 });
    for (const [n, put] of [() => symlinkSync(elsewhere, scratch), () => { mkdirSync(scratch); chmodSync(scratch, 0o755); }].entries()) {
      lose();
      put();
      const [was, inode] = [mode(scratch), lstatSync(scratch).ino];
      await h.say(`DAY-${n}: a fictional day.`);
      h.adapter.creates('notes/a');
      expect(await review(h)).toMatchObject({ ok: false, reason: expect.stringContaining('mode 0700') });
      expect([mode(scratch), lstatSync(scratch).ino, readdirSync(elsewhere)]).toEqual([was, inode, []]);
      expect([git('rev-parse', 'main'), h.attempts(), h.held(), h.strategy.getReviewedThroughSequence()]).toEqual([tip, [], false, 0]);
      renameSync(scratch, join(root, `taken-${n}`));
      mkdirSync(scratch, { mode: 0o700 });
      chmodSync(scratch, 0o700);
    }
    lose();
    await nextReviewWorks(h);
    expect(child()).toBe(pid);
  }, 60_000);

  for (const [point, what] of [['begun', 'before its first step'], ['staged', 'with every step staged']] as const) {
    test(`while a plan is staged, ${what}, at every Review of a stretch: nothing is published or credited, the stretch is a gap, and the next Review works`, async () => {
      const h = await boot();
      const tip = git('rev-parse', 'main');
      let lost = 0;
      const again = () => { lost++; lose(); at[point] = again; };
      at[point] = again;
      const stretch = await underPressure(h, 4);
      delete at[point];
      h.adapter.plans.splice(0);
      expect(lost).toBeGreaterThanOrEqual(2);
      expect([git('rev-parse', 'main'), has('notes/a'), git('for-each-ref', 'refs/okfy'), git('status', '--porcelain')]).toEqual([tip, false, '', '']);
      // No attempt was opened: nothing is unknown.
      expect([h.attempts(), h.held(), h.strategy.getReviewWriteHold()]).toEqual([[], false, null]);
      expect(h.strategy.getV1Gaps()).toMatchObject([{ ...stretch, reason: 'review-failed', cause: expect.stringContaining('write-refused') }]);
      expect([h.kinds(), h.strategy.getReviewedThroughSequence()]).toEqual([['gap'], 0]);
      await nextReviewWorks(h);
      expect([has('notes/a'), h.kinds().filter(kind => kind === 'gap').length, h.strategy.getV1Gaps().length]).toEqual([false, 1, 1]);
    }, 60_000);

    test(`while a plan is staged, ${what}, once: the stretch is published once, with no gap, ${point === 'staged' ? 'by the same plan sent again' : 'by the next Review'}`, async () => {
      const h = await boot();
      at[point] = lose;
      const stretch = await underPressure(h, 2);
      // Two replies make a Review: a plan refused as a whole is sent once more, and the model is not asked again.
      expect([at[point], h.adapter.plans.length]).toEqual([undefined, point === 'staged' ? 2 : 0]);
      expect([commits(), has('notes/a'), h.held(), h.attempts().map(a => a.intent?.phase)]).toEqual([1, true, false, ['settled']]);
      expect(h.strategy.getV1Timeline()).toMatchObject([{ kind: 'credited', ...stretch }]);
      expect(h.strategy.getV1Gaps()).toEqual([]);
    }, 60_000);
  }

  test('after the attempt was opened, with everything else in order: the publication goes on and is credited', async () => {
    const h = await boot({ v1AutoStart: false, v1Timeline: false });
    await h.say('FIRST: a fictional day.');
    at.intent = lose;
    h.adapter.creates('notes/a');
    expect(await review(h)).toMatchObject({ ok: true, gitCommit: git('rev-parse', 'main') });
    expect([at.intent, commits(), has('notes/a'), h.held()]).toEqual([undefined, 1, true, false]);
    await nextReviewWorks(h);
  }, 60_000);

  for (const [point, landed] of [['intent', false], ['outcome', true]] as const) {
    test(`after the attempt was opened, and OKFy killed ${landed ? 'after' : 'before'} the refs moved: held as unknown, settled by OKFy's evidence alone, and the turn that waits reviews the stretch again`, async () => {
      const h = await boot();
      const pid = child();
      let unknown: unknown;
      at[point] = () => { process.kill(pid, 'SIGKILL'); lose(); };
      const inner = h.strategy as unknown as { releaseSettledPublications(): Promise<unknown> };
      const release = inner.releaseSettledPublications.bind(inner);
      // What the Host holds when it first looks at what is left: the directory is gone, and that decided nothing.
      inner.releaseSettledPublications = () => {
        if (at[point] === undefined && h.held()) unknown ??= [h.journal.outstanding().map(a => [a.withdrawn, a.intent?.outcome]), existsSync(scratch), commits()];
        return release();
      };
      const stretch = await underPressure(h);
      await until(() => !h.held(), 'the stop was lifted', () => { clock += 1_000; });
      expect(unknown).toEqual([[[false, 'unknown']], false, landed ? 1 : 0]);
      expect(child()).not.toBe(pid);
      expect(h.attempts().map(a => a.intent?.outcome)).toEqual([landed ? 'published' : 'not-published']);
      expect([commits(), has('notes/a')]).toEqual(landed ? [1, true] : [0, false]);
      // This recipe writes no timeline page, which is what the credit would be taken from (bundle-memory-reviewed-boundary.test.ts).
      expect([h.strategy.getV1Gaps(), h.kinds(), h.strategy.getReviewedThroughSequence()]).toEqual([[], ['credited'], stretch.throughSequence]);
      await nextReviewWorks(h);
      expect(has('notes/a')).toBe(landed);
    }, 60_000);
  }
});
