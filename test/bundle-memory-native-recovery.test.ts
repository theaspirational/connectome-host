// Scenario controls for when a native private Memory Review begins and how it
// recovers a window it missed (`nativeReview`): the configured idle start, the
// ordinary pressure start, and a blocked window (over budget, no safe cut)
// reviewed over its leading complete units within the Review ceiling, or
// refused exactly when not even one unit fits. Everything is offline and
// synthetic: synthetic DNA, core and conversation; a fake private Review
// client; a scripted ProviderAdapter. No network, provider, credentials, OKFy
// process, shell or Zulip. The harness is the scripted one of
// bundle-memory-native-review.test.ts.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AgentFramework,
  HistoryModule,
  type Module,
  type ProcessEvent,
  type TraceEvent,
} from '@animalabs/agent-framework';
import {
  Membrane,
  type ContentBlock,
  type ProviderAdapter,
  type ProviderRequest,
  type ProviderResponse,
} from '@animalabs/membrane';
import {
  BundleMemoryCoordinator,
  BundleMemoryModule,
  BundleMemoryStrategy,
  NATIVE_REVIEW_BUDGET_ALERT_KIND,
  NATIVE_REVIEW_OVER_LIMIT_ALERT_KIND,
  resolveBundleMemoryConfig,
  type ReviewQueryResult,
  type ReviewShowResult,
} from '../extensions/bundle-memory/index.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { ordinaryMemoryTools } from '../extensions/bundle-memory/notes-scope.js';
import { digest, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import type { PendingGeneration } from '../extensions/bundle-memory/types.js';
import { extensionRequestHooks, withToolIsolation } from '../src/extensions.js';
import { buildFrameworkAgentConfig, membraneCachingOverride } from '../src/framework-agent-config.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import {
  PRIVATE_COMPLETION_EVIDENCE,
  hostMembraneRegistry,
  registerPrivateAttemptView,
  type DeclaresPrivateCompletionEvidence,
  type PrivateCompletionEvidence,
} from '../src/private-provider-attempt.js';
import { recipeFormatter } from '../src/recipe-formatter.js';
import { validateRecipe } from '../src/recipe.js';
import { REVIEW_WRITE_UNCERTAIN_KIND, withReviewPassText } from '../src/web/review-pass-notice.js';

const AGENT = 'PilotAgent';
const SAMPLE_MEMORY_TOOLS = ['okfy_show', 'okfy_overview', 'okfy_query', 'okfy_write', 'okfy_propose', 'okfy_history'];
const SUFFIX_MARK = '[Memory Review: private pass]';
/**
 * Whether this tree's AF has the shared private main-round seam (the
 * companion patch test/companion/agent-framework-0.30.0-private-main-round.patch).
 * Stock AF 0.30.0 does not: there the native pass declines (stock control below).
 */
const HAS_SHARED_ROUND = typeof (AgentFramework.prototype as unknown as { openPrivateMainRound?: unknown }).openPrivateMainRound === 'function';

const dirs: string[] = [];
const frameworks: AgentFramework[] = [];
const realFetch = globalThis.fetch;

afterEach(async () => {
  try {
    while (frameworks.length) await frameworks.pop()!.stop();
  } finally {
    globalThis.fetch = realFetch;
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

/** Prose the pinned estimator prices at its prose rate; about `tokens` tokens of it. */
function prose(tokens: number): string {
  const unit = 'the harbor team keeps a steady weekly rhythm and writes it down ';
  return unit.repeat(Math.ceil((tokens * 2.9) / unit.length));
}

interface Notice { kind: string; message: string; data?: Record<string, unknown> }

/** Fake private Review client: records every call; reads return fixed synthetic notes. */
function fakeReviewMemory(showChars = 400) {
  const calls: Array<{ op: string; arg: string }> = [];
  const noteBody = (id: string) => `Synthetic note ${id}. ` + 'x'.repeat(Math.max(0, showChars - 30));
  const memory: ReviewMemory = {
    async readNote(note) { calls.push({ op: 'readNote', arg: note.id }); return ''; },
    async query(text): Promise<ReviewQueryResult> {
      calls.push({ op: 'query', arg: text });
      return { query: text, results: [{ id: 'notes/meetings', type: 'Memory', title: 'Meetings', description: 'Synthetic', score: 1 }], omitted: [] };
    },
    async show(id): Promise<ReviewShowResult> {
      calls.push({ op: 'show', arg: id });
      const content = noteBody(id);
      return { id, exists: true, content, sha256: digest(content), truncated: false };
    },
    async write(id) {
      calls.push({ op: 'write', arg: id });
      return { commit: 'c'.repeat(40), sha256: 'd'.repeat(64) };
    },
    async close() {},
  };
  return { memory, calls, noteBody };
}

type CompleteReply = (req: ProviderRequest) => Promise<ContentBlock[]> | ContentBlock[];

/**
 * Scripted transport. Ordinary turns stream 'Acknowledged.'; a request that
 * carries the Host Review suffix is a private Review round (sent through the
 * shared main-round opener, so also a stream call) and takes the next
 * scripted Review reply. `complete` is the auxiliary path the native pass no
 * longer uses; any call to it is recorded and fails.
 */
class ScriptedAdapter implements ProviderAdapter, DeclaresPrivateCompletionEvidence {
  readonly name = 'scripted-native-review';
  /**
   * The scripted transport states its own completion evidence (it has no
   * stream of its own to read): a reply it scripted is whole, ended by the
   * token it reports, in the Anthropic Messages vocabulary it mimics.
   */
  [PRIVATE_COMPLETION_EVIDENCE](response: ProviderResponse): PrivateCompletionEvidence | undefined {
    return typeof response.providerStopReason === 'string'
      ? { protocol: 'anthropic-messages', token: response.providerStopReason }
      : undefined;
  }
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly calls: Array<{ kind: 'stream' | 'review' | 'complete'; request: ProviderRequest }> = [];
  readonly completeReplies: CompleteReply[] = [];
  supportsModel(): boolean { return true; }
  async complete(request: ProviderRequest, options?: Parameters<ProviderAdapter['complete']>[1]): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    this.calls.push({ kind: 'complete', request });
    throw new Error('the native pass must not use the auxiliary complete() path');
  }
  async stream(request: ProviderRequest, callbacks: Parameters<ProviderAdapter['stream']>[1], options?: Parameters<ProviderAdapter['stream']>[2]): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    if (JSON.stringify(request.messages).includes(SUFFIX_MARK)) {
      this.calls.push({ kind: 'review', request });
      const next = this.completeReplies.shift();
      if (!next) throw new Error('no scripted Review reply');
      const content = await next(request);
      for (const b of content) if (b.type === 'text') callbacks.onChunk?.(b.text);
      // The provider's own stop token, as a real adapter reports it (the
      // private consumer requires an affirmative end of turn).
      const stopReason = content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
      return {
        content, stopReason, providerStopReason: stopReason,
        usage: { inputTokens: 10, outputTokens: 10 }, model: request.model, rawRequest: request, raw: {},
      };
    }
    this.calls.push({ kind: 'stream', request });
    const text = 'Acknowledged.';
    callbacks.onChunk?.(text);
    return {
      content: [{ type: 'text', text }], stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5 }, model: request.model, rawRequest: request, raw: {},
    };
  }
}

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const json = (v: unknown): CompleteReply => () => text(JSON.stringify(v));

interface HarnessOptions {
  autoReviewOnBlockedRollover?: boolean;
  model?: string;
  contextBudgetTokens?: number;
  nativeReview?: Record<string, unknown>;
  /** The recipe's own texts (config.prompts). */
  prompts?: Record<string, unknown>;
  readBeforeWrite?: Record<string, unknown>;
  showChars?: number;
  /** Register the Membrane as a supported private-attempt view (default true). */
  registerView?: boolean;
  /** The strategy's clock (default Date.now). */
  now?: () => number;
  /** Wrap the framework's shared private main-round opener before the module binds it. */
  wrapOpener?: (open: (agentName: string, options?: unknown) => Promise<unknown>) => (agentName: string, options?: unknown) => Promise<unknown>;
  /** An extra Host request guard after the pack guard (sees the formatted request on every round). */
  requestGuard?: (formatted: unknown) => void;
  /** AF's host provider-hold policy hook. */
  providerHold?: (error: Error, agentName: string, context?: { model?: string }) => { holdMs: number; reason: string } | undefined;
}

