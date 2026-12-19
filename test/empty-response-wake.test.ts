// One wake after a verified blank Responses turn (src/empty-response-wake.ts),
// end to end: a real framework over the Codex adapter, behind the logging
// wrapper's blank-turn check, against a fake Responses endpoint.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, type Module, type ProcessEvent } from '@animalabs/agent-framework';
import { PassthroughStrategy } from '@animalabs/context-manager';
import { Membrane } from '@animalabs/membrane';
import { CodexSubscriptionAdapter } from '../src/codex-subscription-adapter.js';
import { EmptyResponseWakePolicy } from '../src/empty-response-wake.js';
import { buildFrameworkAgentConfig, membraneCachingOverride } from '../src/framework-agent-config.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import { recipeFormatter } from '../src/recipe-formatter.js';
import { validateRecipe } from '../src/recipe.js';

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

function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(
    events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function replySse(text: string): () => Response {
  return () => sse([
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
    { type: 'response.completed', response: {
      id: `resp_${text}`, status: 'completed', model: 'gpt-5.4',
      output: [{ type: 'message', id: `msg_${text}`, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text }] }],
      usage: { input_tokens: 50, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
    } },
  ]);
}

interface WireBody { input: Array<Record<string, unknown>> }

async function setup(
  sseQueue: Array<() => Response>,
  proseRouting?: 'disabled',
  exhaustedTurnRearmMs?: number[],
) {
  const dir = mkdtempSync(join(tmpdir(), 'empty-response-wake-'));
  dirs.push(dir);
  const model = 'gpt-5.4';
  const agentName = 'Agent';
  const wireCalls: WireBody[] = [];
  const baseURL = 'https://responses-fixture.invalid';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin !== baseURL || url.pathname !== '/responses') throw new Error(`Unexpected URL: ${url.toString()}`);
    wireCalls.push(JSON.parse(String(init?.body)) as WireBody);
    const next = sseQueue.shift();
    if (!next) throw new Error('No queued fake Responses SSE');
    return next();
  }) as typeof fetch;

  const adapter = new LoggingProviderAdapter(new CodexSubscriptionAdapter({
    baseURL,
    authProvider: { getAccessToken: async () => 'fixture-token' },
  }), join(dir, 'calls.jsonl'));
  const recipe = validateRecipe({
    name: 'empty-response-wake-fixture',
    agent: { name: agentName, model, provider: 'openai-codex', systemPrompt: '', promptCaching: false, clock: false, proseRouting },
  });
  const membrane = new Membrane(adapter, {
    formatter: recipeFormatter(recipe, 'openai-codex', model),
    ...membraneCachingOverride(recipe, model),
    assistantParticipant: agentName,
  });

  const toolCallsSeen: unknown[] = [];
  const inbox: Module = {
    name: 'inbox',
    async start() {},
    async stop() {},
    async onProcess(event: ProcessEvent) {
      if (event.type !== 'external-message') return {};
      const text = String((event as { content?: unknown }).content ?? '');
      return { addMessages: [{ participant: 'User', content: [{ type: 'text', text }] }], requestInference: true };
    },
    getTools: () => [{
      name: 'echo_probe',
      description: 'Fixture echo tool',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    }],
    async handleToolCall(call) {
      toolCallsSeen.push(call);
      return { success: true, data: { echoed: call.input } };
    },
  };

  const errorPolicy = new EmptyResponseWakePolicy();
  const fw = await AgentFramework.create({
    errorPolicy,
    exhaustedTurnRearmMs,
    storePath: join(dir, 'store'),
    membrane,
    modules: [inbox],
    agents: [{
      ...buildFrameworkAgentConfig(recipe, agentName, model, new PassthroughStrategy()),
      contextBudgetTokens: 16_000,
      maxTokens: 200,
    }],
  });
  errorPolicy.bind(fw);
  frameworks.push(fw);
  const cm = fw.getAgent(agentName)!.getContextManager();
  return { dir, fw, cm, agentName, wireCalls, toolCallsSeen };
}

function countWakes(call: WireBody): number {
  return JSON.stringify(call.input).split('[Host wake]').length - 1;
}

