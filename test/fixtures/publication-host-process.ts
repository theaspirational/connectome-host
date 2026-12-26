// One Host start as a process of its own, so that it can really be lost (SIGKILL) and started again over the same
// Chronicle store and bundle: the product recipe and extension registration, AF, context manager, the native Review
// runner and the OKFy child, as test/bundle-memory-native-core-update.test.ts boots them. Only the model is scripted.
// Commands are JSON lines on stdin, answers are lines that start with "@@" on stdout. No provider, no network.
import { extensionRequestHooks, isolateWith } from '../bundle-memory-host.js';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import {
  AgentFramework, HistoryModule, resolveTimeZone, type Module, type ModuleContext, type ProcessEvent,
} from '@animalabs/agent-framework';
import { Membrane, type ContentBlock, type ProviderAdapter, type ProviderRequest, type ProviderResponse } from '@animalabs/membrane';
import { loadRecipe } from '../../src/recipe.js';
import { loadExtensions } from '../../src/extensions.js';
import { composeMcplChildEnv, mergeRecipeServers } from '../../src/mcpl-config.js';
import { buildFrameworkStrategy } from '../../src/framework-strategy.js';
import { buildFrameworkAgentConfig, membraneCachingOverride } from '../../src/framework-agent-config.js';
import { recipeFormatter } from '../../src/recipe-formatter.js';
import { LoggingProviderAdapter } from '../../src/logging-provider-wrapper.js';
import {
  PRIVATE_COMPLETION_EVIDENCE, hostMembraneRegistry, registerPrivateAttemptView,
  type DeclaresPrivateCompletionEvidence, type PrivateCompletionEvidence,
} from '../../src/private-provider-attempt.js';
import type { BundleMemoryModule, BundleMemoryStrategy } from '../../extensions/bundle-memory/index.js';
import type { BundleMemoryCoordinator } from '../../extensions/bundle-memory/coordinator.js';

const [, , recipePath, storeDir] = process.argv;
const AGENT = 'PilotAgent';
const MODEL = 'claude-haiku-5-5';
const REVIEW = '[Memory Review: private pass]';
/** Every Review of this start is the idle one (the product's early start), whose plan may also move and delete notes. */
const IDLE_REVIEWS = process.env.PUBLICATION_HOST_IDLE_REVIEWS === '1';
/** An idle Review begins only with room for a lookup beside its first round: 30000 used + 2048 + 100 + the default reserve of 37120. */
const CONTEXT_LIMIT = IDLE_REVIEWS ? 80_000 : 60_000;
const LOOKUP = 'Private OKFy read-only lookup results';

type Reply = (req: ProviderRequest) => ContentBlock[];
class ScriptedAdapter implements ProviderAdapter, DeclaresPrivateCompletionEvidence {
  readonly name = 'scripted-publication';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  reviews = 0;
  /** An ordinary window at 83% of its limit, so that the v1 automatic start (80%) finds a Review due; a turn that a Review let go on is not. */
  full = true;
  ordinary = 0;
  /** What an ordinary request is said to have used: 83% of the window, or, for idle Reviews, less than the 80% that ends idleness. */
  readonly ordinaryTokens = IDLE_REVIEWS ? 30_000 : 50_000;
  readonly ordinaryReplies: Reply[] = [];
  readonly reviewReplies: Reply[] = [];
  /** For each Review request, which of the test's turns (`say`) it showed the model. */
  readonly asked: string[][] = [];
  /** The oversized pages an idle Review's task list named ("- notes/x: N bytes"), each line once. */
  readonly oversized = new Set<string>();
  [PRIVATE_COMPLETION_EVIDENCE](response: ProviderResponse): PrivateCompletionEvidence | undefined {
    return typeof response.providerStopReason === 'string' ? { protocol: 'anthropic-messages', token: response.providerStopReason } : undefined;
  }
  supportsModel(): boolean { return true; }
  async complete(): Promise<ProviderResponse> { throw new Error('auxiliary complete() is not used here'); }
  async stream(request: ProviderRequest, callbacks: Parameters<ProviderAdapter['stream']>[1],
    options?: Parameters<ProviderAdapter['stream']>[2]): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    const review = JSON.stringify(request.messages).includes(REVIEW);
    if (review) this.reviews++; else this.ordinary++;
    if (review) for (const line of JSON.stringify(request.messages).match(/- notes\/[a-z-]+: \d+ bytes/g) ?? []) this.oversized.add(line);
    if (review) this.asked.push([...new Set(JSON.stringify(request.messages).match(/(?<=news about )notes\/[a-z]+/g) ?? [])]);
    const next = (review ? this.reviewReplies : this.ordinaryReplies).shift();
    // Before an idle Review the resident says nothing: AF would answer a reply without a channel, and that row is unread input.
    const content: ContentBlock[] = next ? next(request) : IDLE_REVIEWS && !review ? [{ type: 'text', text: ' ' }] : [{ type: 'text', text: 'Acknowledged.' }];
    content.forEach((b, i) => {
      if (b.type === 'text') callbacks.onChunk(b.text);
      callbacks.onContentBlock?.(i, b);
    });
    const stopReason = content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
    return { content, stopReason, providerStopReason: stopReason, // An ordinary window at 83% of its limit, so that the v1 automatic start (80%) finds a Review due.
      usage: { inputTokens: review ? 10 : this.ordinaryTokens, outputTokens: 10 },
      model: request.model, rawRequest: request, raw: {} } as ProviderResponse;
  }
}