async function harness(opts: HarnessOptions = {}) {
  const model = opts.model ?? 'gpt-5.4';
  const dir = mkdtempSync(join(process.cwd(), 'tmp-native-recovery-'));
  dirs.push(dir);
  const bundlePath = join(dir, 'bundle');
  for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
  writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Synthetic native Review DNA.\n');
  writeFileSync(join(bundlePath, 'core/standing.md'),
    '---\ntype: Memory\ntitle: Standing context\ndescription: Synthetic core.\n---\nSynthetic core: a fictional test team.\n');
  const config = resolveBundleMemoryConfig({
    bundlePath,
    dnaSha256: readDnaManifest(bundlePath).sha256,
    autoReviewOnBlockedRollover: opts.autoReviewOnBlockedRollover ?? false,
    readBeforeWrite: { enabled: true, ...(opts.readBeforeWrite ?? {}) },
    nativeReview: { enabled: true, ...(opts.nativeReview ?? {}) },
    ...(opts.prompts ? { prompts: opts.prompts } : {}),
  });
  const coordinator = new BundleMemoryCoordinator(config);
  const strategy = new BundleMemoryStrategy(coordinator, model, opts.now);
  const review = fakeReviewMemory(opts.showChars);
  const memoryModule = new BundleMemoryModule(coordinator, async () => review.memory);

  const recipe = validateRecipe({
    name: 'native-review-recovery',
    agent: { name: AGENT, model, provider: 'anthropic', systemPrompt: '', clock: false },
  });

  const scripted = new ScriptedAdapter();
  const base: ProviderAdapter = scripted;
  const adapter = new LoggingProviderAdapter(base, join(dir, 'calls.jsonl'));
  const membrane = new Membrane(adapter, {
    ...extensionRequestHooks({ modules: [], strategies: new Map(), requestGuards: [(raw) => coordinator.assertProviderPack(raw), ...(opts.requestGuard ? [opts.requestGuard] : [])] }),
    formatter: recipeFormatter(recipe, 'anthropic', model),
    ...membraneCachingOverride(recipe, model),
    assistantParticipant: AGENT,
    registry: hostMembraneRegistry(),
  });
  // As src/index.ts does for a LoggingProviderAdapter Membrane with only refusal guards.
  if (opts.registerView !== false) registerPrivateAttemptView(membrane);

  const toolCalls: string[] = [];
  const memoryFixture: Module = {
    name: 'memory',
    async start() {},
    async stop() {},
    async onProcess() { return {}; },
    getTools: () => SAMPLE_MEMORY_TOOLS.map((name) => ({
      name,
      description: `Synthetic ${name} definition`,
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, query: { type: 'string' } } as Record<string, { type: string }> },
    })),
    async handleToolCall(call) {
      toolCalls.push(call.name);
      return { success: true, data: { result: 'synthetic note text' } };
    },
  };
  const inbox: Module = {
    name: 'inbox',
    async start() {},
    async stop() {},
    async onProcess(event: ProcessEvent) {
      if (event.type !== 'external-message') return {};
      return {
        addMessages: [{ participant: 'User', content: [{ type: 'text', text: String((event as { content?: unknown }).content) }] }],
        requestInference: true,
      };
    },
    getTools: () => [],
    async handleToolCall() { return { success: false, error: 'inbox has no tools' }; },
  };
  const denyToolsAtDispatch = SAMPLE_MEMORY_TOOLS.filter((n) => !ordinaryMemoryTools.has(n)).map((n) => 'memory--' + n);

  const fw = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane,
    maintenanceIntervalMs: 0,
    ...(opts.providerHold ? { providerHold: opts.providerHold } : {}),
    modules: [memoryModule, inbox, memoryFixture, new HistoryModule()],
    agents: [withToolIsolation(
      { ...buildFrameworkAgentConfig(recipe, AGENT, model, strategy), contextBudgetTokens: opts.contextBudgetTokens ?? 500_000 },
      { denyToolsAtDispatch },
    )],
  });
  frameworks.push(fw);
  if (opts.wrapOpener) {
    const own = fw as unknown as { openPrivateMainRound: (agentName: string, options?: unknown) => Promise<unknown> };
    own.openPrivateMainRound = opts.wrapOpener(own.openPrivateMainRound.bind(fw));
  }
  memoryModule.setFramework(fw);
  const notices: Notice[] = [];
  const traces: TraceEvent[] = [];
  const allTraces: TraceEvent[] = [];
  fw.onTrace((ev) => { allTraces.push(ev); if (ev.type === 'ops:alert') traces.push(ev); });
  // Record each bound notice, then pass it to the framework's own sink.
  const sink = fw.notifyOps.bind(fw);
  (fw as unknown as { notifyOps: typeof sink }).notifyOps = (kind, agentName, message, data) => {
    notices.push({ kind, message, ...(data ? { data } : {}) });
    sink(kind, agentName, message, data);
  };
  const cm = fw.getAgent(AGENT)!.getContextManager();
  fw.start();

  async function say(content: string) {
    fw.pushEvent({ type: 'external-message', source: 'fixture', content } as ProcessEvent);
    await fw.runUntilIdle();
  }
  return {
    dir, fw, cm, coordinator, strategy, review, scripted, adapter, toolCalls, notices, traces, allTraces, say,
    rowCount: () => cm.getAllMessages().length,
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;
const reviewRequests = (h: Harness) => h.scripted.calls.filter((c) => c.kind === 'review').map((c) => c.request);
const ordinaryRequests = (h: Harness) => h.scripted.calls.filter((c) => c.kind === 'stream').map((c) => c.request);
const containsSuffix = (r: ProviderRequest) => JSON.stringify(r.messages).includes(SUFFIX_MARK);
const noChange = () => json({ action: 'no_change', summary: 'nothing durable', candidates: [] });
const rows = (h: Harness) => h.cm.getAllMessages();
/** No private Review text reached stored history or an ordinary request, and the auxiliary path was never used. */
function expectNoReviewLeak(h: Harness) {
  const stored = JSON.stringify(rows(h));
  expect(stored).not.toContain(SUFFIX_MARK);
  expect(stored).not.toContain('nothing durable');
  expect(ordinaryRequests(h).every((r) => !containsSuffix(r))).toBe(true);
  expect(h.scripted.calls.some((c) => c.kind === 'complete')).toBe(false);
  expect(h.review.calls.some((c) => c.op === 'write')).toBe(false);
}

// 60k configured limit, 16384 response allowance: ordinary usable budget
// 43616 stored tokens. Start threshold (2000 lookup reserve): an assembled
// request of about 39.5k tokens.
const SMALL = { contextBudgetTokens: 60_000, nativeReview: { lookupReserveTokens: 2_000 } } as const;

/** Five ~9k-token turns, never assessed in between: the fifth finds the window over budget with nothing reviewed. */
async function missedWindow(opts: HarnessOptions = {}) {
  const h = await harness({ ...SMALL, ...opts, nativeReview: { ...SMALL.nativeReview, ...(opts.nativeReview ?? {}) } });
  for (let i = 1; i <= 5; i++) await h.say(`marker-${i} ` + prose(9_000));
  return h;
}

describe('native Review idle start configuration', () => {
  const base = { bundlePath: '/tmp/unused', dnaSha256: 'a'.repeat(64), readBeforeWrite: { enabled: true } };
  const native = (nativeReview: Record<string, unknown>) =>
    resolveBundleMemoryConfig({ ...base, autoReviewOnBlockedRollover: false, nativeReview: { enabled: true, ...nativeReview } }).nativeReview;

  test('idleDelayMs: off by default, 0 and false mean off, otherwise a positive integer; refused with the itinerary', () => {
    expect(native({}).idleDelayMs).toBeUndefined();
    expect(native({ idleDelayMs: 0 }).idleDelayMs).toBeUndefined();
    expect(native({ idleDelayMs: false }).idleDelayMs).toBeUndefined();
    expect(native({ idleDelayMs: 90_000 }).idleDelayMs).toBe(90_000);
    for (const bad of [-1, 1.5, '60000', true, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => native({ idleDelayMs: bad })).toThrow(/idleDelayMs must be a positive safe integer, 0, or false/);
    }
    expect(() => native({ idleDelayMs: 60_000, pilotItinerary: true })).toThrow(/not available with pilotItinerary/);
  });
});

describe.if(HAS_SHARED_ROUND)('native Review start: configured idle and ordinary pressure (scripted adapter)', () => {
  test('idle: below the threshold nothing runs until the resident has been idle for the configured delay; then one credited pass', async () => {
    let clock = 1_000_000;
    const h = await harness({ nativeReview: { idleDelayMs: 60_000 }, now: () => clock });
    await h.say('We now meet on Thursdays.');
    const before = structuredClone(rows(h));
    await h.fw.maintenanceTick();
    expect(h.strategy.getLastNativeAssessment()).toMatchObject({ due: false, reason: 'below-start-threshold' });
    expect(reviewRequests(h)).toHaveLength(0);
    // Not yet idle long enough: no maintenance work is asked for.
    clock += 59_000;
    expect(h.cm.isReady()).toBe(true);
    clock += 2_000;
    expect(h.cm.isReady()).toBe(false);
    h.scripted.completeReplies.push(noChange());
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(1);
    expect(h.strategy.getLastNativeAssessment()).toMatchObject({ due: true, reason: 'due', trigger: 'idle' });
    // The whole ordinary request, as assembled, plus the Host suffix.
    expect(JSON.stringify(reviewRequests(h)[0]!.messages)).toContain('We now meet on Thursdays.');
    expect(containsSuffix(reviewRequests(h)[0]!)).toBe(true);
    expect(h.strategy.getReviewedThroughSequence()).toBe(before.at(-1)!.sequence);
    expect(rows(h)).toEqual(before);
    expectNoReviewLeak(h);
    // Credited: nothing further is due, however long the resident stays idle.
    clock += 3_600_000;
    expect(h.cm.isReady()).toBe(true);
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(1);

    // Ordinary activity restarts the idle clock for the new backlog.
    await h.say('And the room is the harbor office.');
    await h.fw.maintenanceTick();
    expect(h.strategy.getLastNativeAssessment()).toMatchObject({ due: false, reason: 'below-start-threshold' });
    expect(h.cm.isReady()).toBe(true);
    clock += 61_000;
    expect(h.cm.isReady()).toBe(false);
    h.scripted.completeReplies.push(noChange());
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(2);
    expect(h.strategy.getReviewedThroughSequence()).toBe(rows(h).at(-1)!.sequence);
    expectNoReviewLeak(h);
  }, 60_000);

  test('idle: a failed idle pass is not repeated for the same backlog', async () => {
    let clock = 1_000_000;
    const h = await harness({ nativeReview: { idleDelayMs: 60_000 }, now: () => clock });
    await h.say('We now meet on Thursdays.');
    await h.fw.maintenanceTick();
    clock += 61_000;
    // The refused reply and its one corrective round, refused again: one failed pass.
    h.scripted.completeReplies.push(() => text('not a decision'), () => text('still not a decision'));
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(2);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    clock += 3_600_000;
    expect(h.cm.isReady()).toBe(true);
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(2);
  }, 60_000);

  test('idle unset (control): below the threshold an idle resident is never reviewed', async () => {
    let clock = 1_000_000;
    const h = await harness({ now: () => clock });
    await h.say('We now meet on Thursdays.');
    await h.fw.maintenanceTick();
    clock += 24 * 3_600_000;
    expect(h.cm.isReady()).toBe(true);
    await h.fw.maintenanceTick();
    expect(h.strategy.getLastNativeAssessment()).toMatchObject({ due: false, reason: 'below-start-threshold' });
    expect(reviewRequests(h)).toHaveLength(0);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
  }, 60_000);

  test('ordinary pressure: at the start threshold the pass begins without waiting for idle', async () => {
    const h = await harness({ ...SMALL, nativeReview: { ...SMALL.nativeReview, startHeadroomTokens: 10_000, idleDelayMs: 3_600_000 } });
    for (let i = 1; i <= 3; i++) await h.say(`marker-${i} ` + prose(9_000));
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    h.scripted.completeReplies.push(noChange());
    await h.fw.maintenanceTick();
    const a = h.strategy.getLastNativeAssessment()!;
    expect(a).toMatchObject({ due: true, trigger: 'pressure' });
    // The ordinary request itself: no bounded source.
    expect(a.sourceUnits).toBeUndefined();
    expect(a.blocked).toBeUndefined();
    expect(a.prefixTokens! + a.suffixReserveTokens! + a.lookupReserveTokens! + a.outputReserveTokens! + a.startHeadroomTokens!)
      .toBeGreaterThanOrEqual(60_000);
    expect(a.prefixTokens! + a.suffixReserveTokens! + a.lookupReserveTokens! + a.outputReserveTokens!).toBeLessThanOrEqual(60_000);
    expect(reviewRequests(h)).toHaveLength(1);
    for (const carried of ['marker-1', 'marker-2', 'marker-3']) expect(JSON.stringify(reviewRequests(h)[0]!.messages)).toContain(carried);
    expect(h.strategy.getReviewedThroughSequence()).toBe(rows(h).at(-1)!.sequence);
    expectNoReviewLeak(h);
  }, 60_000);
});

describe.if(HAS_SHARED_ROUND)('native Review recovery of a missed window (scripted adapter, 60k configured limit)', () => {
  test('missed threshold: the blocked window is reviewed over its leading complete units, credited through exactly those, and the next ordinary turn rolls over', async () => {
    const h = await missedWindow();
    // The fifth turn was refused: nothing reviewed, so nothing could be cut.
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(true);
    expect(ordinaryRequests(h)).toHaveLength(4);
    const stored = structuredClone(rows(h));
    expect(stored).toHaveLength(9);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect(h.cm.isReady()).toBe(false);

    h.scripted.completeReplies.push(noChange());
    await h.fw.maintenanceTick();
    const reqs = reviewRequests(h);
    expect(reqs).toHaveLength(1);
    const a = h.strategy.getLastNativeAssessment()!;
    // Three whole exchanges (six stored rows, each a complete unit) fit the ceiling with every reserve.
    expect(a).toMatchObject({
      due: true, trigger: 'recovery', blocked: true, ceilingTokens: 60_000, configuredLimitTokens: 60_000,
      sourceUnits: 6, sourceFromSequence: stored[0]!.sequence, sourceThroughSequence: stored[5]!.sequence,
    });
    expect(a.prefixTokens! + a.suffixReserveTokens! + a.lookupReserveTokens! + a.outputReserveTokens!).toBeLessThanOrEqual(60_000);
    const sent = JSON.stringify(reqs[0]!.messages);
    for (const carried of ['marker-1', 'marker-2', 'marker-3']) expect(sent).toContain(carried);
    for (const left of ['marker-4', 'marker-5']) expect(sent).not.toContain(left);
    expect(JSON.stringify(reqs[0]!.messages.at(-1))).toContain(SUFFIX_MARK);
    expect(sent).toContain(`Review only messages ${stored[0]!.sequence} to ${stored[5]!.sequence} (`);
    // Credit stops at the source: the later rows stay unreviewed and stored.
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored[5]!.sequence);
    expect(h.strategy.getAnchor()).toBe(0);
    expect(h.strategy.getState().pendingGeneration).toBeNull();
    expect(rows(h)).toEqual(stored);
    // A safe cut now exists: no further Review is due, the rollover is the ordinary select's.
    expect(h.cm.isReady()).toBe(true);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(true);

    await h.say('next question');
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    expect(h.strategy.getAnchor()).toBeGreaterThan(0);
    // Never past the first unreviewed row.
    expect(h.strategy.getAnchor()).toBeLessThanOrEqual(stored[6]!.sequence);
    const ordinary = ordinaryRequests(h);
    expect(ordinary).toHaveLength(5);
    const turn = JSON.stringify(ordinary.at(-1)!.messages);
    for (const kept of ['marker-4', 'marker-5', 'next question']) expect(turn).toContain(kept);
    expect(turn).not.toContain('marker-1');
    // Raw history is retained in full; only the window moved.
    expect(rows(h).slice(0, 9)).toEqual(stored);
    expect(rows(h).at(-1)!.participant).toBe(AGENT);
    expect(reviewRequests(h)).toHaveLength(1);
    expectNoReviewLeak(h);
  }, 120_000);

  test('missed threshold, still under budget: a first round over the ceiling is reviewed in bounded sources, not refused; ordinary turns never pause', async () => {
    const h = await harness(SMALL);
    // Four turns, never assessed in between: under the ordinary budget, but
    // the whole request plus suffix and response allowance exceeds the ceiling.
    for (let i = 1; i <= 4; i++) await h.say(`marker-${i} ` + prose(9_000));
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    const stored = structuredClone(rows(h));
    expect(stored).toHaveLength(8);
    h.scripted.completeReplies.push(noChange(), noChange());
    await h.fw.maintenanceTick();
    const reqs = reviewRequests(h);
    expect(reqs).toHaveLength(2);
    const first = JSON.stringify(reqs[0]!.messages);
    const second = JSON.stringify(reqs[1]!.messages);
    // Complete units in order, each stored row reviewed in exactly one pass.
    expect(first).toContain('marker-1');
    expect(first).not.toContain('marker-4');
    expect(second).toContain('marker-4');
    expect(second).not.toContain('marker-1');
    for (const marker of ['marker-2', 'marker-3']) expect(first.includes(marker)).not.toBe(second.includes(marker));
    const a = h.strategy.getLastNativeAssessment()!;
    expect(a).toMatchObject({ due: true, trigger: 'recovery', sourceThroughSequence: stored[7]!.sequence });
    expect(a.blocked).toBeUndefined();
    expect(a.prefixTokens! + a.suffixReserveTokens! + a.outputReserveTokens!).toBeLessThanOrEqual(60_000);
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored[7]!.sequence);
    expect(h.notices.some((n) => n.kind === NATIVE_REVIEW_BUDGET_ALERT_KIND)).toBe(false);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    expect(h.strategy.getAnchor()).toBe(0);
    expect(rows(h)).toEqual(stored);
    expect(h.cm.isReady()).toBe(true);
    expectNoReviewLeak(h);
  }, 120_000);

  test('with the v1 window on, a first round over the ceiling is still the bounded recovery lane, not a v1 window pass: no next window starts from it', async () => {
    const h = await harness({ ...SMALL, nativeReview: { ...SMALL.nativeReview, v1Window: true } });
    for (let i = 1; i <= 4; i++) await h.say(`marker-${i} ` + prose(9_000));
    const stored = structuredClone(rows(h));
    h.scripted.completeReplies.push(noChange(), noChange());
    await h.fw.maintenanceTick();
    // Reduced leading-unit requests, as without v1 (each lacks part of the ordinary context).
    const reqs = reviewRequests(h);
    expect(reqs).toHaveLength(2);
    expect(JSON.stringify(reqs[0]!.messages)).not.toContain('marker-4');
    expect(JSON.stringify(reqs[1]!.messages)).not.toContain('marker-1');
    expect(h.strategy.getLastNativeAssessment()).toMatchObject({ due: true, trigger: 'recovery' });
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored[7]!.sequence);
    // Not a v1 window pass: the next ordinary turn keeps the whole window.
    await h.say('after recovery');
    expect(h.strategy.getAnchor()).toBe(0);
    const turn = JSON.stringify(ordinaryRequests(h).at(-1)!.messages);
    for (const marker of ['marker-1', 'marker-4', 'after recovery']) expect(turn).toContain(marker);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    expectNoReviewLeak(h);
  }, 120_000);

  // a whole v1 pass authorizes a window start right
  // after the boundary it credited, not after a later frontier a bounded
  // recovery pass credited (those rows were not reviewed by the v1 pass).
  test('with the v1 window on, whole v1 credit -> bounded recovery credit -> ordinary turn: the window starts right after the v1 boundary and keeps the rows only recovery reviewed', async () => {
    const h = await harness({ ...SMALL, nativeReview: { ...SMALL.nativeReview, v1Window: true, startHeadroomTokens: 500_000 } });
    await h.say('v1 first');
    h.scripted.completeReplies.push(noChange());
    await h.fw.maintenanceTick();
    const v1Boundary = rows(h).at(-1)!.sequence;
    expect(h.strategy.getReviewedThroughSequence()).toBe(v1Boundary);
    expect(h.strategy.getLastNativeAssessment()!.sourceUnits).toBeUndefined();
    for (let i = 1; i <= 4; i++) h.cm.presentRows([h.cm.addMessage('Other', text(`dyrow-${i} ` + prose(9_000)))]);
    h.scripted.completeReplies.push(noChange(), noChange());
    await h.fw.maintenanceTick();
    const later = rows(h).at(-1)!.sequence;
    expect(h.strategy.getLastNativeAssessment()).toMatchObject({ trigger: 'recovery' });
    expect(h.strategy.getReviewedThroughSequence()).toBe(later);
    expect(h.strategy.getAnchor()).toBe(0);
    await h.say('after bounded');
    // The v1 start, at the row right after its own credited boundary.
    expect(h.strategy.getAnchor()).toBe(rows(h).find((m) => m.sequence > v1Boundary)!.sequence);
    const turn = JSON.stringify(ordinaryRequests(h).at(-1)!.messages);
    for (const marker of ['dyrow-1', 'dyrow-4', 'after bounded']) expect(turn).toContain(marker);
    expect(turn).not.toContain('v1 first');
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    expectNoReviewLeak(h);
  }, 120_000);

  test('one large inbound: unreviewed history below the threshold is recovered and the inbound is kept for the ordinary turn', async () => {
    const h = await harness(SMALL);
    await h.say('marker-1 ' + prose(9_000));
    await h.say('marker-2 ' + prose(9_000));
    await h.fw.maintenanceTick();
    expect(h.strategy.getLastNativeAssessment()).toMatchObject({ due: false, reason: 'below-start-threshold' });
    await h.say('big-inbound ' + prose(30_000));
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(true);
    const stored = structuredClone(rows(h));
    expect(stored).toHaveLength(5);

    h.scripted.completeReplies.push(noChange());
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(1);
    expect(h.strategy.getLastNativeAssessment()).toMatchObject({
      due: true, trigger: 'recovery', blocked: true, sourceUnits: 4, sourceThroughSequence: stored[3]!.sequence,
    });
    const sent = JSON.stringify(reviewRequests(h)[0]!.messages);
    expect(sent).toContain('marker-2');
    expect(sent).not.toContain('big-inbound');
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored[3]!.sequence);
    expect(rows(h)).toEqual(stored);

    await h.say('after the inbound');
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    const turn = JSON.stringify(ordinaryRequests(h).at(-1)!.messages);
    expect(turn).toContain('big-inbound');
    expect(turn).not.toContain('marker-1');
    expect(h.strategy.getAnchor()).toBeLessThanOrEqual(stored[4]!.sequence);
    expect(rows(h).slice(0, 5)).toEqual(stored);
    expectNoReviewLeak(h);
  }, 120_000);

  test('no unit fits: what fits is recovered, then the oversized unit is refused exactly, once, with nothing sent or credited for it', async () => {
    let clock = 1_000_000;
    const h = await harness({ ...SMALL, now: () => clock });
    await h.say('small talk first');
    await h.say('huge-inbound ' + prose(50_000));
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(true);
    const stored = structuredClone(rows(h));
    expect(stored).toHaveLength(3);

    // One reply only: a second Review round would fail the scripted transport.
    h.scripted.completeReplies.push(noChange());
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(1);
    expect(JSON.stringify(reviewRequests(h)[0]!.messages)).not.toContain('huge-inbound');
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored[1]!.sequence);
    const a = h.strategy.getLastNativeAssessment()!;
    expect(a).toMatchObject({
      due: false, reason: 'start-exceeds-ceiling', blocked: true, ceilingTokens: 60_000,
      sourceUnits: 1, sourceFromSequence: stored[2]!.sequence, sourceThroughSequence: stored[2]!.sequence,
    });
    expect(a.prefixTokens! + a.suffixReserveTokens! + a.outputReserveTokens!).toBeGreaterThan(60_000);
    const alerts = h.notices.filter((n) => n.kind === NATIVE_REVIEW_BUDGET_ALERT_KIND);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.data).toMatchObject({
      code: 'start-exceeds-ceiling', blocked: true, sourceUnits: 1, ceilingTokens: 60_000,
      reviewedThroughSequence: stored[1]!.sequence,
    });
    expect(alerts[0]!.message).toContain('nothing sent, written or credited');
    expect(alerts[0]!.message).toContain('ordinary turns stay paused');
    // Bounded: the refused backlog asks for no more maintenance, now or later.
    expect(h.cm.isReady()).toBe(true);
    clock += 24 * 3_600_000;
    expect(h.cm.isReady()).toBe(true);
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(1);
    expect(h.notices.filter((n) => n.kind === NATIVE_REVIEW_BUDGET_ALERT_KIND)).toHaveLength(1);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(true);
    expect(h.strategy.getAnchor()).toBe(0);
    expect(rows(h)).toEqual(stored);
    expectNoReviewLeak(h);
  }, 120_000);

  test('actual Review ceiling: an explicit Review-only maximum lets the whole blocked window be reviewed; the ordinary budget is unchanged', async () => {
    const h = await harness({ ...SMALL, nativeReview: { ...SMALL.nativeReview, reviewCeilingTokens: 200_000 } });
    await h.say('small talk first');
    await h.say('huge-inbound ' + prose(50_000));
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(true);
    const stored = structuredClone(rows(h));
    h.scripted.completeReplies.push(noChange());
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(1);
    const a = h.strategy.getLastNativeAssessment()!;
    expect(a).toMatchObject({
      due: true, trigger: 'recovery', blocked: true, ceilingTokens: 200_000, configuredLimitTokens: 60_000,
      sourceUnits: 3, sourceThroughSequence: stored[2]!.sequence,
    });
    expect(a.openings).toBeUndefined();
    expect(JSON.stringify(reviewRequests(h)[0]!.messages)).toContain('huge-inbound');
    // Over the configured limit under the Review-only ceiling: the existing warning, once.
    expect(h.notices.filter((n) => n.kind === NATIVE_REVIEW_OVER_LIMIT_ALERT_KIND)).toHaveLength(1);
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored[2]!.sequence);
    // Reviewed, but the newest unit alone still exceeds the ordinary budget:
    // the rollover stays refused and nothing was cut.
    expect(h.fw.getAgent(AGENT)!.contextBudgetTokens).toBe(60_000);
    expect(h.cm.isReady()).toBe(true);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(true);
    expect(h.strategy.getAnchor()).toBe(0);
    expect(rows(h)).toEqual(stored);
    expectNoReviewLeak(h);
  }, 120_000);

  test('no false credit, bounded retry: a failed recovery pass credits nothing and is reassessed at most twice per backlog', async () => {
    let clock = 1_000_000;
    const h = await missedWindow({ now: () => clock });
    const stored = structuredClone(rows(h));
    // Each pass: the refused reply and its one corrective round, refused again.
    for (let i = 0; i < 6; i++) h.scripted.completeReplies.push(() => text('not a decision'));
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(2);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    // Not again at once (no spin); again only past the backing-off delay.
    expect(h.cm.isReady()).toBe(true);
    clock += 59_000;
    expect(h.cm.isReady()).toBe(true);
    clock += 2_000;
    expect(h.cm.isReady()).toBe(false);
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(4);
    clock += 119_000;
    expect(h.cm.isReady()).toBe(true);
    clock += 2_000;
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(6);
    // The bound: the same backlog is not attempted a fourth time.
    clock += 24 * 3_600_000;
    expect(h.cm.isReady()).toBe(true);
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(6);
    expect(h.scripted.completeReplies).toHaveLength(0);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect(h.strategy.getAnchor()).toBe(0);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(true);
    expect(rows(h)).toEqual(stored);

    // A changed backlog (a new stored row) is a new, supported recovery.
    await h.say('are you there?');
    expect(ordinaryRequests(h)).toHaveLength(4);
    h.scripted.completeReplies.push(noChange());
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(7);
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored[5]!.sequence);
    expectNoReviewLeak(h);
  }, 120_000);

  test('holds: an ambiguous write stops recovery as it stops every Review', async () => {
    const h = await missedWindow();
    expect(h.cm.isReady()).toBe(false);
    h.coordinator.recordUnreconciledWrite({ conceptId: 'notes/meetings', reviewedThroughSequence: 0, anchor: 0 });
    expect(h.cm.isReady()).toBe(true);
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(0);
    expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: false, writeOutcome: 'unknown' });
    expect(reviewRequests(h)).toHaveLength(0);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
  }, 120_000);

  test('policy: with the legacy blocked-rollover Review kept on, the native pass leaves a blocked window to that lane', async () => {
    const h = await missedWindow({ autoReviewOnBlockedRollover: true });
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(true);
    await h.fw.maintenanceTick();
    // The legacy lane ran as configured (the auxiliary path, which this
    // scripted transport refuses); no native round was opened for the window.
    expect(h.scripted.calls.some((c) => c.kind === 'complete')).toBe(true);
    expect(reviewRequests(h)).toHaveLength(0);
    expect(h.strategy.getLastNativeAssessment()).toBeNull();
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
  }, 120_000);

  test('manual request: runs the native recovery; when it cannot start, the non-native Review is not substituted', async () => {
    const h = await missedWindow();
    const stored = structuredClone(rows(h));
    h.scripted.completeReplies.push(noChange());
    const first = await h.strategy.triggerMemoryReview();
    expect(first).toMatchObject({ ok: true, reviewedThroughSequence: stored[5]!.sequence, gitCommit: null });
    expect(reviewRequests(h)).toHaveLength(1);
    expect(h.strategy.getLastNativeAssessment()).toMatchObject({ due: true, trigger: 'manual', blocked: true, sourceUnits: 6 });
    // Nothing left that the native pass may review now (a safe rollover is available).
    const second = await h.strategy.triggerMemoryReview();
    expect(second.ok).toBe(false);
    expect((second as { reason: string }).reason).toContain('the non-native Review is not substituted');
    expect(reviewRequests(h)).toHaveLength(1);
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored[5]!.sequence);
    expect(rows(h)).toEqual(stored);
    expectNoReviewLeak(h);
  }, 120_000);

  test('a Review request is assembled on the active generation: no pending pack is gathered for it while turns are paused, and an ordinary gather is neither borrowed nor replaced', async () => {
    // The pack names its generation only where the recipe's core heading asks for it.
    const h = await harness({ prompts: { corePreamble: '# Core memory ({tag})\nYou change it only during Memory Review.' } });
    await h.say('We now meet on Thursdays.');
    const active = h.coordinator.getActiveGeneration();
    const pending: PendingGeneration = {
      gen: 1, tag: 'gen.1', gitCommit: 'c'.repeat(40), coreSha256: active.coreSha256,
      reviewedThroughSequence: rows(h).at(-1)!.sequence, provenance: [],
    } as unknown as PendingGeneration;
    h.coordinator.setPendingGeneration(pending);
    h.coordinator.pauseOrdinaryTurnsSilently('synthetic blocked rollover');
    // An ordinary turn that may roll over is prepared with the pending pack.
    expect(h.coordinator.gatherPack()).toContain('(gen.1)');
    expect(h.coordinator.hasGatheredPending(pending)).toBe(true);
    let inside!: () => void, release!: () => void;
    const entered = new Promise<void>((r) => { inside = r; });
    const held = new Promise<void>((r) => { release = r; });
    const assembly = h.coordinator.withReviewAssembly(null, async () => {
      // The Review's own gather: the active pack, and the ordinary turn's gathered pack stays its own.
      expect(h.coordinator.gatherPack()).toContain('(gen.0)');
      expect(h.coordinator.hasGatheredPending(pending)).toBe(true);
      inside();
      await held;
      expect(h.coordinator.gatherPack()).toContain('(gen.0)');
      return 'assembled';
    });
    await entered;
    // Meanwhile, outside that operation: an ordinary gather is the ordinary one.
    expect(h.coordinator.currentReviewAssembly()).toBeNull();
    expect(h.coordinator.gatherPack()).toContain('(gen.1)');
    expect(h.coordinator.hasGatheredPending(pending)).toBe(true);
    release();
    expect(await assembly).toBe('assembled');
    // The Review's later gather did not take the ordinary turn's pending pack away.
    expect(h.coordinator.hasGatheredPending(pending)).toBe(true);
    expect(h.coordinator.gatherPack()).toContain('(gen.1)');
  }, 60_000);
});

