// One Host start as a process of its own, so that it can really be lost (SIGKILL) and started again over the same
// Chronicle store and bundle: the product recipe and extension registration, AF, context manager, the native Review
// runner and the OKFy child, as test/bundle-memory-native-core-update.test.ts boots them. Only the model is scripted.
// Commands are JSON lines on stdin, answers are lines that start with "@@" on stdout. No provider, no network.
import { extensionRequestHooks, isolateWith } from '../bundle-memory-host.js';
import { createInterface } from 'node:readline';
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
const LOOKUP = 'Private OKFy read-only lookup results';

type Reply = (req: ProviderRequest) => ContentBlock[];
class ScriptedAdapter implements ProviderAdapter, DeclaresPrivateCompletionEvidence {
  readonly name = 'scripted-publication';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  reviews = 0;
  /** An ordinary window at 75% of its limit, so that the v1 automatic start (70%) finds a Review due; a turn that a Review let go on is not. */
  full = true;
  ordinary = 0;
  readonly ordinaryReplies: Reply[] = [];
  readonly reviewReplies: Reply[] = [];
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
    const next = (review ? this.reviewReplies : this.ordinaryReplies).shift();
    const content: ContentBlock[] = next ? next(request) : [{ type: 'text', text: 'Acknowledged.' }];
    content.forEach((b, i) => {
      if (b.type === 'text') callbacks.onChunk(b.text);
      callbacks.onContentBlock?.(i, b);
    });
    const stopReason = content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
    return { content, stopReason, providerStopReason: stopReason, // An ordinary window at 75% of its limit, so that the v1 automatic start (70%) finds a Review due.
      usage: { inputTokens: review ? 10 : 45_000, outputTokens: 10 },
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
ext.config = { ...ext.config, gitPublication: true, readBeforeWrite: { enabled: true },
  nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, startHeadroomTokens: 500_000 } };
const registry = await loadExtensions(recipe);
const timeZone = resolveTimeZone(recipe.agent.timezone);
const servers = mergeRecipeServers((recipe.mcpServers ?? {}) as unknown as Record<string, Record<string, unknown>>, [])
  .map(s => ({ ...s, env: composeMcplChildEnv(s.env as Record<string, string> | undefined, timeZone) }));
const isolated = isolateWith(registry, recipe, servers, storeDir!);
const strategy = buildFrameworkStrategy(recipe, MODEL, timeZone, registry, AGENT) as BundleMemoryStrategy;
const bundleMod = registry.modules[0]!.factory({
  timeZone, storePath: storeDir!, model: MODEL, config: registry.modules[0]!.config, agentName: AGENT,
  strategyFactory: () => buildFrameworkStrategy(recipe, MODEL, timeZone, registry, AGENT),
}) as BundleMemoryModule;
const adapter = new ScriptedAdapter();
const membrane = new Membrane(new LoggingProviderAdapter(adapter, `${storeDir}-calls.jsonl`), {
  ...extensionRequestHooks(registry), formatter: recipeFormatter(recipe, 'anthropic', MODEL), ...membraneCachingOverride(recipe, MODEL),
  assistantParticipant: AGENT, registry: hostMembraneRegistry(),
});
registerPrivateAttemptView(membrane);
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
const fw = await AgentFramework.create({
  storePath: storeDir!, membrane, maintenanceIntervalMs: Number(process.env.PUBLICATION_HOST_MAINTENANCE_MS ?? 0),
  errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false }) },
  agents: [{ ...buildFrameworkAgentConfig(recipe, AGENT, MODEL, strategy), contextBudgetTokens: 60_000, maxTokens: 100,
    denyToolsAtDispatch: isolated.denyToolsAtDispatch }],
  modules: [new InboxModule(), bundleMod, history], mcplServers: isolated.servers,
});
bundleMod.setFramework(fw);
const cm = fw.getAgent(AGENT)!.getContextManager();
history.bind(cm);
fw.start();

type Shown = { id: string; exists: boolean; sha256?: string; content?: string };
interface Update { path: string; content: string }
/** The model of one Review pass: it reads each page it will write, then plans from what it was shown. */
function script(updates: Update[]) {
  adapter.reviewReplies.push(
    () => [{ type: 'text', text: JSON.stringify({ action: 'lookup', summary: 'read', candidates: ['fictional'],
      queries: [{ text: 'fictional harbor' }], shows: updates.map(u => u.path) }) }],
    req => {
      const texts = req.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
        .map(b => b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : '');
      const last = texts.filter(t => t.includes(LOOKUP)).at(-1)!;
      const { shows } = JSON.parse(last.slice(last.indexOf('{'))) as { shows: Shown[] };
      return [{ type: 'text', text: JSON.stringify({ action: 'plan', summary: 'write', candidates: ['fictional'], updates: updates.map(u => {
        const shown = shows.find(s => s.id === u.path)!;
        return shown.exists ? { ...u, mode: 'update', baseSha256: shown.sha256 } : { ...u, mode: 'create', baseSha256: 'absent' };
      }) }) }];
    },
  );
}
const observe = () => {
  const journal = coordinator.publications!;
  const state = strategy.getState();
  return {
    pid: process.pid, outcomes, notices, reviews: adapter.reviews, ordinary: adapter.ordinary,
    attempts: [...(journal as unknown as { attempts: Map<string, unknown> }).attempts.values()],
    outstanding: journal.outstanding().length, fault: journal.fault,
    stop: coordinator.getUnreconciledWrite(), planHeld: (state.reviewWriteJournal ?? null) !== null, paused: coordinator.isOrdinaryTurnsPaused(),
    reviewed: state.reviewedThroughSequence, gaps: state.v1Gaps ?? [], last: cm.getAllMessages().at(-1)?.sequence ?? 0,
    pending: state.pendingGeneration, active: state.activeGeneration, writer: coordinator.reviewWriterIdentity(),
    assessment: strategy.getLastNativeAssessment(),
    rows: cm.getAllMessages().map(m => `${m.sequence} ${m.participant} ${JSON.stringify(m.content).slice(0, 90)}`), reader: isolated.servers[0],
  };
};
const commands: Record<string, (c: any) => Promise<unknown>> = {
  /** What the model says in the next Review, whoever starts it: for a Host whose AF timer runs (PUBLICATION_HOST_MAINTENANCE_MS). */
  arm: async ({ updates }) => { script(updates); return null; },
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
  observe: async () => observe(),
  stop: async () => { await fw.stop(); return null; },
};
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