class InboxModule implements Module {
  readonly name = 'test-inbox';
  async start(_ctx: ModuleContext) {}
  async stop() {}
  getTools() { return []; }
  async handleToolCall() { return { success: false, isError: true, error: 'no tools' }; }
  async onProcess(event: ProcessEvent) {
    if (event.type !== 'external-message') return {};
    const text = String((event as { content?: unknown }).content ?? '');
    return { addMessages: [{ participant: 'User', content: [{ type: 'text' as const, text }] }], requestInference: true };
  }
}

const recipe = await loadRecipe(recipePath!);
recipe.agent.provider = 'anthropic';
recipe.agent.model = MODEL;
const ext = recipe.extensions!['bundle-memory']!;
/** The Host as it was before Git publication: OKFy commits each write in place, and nothing of the new format is stored. */
const IN_PLACE = process.env.PUBLICATION_HOST_IN_PLACE === '1';
ext.config = { ...ext.config, gitPublication: !IN_PLACE, readBeforeWrite: { enabled: true },
  nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, startHeadroomTokens: 500_000,
    ...(IDLE_REVIEWS ? { cacheTtlMs: 600_000, cacheTtlMarginMs: 1_000, v1EarlyStartPercent: 1, v1EarlyIdleMs: 200, v1IdleReview: { maxPlanUpdates: 8 } } : {}),
    ...JSON.parse(process.env.PUBLICATION_HOST_NATIVE ?? '{}') as object } };
/** The bundle of its own that the entry of this Host's session names. */
const registry = await loadExtensions(recipe, process.env.PUBLICATION_HOST_MEMORY);
const timeZone = resolveTimeZone(recipe.agent.timezone);
const servers = mergeRecipeServers((recipe.mcpServers ?? {}) as unknown as Record<string, Record<string, unknown>>, [])
  .map(s => ({ ...s, env: composeMcplChildEnv(s.env as Record<string, string> | undefined, timeZone) }));
