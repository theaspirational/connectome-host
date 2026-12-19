import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, NativeFormatter, rateLimitError } from '@animalabs/membrane';

export const MODEL = 'mock-opus';
export const FOUR_DAYS_MS = 4 * 86_400_000;
/** The provider's words: they must not reach an answer or headless.log. */
export const PROVIDER_WORDS = '429 rate_limit_error: pool exhausted SECRET-PROVIDER-WORDS';

const inbox = {
  name: 'inbox',
  async start() {},
  async stop() {},
  getTools: () => [],
  async handleToolCall() { return { success: false, isError: true, error: 'no tools' }; },
  async onProcess(event: { type: string; content?: unknown }) {
    if (event.type !== 'external-message') return {};
    return { addMessages: [{ participant: 'user', content: [{ type: 'text' as const, text: String(event.content) }] }], requestInference: true };
  },
};

/**
 * The pinned agent-framework over a real store, with a provider that answers
 * every call 429 with a four-day retry-after until `quota-restored` exists in
 * `dir`. Two agents on the same model, so one's release can be told from the
 * other's wait.
 */
export async function heldFramework(dir: string) {
  let calls = 0;
  const adapter = new MockAdapter({
    responseGenerator: () => {
      calls++;
      if (!existsSync(join(dir, 'quota-restored'))) throw rateLimitError(PROVIDER_WORDS, FOUR_DAYS_MS);
      return 'recovered';
    },
  });
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new Membrane(adapter, { formatter: new NativeFormatter() }),
    agents: [
      { name: 'resident', model: MODEL, systemPrompt: 'test', maxTokens: 64 },
      { name: 'neighbour', model: MODEL, systemPrompt: 'test', maxTokens: 64 },
    ],
    modules: [inbox as never],
  });
  return { framework, calls: () => calls };
}

export const wake = (framework: AgentFramework): void =>
  framework.pushEvent({ type: 'external-message', source: 'test', content: 'hello', metadata: {} } as never);
