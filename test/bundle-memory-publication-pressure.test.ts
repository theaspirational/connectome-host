// gitPublication under v1 context pressure (v1Window + v1AutoStart): the window moves past a publication that is not
// settled, and a later proof of it credits exactly its own stretch, once.
//
// A real framework, its budget hold and its own maintenance, a real Chronicle store that is reopened, a real Git bundle,
// and a scripted provider. The OKFy child is scripted (fixtures/okfy-plan-stdio.py): it keeps the plan contract
// (publication-plan.ts) over plain Git, and `okfy.locked` stands for another writer that holds OKFy's review lock. Fictional data only.
import { extensionRequestHooks } from './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, type Module, type ProcessEvent } from '@animalabs/agent-framework';
import { Membrane, type ProviderAdapter, type ProviderRequest, type ProviderResponse } from '@animalabs/membrane';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { BundleMemoryModule } from '../extensions/bundle-memory/module.js';
import { openReviewMemory } from '../extensions/bundle-memory/okfy.js';
import { REVIEW_WRITE_UNCERTAIN_CLEAR_KIND, reviewPassNotice, reviewPassText } from '../extensions/bundle-memory/notices/review-pass-notice.js';
import { readReviewWriteJournal, storedStateFault, BundleMemoryStrategy } from '../extensions/bundle-memory/strategy.js';
import { resolveBundleMemoryConfig, type ReviewWriteJournal, type V1TimelineCredited } from '../extensions/bundle-memory/types.js';
import { readV1Timeline } from '../extensions/bundle-memory/timeline-read.js';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import {
  hostMembraneRegistry, PRIVATE_COMPLETION_EVIDENCE, registerPrivateAttemptView,
  type DeclaresPrivateCompletionEvidence, type PrivateCompletionEvidence,
} from '../src/private-provider-attempt.js';
import { recipeFormatter } from '../src/recipe-formatter.js';
import { holdLateReviews } from './fixtures/hold-late-reviews.js';
import { validateRecipe } from '../src/recipe.js';

const AGENT = 'Synthetic';
const FAILED = 'bundle-native-review-failed';
const page = (body: string) => `---\ntype: Memory\ntitle: Synthetic\ndescription: Synthetic.\n---\n${body}\n`;
/** About 38k tokens each as a request: two of them are over the 70k admission of a 100k context limit, one is well inside. */
const long = (mark: string, chars = 110_000) => `${mark}: ` + 'the fictional team moved the weekly meeting to the north room. '.repeat(6_000).slice(0, chars);

let root: string;
let bundle: string;
let clock = 0;
const open: Array<() => Promise<void>> = [];
const gitEnv = () => ({ PATH: '/usr/bin:/bin', HOME: root, LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
const git = (args: string[], input?: string) => execFileSync('git', ['-C', bundle, ...args], { encoding: 'utf8', input,
  env: gitEnv(), stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const commits = () => Number(git(['rev-list', '--count', 'main']));

/** Outlives a Host start, as the bundle and OKFy's lock do. */
const okfy = {
  /** One entry a publication: where it is interrupted, or null. */
  set faults(next: Array<'before-refs' | 'after-refs' | 'core-drifts' | 'step-refused' | 'step-refused-frontmatter' | 'refuse-after-ready' | null>) { writeFileSync(join(root, 'faults'), JSON.stringify(next)); },
  set locked(on: boolean) { if (on) writeFileSync(join(root, 'locked'), ''); else rmSync(join(root, 'locked'), { force: true }); },
  /** How many plans OKFy was asked to publish. */
  get writes() { return readFileSync(join(root, 'calls'), 'utf8').split('\n').filter(line => line.includes('"okfy_plan_publish"')).length; },
};

const reviewClient = (coordinator: BundleMemoryCoordinator) => openReviewMemory({
  id: 'memory', command: '/usr/bin/python3', args: ['-B', join(import.meta.dir, 'fixtures/okfy-plan-stdio.py'), 'serve', bundle],
  env: { ...gitEnv(), FAULTS: join(root, 'faults'), LOCKED: join(root, 'locked'), CALLS: join(root, 'calls') }, requestTimeoutMs: 30_000,
}, { journal: () => coordinator.publications, scratch: join(root, 'scratch'), ledgerBeforeWrite: async () => await coordinator.ledgerBeforeWrite?.() ?? null });

/** Ordinary turns answer 'Acknowledged.'; a private Review round takes the next scripted reply. */
class Scripted implements ProviderAdapter, DeclaresPrivateCompletionEvidence {
  readonly name = 'scripted-publication-pressure';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly plans: string[] = [];
  readonly ordinary: ProviderRequest[] = [];
  reviews = 0;
  late = 0;
  /** The requests of the private Review rounds, and what a late pass is answered, first the next one. */
  readonly reviewed: ProviderRequest[] = [];
  readonly lateReplies: string[] = [];
  readonly lateRequests: ProviderRequest[] = [];
  /** The normalized request on its way: its own estimate is the usage reported, or AF would learn that requests are tiny. */
  normalized: unknown = null;
  /** The Host's own price of a request, once the Host is made. */
  estimate: (request: never) => number = () => 10;
  [PRIVATE_COMPLETION_EVIDENCE](response: ProviderResponse): PrivateCompletionEvidence | undefined {
    return typeof response.providerStopReason === 'string' ? { protocol: 'anthropic-messages', token: response.providerStopReason } : undefined;
  }
  supportsModel(): boolean { return true; }
  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.late++;
    this.lateRequests.push(request);
    return this.answer(request, this.lateReplies.shift() ?? JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: ['none'] }));
  }
  async stream(request: ProviderRequest, callbacks: Parameters<ProviderAdapter['stream']>[1], options?: Parameters<ProviderAdapter['stream']>[2]): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    let reply = 'Acknowledged.';
    if (JSON.stringify(request.messages).includes('[Memory Review: private pass]')) {
      this.reviews++;
      this.reviewed.push(request);
      reply = this.plans.shift() ?? JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: [] });
    } else this.ordinary.push(request);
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