const isolated = isolateWith(registry, recipe, servers, storeDir!);
const strategy = buildFrameworkStrategy(recipe, MODEL, timeZone, registry, AGENT) as BundleMemoryStrategy;
const bundleMod = registry.modules[0]!.factory({
  timeZone, storePath: storeDir!, model: MODEL, config: registry.modules[0]!.config, agentName: AGENT, denyTools: [],
  strategyFactory: () => buildFrameworkStrategy(recipe, MODEL, timeZone, registry, AGENT),
}) as BundleMemoryModule;
const adapter = new ScriptedAdapter();
const membrane = new Membrane(new LoggingProviderAdapter(adapter, `${storeDir}-calls.jsonl`), {
  ...extensionRequestHooks(registry), formatter: recipeFormatter(recipe, 'anthropic', MODEL), ...membraneCachingOverride(recipe, MODEL),
  assistantParticipant: AGENT, registry: hostMembraneRegistry(),
});
registerPrivateAttemptView(membrane);
/** This Host is lost (SIGKILL) at one point of noting the first confirmed version, the first time only: the file named here says which. */
const lostAt = process.env.PUBLICATION_HOST_LOST_AT;
if (lostAt && existsSync(lostAt)) {
  const at = readFileSync(lostAt, 'utf8');
  const lose = () => { writeFileSync(`${lostAt}.hit`, at); unlinkSync(lostAt); process.kill(process.pid, 'SIGKILL'); };
  const inner = strategy as unknown as { persistState(): void; confirmFirstMain(gone: () => boolean): Promise<unknown>; state: { confirmedMain?: unknown } };
  const [persist, confirm] = [inner.persistState.bind(strategy), inner.confirmFirstMain.bind(strategy)];
  inner.persistState = () => {
    const noting = inner.state.confirmedMain !== undefined;
    if (noting && at === 'before-save') lose();
    persist();
    if (noting && at === 'before-sync') lose();
  };
  inner.confirmFirstMain = async gone => {
    if (at === 'before-check') lose();
    const answer = await confirm(gone);
    if (at === 'after-sync') lose();
    return answer;
  };
}
const history = new HistoryModule();
const coordinator = (bundleMod as unknown as { coordinator: BundleMemoryCoordinator }).coordinator;
const outcomes: string[] = [];
const record = coordinator.recordNativeReviewPass.bind(coordinator);
coordinator.recordNativeReviewPass = ((code: string, ...rest: never[]) => {
  outcomes.push(code);
  return (record as (...a: unknown[]) => void)(code, ...rest);
}) as never;
// From before the framework starts: a stop found at the start is said there (the product keeps those traces, src/boot-traces.ts).
const notices: string[] = [];
const notice = coordinator.notice.bind(coordinator);
coordinator.notice = (kind, message, data) => { notices.push(`${kind}: ${message}`); notice(kind, message, data); };
/** Everything the coordinator tells the operator, also what does not go through `notice` (a stop and its end). */
const ops: string[] = [];
const told = coordinator as unknown as { notify(kind: string, agent: string, message: string, data?: unknown): void };
const notify = told.notify.bind(coordinator);
told.notify = (kind, agent, message, data) => { ops.push(`${kind}: ${message}`); notify(kind, agent, message, data); };
const fw = await AgentFramework.create({
  storePath: storeDir!, membrane, maintenanceIntervalMs: Number(process.env.PUBLICATION_HOST_MAINTENANCE_MS ?? 0),
  errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false }) },
  agents: [{ ...buildFrameworkAgentConfig(recipe, AGENT, MODEL, strategy), contextBudgetTokens: CONTEXT_LIMIT, maxTokens: 100,
    denyToolsAtDispatch: isolated.denyToolsAtDispatch }],
  modules: [new InboxModule(), bundleMod, history], mcplServers: isolated.servers, channelTools: true,
});
bundleMod.setFramework(fw);
const cm = fw.getAgent(AGENT)!.getContextManager();
history.bind(cm);
fw.start();

/**
 * One point within a plan, once: right after the real strategy has stored the plan's record with exactly these statuses,
 * and before anything else runs. `kill`: this Host ends there by SIGKILL. `stand`: it stands still, synchronously, until
 * `<file>.go` exists (`<file>` says that it does), then goes on as it would have. Nothing it decides or stores is changed.
 */
let point: { statuses: string[]; act: 'kill' | 'stand'; file: string } | null = null;
const ledgerAnswers: string[] = [];
const journaled = strategy as unknown as { saveReviewWriteJournal(journal: { ops: Array<{ status: string }> } | null): void };
const saveJournal = journaled.saveReviewWriteJournal.bind(strategy);
journaled.saveReviewWriteJournal = journal => {
  saveJournal(journal);
  if (!point || journal?.ops.map(op => op.status).join() !== point.statuses.join()) return;
  const { act, file } = point;
  point = null;
  if (act === 'stand') {
    // From here on only: what OKFy answers when the Host asks about the ledger ahead of the send.
    const client = coordinator.reviewMemory!.publications!;
    const ledger = client.ledger;
    client.ledger = async () => {
      const answer = await ledger();
      ledgerAnswers.push(`${answer.state}: ${answer.reason}`);
      return answer;
    };
  }
  writeFileSync(file, act);
  if (act === 'kill') process.kill(process.pid, 'SIGKILL');
  while (!existsSync(`${file}.go`)) Bun.sleepSync(5);
};