// Regressions for the independent review: what a
// bounded pass exposes is not what it must keep valid, and a private
// assembly's bounded source and pack belong to that assembly's own operation.
describe('native recovery: held ancestry and private assembly isolation', () => {
  const HAS_SHARED_ROUND_T = HAS_SHARED_ROUND ? test : test.skip;

  /** Four ~9k turns under a 60k limit: two bounded passes; the second omits the rows the first reviewed. */
  async function twoBoundedPasses(opts: HarnessOptions = {}) {
    const h = await harness({ ...SMALL, ...opts, nativeReview: { ...SMALL.nativeReview, ...(opts.nativeReview ?? {}) } });
    for (let i = 1; i <= 4; i++) await h.say(`marker-${i} ` + prose(9_000));
    return h;
  }
  const lookup = () => json({ action: 'lookup', queries: [{ text: 'meetings' }], shows: ['notes/meetings'] });
  const plan = (h: Harness) => {
    const content = h.review.noteBody('notes/meetings');
    return text(JSON.stringify({
      action: 'plan', summary: 'record rhythm', candidates: ['weekly rhythm'],
      updates: [{ path: 'notes/meetings', mode: 'update', baseSha256: digest(content), content: content + '\nWeekly rhythm noted.' }],
    }));
  };
  const writes = (h: Harness) => h.review.calls.filter((c) => c.op === 'write');

  HAS_SHARED_ROUND_T('credit: a reviewed row before the source that becomes held (real CM hold) during the pass vetoes the credit; its bytes were not sent', async () => {
    const h = await twoBoundedPasses();
    const stored = structuredClone(rows(h));
    let before = 0;
    h.scripted.completeReplies.push(noChange(), () => {
      before = h.strategy.getReviewedThroughSequence();
      // The real public context-manager hold, on a row the first pass reviewed
      // and the second pass's request does not carry.
      h.cm.holdCompression([rows(h)[0]!.id]);
      return text(JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: [] }));
    });
    await h.fw.maintenanceTick();
    const reqs = reviewRequests(h);
    expect(reqs).toHaveLength(2);
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(stored.at(-1)!.sequence);
    // Exposure stays bounded: the held ancestor was not in the second request.
    expect(JSON.stringify(reqs[1]!.messages)).not.toContain('marker-1');
    expect(JSON.stringify(reqs[1]!.messages)).toContain('marker-4');
    // Validation is the whole active ancestry: no credit past the held row.
    expect(h.strategy.getReviewedThroughSequence()).toBe(before);
    expect(h.strategy.getAnchor()).toBe(0);
    expect(h.strategy.getState().pendingGeneration).toBeNull();
    expect(rows(h)).toEqual(stored);
    expectNoReviewLeak(h);
  }, 120_000);

  HAS_SHARED_ROUND_T('credit (control): the same two bounded passes with nothing held credit every row', async () => {
    const h = await twoBoundedPasses();
    const stored = structuredClone(rows(h));
    let before = 0;
    h.scripted.completeReplies.push(noChange(), () => {
      before = h.strategy.getReviewedThroughSequence();
      return text(JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: [] }));
    });
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(2);
    expect(before).toBeGreaterThan(0);
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored.at(-1)!.sequence);
    expectNoReviewLeak(h);
  }, 120_000);

  HAS_SHARED_ROUND_T('credit: a reviewed row before the source that becomes uncertain during the pass vetoes the credit', async () => {
    const h = await twoBoundedPasses();
    let before = 0;
    h.scripted.completeReplies.push(noChange(), () => {
      before = h.strategy.getReviewedThroughSequence();
      h.strategy.markUncertainSequence(rows(h)[1]!.sequence);
      return text(JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: [] }));
    });
    await h.fw.maintenanceTick();
    expect(before).toBeGreaterThan(0);
    expect(h.strategy.getReviewedThroughSequence()).toBe(before);
  }, 120_000);

  HAS_SHARED_ROUND_T('pre-write: a held reviewed row before the source refuses the write before it is dispatched', async () => {
    const h = await twoBoundedPasses();
    let before = 0;
    h.scripted.completeReplies.push(noChange(), lookup(), () => {
      before = h.strategy.getReviewedThroughSequence();
      h.cm.holdCompression([rows(h)[0]!.id]);
      return plan(h);
    });
    await h.fw.maintenanceTick();
    expect(reviewRequests(h)).toHaveLength(3);
    expect(before).toBeGreaterThan(0);
    expect(writes(h)).toEqual([]);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(h.strategy.getReviewedThroughSequence()).toBe(before);
    expect(h.strategy.getState().pendingGeneration).toBeNull();
  }, 120_000);

  HAS_SHARED_ROUND_T('confirmed-write finalization: a reviewed row before the source held while the write is in flight leaves the write unreconciled, not credited', async () => {
    const h = await twoBoundedPasses();
    let before = 0;
    const write = h.review.memory.write.bind(h.review.memory);
    h.review.memory.write = async (...args: Parameters<typeof write>) => {
      before = h.strategy.getReviewedThroughSequence();
      h.cm.holdCompression([rows(h)[0]!.id]);
      return write(...args);
    };
    h.scripted.completeReplies.push(noChange(), lookup(), () => plan(h));
    await h.fw.maintenanceTick();
    expect(before).toBeGreaterThan(0);
    expect(writes(h)).toEqual([{ op: 'write', arg: 'notes/meetings' }]);
    // The receipt is not finalized over a held ancestry: the outcome is in doubt and stops further Review.
    expect(h.coordinator.hasUnreconciledWrite()).toBe(true);
    expect(h.strategy.getReviewedThroughSequence()).toBe(before);
    expect(h.strategy.getState().pendingGeneration).toBeNull();
    // With the write journal that stop is saved and typed: the write was confirmed, the credit was not.
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ durable: true, cause: 'credit-not-finalized' });
    expect(h.strategy.getReviewWriteHold()).toMatchObject({ state: 'blocked', blockedReason: 'credit-not-finalized', reviewedThroughSequence: before });
    expect(h.strategy.getReviewWriteHold()!.ops.map((op) => [op.conceptId, op.status])).toEqual([['notes/meetings', 'confirmed']]);
  }, 120_000);

  HAS_SHARED_ROUND_T('each later write of a plan over a bounded source passes the whole-ancestry gate: a reviewed row before the source held after the first write stops the second before dispatch, as a saved partial stop with no credit', async () => {
    const h = await twoBoundedPasses();
    const outcomes: string[] = [];
    const recordPass = h.coordinator.recordNativeReviewPass.bind(h.coordinator);
    h.coordinator.recordNativeReviewPass = (code) => { outcomes.push(code); recordPass(code); };
    let before = 0;
    const write = h.review.memory.write.bind(h.review.memory);
    h.review.memory.write = async (...args: Parameters<typeof write>) => {
      // After the first dispatch: a real context-manager hold on a row the first pass reviewed, which this pass's
      // request does not carry.
      before = h.strategy.getReviewedThroughSequence();
      h.cm.holdCompression([rows(h)[0]!.id]);
      return write(...args);
    };
    const ids = ['notes/meetings', 'notes/rhythm'];
    h.scripted.completeReplies.push(
      noChange(),
      json({ action: 'lookup', queries: [{ text: 'meetings' }], shows: ids }),
      () => text(JSON.stringify({
        action: 'plan', summary: 'two independent changes', candidates: ['weekly rhythm'],
        updates: ids.map((id) => {
          const content = h.review.noteBody(id);
          return { path: id, mode: 'update', baseSha256: digest(content), content: `${content}\nWeekly rhythm noted in ${id}.` };
        }),
      })),
    );
    await h.fw.maintenanceTick();
    expect(outcomes).toEqual(['credited', 'write-incomplete']);
    expect(before).toBeGreaterThan(0);
    // The bounded request never carried the held ancestor; the gate read it from the store.
    expect(JSON.stringify(reviewRequests(h).at(-1)!.messages)).not.toContain('marker-1');
    // One write was dispatched; the second was never sent.
    expect(writes(h)).toEqual([{ op: 'write', arg: 'notes/meetings' }]);
    const hold = h.strategy.getReviewWriteHold()!;
    expect(hold).toMatchObject({ state: 'blocked', blockedReason: 'incomplete-plan', reviewedThroughSequence: before });
    expect(hold.ops.map((op) => [op.conceptId, op.status])).toEqual([['notes/meetings', 'confirmed'], ['notes/rhythm', 'planned']]);
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ conceptId: 'notes/rhythm', durable: true, cause: 'incomplete-plan' });
    // Nothing credited or staged; later ticks start nothing.
    expect(h.strategy.getReviewedThroughSequence()).toBe(before);
    expect(h.strategy.getState().pendingGeneration).toBeNull();
    expect(h.strategy.getAnchor()).toBe(0);
    const sent = reviewRequests(h).length;
    await h.fw.maintenanceTick();
    expect(reviewRequests(h).length).toBe(sent);
    // Operators are told what is known: the stopping write did not land, an earlier one is kept, the stop is saved.
    const stops = h.notices.filter((n) => n.kind === REVIEW_WRITE_UNCERTAIN_KIND);
    expect(stops).toHaveLength(1);
    const shown = withReviewPassText({ type: 'ops:alert', kind: stops[0]!.kind, message: stops[0]!.message, data: stops[0]!.data });
    expect(shown.data).toEqual({ reviewedThroughSequence: before, reconciliationRequired: true, inMemoryOnly: false, cause: 'incomplete-plan' });
    expect(String(shown.message)).toContain('was refused or never sent and did not land');
    expect(JSON.stringify(shown)).not.toContain('notes/');
  }, 120_000);

  HAS_SHARED_ROUND_T('write (control): with nothing held the second bounded pass writes once and is credited through its source', async () => {
    const h = await twoBoundedPasses();
    const stored = structuredClone(rows(h));
    h.scripted.completeReplies.push(noChange(), lookup(), () => plan(h));
    await h.fw.maintenanceTick();
    expect(writes(h)).toEqual([{ op: 'write', arg: 'notes/meetings' }]);
    expect(h.coordinator.hasUnreconciledWrite()).toBe(false);
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored.at(-1)!.sequence);
    expect(h.strategy.getState().pendingGeneration?.sharedNote?.id).toBe('notes/meetings');
    expect(rows(h)).toEqual(stored);
  }, 120_000);

  /** Holds the nth private opening inside its own assembly until released. */
  function holdOpening(n: number) {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((r) => { entered = r; });
    const held = new Promise<void>((r) => { release = r; });
    const state = { openings: 0 };
    const wrapOpener: HarnessOptions['wrapOpener'] = (open) => async (name, options) => {
      if (++state.openings === n) { entered(); await held; }
      return open(name, options);
    };
    return { wrapOpener, started, release: () => release(), state };
  }

  HAS_SHARED_ROUND_T('public preview during a private assembly over a blocked window is the ordinary preview: refused as outside it, never the bounded source', async () => {
    // The second opening is the one whose source the sizing has reduced.
    const gate = holdOpening(2);
    const h = await missedWindow({ wrapOpener: gate.wrapOpener });
    const stored = structuredClone(rows(h));
    await expect(h.fw.previewActivation(AGENT)).rejects.toThrow('no safe coherent cut');
    h.scripted.completeReplies.push(noChange());
    const tick = h.fw.maintenanceTick();
    await gate.started;
    let preview: unknown;
    let refused: unknown;
    try {
      preview = await h.fw.previewActivation(AGENT);
    } catch (err) {
      refused = err;
    } finally {
      gate.release();
      await tick;
    }
    expect(preview).toBeUndefined();
    expect(String(refused)).toContain('no safe coherent cut');
    // The private assembly was not disturbed by the preview.
    expect(reviewRequests(h)).toHaveLength(1);
    expect(h.strategy.getLastNativeAssessment()).toMatchObject({ due: true, blocked: true, sourceThroughSequence: stored[5]!.sequence });
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored[5]!.sequence);
    expect(h.coordinator.currentReviewAssembly()).toBeNull();
    expectNoReviewLeak(h);
  }, 120_000);

  HAS_SHARED_ROUND_T('public preview during a private assembly over an under-budget window shows the whole ordinary window', async () => {
    const gate = holdOpening(2);
    const h = await twoBoundedPasses({ wrapOpener: gate.wrapOpener });
    const stored = structuredClone(rows(h));
    const outside = JSON.stringify((await h.fw.previewActivation(AGENT) as { messages: unknown }).messages);
    h.scripted.completeReplies.push(noChange(), noChange());
    const tick = h.fw.maintenanceTick();
    await gate.started;
    let during = '';
    let withInjections = '';
    try {
      during = JSON.stringify((await h.fw.previewActivation(AGENT) as { messages: unknown }).messages);
      withInjections = JSON.stringify((await h.fw.previewActivation(AGENT, { injections: true }) as { messages: unknown }).messages);
    } finally {
      gate.release();
      await tick;
    }
    for (const marker of ['marker-1', 'marker-2', 'marker-3', 'marker-4']) {
      expect(during).toContain(marker);
      expect(withInjections).toContain(marker);
    }
    expect(during).toBe(outside);
    // Both bounded passes still ran over their own sources and were credited.
    const reqs = reviewRequests(h);
    expect(reqs).toHaveLength(2);
    expect(JSON.stringify(reqs[0]!.messages)).not.toContain('marker-4');
    expect(JSON.stringify(reqs[1]!.messages)).not.toContain('marker-1');
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored.at(-1)!.sequence);
    expectNoReviewLeak(h);
  }, 120_000);

  HAS_SHARED_ROUND_T('a genuine wake during a private assembly gets the full ordinary request; the stale assembly is dropped and its slot released', async () => {
    const gate = holdOpening(2);
    const h = await twoBoundedPasses({ wrapOpener: gate.wrapOpener });
    h.scripted.completeReplies.push(noChange(), noChange(), noChange());
    const tick = h.fw.maintenanceTick();
    await gate.started;
    const ordinaryBefore = ordinaryRequests(h).length;
    try {
      h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'wake-marker during assembly' } as ProcessEvent);
      const deadline = Date.now() + 30_000;
      while (ordinaryRequests(h).length === ordinaryBefore && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    } finally {
      gate.release();
      await tick;
    }
    await h.fw.runUntilIdle();
    const ordinary = ordinaryRequests(h);
    expect(ordinary).toHaveLength(ordinaryBefore + 1);
    const turn = JSON.stringify(ordinary.at(-1)!.messages);
    // The whole ordinary window, not the private assembly's bounded span.
    for (const marker of ['marker-1', 'marker-2', 'marker-3', 'marker-4', 'wake-marker']) expect(turn).toContain(marker);
    expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(false);
    // The assembly the wake overtook was dropped: any private request sent
    // before the ordinary turn's is the first bounded pass, without that row.
    const wakeAt = h.scripted.calls.findIndex((c) => c.kind === 'stream' && JSON.stringify(c.request.messages).includes('wake-marker'));
    for (const call of h.scripted.calls.slice(0, wakeAt)) {
      if (call.kind === 'review') expect(JSON.stringify(call.request.messages)).not.toContain('wake-marker');
    }
    expect(h.coordinator.currentReviewAssembly()).toBeNull();
    // The slot is free again: an explicit request is assessed, not turned away as busy.
    const manual = await h.strategy.triggerMemoryReview();
    if (!manual.ok) expect((manual as { reason: string }).reason).not.toContain('another native assessment is in progress');
    expectNoReviewLeak(h);
  }, 120_000);

  HAS_SHARED_ROUND_T('competing assessments: one owns the slot; the other assembles nothing and its unwinding leaves the owner intact', async () => {
    const gate = holdOpening(2);
    const h = await missedWindow({ wrapOpener: gate.wrapOpener });
    const stored = structuredClone(rows(h));
    h.scripted.completeReplies.push(noChange());
    const tick = h.fw.maintenanceTick();
    await gate.started;
    let first: Awaited<ReturnType<typeof h.strategy.triggerMemoryReview>>;
    let second: Awaited<ReturnType<typeof h.strategy.triggerMemoryReview>>;
    let direct: Awaited<ReturnType<typeof h.strategy.assessNativeReview>>;
    try {
      first = await h.strategy.triggerMemoryReview();
      // Had the first refusal's unwinding released the owner's slot, this one would open a round.
      second = await h.strategy.triggerMemoryReview();
      direct = await h.strategy.assessNativeReview((h.strategy as unknown as { lastStrategyCtx: Parameters<typeof h.strategy.assessNativeReview>[0] }).lastStrategyCtx, true);
      expect(gate.state.openings).toBe(2);
    } finally {
      gate.release();
      await tick;
    }
    for (const refused of [first, second]) {
      expect(refused.ok).toBe(false);
      expect((refused as { reason: string }).reason).toContain('another native assessment is in progress');
    }
    expect(direct).toEqual({ due: false });
    // The owner's assembly and pass completed as if alone.
    expect(gate.state.openings).toBe(2);
    expect(reviewRequests(h)).toHaveLength(1);
    expect(h.strategy.getReviewedThroughSequence()).toBe(stored[5]!.sequence);
    expect((h.strategy as unknown as { nativeAssessmentOwner: unknown }).nativeAssessmentOwner).toBeNull();
    expectNoReviewLeak(h);
  }, 120_000);

  HAS_SHARED_ROUND_T('a throwing or declined opening releases its own slot and scope; the next assessment proceeds', async () => {
    let mode: 'throw' | 'decline' | 'pass' = 'throw';
    const h = await missedWindow({
      wrapOpener: (open) => async (name, options) => {
        if (mode === 'throw') throw new Error('injected assembly fault');
        if (mode === 'decline') return { ok: false, declined: 'injected decline' };
        return open(name, options);
      },
    });
    const stored = structuredClone(rows(h));
    const thrown = await h.strategy.triggerMemoryReview();
    expect(thrown.ok).toBe(false);
    expect((thrown as { reason: string }).reason).toContain('assembly-failed');
    expect(h.coordinator.currentReviewAssembly()).toBeNull();
    mode = 'decline';
    const declined = await h.strategy.triggerMemoryReview();
    expect((declined as { reason: string }).reason).toContain('shared-round-declined');
    expect(h.coordinator.currentReviewAssembly()).toBeNull();
    expect(reviewRequests(h)).toHaveLength(0);
    mode = 'pass';
    h.scripted.completeReplies.push(noChange());
    const passed = await h.strategy.triggerMemoryReview();
    expect(passed).toMatchObject({ ok: true, reviewedThroughSequence: stored[5]!.sequence });
    // The ordinary preview is the ordinary one again (a safe cut now exists).
    const preview = JSON.stringify((await h.fw.previewActivation(AGENT) as { messages: unknown }).messages);
    expect(preview).toContain('marker-5');
    expectNoReviewLeak(h);
  }, 120_000);

  test('an assembly scope is seen only inside its own operation, each its own, and never after it settles', async () => {
    const h = await harness();
    const seen: Array<[string, unknown]> = [];
    let late!: () => void;
    const lateRead = new Promise<void>((r) => { late = r; });
    let releaseA!: () => void;
    const heldA = new Promise<void>((r) => { releaseA = r; });
    const a = h.coordinator.withReviewAssembly({ startSequence: 1, endSequence: 2 }, async (scope) => {
      // Started inside the operation, finishing after it: must not see the closed scope.
      setTimeout(() => { seen.push(['late', h.coordinator.currentReviewAssembly()]); late(); }, 50);
      await heldA;
      seen.push(['a', h.coordinator.currentReviewAssembly()?.source]);
      return scope;
    });
    const b = h.coordinator.withReviewAssembly({ startSequence: 7, endSequence: 9 }, async () => {
      await Promise.resolve();
      seen.push(['b', h.coordinator.currentReviewAssembly()?.source]);
    });
    seen.push(['outside', h.coordinator.currentReviewAssembly()]);
    await b;
    releaseA();
    const scopeA = await a;
    await lateRead;
    expect(scopeA.open).toBe(false);
    expect(seen).toEqual([
      ['outside', null],
      ['b', { startSequence: 7, endSequence: 9 }],
      ['a', { startSequence: 1, endSequence: 2 }],
      ['late', null],
    ]);
    await expect(h.coordinator.withReviewAssembly(null, async () => { throw new Error('assembly fault'); })).rejects.toThrow('assembly fault');
    expect(h.coordinator.currentReviewAssembly()).toBeNull();
  }, 60_000);

  test('a bounded assembly whose select was never served its source is refused, and an assembly fault cleans up', async () => {
    const h = await harness();
    const open = (h.strategy as unknown as {
      openNativeRound: (open: () => Promise<unknown>, view: { startSequence: number; endSequence: number } | null) => Promise<unknown>;
    }).openNativeRound.bind(h.strategy);
    await expect(open(async () => ({ ok: true }), { startSequence: 1, endSequence: 2 }))
      .rejects.toThrow('the bounded Review source was not served to this assembly');
    // A refused opening that carried a hold releases it.
    let released = 0;
    await expect(open(async () => ({ ok: true, hold: { signal: new AbortController().signal, release: () => { released++; } } }),
      { startSequence: 1, endSequence: 2 })).rejects.toThrow('the bounded Review source was not served to this assembly');
    expect(released).toBe(1);
    await expect(open(async () => { throw new Error('injected assembly fault'); }, { startSequence: 1, endSequence: 2 }))
      .rejects.toThrow('injected assembly fault');
    expect(h.coordinator.currentReviewAssembly()).toBeNull();
    // A whole-window assembly has no source to serve.
    expect(await open(async () => ({ ok: true }), null)).toEqual({ ok: true });
  }, 60_000);
});