describe('empty-response wake over a Responses provider', () => {
  test('an empty completed turn cannot consume a user message as answered', async () => {
    const h = await setup([
      () => sse([{ type: 'response.completed', response: {
        status: 'completed', output: [], usage: { input_tokens: 80, output_tokens: 0 },
      } }]),
      () => sse([{ type: 'response.completed', response: {
        status: 'completed', output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Recovered' }] },
        ], usage: { input_tokens: 80, output_tokens: 1 },
      } }]),
    ]);
    h.fw.start();
    h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'Please answer' } as ProcessEvent);
    await h.fw.runUntilIdle();
    expect(h.wireCalls).toHaveLength(2);
    expect(h.wireCalls.map(countWakes)).toEqual([0, 1]);
    expect(JSON.stringify(h.wireCalls[1]!.input)).toContain('Please answer');
    const calls = readFileSync(join(h.dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls).toMatchObject([
      { type: 'error', providerErrorCode: 'empty_response', retryable: false,
        response: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 0 } } },
      { type: 'call' },
    ]);
    const rows = h.cm.getAllMessages();
    expect(rows).toHaveLength(3);
    expect(rows[1]!.metadata).toMatchObject({ system: true, kind: 'host-empty-response-wake', audience: [h.agentName] });
    expect(rows[2]!.content).toMatchObject([{ type: 'text', text: 'Recovered' }]);
  }, 15_000);

  test('one empty continuation ends the turn without delayed re-arms and leaves the next wake runnable', async () => {
    const blank = () => sse([{ type: 'response.completed', response: {
      status: 'completed', output: [{ type: 'reasoning', encrypted_content: 'fixture' }],
    } }]);
    const h = await setup([blank, blank, replySse('next')], 'disabled', [20, 40, 60]);
    h.fw.start();
    h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'First wake' } as ProcessEvent);
    await h.fw.runUntilIdle();
    await Bun.sleep(200);
    await h.fw.runUntilIdle();
    expect(h.wireCalls.map(countWakes)).toEqual([0, 1]);
    expect(JSON.stringify(h.wireCalls[1]!.input)).toContain('Continue the pending request');
    expect(h.cm.getAllMessages().filter(m => m.participant === h.agentName)).toHaveLength(0);
    h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'Second wake' } as ProcessEvent);
    await h.fw.runUntilIdle();
    expect(h.wireCalls).toHaveLength(3);
    expect(h.cm.getAllMessages().at(-1)?.content).toMatchObject([{ type: 'text', text: 'next' }]);
  }, 15_000);

  test('a new request gets its own wake even if a transport failure precedes the blank', async () => {
    const blank = () => sse([{ type: 'response.completed', response: { status: 'completed', output: [] } }]);
    const h = await setup([
      blank, replySse('first'),
      () => new Response('Service unavailable', { status: 503 }), blank, replySse('second'),
    ]);
    h.fw.start();
    for (const content of ['First question', 'Second question']) {
      h.fw.pushEvent({ type: 'external-message', source: 'fixture', content } as ProcessEvent);
      await h.fw.runUntilIdle();
    }
    expect(h.wireCalls.map(countWakes)).toEqual([0, 1, 1, 1, 2]);
    expect(h.cm.getAllMessages().filter(m => m.metadata?.kind === 'host-empty-response-wake')).toHaveLength(2);
  }, 15_000);

  test('unrecognized provider content dropped by the parser does not prompt a wake', async () => {
    const h = await setup([
      () => sse([{ type: 'response.completed', response: { status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'future_text', text: 'Not empty' }] },
      ] } }]),
      replySse('recovered'),
    ]);
    h.fw.start();
    h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'Please answer' } as ProcessEvent);
    await h.fw.runUntilIdle();
    expect(h.wireCalls.map(countWakes)).toEqual([0]);
  }, 15_000);

  test('a visible delta before an empty terminal answer permits no retry or delayed re-arm', async () => {
    const h = await setup([
      () => sse([
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Already visible' },
        { type: 'response.completed', response: { status: 'completed', output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] },
        ] } },
      ]),
      replySse('unexpected'),
    ], undefined, [20, 40, 60]);
    h.fw.start();
    h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'Please answer' } as ProcessEvent);
    await h.fw.runUntilIdle();
    await Bun.sleep(200);
    await h.fw.runUntilIdle();
    expect(h.wireCalls.map(countWakes)).toEqual([0]);
  }, 15_000);

  test('with prose disabled, recover a blank first turn and never repeat a tool after its result', async () => {
    const h = await setup([
      () => sse([{ type: 'response.completed', response: { status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] },
      ] } }]),
      () => sse([{ type: 'response.completed', response: {
        status: 'completed', output: [
          { type: 'function_call', call_id: 'call_once', name: 'inbox--echo_probe', arguments: '{"q":"once"}' },
        ],
      } }]),
      () => sse([{ type: 'response.completed', response: { status: 'completed', output: [] } }]),
    ], 'disabled');
    h.fw.start();
    h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'Run the tool once' } as ProcessEvent);
    await h.fw.runUntilIdle();
    expect(h.toolCallsSeen).toHaveLength(1);
    expect(h.wireCalls).toHaveLength(3);
    expect(h.wireCalls[2]!.input.at(-1)?.type).toBe('function_call_output');
    expect(h.wireCalls.map(countWakes)).toEqual([0, 1, 1]);
    expect(h.cm.getAllMessages().filter(m => m.metadata?.kind === 'host-empty-response-wake')).toHaveLength(1);
  }, 15_000);
});