/** A whole Host over the same store and bundle. Its ordinary requests hold 70,000 tokens: 80% of the limit. */
async function boot(nativeReview: Record<string, unknown> = {}) {
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath: bundle, dnaSha256: readDnaManifest(bundle).sha256, gitPublication: true, readBeforeWrite: { enabled: true },
    nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, v1Timeline: true, lookupReserveTokens: 0,
      reviewCeilingTokens: 100_000, ...nativeReview } }));
  const strategy = new BundleMemoryStrategy(coordinator, 'gpt-5.4', () => Date.now() + clock);
  const module = new BundleMemoryModule(coordinator, async () => reviewClient(coordinator));
  const inbox: Module = {
    name: 'inbox', start: async () => {}, stop: async () => {}, getTools: () => [],
    handleToolCall: async () => ({ success: false, error: 'none' }),
    onProcess: async (event: ProcessEvent) => (event.type as string) === 'fixture-edit'
      ? { editMessages: [{ messageId: (event as unknown as { id: string }).id as never, content: [{ type: 'text', text: 'Edited afterwards.' }] }] }
      : event.type !== 'external-message' ? {} : {
          addMessages: [{ participant: 'User', content: [{ type: 'text', text: String((event as { content?: unknown }).content) }] }],
          requestInference: true },
  };
  const recipe = validateRecipe({ name: 'publication-pressure', agent: { name: AGENT, model: 'gpt-5.4', provider: 'anthropic', systemPrompt: '', clock: false } });
  const adapter = new Scripted();
  adapter.estimate = request => (strategy as unknown as { nativeRequestEstimator: (r: never) => number }).nativeRequestEstimator(request);
  // As the extension sets it at tool isolation from the recipe's provider.
  coordinator.provider = 'anthropic';
  const guards = extensionRequestHooks({ requestGuards: [(raw, normalized) => coordinator.assertProviderPack(raw, normalized)] }) as
    { hooks: { beforeRequest(normalized: unknown, formatted: unknown): void } };
  const membrane = new Membrane(new LoggingProviderAdapter(adapter, join(root, 'calls.jsonl')), {
    hooks: { beforeRequest(normalized: unknown, formatted: unknown) { adapter.normalized = normalized; return guards.hooks.beforeRequest(normalized, formatted); } } as never,
    formatter: recipeFormatter(recipe, 'anthropic', 'gpt-5.4'), assistantParticipant: AGENT, registry: hostMembraneRegistry() });
  registerPrivateAttemptView(membrane);
  const errors: string[] = [];
  const fw = await AgentFramework.create({
    storePath: join(root, 'store'), membrane, maintenanceIntervalMs: 10, modules: [module, inbox],
    errorPolicy: { maxRetries: 0, onInferenceError: (e: Error) => { errors.push(e.message); return { retry: false as const }; } },
    agents: [{ ...buildFrameworkAgentConfig(recipe, AGENT, 'gpt-5.4', strategy), contextBudgetTokens: 87_500, maxTokens: 4_000 }] });
  const notices: Array<{ kind: string; message: string; data?: Record<string, unknown> }> = [];
  const sink = fw.notifyOps.bind(fw);
  fw.notifyOps = (kind, agent, message, data) => { notices.push({ kind, message, ...(data ? { data } : {}) }); sink(kind, agent, message, data); };
  module.setFramework(fw);
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await fw.stop(); } };
  open.push(stop);
  const cm = fw.getAgent(AGENT)!.getContextManager();
  fw.start();
  const push = (event: Record<string, unknown>) => fw.pushEvent({ source: 'fixture', ...event } as unknown as ProcessEvent);
  const idle = () => fw.getHostModeStatus().activeTurns === 0;
  const say = async (content: string) => {
    const before = adapter.ordinary.length;
    push({ type: 'external-message', content });
    await until(() => adapter.ordinary.length > before && idle(), 'the turn was answered');
  };
  const row = (mark: string) => cm.getAllMessages().find(m => JSON.stringify(m.content).includes(`${mark}: `))!;
  return { coordinator, strategy, fw, cm, adapter, notices, errors, stop, push, say, row,
    journal: coordinator.publications!, held: () => coordinator.hasUnreconciledWrite(),
    gaps: () => strategy.getV1Gaps(), timeline: () => strategy.getV1Timeline(),
    credited: () => strategy.getV1Timeline().filter((e): e is V1TimelineCredited => e.kind === 'credited') };
}
type Host = Awaited<ReturnType<typeof boot>>;

/** One explicit Review, asked again while maintenance is assessing one of its own. */
async function reviews(h: Host) {
  for (;;) {
    const outcome = await h.strategy.triggerMemoryReview();
    if (outcome.ok || !outcome.reason.includes('another native assessment is in progress')) return outcome;
    await Bun.sleep(10);
  }
}
/** Many maintenance passes at the present time, and as many after every pause of the Host is over. */
async function passes() {
  await Bun.sleep(100);
  clock += 700_000;
  await Bun.sleep(150);
}
/** The lock is gone; time goes on until the Host has lifted its stop by itself. */
async function settles(h: Host) {
  okfy.locked = false;
  await until(() => !h.held(), 'the stop was lifted', () => { clock += 1_000; });
}
/** The first long exchange, then a wake that does not fit beside it: the pressure Review's publication is interrupted. */
async function interrupted(h: Host, faults: Array<'before-refs' | 'after-refs' | 'core-drifts' | null>, ids = ['notes/a']) {
  await h.say(long('HISTORY'));
  const reply = h.cm.getAllMessages().at(-1)!;
  okfy.locked = true;
  okfy.faults = faults;
  h.adapter.creates(...ids);
  await h.say(long('WAKE'));
  return { from: h.row('HISTORY').sequence, through: reply.sequence };
}
const toldTimeline = (h: Host) => JSON.stringify(readV1Timeline({ entries: h.timeline(), paused: null }, { from: '2020-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' }));
const planOf = (h: Host) => h.strategy.getReviewWriteHold() as ReviewWriteJournal;