type Shown = { id: string; exists: boolean; sha256?: string; content?: string };
/** A page to write or, in an idle Review, one to move whole. */
type Update = { path: string; content: string } | { path: string; destination: string };
/** The end of the unreviewed stretch whose stored time a Review cannot read (the row itself is there), or null. */
let untimed: 'start' | 'end' | null = null;
type Rows = { getAll(): Array<{ sequence: number }> };
const passes = strategy as unknown as { startReviewPass(mode: string, ctx: { messageStore: Rows }, ...rest: unknown[]): unknown };
const startReviewPass = passes.startReviewPass.bind(strategy);
passes.startReviewPass = (mode, ctx, ...rest) => startReviewPass(mode, untimed === null ? ctx : { ...ctx, messageStore: new Proxy(ctx.messageStore, {
  get: (target, key) => {
    const value = Reflect.get(target, key);
    if (key !== 'getAll') return typeof value === 'function' ? value.bind(target) : value;
    return () => {
      const rows = target.getAll();
      const at = untimed === 'end' ? rows.at(-1) : rows.find(m => m.sequence > strategy.getReviewedThroughSequence());
      return rows.map(m => m === at ? { ...m, timestamp: new Date(NaN) } : m);
    };
  },
}) }, ...rest);
/** v1IdleReview.fold: an idle Review records first, and its second pass makes the changes (`updates`). */
const TWO_STEPS = (JSON.parse(process.env.PUBLICATION_HOST_NATIVE ?? '{}') as { v1IdleReview?: { fold?: boolean } }).v1IdleReview?.fold === true;
/** The page of the last record, as step 2 is told it. */
const lastRecord = (req: ProviderRequest) => /The record of the last stretch you reviewed is (notes\/timeline\/[a-z0-9/-]+)\./.exec(JSON.stringify(req.messages))?.[1];
/**
 * The model of one Review: it reads each page it will write, then plans from what it was shown. No updates: nothing durable.
 * In two steps, `folds`: step 1 leaves its record open, and the first update links to it and folds it. `fault`: a file that
 * step 2 writes as it begins (World.arm), so that the fault meets its plan and not the one of step 1. `step2`: that step alone.
 */
