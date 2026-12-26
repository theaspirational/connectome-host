// A Host over a provisioned recipe as the product boots it: extension registration, tool isolation, the recipe's own
// memory server and the native Review runner. Only the model is scripted. No provider, no network.
import { extensionRequestHooks, isolateWith } from '../bundle-memory-host.js';
import { AgentFramework, HistoryModule, resolveTimeZone, type Module, type ProcessEvent } from '@animalabs/agent-framework';
import { Membrane, type ProviderAdapter, type ProviderRequest, type ProviderResponse } from '@animalabs/membrane';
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

const AGENT = 'PilotAgent';
const MODEL = 'claude-haiku-5-5';

/** Ordinary turns are acknowledged, at 83% of the window, so that a Review is due; its rounds take the next reply. */
class Scripted implements ProviderAdapter, DeclaresPrivateCompletionEvidence {
  readonly name = 'scripted-recipe-host';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly ordinary: ProviderRequest[] = [];
  readonly reviews: ProviderRequest[] = [];
  constructor(private readonly replies: string[]) {}
  [PRIVATE_COMPLETION_EVIDENCE](response: ProviderResponse): PrivateCompletionEvidence | undefined {
    return typeof response.providerStopReason === 'string' ? { protocol: 'anthropic-messages', token: response.providerStopReason } : undefined;
  }
  supportsModel(): boolean { return true; }
  async complete(): Promise<ProviderResponse> { throw new Error('auxiliary complete() is not used here'); }
  async stream(request: ProviderRequest, callbacks: Parameters<ProviderAdapter['stream']>[1],
    options?: Parameters<ProviderAdapter['stream']>[2]): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    const review = JSON.stringify(request.messages).includes('[Memory Review: private pass]');
    (review ? this.reviews : this.ordinary).push(structuredClone(request));
    const text = review ? this.replies.shift() ?? '' : 'Acknowledged.';
    callbacks.onChunk(text);
    return { content: [{ type: 'text', text }], stopReason: 'end_turn', providerStopReason: 'end_turn',
      usage: { inputTokens: review ? 10 : 50_000, outputTokens: 10 }, model: request.model, rawRequest: request, raw: {} } as ProviderResponse;
  }
}

const inbox: Module = {
  name: 'test-inbox', start: async () => {}, stop: async () => {}, getTools: () => [],
  handleToolCall: async () => ({ success: false, isError: true, error: 'no tools' }),
  onProcess: async (event: ProcessEvent) => event.type !== 'external-message' ? {} : {
    addMessages: [{ participant: 'User', content: [{ type: 'text', text: String((event as { content?: unknown }).content) }] }],
    requestInference: true },
};

/** `replies`: what the model answers in the rounds of a Review, in order. */
export async function bootRecipe(recipePath: string, storePath: string, replies: string[]) {
  const recipe = await loadRecipe(recipePath);
  recipe.agent.provider = 'anthropic';
  recipe.agent.model = MODEL;
  const registry = await loadExtensions(recipe);
  const timeZone = resolveTimeZone(recipe.agent.timezone);
  const servers = mergeRecipeServers((recipe.mcpServers ?? {}) as unknown as Record<string, Record<string, unknown>>, [])
    .map(s => ({ ...s, env: composeMcplChildEnv(s.env as Record<string, string> | undefined, timeZone) }));
  const isolated = isolateWith(registry, recipe, servers, storePath);
  const strategyFactory = () => buildFrameworkStrategy(recipe, MODEL, timeZone, registry, AGENT);
  const strategy = strategyFactory() as BundleMemoryStrategy;
  const module = registry.modules[0]!.factory({
    timeZone, storePath, model: MODEL, config: registry.modules[0]!.config, agentName: AGENT, denyTools: [], strategyFactory,
  }) as BundleMemoryModule;
  const adapter = new Scripted(replies);
  const membrane = new Membrane(new LoggingProviderAdapter(adapter, `${storePath}-calls.jsonl`), {
    ...extensionRequestHooks(registry), formatter: recipeFormatter(recipe, 'anthropic', MODEL), ...membraneCachingOverride(recipe, MODEL),
    assistantParticipant: AGENT, registry: hostMembraneRegistry(),
  });
  registerPrivateAttemptView(membrane);
  const history = new HistoryModule();
  const fw = await AgentFramework.create({
    storePath, membrane, maintenanceIntervalMs: 0,
    errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false }) },
    agents: [{ ...buildFrameworkAgentConfig(recipe, AGENT, MODEL, strategy), contextBudgetTokens: 60_000, maxTokens: 100,
      denyToolsAtDispatch: isolated.denyToolsAtDispatch }],
    modules: [inbox, module, history], mcplServers: isolated.servers, channelTools: true,
  });
  module.setFramework(fw);
  history.bind(fw.getAgent(AGENT)!.getContextManager());
  fw.start();
  return { fw, strategy, adapter, say: async (content: string) => {
    fw.pushEvent({ type: 'external-message', source: 'test', content } as unknown as ProcessEvent);
    await fw.runUntilIdle();
  } };
}