beforeEach(() => {
  clock = 0;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-publication-pressure-')));
  bundle = join(root, 'bundle');
  writeFileSync(join(root, 'calls'), '');
  for (const dir of ['dna', 'core', 'notes', 'meta']) mkdirSync(join(bundle, dir), { recursive: true });
  writeFileSync(join(bundle, 'dna/10-fixture.md'), 'Synthetic DNA.\n');
  writeFileSync(join(bundle, 'core/standing.md'), page('A fictional test team.'));
  writeFileSync(join(bundle, 'meta/memory.jsonl'), '');
  writeFileSync(join(bundle, 'log.md'), '# Log\n');
  git(['init', '-q', '-b', 'main']);
  git(['add', '-A']);
  git(['commit', '-qm', 'Synthetic seed']);
});
afterEach(async () => {
  for (const stop of open.splice(0)) await stop().catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

describe('gitPublication under context pressure', () => {
  test('the window moves past the unsettled publication as an ordinary gap, the attempt stays held over a restart, and its later proof credits exactly that stretch once', async () => {
    let h = await boot({ v1GapReview: true });
    const { from, through } = await interrupted(h, ['after-refs']);
    const history = h.row('HISTORY');

    // The turn that waited was answered, in a window that starts at it. Nothing is credited or lost.
    expect(JSON.stringify(h.adapter.ordinary.at(-1)!.messages)).not.toContain('HISTORY: ');
    expect(h.strategy.getAnchor()).toBe(h.row('WAKE').sequence);
    expect(h.gaps()).toMatchObject([{ fromSequence: from, throughSequence: through, reason: 'write-unconfirmed', cause: 'publication-unsettled' }]);
    expect(h.notices.filter(n => n.kind === FAILED).map(n => n.data)).toMatchObject([
      { outcome: 'gap', cause: 'write-unconfirmed', detail: 'publication-unsettled', fromSequence: from, throughSequence: through }]);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect(h.cm.getMessage(history.id)).toEqual(history);
    expect(h.errors).toEqual([]);
    // The open plan: the bounds of its origin and one digest beside them; no second bounds, model or text.
    const sha256 = planOf(h).sourceSha256!;
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(planOf(h).origin).toMatchObject({ fromSequence: from, throughSequence: through });
    expect(planOf(h)).not.toHaveProperty('source');
    expect(JSON.stringify(planOf(h))).not.toMatch(/gpt-5\.4|HISTORY|fictional team/);

    // It was the 80% admission of the assembled request that found no room.
    expect(h.strategy.getLastOrdinaryAdmission()).toMatchObject({ capTokens: 70_000 });
    expect(h.notices.some(n => n.data?.code === 'ordinary-admission-held' && n.data.basis !== 'ordinary-room')).toBe(true);

    // Unknown stays unknown, however often it is looked at.
    await passes();
    expect(h.held()).toBe(true);
    expect(h.journal.outstanding()).toHaveLength(1);
    expect(h.credited()).toEqual([]);
    await h.stop();
    h = await boot({ v1GapReview: true });
    await passes();
    expect([h.held(), h.journal.outstanding().length, h.credited().length]).toEqual([true, 1, 0]);
    await h.say('SMALL: a question while the stop stands.');
    expect(planOf(h).sourceSha256).toBe(sha256);
    const plan = structuredClone(planOf(h));

    await settles(h);
    await passes();
    const gap = h.timeline().find(e => e.kind === 'gap')!;
    expect(h.credited()).toMatchObject([{ fromSequence: from, throughSequence: through, handoff: null,
      writes: [{ path: 'notes/a', mode: 'create', commit: git(['rev-parse', 'main']) }],
      late: { gap: gap.ordinal, settled: true } }]);
    // The model is not recorded, and none is put in its place; the digest went with the plan.
    expect(h.credited()[0]!.late).not.toHaveProperty('model');
    expect(JSON.stringify([h.strategy.getState(), h.timeline(), h.notices])).not.toContain(sha256);
    expect(h.strategy.getReviewWriteHold()).toBeNull();
    // What the operator and the resident read says what happened: the Host's own settlement, no new Review.
    const cleared = h.notices.filter(n => n.kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND);
    expect(cleared.map(n => n.data)).toMatchObject([{ byHost: true, stretch: 'credited' }]);
    const told = reviewPassText(reviewPassNotice(cleared[0]!.kind, cleared[0]!.data)!);
    expect(told).toContain('settled by the host itself');
    expect(told).toContain('no new Review was made');
    expect(told).toContain('credits exactly the stretch');
    expect(told).not.toMatch(/operator reconciliation|nothing was credited|reviewed again/);
    const read = toldTimeline(h);
    expect(read).toContain('its Review had been made, but its writes were not proven published. They were proven later: see [h1].');
    expect(read).toContain('reviewed before the window moved past it, credited later');
    expect(read).toContain('by a model that is not recorded (unknown)');
    expect(read).not.toMatch(/gpt-5\.4|NOT REVIEWED|reviewed late|reviewed later|Late Review/);
    expect(h.timeline()).toHaveLength(2);
    // The gap stays as recorded, the frontier did not jump, nothing was sent again, and no late Review was paid for it.
    expect(h.gaps()).toHaveLength(1);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect([okfy.writes, commits(), h.adapter.late]).toEqual([1, 2, 0]);

    // The same plan again finds its stretch answered; a restart adds nothing.
    const credit = (host: Host) => (host.strategy as unknown as { publishedCredit(j: ReviewWriteJournal, l: Map<string, string>): unknown })
      .publishedCredit(plan, new Map([[plan.ops[0]!.operationId, git(['rev-parse', 'main'])]]));
    expect(credit(h)).toBeNull();
    await h.stop();
    h = await boot({ v1GapReview: true });
    await passes();
    expect(h.timeline()).toHaveLength(2);
    expect(credit(h)).toBeNull();
    expect([okfy.writes, commits(), h.adapter.late]).toEqual([1, 2, 0]);
  }, 60_000);

  // `credited` false: published, but another live core was met, so the later proof credits nothing and the last saved Review is still the earlier one.
  for (const { paged, credited, name } of [
    { paged: true, credited: true, name: 'a plan with its page, credited by its later proof: the reason an earlier Review left is not told of it' },
    { paged: false, credited: true, name: 'a plan without its page, credited by its later proof: the reason an earlier Review left is not told of it' },
    { paged: true, credited: false, name: 'a published plan whose stop is lifted without credit: the reason stays the one of the last saved Review' },
  ]) {
    test(`v1TimelineFiles: ${name}`, async () => {
      mkdirSync(join(bundle, 'meta'), { recursive: true });
      writeFileSync(join(bundle, 'meta/extraction-plan.md'), '---\ntype: Meta\ntypes:\n- Memory\n- timeline\n---\nSynthetic.\n');
      git(['add', '-A']);
      git(['commit', '-qm', 'Synthetic: declare the timeline type']);
      const h = await boot({ v1TimelineFiles: true });
      // What a Review is given alone: no stored time can be read, as long as `untimed`.
      let untimed = true;
      type Rows = { getAll(): object[] };
      const st = h.strategy as unknown as { startReviewPass(mode: string, ctx: { messageStore: Rows }, ...rest: unknown[]): unknown };
      const startReviewPass = st.startReviewPass.bind(h.strategy);
      st.startReviewPass = (mode, ctx, ...rest) => startReviewPass(mode, !untimed ? ctx : { ...ctx, messageStore: new Proxy(ctx.messageStore, {
        get: (target, key) => {
          const value = Reflect.get(target, key);
          return key === 'getAll' ? () => target.getAll().map(m => ({ ...m, timestamp: new Date(NaN) }))
            : typeof value === 'function' ? value.bind(target) : value;
        } }) }, ...rest);
      const missing = () => h.strategy.getV1TimelineStatus().timelinePageMissing;
      await h.say('SMALL: a first question.');
      expect(await reviews(h)).toMatchObject({ ok: true, timelinePageMissing: 'invalid-start-and-end' });
      expect(missing()).toBe('invalid-start-and-end');

      untimed = !paged;
      const { from, through } = await interrupted(h, [credited ? 'after-refs' : 'core-drifts']); // one publication, with or without the page
      expect(h.gaps()).toMatchObject([{ fromSequence: from, throughSequence: through, cause: credited ? 'publication-unsettled' : 'uncertain-write' }]);
      // Not settled: the last saved Review is still the first one, and nothing more is credited.
      expect([missing(), h.credited().length]).toEqual(['invalid-start-and-end', 1]);
      if (!credited) git(['checkout', '-q', 'HEAD', '--', 'core']);
      await settles(h);
      await passes();
      expect([okfy.writes, commits()]).toEqual([1, 3]);
      expect(h.errors).toEqual([]);
      if (!credited) {
        expect([missing(), h.credited().length, h.gaps().length]).toEqual(['invalid-start-and-end', 1, 1]);
        return;
      }
      expect(h.credited()).toHaveLength(2);
      const { writes, late } = h.credited()[1]!;
      expect(late).toMatchObject({ settled: true });
      expect(writes.map(w => w.path.replace(/^notes\/timeline\/.*/, 'the page'))).toEqual(paged ? ['notes/a', 'the page'] : ['notes/a']);
      expect(missing()).toBeUndefined();
    }, 60_000);
  }

  test('nothing moves while there is room; under pressure only the plan\'s own stretch is credited later, the rows after it stay a gap', async () => {
    const h = await boot();
    await h.say(long('HISTORY'));
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    okfy.locked = true;
    okfy.faults = ['after-refs'];
    h.adapter.creates('notes/a');
    expect(await reviews(h)).toMatchObject({ ok: false, writeOutcome: 'unknown' });
    for (const n of [1, 2, 3]) await h.say(`SMALL-${n}: still room.`);
    await passes();
    expect([h.held(), h.strategy.getAnchor(), h.gaps().length, h.timeline().length]).toEqual([true, 0, 0, 0]);
    const last = h.cm.getAllMessages().at(-1)!.sequence;

    await h.say(long('WAKE'));
    const from = h.row('HISTORY').sequence;
    const rest = h.row('SMALL-1').sequence;
    expect(h.gaps()).toMatchObject([
      { fromSequence: from, throughSequence: through, cause: 'publication-unsettled' },
      { fromSequence: rest, throughSequence: last, cause: 'publication-unsettled' }]);
    expect(h.strategy.getAnchor()).toBe(h.row('WAKE').sequence);
    await settles(h);
    expect(h.credited()).toMatchObject([{ fromSequence: from, throughSequence: through }]);
    expect(h.timeline().map(e => e.kind)).toEqual(['gap', 'gap', 'credited']);
    expect(h.errors).toEqual([]);
  }, 60_000);

  for (const at of ['the start of the Host', 'the next Review']) {
    test(`recovered at ${at}, with proposals pending and no operator: the next Review writes something else`, async () => {
      let h = await boot({ v1AutoStart: false, v1Timeline: false });
      await h.say('HISTORY: a fictional day.');
      const row = `${JSON.stringify({ event: 'proposal', id: 'pending-one' })}\n`;
      appendFileSync(join(bundle, 'meta/memory.jsonl'), row);
      okfy.locked = true;
      okfy.faults = ['after-refs'];
      h.adapter.creates('notes/a');
      expect(await reviews(h)).toMatchObject({ ok: false, writeOutcome: 'unknown' });
      await h.stop();
      const landed = git(['rev-parse', 'main']);
      if (at === 'the start of the Host') okfy.locked = false;
      h = await boot({ v1AutoStart: false, v1Timeline: false });
      if (at === 'the next Review') {
        // The look at the start met the lock, and its pause is not over: time stands still here.
        await until(() => h.notices.some(n => n.kind === 'bundle-publication-held'), 'the first look ended');
        expect([h.held(), h.journal.outstanding().length]).toEqual([true, 1]);
        okfy.locked = false;
      } else {
        await until(() => !h.held(), 'the stop was lifted at the start');
        expect([h.adapter.reviews, okfy.writes, existsSync(join(bundle, 'notes/a.md'))]).toEqual([0, 1, true]);
      }
      h.adapter.creates('notes/b');
      expect(await reviews(h)).toMatchObject({ ok: true, gitCommit: git(['rev-parse', 'main']) });
      expect([git(['rev-parse', 'main^']), commits(), okfy.writes, h.held()]).toEqual([landed, 3, 2, false]);
      expect(readFileSync(join(bundle, 'meta/memory.jsonl'), 'utf8').endsWith(row)).toBe(true);
      expect(h.notices.filter(n => n.kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND).map(n => n.data)).toMatchObject([{ byHost: true }]);
    }, 60_000);
  }

  // The Timeline continuity of v1Handoff over a stretch that only a later proof credits: that proof has no text of the
  // Review, so the stretch lacks its record, and the record is all that is made for it.
  test('v1Handoff: a stretch credited by its later proof gets its missing record and nothing else, once; the next window is reviewed with that record', async () => {
    const RECORD = 'RECORD-ONE: the fictional team meets in the north room.';
    let h = await boot({ v1Handoff: true });
    h.adapter.lateReplies.push(JSON.stringify({ handoff: RECORD }));
    const { from, through } = await interrupted(h, ['after-refs']);
    // While nobody knows what was published, nothing is recovered or reviewed.
    await passes();
    expect([h.held(), h.adapter.late, h.credited().length]).toEqual([true, 0, 0]);
    expect(h.strategy.getV1RecoveryStatus()).toMatchObject({ need: 'review', fromSequence: from, throughSequence: through });

    await settles(h);
    await until(() => h.credited().length === 2, 'the record was recovered', () => { clock += 1_000; });
    await passes();
    const gap = h.timeline()[0]!;
    expect(h.timeline().map(e => e.kind)).toEqual(['gap', 'credited', 'credited']);
    expect(h.credited()).toMatchObject([
      { fromSequence: from, throughSequence: through, handoff: null, late: { gap: gap.ordinal, settled: true } },
      { fromSequence: from, throughSequence: through, handoff: RECORD, writes: [], recovered: { entry: gap.ordinal } }]);
    // One text request, no second Review, publication or commit; the frontier did not move.
    expect(h.adapter.late).toBe(1);
    expect(JSON.stringify(h.adapter.lateRequests[0])).toContain('HISTORY: ');
    expect([okfy.writes, commits(), h.gaps().length, h.strategy.getReviewedThroughSequence()]).toEqual([1, 2, 1, 0]);
    expect(h.strategy.getV1RecoveryStatus()).toBeNull();
    expect(toldTimeline(h)).toContain('Only the timeline record of [h0], written later');

    // The saved record is part of the state every start and the initial baseline check.
    const { state, sequence } = { state: h.strategy.getState(), sequence: 1_000_000 };
    expect(state.v1TimelineRecords).toMatchObject([{ throughSequence: through, text: RECORD }]);
    expect(storedStateFault(state as never, sequence)).toBeNull();
    expect(storedStateFault({ ...state, v1TimelineRecords: [{ throughSequence: through + 1, text: 'x' }] } as never, sequence)).toBe('Invalid stored Timeline records');
    expect(storedStateFault({ ...state, v1Recovery: { wrote: [-1] } } as never, sequence)).toBe('Invalid stored Timeline recovery account');

    await h.stop();
    h = await boot({ v1Handoff: true });
    const outcome = await reviews(h);
    expect(outcome).toMatchObject({ ok: true });
    expect(JSON.stringify(h.adapter.reviewed[0]!.messages)).toContain(RECORD);
    expect([h.adapter.late, okfy.writes, commits()]).toEqual([0, 1, 2]);
    expect(h.errors).toEqual([]);
  }, 60_000);

  // Two corrections, each for another cause, and only while the whole plan is known to have had no effect.
  test('a plan refused twice, each time for another cause, is corrected twice and published once; the same cause twice, or an unknown effect, is not asked about again', async () => {
    const h = await boot();
    const plan = (id: string) => JSON.stringify({ action: 'plan', summary: 'new notes', candidates: ['a fact'],
      updates: [{ path: id, mode: 'create', baseSha256: 'absent', content: page(`Fictional ${id}.`) }] });
    const attempts = () => (h.journal as unknown as { attempts: Map<string, unknown> }).attempts.size;
    await h.say('SMALL: a first question.');
    okfy.faults = ['step-refused', 'step-refused-frontmatter'];
    h.adapter.creates('notes/a');
    h.adapter.plans.push(plan('notes/a'), plan('notes/a'));
    expect(await reviews(h)).toMatchObject({ ok: true, nativeCorrection: 'write-refused-okfy-e-unknown-type,write-refused-okfy-e-frontmatter',
      gitCommit: git(['rev-parse', 'main']) });
    expect([h.adapter.plans.length, okfy.writes, commits(), attempts(), h.held()]).toEqual([0, 1, 2, 1, false]);

    await h.say('SMALL: a second question.');
    okfy.faults = ['step-refused', 'step-refused'];
    h.adapter.creates('notes/b');
    h.adapter.plans.push(plan('notes/b'), plan('notes/b'));
    expect(await reviews(h)).toMatchObject({ ok: false, nativeCorrection: 'write-refused-okfy-e-unknown-type' });
    expect([h.adapter.plans.length, okfy.writes, commits(), attempts(), h.held()]).toEqual([1, 1, 2, 1, false]);

    h.adapter.plans.length = 0;
    okfy.locked = true;
    okfy.faults = ['after-refs'];
    h.adapter.creates('notes/b');
    h.adapter.plans.push(plan('notes/b'));
    const unknown = await reviews(h);
    expect(unknown).toMatchObject({ ok: false, writeOutcome: 'unknown' });
    expect(unknown).not.toHaveProperty('nativeCorrection');
    expect([h.adapter.plans.length, okfy.writes, attempts(), h.held()]).toEqual([1, 2, 2, true]);
    okfy.locked = false;
  }, 60_000);

  test('settled before any pressure: no gap, so no credit; the stretch is still open', async () => {
    const h = await boot();
    await h.say(long('HISTORY'));
    okfy.faults = ['after-refs'];
    h.adapter.creates('notes/a');
    await reviews(h);
    await settles(h);
    expect([h.strategy.getReviewedThroughSequence(), h.gaps().length, h.timeline().length, h.strategy.getAnchor()]).toEqual([0, 0, 0, 0]);
  }, 60_000);

  test('a plan of a note and a core page, interrupted and landed as one commit: credited with both; the core is staged, not active', async () => {
    const h = await boot();
    const { from, through } = await interrupted(h, ['after-refs'], ['notes/a', 'core/added']);
    await settles(h);
    const head = git(['rev-parse', 'main']);
    expect(commits()).toBe(2);
    expect(h.credited()).toMatchObject([{ fromSequence: from, throughSequence: through,
      writes: [{ path: 'notes/a', commit: head }, { path: 'core/added', commit: head }] }]);
    expect(toldTimeline(h)).toContain('the publication of its writes was interrupted and proven later');
    expect(h.strategy.getState()).toMatchObject({ reviewedThroughSequence: 0, activeGeneration: { gen: 0 },
      pendingGeneration: { gen: 1, gitCommit: head, reviewedThroughSequence: 0 } });
    // The next turn is answered in the same window.
    await h.say('SMALL: a question.');
    expect(h.errors).toEqual([]);
  }, 60_000);

  for (const [what, faults, ids, landed] of [
    ['a plan whose publication was fenced', ['before-refs'], ['notes/a'], 0],
    ['a plan of two writes whose publication was fenced', ['before-refs'], ['notes/a', 'notes/b'], 0],
  ] as const) {
    test(`${what} is never credited: the gap stays open`, async () => {
      const h = await boot();
      const { from, through } = await interrupted(h, [...faults], [...ids]);
      expect(h.gaps()).toMatchObject([{ fromSequence: from, throughSequence: through }]);
      await settles(h);
      await passes();
      expect(h.timeline().map(e => e.kind)).toEqual(['gap']);
      expect(commits()).toBe(1 + landed);
      const clear = h.notices.find(n => n.kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND)!;
      expect(clear.data).toMatchObject({ byHost: true, stretch: 'gap' });
      expect(reviewPassText(reviewPassNotice(clear.kind, clear.data)!)).toMatch(/nothing was credited.*stays stored as a recorded gap/);
      expect(toldTimeline(h)).toContain('NOT REVIEWED (write-unconfirmed');
      expect(okfy.writes).toBe(1);
    }, 60_000);
  }

  test('a row of the stretch that was changed since: no credit', async () => {
    const h = await boot();
    await interrupted(h, ['after-refs']);
    const { id } = h.row('HISTORY');
    h.push({ type: 'fixture-edit', id });
    await until(() => JSON.stringify(h.cm.getMessage(id)).includes('Edited afterwards.'), 'the row was edited');
    await settles(h);
    expect(h.timeline().map(e => e.kind)).toEqual(['gap']);
  }, 60_000);

  test('a plan without the verified digest: no credit from the bounds alone; a digest without the plan\'s own bounds makes the record unreadable', async () => {
    const h = await boot();
    await interrupted(h, ['after-refs']);
    const plan = planOf(h);
    const read = (change: object) => readReviewWriteJournal({ ...plan, ...change }, h.strategy.getState() as never, 1_000_000).ok;
    const origin = plan.origin!;
    expect(read({})).toBe(true);
    for (const change of [{ sourceSha256: 'x' }, { sourceSha256: undefined }, { origin: { trigger: origin.trigger } },
      { origin: { ...origin, throughSequence: origin.throughSequence! - 1 } }, { origin: { ...origin, fromSequence: 0 } },
      { origin: { ...origin, trigger: 'gap', gap: 1 } }, { source: { sha256: plan.sourceSha256 } }]) {
      expect([change, read(change)]).toEqual([change, false]);
    }
    const { sourceSha256: _none, ...without } = plan;
    expect(without.origin).toEqual(origin);
    (h.strategy as unknown as { saveReviewWriteJournal(j: unknown): void }).saveReviewWriteJournal(without);
    await settles(h);
    expect(h.timeline().map(e => e.kind)).toEqual(['gap']);
  }, 60_000);

  test('kept turns: a gap shorter than the plan\'s stretch is never credited, also not in part', async () => {
    const h = await boot({ v1CarryTurnsPercent: 25 });
    await h.say(long('HISTORY'));
    await h.say('SMALL: a short exchange that is kept.');
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    okfy.locked = true;
    okfy.faults = ['after-refs'];
    h.adapter.creates('notes/a');
    await h.say(long('WAKE'));
    expect(planOf(h).origin!.throughSequence).toBe(through);
    expect(h.gaps()).toHaveLength(1);
    expect(h.gaps()[0]!.throughSequence).toBeLessThan(through);
    expect(h.strategy.getAnchor()).toBeLessThanOrEqual(h.row('SMALL').sequence);
    await settles(h);
    await passes();
    expect(h.timeline().map(e => e.kind)).toEqual(['gap']);
    expect(okfy.writes).toBe(1);
  }, 60_000);

  test('a stop because the Host itself refused the credit: the operator\'s, and no credit from it either', async () => {
    let h = await boot();
    await interrupted(h, ['after-refs']);
    (h.strategy as unknown as { saveReviewWriteJournal(j: unknown): void })
      .saveReviewWriteJournal({ ...planOf(h), state: 'blocked', blockedReason: 'credit-not-finalized' });
    await h.stop();
    okfy.locked = false;
    h = await boot();
    await passes();
    expect(h.held()).toBe(true);
    const hold = h.strategy.describeReviewWriteHold()!;
    expect(await h.strategy.reconcileReviewWriteHold({ agentName: hold.agentName, bundleDnaSha256: hold.bundleDnaSha256,
      operationId: hold.openOperationId! })).toMatchObject({ resolved: true, ops: [{ outcome: 'landed' }] });
    expect(h.timeline().map(e => e.kind)).toEqual(['gap']);
  }, 60_000);

  test('published, but another live core was met: the window moves past it as a gap; once the core is back the Host lifts the stop, and the gap stays one', async () => {
    let h = await boot();
    const { from, through } = await interrupted(h, ['core-drifts']);
    okfy.locked = false;
    const gap = { fromSequence: from, throughSequence: through, reason: 'write-unconfirmed', cause: 'uncertain-write' };
    expect(h.gaps()).toMatchObject([gap]);
    // Every other condition of a later credit is there.
    expect(planOf(h)).toMatchObject({ blockedReason: 'credit-not-finalized', sourceSha256: expect.any(String), ops: [{ status: 'confirmed' }] });
    await passes();
    await h.stop();
    h = await boot();
    await passes();
    expect([h.held(), h.timeline().map(e => e.kind)]).toEqual([true, ['gap']]);
    git(['checkout', '-q', 'HEAD', '--', 'core']);
    await settles(h);
    await passes();
    expect(h.gaps()).toMatchObject([gap]);
    expect([h.timeline().map(e => e.kind), h.strategy.getReviewedThroughSequence(), h.strategy.getReviewWriteHold()]).toEqual([['gap'], 0, null]);
    expect([okfy.writes, commits()]).toEqual([1, 2]);
    expect(h.notices.filter(n => n.kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND).map(n => n.data)).toMatchObject([{ byHost: true, stretch: 'gap' }]);
    // The next Review writes, once.
    h.adapter.creates('notes/b');
    expect(await reviews(h)).toMatchObject({ ok: true });
    expect([okfy.writes, commits(), existsSync(join(bundle, 'notes/b.md'))]).toEqual([2, 3, true]);
  }, 60_000);

  test('a window over the ordinary room, and then an input no window can carry: the conversation goes on under the same stop', async () => {
    const h = await boot();
    await interrupted(h, ['after-refs']);
    // Over the ordinary room (87,500 less the 4,000 reply reserve) by its rows alone, so refused before any admission.
    await h.say(long('MID', 50_000));
    expect(h.strategy.getAnchor()).toBe(h.row('WAKE').sequence);
    await h.say(long('WIDE', 170_000));
    expect(h.notices.some(n => n.data?.basis === 'ordinary-room')).toBe(true);
    expect(h.strategy.getAnchor()).toBe(h.row('WIDE').sequence);
    h.push({ type: 'external-message', content: long('HUGE', 340_000) });
    await until(() => h.gaps().some(g => g.cause === 'held-input-skipped'), 'the input was skipped');
    await h.say('NEXT: a short question.');
    expect(JSON.stringify(h.adapter.ordinary.at(-1)!.messages)).toContain('NEXT: ');
    expect(h.strategy.getAnchor()).toBeGreaterThan(h.row('HUGE').sequence);
    expect(h.held()).toBe(true);
    expect(h.journal.outstanding()).toHaveLength(1);
    // Every row is in one gap at most, and stored.
    const gaps = h.gaps();
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]!.fromSequence).toBeGreaterThan(gaps[i - 1]!.throughSequence);
    for (const mark of ['HISTORY', 'WAKE', 'WIDE', 'HUGE']) expect(h.row(mark)).toBeDefined();
    await settles(h);
    expect(h.credited()).toHaveLength(1);
    expect(okfy.writes).toBe(1);
  }, 60_000);
});