function script(updates: Update[], skipped?: { page: string; reason: string }, more: { folds?: boolean; fault?: { file: string; body: string }; step2?: boolean } = {}) {
  if (TWO_STEPS && !more.step2) {
    adapter.reviewReplies.push(() => [{ type: 'text', text: JSON.stringify({ action: 'no_change', summary: 'Nothing durable.', candidates: [],
      idle_work: more.folds === true }) }]);
  }
  if (TWO_STEPS && updates.length === 0) return;
  if (updates.length === 0) {
    adapter.reviewReplies.push(() => [{ type: 'text', text: JSON.stringify({ action: 'no_change', summary: 'Nothing durable.', candidates: [] }) }]);
    return;
  }
  let folded: string[] = [];
  adapter.reviewReplies.push(
    req => {
      if (more.fault) writeFileSync(more.fault.file, more.fault.body);
      if (more.folds) folded = [lastRecord(req)!];
      return [{ type: 'text', text: JSON.stringify({ action: 'lookup', summary: 'read', candidates: ['fictional'],
        queries: [{ text: 'fictional harbor' }], shows: [...updates.flatMap(u => 'destination' in u ? [u.path, u.destination] : [u.path]), ...folded] }) }];
    },
    req => {
      const texts = req.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
        .map(b => b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : '');
      const last = texts.filter(t => t.includes(LOOKUP)).at(-1)!;
      const { shows } = JSON.parse(last.slice(last.indexOf('{'))) as { shows: Shown[] };
      return [{ type: 'text', text: JSON.stringify({ action: 'plan', summary: 'write', candidates: ['fictional'], updates: updates.map(u => {
        const shown = shows.find(s => s.id === u.path)!;
        if ('destination' in u) return { ...u, mode: 'move', baseSha256: shown.sha256 };
        const content = u === updates[0] ? [u.content, ...folded.map(id => `\nSource: [Record](/${id}.md)\n`)].join('') : u.content;
        return shown.exists ? { ...u, content, mode: 'update', baseSha256: shown.sha256 } : { ...u, content, mode: 'create', baseSha256: 'absent' };
      }), ...(folded.length > 0 ? { folded } : {}), ...(skipped ? { split_skipped: skipped } : {}) }) }];
    },
  );
}
const observe = () => {
  // Null in place of Git publication (IN_PLACE).
  const journal = coordinator.publications;
  const state = strategy.getState();
  return {
    pid: process.pid, outcomes, notices, reviews: adapter.reviews, ordinary: adapter.ordinary,
    attempts: journal ? [...(journal as unknown as { attempts: Map<string, unknown> }).attempts.values()] : [],
    outstanding: journal?.outstanding().length ?? 0, fault: journal?.fault ?? null,
    tidyOwed: Boolean((strategy as unknown as { v1Tidy?: object | null }).v1Tidy),
    stop: coordinator.getUnreconciledWrite(), planHeld: (state.reviewWriteJournal ?? null) !== null, paused: coordinator.isOrdinaryTurnsPaused(),
    reviewed: state.reviewedThroughSequence, gaps: state.v1Gaps ?? [], last: cm.getAllMessages().at(-1)?.sequence ?? 0,
    plan: state.reviewWriteJournal?.ops.map(op => ({ operationId: op.operationId, conceptId: op.conceptId, status: op.status })) ?? [],
    ledgerAnswers, ops, asked: adapter.asked, oversized: [...adapter.oversized],
    pending: state.pendingGeneration, active: state.activeGeneration, writer: coordinator.reviewWriterIdentity(),
    assessment: strategy.getLastNativeAssessment(), timeline: strategy.getV1TimelineStatus(), entries: strategy.getV1Timeline(),
    rows: cm.getAllMessages().map(m => `${m.sequence} ${m.participant} ${JSON.stringify(m.content).slice(0, 90)}`), reads: (bundleMod as unknown as { memoryReads(): unknown }).memoryReads(),
  };
};
const commands: Record<string, (c: any) => Promise<unknown>> = {
  /** Arms `point`. */
  at: async ({ statuses, act, file }) => { point = { statuses, act, file }; return null; },
  /** What the model says in the next Review, whoever starts it: for a Host whose AF timer runs (PUBLICATION_HOST_MAINTENANCE_MS). */
  arm: async ({ updates, skipped, folds, fault }) => { script(updates, skipped, { folds, fault }); return null; },
  untime: async ({ at }) => { untimed = at; return null; },
  say: async ({ text }) => { adapter.full = true; fw.pushEvent({ type: 'external-message', source: 'test', content: text } as unknown as ProcessEvent); await fw.runUntilIdle(); return observe(); },
  /** One maintenance tick, as the framework's timer makes it, with what the model says if a Review starts. */
  tick: async ({ updates }) => { if (updates) script(updates); adapter.full = false; await fw.maintenanceTick(); return observe(); },
  /** An ordinary turn whose model calls one memory tool: the resident's own path through AF. */
  tool: async ({ name, input }) => {
    const id = `call-${adapter.ordinary}`;
    adapter.ordinaryReplies.push(() => [{ type: 'tool_use', id, name: `memory--${name}`, input }]);
    fw.pushEvent({ type: 'external-message', source: 'test', content: `Please use ${name}.` } as unknown as ProcessEvent);
    await fw.runUntilIdle();
    return cm.getAllMessages().flatMap(m => m.content).find(b => b.type === 'tool_result' && b.toolUseId === id);
  },
  /** The operator's explicit reconciliation of the hold that stands: its answer. */
  reconcile: async () => {
    const hold = strategy.describeReviewWriteHold()!;
    return strategy.reconcileReviewWriteHold({ agentName: hold.agentName, bundleDnaSha256: hold.bundleDnaSha256, operationId: hold.openOperationId! });
  },
  /** Records as another version of this extension left them in the store, for the next start to find. */
  forge: async ({ records }) => {
    const { store, type } = coordinator.publications as unknown as { store: { appendJson(type: string, value: unknown): void; sync(): void }; type: string };
    for (const record of records) store.appendJson(type, record);
    store.sync();
    return null;
  },
  observe: async () => observe(),
  state: async () => strategy.getState(),
  stop: async () => { await fw.stop(); return null; },
};
/** What the model says in step 2 of an idle Review that the start itself goes on with. */
const step2 = process.env.PUBLICATION_HOST_STEP_2;
if (step2) script(JSON.parse(step2) as Update[], undefined, { folds: true, step2: true });
const say = (value: unknown) => process.stdout.write(`@@${JSON.stringify(value)}\n`);
say({ ready: observe() });
for await (const line of createInterface({ input: process.stdin })) {
  const { command, ...rest } = JSON.parse(line) as { command: string };
  try {
    say({ ok: await commands[command]!(rest) });
  } catch (error) {
    say({ error: error instanceof Error ? error.stack : String(error) });
  }
  if (command === 'stop') process.exit(0);
}
