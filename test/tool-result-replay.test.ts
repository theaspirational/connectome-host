// What the provider is sent of a tool result must not change between the request right after the call (the live copy) and
// every later one (compiled from Chronicle, also by a new process): a changed field, or a changed order of the fields, ends the
// cached prefix there. agent-framework stores `isError: false` with a successful result, as its live copy says it.
//
// A real framework and Chronicle store, the recipe's own formatter, a scripted provider. Fictional data only.
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, PassthroughStrategy, type Module, type ProcessEvent } from '@animalabs/agent-framework';
import { Membrane, type ProviderAdapter, type ProviderRequest, type ProviderResponse } from '@animalabs/membrane';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import { recipeFormatter } from '../src/recipe-formatter.js';
import { validateRecipe } from '../src/recipe.js';

const MODEL = 'claude-sonnet-4-5-20250929';
let dir: string | undefined;
const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of open.splice(0)) await stop().catch(() => {});
  if (dir) rmSync(dir, { recursive: true, force: true });
});

class Scripted implements ProviderAdapter {
  readonly name = 'scripted-replay';
  readonly requests: ProviderRequest[] = [];
  readonly calls: Array<{ id: string; name: string }> = [];
  supportsModel(): boolean { return true; }
  async complete(request: ProviderRequest): Promise<ProviderResponse> { return this.answer(request); }
  async stream(request: ProviderRequest, callbacks: Parameters<ProviderAdapter['stream']>[1]): Promise<ProviderResponse> {
    const response = this.answer(request);
    for (const block of response.content as Array<{ type: string; text?: string }>) if (block.type === 'text') callbacks.onChunk?.(block.text!);
    return response;
  }
  private answer(request: ProviderRequest): ProviderResponse {
    this.requests.push(structuredClone(request));
    const calls = this.calls.splice(0);
    return { content: calls.length > 0 ? calls.map((call) => ({ type: 'tool_use', ...call, input: {} })) : [{ type: 'text', text: 'Done.' }],
      stopReason: calls.length > 0 ? 'tool_use' : 'end_turn', usage: { inputTokens: 10, outputTokens: 10 }, model: request.model, rawRequest: request, raw: {} };
  }
}

async function boot(storePath: string) {
  const adapter = new Scripted();
  const tools: Module = {
    name: 'fixture', start: async () => {}, stop: async () => {},
    getTools: () => ['said', 'quiet', 'broken'].map((name) => ({ name, description: name, inputSchema: { type: 'object' as const, properties: {} } })),
    // `quiet` leaves isError out, as many tools do.
    handleToolCall: async ({ name }) => name === 'broken' ? { success: false, error: 'The fictional door is locked.', isError: true }
      : name === 'said' ? { success: true, data: 'north room', isError: false } : { success: true, data: { room: 'north' } },
    onProcess: async (event: ProcessEvent) => event.type !== 'external-message' ? {}
      : { addMessages: [{ participant: 'User', content: [{ type: 'text', text: String((event as { content?: unknown }).content) }] }], requestInference: true },
  };
  const recipe = validateRecipe({ name: 'replay', agent: { name: 'Synthetic', model: MODEL, provider: 'anthropic', systemPrompt: 'You are a test.', clock: false } });
  const fw = await AgentFramework.create({
    storePath, membrane: new Membrane(adapter, { formatter: recipeFormatter(recipe, 'anthropic', MODEL), assistantParticipant: 'Synthetic' }), modules: [tools],
    agents: [buildFrameworkAgentConfig(recipe, 'Synthetic', MODEL, new PassthroughStrategy())] });
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await fw.stop(); } };
  open.push(stop);
  fw.start();
  const say = async (content: string, requests: number) => {
    const before = adapter.requests.length;
    fw.pushEvent({ type: 'external-message', source: 'fixture', content } as unknown as ProcessEvent);
    for (let i = 0; i < 1_000 && !(adapter.requests.length >= before + requests && fw.getHostModeStatus().activeTurns === 0); i++) await Bun.sleep(5);
    expect(adapter.requests.length).toBe(before + requests);
  };
  return { adapter, say, stop };
}

/** Each tool result block as its exact JSON, without a cache marker: that is placed anew for every request. */
const results = (request: ProviderRequest) => (request.messages as Array<{ content: unknown }>).flatMap((m) => Array.isArray(m.content) ? m.content : [])
  .filter((block: { type: string }) => block.type === 'tool_result')
  .map((block: Record<string, unknown>) => { const { cache_control: _marker, ...rest } = block; return JSON.stringify(rest); });

test('a tool result is sent byte for byte the same live, compiled from the store, and by a new process: false for a success, true for a failure', async () => {
  dir = mkdtempSync(join(tmpdir(), 'tool-result-replay-'));
  let h = await boot(join(dir, 'store'));
  h.adapter.calls.push(...['said', 'quiet', 'broken'].map((name) => ({ id: `toolu_${name}`, name: `fixture--${name}` })));
  await h.say('Try the three tools.', 2);
  const live = results(h.adapter.requests[1]!);
  expect(live.map((one) => JSON.parse(one))).toMatchObject([
    { tool_use_id: 'toolu_said', is_error: false }, { tool_use_id: 'toolu_quiet', is_error: false }, { tool_use_id: 'toolu_broken', is_error: true }]);
  expect(live[2]).toContain('The fictional door is locked.');
  await h.say('And again?', 1);
  expect(results(h.adapter.requests[2]!)).toEqual(live);
  await h.stop();
  h = await boot(join(dir, 'store'));
  await h.say('After a restart?', 1);
  expect(results(h.adapter.requests[0]!)).toEqual(live);
}, 30_000);