// The bounded retry of a Gap Review (gap-retry.ts) beside publications that nobody could settle at once. The scripted
// OKFy labels no commit with the rows of its Review, so the bundle's history alone never holds a gap here: what the Host
// itself recorded has to.
describe('gitPublication and the retry of Gap Reviews', () => {
  const DAY = 86_400_000;
  type Account = { throughSequence: number; attempts: number; reason: string };
  const account = (h: Host, through: number) => (h.strategy.getState().v1Recovery as { gaps?: Account[] } | undefined)?.gaps
    ?.find(one => one.throughSequence === through)?.reason;
  /** Every pause of a retry is over several times, over as many maintenance passes. */
  async function weeks() {
    for (let i = 0; i < 4; i++) {
      clock += 9 * DAY;
      await Bun.sleep(80);
    }
  }
  /** One late Review of the gap that creates these pages: its read of them, then its plan. */
  const lateCreates = (h: Host, ...ids: string[]) => h.adapter.lateReplies.push(
    JSON.stringify({ action: 'lookup', summary: 's', candidates: ['a fact'], queries: [{ text: 'meetings' }], shows: ids }),
    JSON.stringify({ action: 'plan', summary: 'new notes', candidates: ['a fact'], handoff: 'h',
      updates: ids.map(path => ({ path, mode: 'create', baseSha256: 'absent', content: page(`Fictional ${path}.`), evidence: [h.gaps().at(-1)!.throughSequence] })) }));
  /** One late Review that reads its stretch, changes nothing and closes the gap. */
  const closesLate = (h: Host) => h.adapter.lateReplies.push(
    JSON.stringify({ action: 'lookup', summary: 's', candidates: ['none'], queries: [{ text: 'meetings' }] }),
    JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: [], handoff: 'h' }));
  /** The gap of a plan that is proven not to have landed gets a Gap Review of its own, a day later. */
  async function takenAgain(h: Host, from: number, through: number) {
    expect(account(h, through)).toBe('no-effect');
    const about = () => h.adapter.lateRequests.filter(r => JSON.stringify(r.messages).includes(`source: messages ${from} to ${through},`)).length;
    const before = about();
    closesLate(h);
    await until(() => about() >= before + 2 && account(h, through) !== 'started', 'the gap was taken again', () => { clock += DAY; });
    expect(h.held()).toBe(false);
  }
  /** An ordinary gap: every Review of the first exchange fails before any write, and the window moves past it. */
  async function plainGap(h: Host, late: () => void = () => {}) {
    const early = h.strategy as unknown as { v1LateNotBefore: number };
    holdLateReviews(early);
    await h.say(long('HISTORY'));
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    h.adapter.plans.push(...Array.from({ length: 12 }, () => 'no decision'));
    h.push({ type: 'external-message', content: long('WAKE') });
    await until(() => h.gaps().length === 1 && JSON.stringify(h.adapter.ordinary.at(-1)!.messages).includes('WAKE: '),
      'the window moved past a failed Review', () => { clock += 5_000; });
    await until(() => h.fw.getHostModeStatus().activeTurns === 0, 'the turn ended');
    h.adapter.plans.length = 0;
    expect(h.gaps()).toMatchObject([{ throughSequence: through, reason: 'review-failed' }]);
    expect([account(h, through), okfy.writes, h.adapter.late]).toEqual(['not-tried', 0, 0]);
    late();
    early.v1LateNotBefore = 0;
    return { from: h.row('HISTORY').sequence, through };
  }
  /** An explicit ordinary Review still writes. */
  async function ordinaryWrites(h: Host, id: string) {
    const [writes, before] = [okfy.writes, commits()];
    h.adapter.plans.length = 0;
    h.adapter.creates(id);
    await h.say('LATER: an unrelated question.');
    await until(() => existsSync(join(bundle, `${id}.md`)) && !h.held(), 'an ordinary Review wrote', () => { void h.strategy.triggerMemoryReview(); clock += 31_000; });
    expect([okfy.writes, commits()]).toEqual([writes + 1, before + 1]);
  }

  for (const landed of [true, false]) {
    test(`an ordinary Review whose publication ${landed ? 'landed' : 'did not land'}, unsettled over a restart: its own stretch gets ${landed ? 'no Gap Review' : 'its Gap Review once that is proven'}; the rows it never read get theirs, once`, async () => {
      let h = await boot({ v1GapReview: true });
      await h.say(long('HISTORY'));
      const through = h.cm.getAllMessages().at(-1)!.sequence;
      okfy.locked = true;
      okfy.faults = [landed ? 'after-refs' : 'before-refs'];
      h.adapter.creates('notes/a');
      expect(await reviews(h)).toMatchObject({ ok: false, writeOutcome: 'unknown' });
      await h.say('SMALL-1: still room.');
      const last = h.cm.getAllMessages().at(-1)!.sequence;
      await h.say(long('WAKE'));
      expect(h.gaps().map(g => [g.throughSequence, g.reason])).toEqual([[through, 'write-unconfirmed'], [last, 'write-unconfirmed']]);
      expect([account(h, through), account(h, last)]).toEqual(['write-unknown', 'not-tried']);
      await h.stop();
      h = await boot({ v1GapReview: true });
      await weeks();
      expect([h.held(), h.adapter.late]).toEqual([true, 0]);
      closesLate(h);
      await settles(h);
      await until(() => h.adapter.late === 2, 'the rows after the plan got their Gap Review', () => { clock += 60_000; });
      if (landed) {
        await weeks();
        expect(h.adapter.late).toBe(2);
      } else await takenAgain(h, h.row('HISTORY').sequence, through);
      expect(JSON.stringify(h.adapter.lateRequests[0]!.messages)).toContain(`messages ${h.row('SMALL-1').sequence} to ${last}`);
      expect(account(h, last)).toBe('closed');
      expect(h.credited().filter(e => e.throughSequence === through).map(e => e.late?.settled)).toEqual(landed ? [true] : []);
      expect([okfy.writes, commits()]).toEqual([1, landed ? 2 : 1]);
      await ordinaryWrites(h, 'notes/b');
      expect(h.errors).toEqual([]);
    }, 60_000);
  }

  for (const landed of [true, false]) {
    for (const config of [{ v1GapReview: true }, { v1Handoff: true }]) {
      test(`${Object.keys(config)[0]}: a Gap Review whose own publication ${landed ? 'landed' : 'did not land'}, unsettled over two restarts: ${landed ? 'never taken again, no credit' : 'taken again once that is proven'}; ordinary Review goes on`, async () => {
        let h = await boot(config);
        const { through } = await plainGap(h, () => {
          okfy.locked = true;
          okfy.faults = [landed ? 'after-refs' : 'before-refs'];
          lateCreates(h, 'notes/late');
        });
        await until(() => h.held() && h.adapter.late === 2, 'the Gap Review was interrupted', () => { clock += 10_000; });
        await until(() => account(h, through) !== 'started', 'the pass ended');
        expect([okfy.writes, account(h, through), h.journal.outstanding().length]).toEqual([1, 'write-unknown', 1]);
        await h.stop();
        h = await boot(config);
        await weeks();
        expect([h.held(), h.adapter.late]).toEqual([true, 0]);
        await settles(h);
        if (!landed) {
          await takenAgain(h, h.row('HISTORY').sequence, through);
          expect([okfy.writes, commits()]).toEqual([1, 1]);
          await ordinaryWrites(h, 'notes/b');
          expect(h.errors).toEqual([]);
          return;
        }
        await weeks();
        await h.stop();
        h = await boot(config);
        await weeks();
        expect([h.held(), h.adapter.late, okfy.writes, commits()]).toEqual([false, 0, 1, 2]);
        expect(h.strategy.getV1GapRetryStatus()).toMatchObject([{ held: true, reason: 'write-unknown' }]);
        expect(h.credited().filter(e => e.throughSequence === through)).toEqual([]);
        await ordinaryWrites(h, 'notes/b');
        expect(account(h, through)).toBe('write-unknown');
        expect(h.errors).toEqual([]);
      }, 60_000);
    }
  }

  test('a process that ended inside the publication of a Gap Review: held as interrupted, also once the publication is settled', async () => {
    let h = await boot({ v1GapReview: true });
    const { through } = await plainGap(h, () => {
      okfy.locked = true;
      okfy.faults = ['after-refs'];
      lateCreates(h, 'notes/late');
    });
    await until(() => h.held() && account(h, through) === 'write-unknown', 'the Gap Review was interrupted', () => { clock += 10_000; });
    // What a Host that was killed before the pass ended leaves of the account.
    const st = h.strategy as unknown as { v1SaveGapAccount(a: unknown): boolean; v1GapAccount(t: number): object };
    expect(st.v1SaveGapAccount({ ...st.v1GapAccount(through), reason: 'started' })).toBe(true);
    await h.stop();
    h = await boot({ v1GapReview: true });
    await settles(h);
    await weeks();
    expect([h.adapter.late, okfy.writes, commits()]).toEqual([0, 1, 2]);
    expect(h.strategy.getV1GapRetryStatus()).toMatchObject([{ held: true, reason: 'interrupted' }]);
  }, 60_000);

  test('a Gap Review OKFy refused after it had asked for the attempt: known to have had no effect, so its bounded retries go on', async () => {
    const h = await boot({ v1GapReview: true });
    const { through } = await plainGap(h, () => {
      okfy.faults = ['refuse-after-ready'];
      lateCreates(h, 'notes/late');
    });
    await until(() => h.adapter.late === 2 && !['started', 'not-tried'].includes(account(h, through)!), 'the Gap Review ended', () => { clock += 10_000; });
    expect([h.held(), commits(), account(h, through)]).toEqual([false, 1, 'no-effect']);
  }, 60_000);

  test('skipped input that takes in the stretch of an unsettled plan: that stretch is held whatever the reason of the gap, the rows around it are not', async () => {
    const h = await boot({ v1GapReview: true });
    const { from, through } = await interrupted(h, ['after-refs']);
    const st = h.strategy as unknown as { v1GapAccounts(r: object[]): { v1Recovery: { gaps: Account[] } } };
    const gap = (fromSequence: number, throughSequence: number) => ({ fromSequence, throughSequence, reason: 'review-not-started',
      cause: 'held-input-skipped', at: new Date(0).toISOString(), attempts: 0 });
    const { gaps } = st.v1GapAccounts([gap(from, through), gap(through + 1, through + 5)]).v1Recovery;
    expect(gaps.map(one => one.reason)).toEqual(['write-unknown', 'not-tried']);
  }, 60_000);

  // The accounts, and the plan's own record, go back with the Chronicle; the attempt and the bundle do not.
  for (const { proof, faults, landed } of [
    { proof: 'contradictory', faults: ['before-refs', 'contradicts'], landed: false },
    { proof: 'published', faults: ['after-refs'], landed: true },
    { proof: 'not published', faults: ['before-refs'], landed: false },
  ] as const) {
    test(`a Chronicle fork back before a Gap Review, whose publication then proves ${proof}: the older account does not let it be taken again, and ordinary Review goes on`, async () => {
      let h = await boot({ v1GapReview: true });
      const { through } = await plainGap(h, () => {
        okfy.locked = true;
        okfy.faults = [...faults] as never;
        lateCreates(h, 'notes/late');
      });
      const back = h.cm.branchAt(h.cm.getAllMessages().at(-1)!.id);
      await until(() => h.held() && account(h, through) === 'write-unknown', 'the Gap Review was interrupted', () => { clock += 10_000; });
      await h.cm.switchBranch(back);
      await h.stop();
      h = await boot({ v1GapReview: true });
      expect([h.held(), h.strategy.getReviewWriteHold() ?? null, h.journal.outstanding().length]).toEqual([true, null, 1]);
      await weeks();
      expect([h.held(), h.adapter.late, account(h, through)]).toEqual([true, 0, 'write-unknown']);
      await settles(h);
      await weeks();
      expect(h.journal.last()!.unclear ?? h.journal.last()!.intent!.outcome).toBe(
        proof === 'contradictory' ? 'epoch-names-other-commit' : proof === 'published' ? 'published' : 'not-published');
      expect([h.adapter.late, okfy.writes, commits()]).toEqual([0, 1, landed ? 2 : 1]);
      expect(account(h, through)).toBe('write-unknown');
      await ordinaryWrites(h, 'notes/b');
    }, 60_000);
  }

  /**
   * An ordinary Review whose publication is interrupted, with its plan on record while the window moves past it; the plan is
   * settled; the Gap Review of the rows after it is interrupted in its own publication. Then the Chronicle goes back to a row
   * stored while the first plan was on record: that plan is there again, beside the attempt of the second.
   */
  async function backToEarlierPlan(first: 'after-refs' | 'before-refs', second: string[], byOperator = false) {
    let h = await boot({ v1GapReview: true });
    const late = h.strategy as unknown as { v1LateNotBefore: number };
    holdLateReviews(late);
    await h.say(long('HISTORY'));
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    okfy.locked = true;
    okfy.faults = [first];
    h.adapter.creates('notes/a');
    expect(await reviews(h)).toMatchObject({ ok: false, writeOutcome: 'unknown' });
    const { planId } = planOf(h);
    // What the Host itself leaves to the operator.
    if (byOperator) (h.strategy as unknown as { saveReviewWriteJournal(j: unknown): void })
      .saveReviewWriteJournal({ ...planOf(h), state: 'blocked', blockedReason: 'credit-not-finalized' });
    await h.say('SMALL-1: still room.');
    const last = h.cm.getAllMessages().at(-1)!.sequence;
    await h.say(long('WAKE'));
    expect([account(h, through), account(h, last)]).toEqual(['write-unknown', 'not-tried']);
    const back = h.cm.branchAt(h.cm.getAllMessages().at(-1)!.id);
    okfy.locked = false;
    if (byOperator) expect(await reconciles(h)).toMatchObject({ resolved: true });
    await settles(h);
    expect(h.journal.outstanding()).toEqual([]);

    okfy.locked = true;
    okfy.faults = second as never;
    lateCreates(h, 'notes/late');
    late.v1LateNotBefore = 0;
    await until(() => h.held() && account(h, last) === 'write-unknown', 'the Gap Review was interrupted', () => { clock += 10_000; });
    expect([okfy.writes, h.journal.outstanding().length, h.journal.of(planId).length]).toEqual([2, 1, 1]);
    await h.cm.switchBranch(back);
    await h.stop();
    h = await boot({ v1GapReview: true });
    expect([planOf(h).planId, h.journal.outstanding().map(a => a.operationId === planId)]).toEqual([planId, [false]]);
    return { h, through, last, landed: commits() };
  }
  const reconciles = (h: Host) => {
    const hold = h.strategy.describeReviewWriteHold()!;
    return h.strategy.reconcileReviewWriteHold({ agentName: hold.agentName, bundleDnaSha256: hold.bundleDnaSha256, operationId: hold.openOperationId! });
  };
  /** Everything is settled; the gap is not taken again, whatever a second pass would answer, and ordinary Review goes on. */
  async function notRepeated(h: Host, last: number, landed: number) {
    // The stretch of an earlier plan that is proven not to have landed gets its own Gap Review meanwhile (v1PlanUndone).
    const taken = () => h.adapter.lateRequests.filter(r => JSON.stringify(r.messages).includes(` to ${last},`)).length;
    closesLate(h);
    await weeks();
    expect([h.held(), h.journal.outstanding().length]).toEqual([false, 0]);
    expect([taken(), okfy.writes, commits(), account(h, last)]).toEqual([0, 2, landed, 'write-unknown']);
    await ordinaryWrites(h, 'notes/b');
    await h.stop();
    h = await boot({ v1GapReview: true });
    await weeks();
    expect([taken(), account(h, last)]).toEqual([0, 'write-unknown']);
  }

  for (const first of ['after-refs', 'before-refs'] as const) {
    for (const second of [['after-refs'], ['before-refs'], ['before-refs', 'contradicts']]) {
      test(`a Chronicle fork back to the plan of an earlier Review (${first}), beside the unsettled publication of a later Gap Review (${second.join(', ')}): the Host settles both, and the gap is not taken again`, async () => {
        const { h, last, landed } = await backToEarlierPlan(first, second);
        // Held on disk while nothing is settled yet.
        await until(() => account(h, last) === 'write-unknown', 'the gap was held', () => { clock += 1_000; });
        expect([h.held(), h.journal.outstanding().length, h.adapter.late]).toEqual([true, 1, 0]);
        // A gap recorded meanwhile: held as far as the later attempt can be about it, a row stored since is not.
        const st = h.strategy as unknown as { v1GapAccounts(r: object[]): { v1Recovery: { gaps: Account[] } } };
        const opened = h.journal.openedAt(h.journal.outstanding()[0]!.attempt)!;
        const made = [last - 1, opened + 1].map(at => ({ fromSequence: at, throughSequence: at, reason: 'write-unconfirmed', cause: 'uncertain-write', at: new Date(0).toISOString(), attempts: 1 }));
        expect(st.v1GapAccounts(made).v1Recovery.gaps.slice(-2).map(one => one.reason)).toEqual(['write-unknown', 'not-tried']);
        await settles(h);
        await notRepeated(h, last, landed);
      }, 60_000);
    }

    test(`the same fork (${first}) with a hold only the operator may settle: nothing is settled before the gap is held, and it is not taken again`, async () => {
      const { h, last, landed } = await backToEarlierPlan(first, [first], true);
      okfy.locked = false;
      await weeks();
      expect([h.held(), h.journal.outstanding().length, account(h, last), h.adapter.late]).toEqual([true, 1, 'not-tried', 0]);
      const st = h.strategy as unknown as { v1SaveRecovery?: () => boolean };
      st.v1SaveRecovery = () => false;
      expect(await reconciles(h)).toMatchObject({ resolved: false, code: 'publication-unsettled' });
      expect([h.held(), h.journal.outstanding().length]).toEqual([true, 1]);
      delete st.v1SaveRecovery;
      expect(await reconciles(h)).toMatchObject({ resolved: true });
      expect(account(h, last)).toBe('write-unknown');
      await settles(h);
      await notRepeated(h, last, landed);
    }, 60_000);
  }
});
