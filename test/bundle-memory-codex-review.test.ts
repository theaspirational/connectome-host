import './bundle-memory-host.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentFramework, type Module, type ProcessEvent } from '@animalabs/agent-framework';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager, type StoredMessage } from '@animalabs/context-manager';
import { Membrane, type ContentBlock } from '@animalabs/membrane';
import {
  BundleMemoryCoordinator,
  BundleMemoryModule,
  BundleMemoryStrategy,
  findReviewableFrontier,
  resolveBundleMemoryConfig,
  runMemoryReview,
} from '../extensions/bundle-memory/index.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { CodexSubscriptionAdapter } from '../src/codex-subscription-adapter.js';
import { extensionRequestHooks } from './bundle-memory-host.js';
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

function reviewNoopSse(id: string): () => Response {
  return () =>
    sse([
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '{"updates":[]}' },
      {
        type: 'response.completed',
        response: {
          id,
          status: 'completed',
          model: 'gpt-5.4',
          output: [
            {
              type: 'message',
              id: `msg_${id}`,
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: '{"updates":[]}' }],
            },
          ],
          usage: { input_tokens: 50, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
        },
      },
    ]);
}

/** A Read-Before-Write Review's final decision with nothing to keep. */
const NO_CHANGE = JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: [] });

function reviewNoChangeSse(id: string): () => Response {
  return () =>
    sse([
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: NO_CHANGE },
      {
        type: 'response.completed',
        response: {
          id,
          status: 'completed',
          model: 'gpt-5.4',
          output: [
            {
              type: 'message',
              id: `msg_${id}`,
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: NO_CHANGE }],
            },
          ],
          usage: { input_tokens: 50, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
        },
      },
    ]);
}

interface WireBody {
  model: string;
  input: Array<Record<string, unknown>>;
  instructions?: string;
  tools?: unknown[];
}

function extractQuotedTranscript(wire: WireBody): { text: string; lines: Array<Record<string, unknown>> } {
  const first = wire.input[0] as { role?: string; content?: Array<{ text?: string }> } | undefined;
  const text = (first?.content ?? []).map((p) => p.text ?? '').join('\n');
  const lines = text
    .split('\n')
    .filter((line) => line.startsWith('{"sequence":'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { text, lines };
}

function makeRow(
  sequence: number,
  participant: string,
  content: ContentBlock[],
  metadata?: Record<string, unknown>,
): StoredMessage {
  return {
    id: `msg-${sequence}`,
    sequence,
    participant,
    content,
    timestamp: new Date(1_700_000_000_000 + sequence * 1000),
    ...(metadata ? { metadata } : {}),
  };
}

async function setupCodexHarness(
  sseQueue: Array<() => Response>,
  existing?: { dir: string; bundlePath: string; storePath: string },
  proseRouting?: 'disabled',
  exhaustedTurnRearmMs?: number[],
) {
  const dir = existing?.dir ?? mkdtempSync(join(process.cwd(), 'tmp-codex-review-'));
  if (!existing) dirs.push(dir);
  const bundlePath = existing?.bundlePath ?? join(dir, 'bundle');
  const storePath = existing?.storePath ?? join(dir, 'store');
  if (!existing) {
    for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
    writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Synthetic Codex Review fixture DNA.\n');
  }

  const config = resolveBundleMemoryConfig({
    bundlePath,
    dnaSha256: readDnaManifest(bundlePath).sha256,
    readBeforeWrite: { enabled: true },
  });
  const coordinator = new BundleMemoryCoordinator(config);
  const model = 'gpt-5.4';
  const agentName = 'CodexPilot';
  const strategy = new BundleMemoryStrategy(coordinator, model);
  const memoryModule = new BundleMemoryModule(coordinator);

  const wireCalls: WireBody[] = [];
  const baseURL = 'https://codex-review-fixture.invalid';
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin !== baseURL || url.pathname !== '/responses') {
      throw new Error(`Unexpected URL: ${url.toString()}`);
    }
    wireCalls.push(JSON.parse(String(init?.body)) as WireBody);
    const next = sseQueue.shift();
    if (!next) throw new Error('No queued fake Codex SSE response');
    return next();
  }) as typeof fetch;
  globalThis.fetch = fakeFetch;

  const codex = new CodexSubscriptionAdapter({
    baseURL,
    authProvider: { getAccessToken: async () => 'fixture-token' },
  });
  const adapter = new LoggingProviderAdapter(codex, join(dir, 'calls.jsonl'));
  const recipe = validateRecipe({
    name: 'codex-review-fixture',
    agent: { name: agentName, model, provider: 'openai-codex', systemPrompt: '', promptCaching: false, clock: false, proseRouting },
  });
  const membrane = new Membrane(adapter, {
    ...extensionRequestHooks({
      modules: [],
      strategies: new Map(),
      requestGuards: [(raw) => coordinator.assertProviderPack(raw)],
    }),
    formatter: recipeFormatter(recipe, 'openai-codex', model),
    ...membraneCachingOverride(recipe, model),
    assistantParticipant: agentName,
  });

  const toolCallsSeen: unknown[] = [];
  const inbox: Module = {
    name: 'codex-inbox',
    async start() {},
    async stop() {},
    async onProcess(event: ProcessEvent) {
      if (event.type !== 'external-message') return {};
      const text = String((event as { content?: unknown }).content ?? '');
      return {
        addMessages: [{ participant: 'User', content: [{ type: 'text', text }] }],
        requestInference: true,
      };
    },
    getTools: () => [
      {
        name: 'echo_probe',
        description: 'Fixture echo tool',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      },
    ],
    async handleToolCall(call) {
      toolCallsSeen.push(call);
      return { success: true, data: { echoed: call.input } };
    },
  };

  const fw = await AgentFramework.create({
    exhaustedTurnRearmMs,
    storePath,
    membrane,
    modules: [memoryModule, inbox],
    agents: [
      {
        ...buildFrameworkAgentConfig(recipe, agentName, model, strategy),
        contextBudgetTokens: 16_000,
        maxTokens: 200,
      },
    ],
  });
  frameworks.push(fw);
  memoryModule.setFramework(fw);
  const cm = fw.getAgent(agentName)!.getContextManager();

  return {
    dir,
    bundlePath,
    storePath,
    fw,
    cm,
    coordinator,
    strategy,
    membrane,
    model,
    agentName,
    wireCalls,
    toolCallsSeen,
  };
}

function countWakes(call: WireBody): number {
  return JSON.stringify(call.input).split('[Host wake]').length - 1;
}

describe('Bundle Memory Codex Review admission and rendering', () => {
  // The host's one wake after a verified blank Codex turn (src/empty-response-wake.ts and the blank-turn check in
  // logging-provider-wrapper.ts on the bundle-memory branch) is a generic host change of its own, not in this branch.
  test.skip('an empty completed Codex turn cannot consume a user message as answered', async () => {
    const h = await setupCodexHarness([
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

  // The host's one wake after a verified blank Codex turn (src/empty-response-wake.ts and the blank-turn check in
  // logging-provider-wrapper.ts on the bundle-memory branch) is a generic host change of its own, not in this branch.
  test.skip('one empty continuation ends the turn without delayed re-arms and leaves the next wake runnable', async () => {
    const blank = () => sse([{ type: 'response.completed', response: {
      status: 'completed', output: [{ type: 'reasoning', encrypted_content: 'fixture' }],
    } }]);
    const h = await setupCodexHarness([blank, blank, reviewNoopSse('next_wake')], undefined, 'disabled', [20, 40, 60]);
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
    expect(h.cm.getAllMessages().at(-1)?.content).toMatchObject([{ type: 'text', text: '{"updates":[]}' }]);
  }, 15_000);

  // The host's one wake after a verified blank Codex turn (src/empty-response-wake.ts and the blank-turn check in
  // logging-provider-wrapper.ts on the bundle-memory branch) is a generic host change of its own, not in this branch.
  test.skip('a new request gets its own wake even if a transport failure precedes the blank', async () => {
    const blank = () => sse([{ type: 'response.completed', response: { status: 'completed', output: [] } }]);
    const h = await setupCodexHarness([
      blank, reviewNoopSse('first'),
      () => new Response('Service unavailable', { status: 503 }), blank, reviewNoopSse('second'),
    ]);
    h.fw.start();
    for (const content of ['First question', 'Second question']) {
      h.fw.pushEvent({ type: 'external-message', source: 'fixture', content } as ProcessEvent);
      await h.fw.runUntilIdle();
    }
    expect(h.wireCalls.map(countWakes)).toEqual([0, 1, 1, 1, 2]);
    expect(h.cm.getAllMessages().filter(m => m.metadata?.kind === 'host-empty-response-wake')).toHaveLength(2);
  }, 15_000);

  // The host's one wake after a verified blank Codex turn (src/empty-response-wake.ts and the blank-turn check in
  // logging-provider-wrapper.ts on the bundle-memory branch) is a generic host change of its own, not in this branch.
  test.skip('unrecognized provider content dropped by the parser does not prompt a wake', async () => {
    const h = await setupCodexHarness([
      () => sse([{ type: 'response.completed', response: { status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'future_text', text: 'Not empty' }] },
      ] } }]),
      reviewNoopSse('recovered'),
    ]);
    h.fw.start();
    h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'Please answer' } as ProcessEvent);
    await h.fw.runUntilIdle();
    expect(h.wireCalls.map(countWakes)).toEqual([0]);
  }, 15_000);

  // The host's one wake after a verified blank Codex turn (src/empty-response-wake.ts and the blank-turn check in
  // logging-provider-wrapper.ts on the bundle-memory branch) is a generic host change of its own, not in this branch.
  test.skip('a visible delta before an empty terminal answer permits no retry or delayed re-arm', async () => {
    const h = await setupCodexHarness([
      () => sse([
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Already visible' },
        { type: 'response.completed', response: { status: 'completed', output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] },
        ] } },
      ]),
      reviewNoopSse('unexpected'),
    ], undefined, undefined, [20, 40, 60]);
    h.fw.start();
    h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'Please answer' } as ProcessEvent);
    await h.fw.runUntilIdle();
    await Bun.sleep(200);
    await h.fw.runUntilIdle();
    expect(h.wireCalls.map(countWakes)).toEqual([0]);
  }, 15_000);

  // The host's one wake after a verified blank Codex turn (src/empty-response-wake.ts and the blank-turn check in
  // logging-provider-wrapper.ts on the bundle-memory branch) is a generic host change of its own, not in this branch.
  test.skip('with prose disabled, recover a blank first turn and never repeat a tool after its result', async () => {
    const h = await setupCodexHarness([
      () => sse([{ type: 'response.completed', response: { status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] },
      ] } }]),
      () => sse([{ type: 'response.completed', response: {
        status: 'completed', output: [
          { type: 'function_call', call_id: 'call_once', name: 'codex-inbox--echo_probe', arguments: '{"q":"once"}' },
        ],
      } }]),
      () => sse([{ type: 'response.completed', response: { status: 'completed', output: [] } }]),
    ], undefined, 'disabled');
    h.fw.start();
    h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'Run the tool once' } as ProcessEvent);
    await h.fw.runUntilIdle();
    expect(h.toolCallsSeen).toHaveLength(1);
    expect(h.wireCalls).toHaveLength(3);
    expect(h.wireCalls[2]!.input.at(-1)?.type).toBe('function_call_output');
    expect(h.wireCalls.map(countWakes)).toEqual([0, 1, 1]);
    expect(h.cm.getAllMessages().filter(m => m.metadata?.kind === 'host-empty-response-wake')).toHaveLength(1);
  }, 15_000);

  test('plain-text Codex SSE (incl. multi-part output_text) persists rawItem, survives cold reopen, reviews with normalized visible fields, preserves storage and ordinary replay', async () => {
    const sseQueue: Array<() => Response> = [
      // Turn 1: ordinary Codex plain-text reply with two output_text parts + phase/annotations metadata
      () =>
        sse([
          { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Plain Codex reply.' },
          {
            type: 'response.completed',
            response: {
              id: 'resp_plain_1',
              status: 'completed',
              model: 'gpt-5.4',
              output: [
                {
                  type: 'message',
                  id: 'msg_plain_1',
                  role: 'assistant',
                  status: 'completed',
                  phase: 'final_answer',
                  content: [
                    { type: 'output_text', text: 'Plain Codex reply.', annotations: [] },
                    { type: 'output_text', text: 'Second verified part.', annotations: [] },
                  ],
                },
              ],
              usage: { input_tokens: 40, output_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
            },
          },
        ]),
      reviewNoChangeSse('rev_plain_reopened'),
    ];
    const h = await setupCodexHarness(sseQueue);

    h.fw.start();
    h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'Hello Codex' } as ProcessEvent);
    await h.fw.runUntilIdle();

    const liveRows = h.cm.getAllMessages();
    expect(liveRows).toHaveLength(2);
    const liveAssistant = liveRows[1]!;
    expect(liveAssistant.content).toHaveLength(2);
    expect((liveAssistant.content[0] as unknown as Record<string, unknown>).rawItem).toEqual({
      type: 'message',
      id: 'msg_plain_1',
      role: 'assistant',
      status: 'completed',
      phase: 'final_answer',
      content: [
        { type: 'output_text', text: 'Plain Codex reply.', annotations: [] },
        { type: 'output_text', text: 'Second verified part.', annotations: [] },
      ],
    });

    // Cold reopen from persisted Chronicle on disk.
    await h.fw.stop();
    frameworks.pop();
    const reopenedStore = JsStore.open({ path: h.storePath });
    let reopenedSnapshot: StoredMessage[];
    try {
      const reopenedCm = await ContextManager.open({
        store: reopenedStore,
        namespace: `agents/${h.agentName}/context`,
      });
      const persistedRows = reopenedCm.getAllMessages();
      expect(persistedRows).toHaveLength(2);
      reopenedSnapshot = structuredClone(persistedRows);

      const frontier = findReviewableFrontier(persistedRows, 0, () => 10);
      expect(frontier.reviewableMessages.map((m) => m.sequence)).toEqual(persistedRows.map((m) => m.sequence));
      expect(frontier.maxSafeSequence).toBe(persistedRows[1]!.sequence);

      // The offline Review over the reopened store runs after the framework stopped.
      h.coordinator.setStopped(false);
      const rev = await runMemoryReview(h.coordinator, {
        messages: persistedRows,
        reviewedThroughSequence: 0,
        membrane: h.membrane,
        model: h.model,
        estimateTokens: () => 10,
      });
      expect(rev).toEqual({
        ok: true,
        reviewedThroughSequence: persistedRows[1]!.sequence,
        pendingGeneration: null,
        reviewedCount: 2,
        gitCommit: null,
        confirmedWrites: { notesCreated: 0, notesUpdated: 0, coreCreated: 0, coreUpdated: 0 },
        summary: 'nothing durable',
      });

      // Exact Review wire payload carries normalized visible text only, no rawItem.
      const reviewWire = h.wireCalls.at(-1)!;
      const quoted = extractQuotedTranscript(reviewWire);
      expect(quoted.lines).toHaveLength(2);
      expect(quoted.lines[1]!.content).toEqual([
        { type: 'text', text: 'Plain Codex reply.' },
        { type: 'text', text: 'Second verified part.' },
      ]);
      expect(quoted.text).not.toContain('rawItem');
      expect(quoted.text).not.toContain('msg_plain_1');
      expect(quoted.text).not.toContain('output_text');
      expect(quoted.text).not.toContain('final_answer');

      // Zero source mutation in memory or persisted Chronicle.
      expect(persistedRows).toEqual(reopenedSnapshot);
      expect(reopenedCm.getAllMessages()).toEqual(reopenedSnapshot);
    } finally {
      reopenedStore.close();
    }

    // Boot a fresh runtime on the same store and prove ordinary provider replay
    // still sends the verbatim stored Responses message rawItem unchanged.
    const h2 = await setupCodexHarness(
      [
        () =>
          sse([
            { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Follow-up.' },
            {
              type: 'response.completed',
              response: {
                id: 'resp_plain_2',
                status: 'completed',
                model: 'gpt-5.4',
                output: [
                  {
                    type: 'message',
                    id: 'msg_plain_2',
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'Follow-up.' }],
                  },
                ],
                usage: { input_tokens: 55, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
              },
            },
          ]),
      ],
      { dir: h.dir, bundlePath: h.bundlePath, storePath: h.storePath },
    );
    h2.fw.start();
    h2.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'Next turn' } as ProcessEvent);
    await h2.fw.runUntilIdle();
    const replayInput = h2.wireCalls[0]!.input;
    expect(replayInput).toContainEqual({
      type: 'message',
      id: 'msg_plain_1',
      role: 'assistant',
      status: 'completed',
      phase: 'final_answer',
      content: [
        { type: 'output_text', text: 'Plain Codex reply.', annotations: [] },
        { type: 'output_text', text: 'Second verified part.', annotations: [] },
      ],
    });
  });

  test('Codex SSE encrypted reasoning + tool exchange + final text reviews cleanly across cold reopen without exporting ciphertext, mutating storage, splitting exchanges, or altering replay', async () => {
    const encTool = 'enc_secret_tool_reasoning_blob_1';
    const encFinal = 'enc_secret_final_reasoning_blob_2';
    const sseQueue: Array<() => Response> = [
      // Round 1: encrypted reasoning carrier + function_call via output_item.done
      () =>
        sse([
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: { type: 'reasoning', id: 'rs_tool_1', encrypted_content: encTool, summary: [] },
          },
          {
            type: 'response.output_item.done',
            output_index: 1,
            item: {
              type: 'function_call',
              id: 'fc_tool_1',
              call_id: 'call_tool_1',
              name: 'codex-inbox--echo_probe',
              arguments: '{"q":"ping"}',
              status: 'completed',
            },
          },
          {
            type: 'response.completed',
            response: {
              id: 'resp_tool_1',
              status: 'completed',
              model: 'gpt-5.4',
              output: [],
              usage: { input_tokens: 40, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } },
            },
          },
        ]),
      // Round 2: encrypted reasoning carrier + final assistant message
      () =>
        sse([
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: { type: 'reasoning', id: 'rs_final_2', encrypted_content: encFinal, summary: [] },
          },
          { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'Tool finished.' },
          {
            type: 'response.output_item.done',
            output_index: 1,
            item: {
              type: 'message',
              id: 'msg_final_2',
              role: 'assistant',
              status: 'completed',
              phase: 'final_answer',
              content: [{ type: 'output_text', text: 'Tool finished.' }],
            },
          },
          {
            type: 'response.completed',
            response: {
              id: 'resp_tool_2',
              status: 'completed',
              model: 'gpt-5.4',
              output: [],
              usage: { input_tokens: 60, output_tokens: 6, input_tokens_details: { cached_tokens: 0 } },
            },
          },
        ]),
      reviewNoChangeSse('rev_tool_reopened'),
    ];
    const h = await setupCodexHarness(sseQueue);

    h.fw.start();
    h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'Call echo tool' } as ProcessEvent);
    await h.fw.runUntilIdle();
    expect(h.toolCallsSeen).toHaveLength(1);

    // Cold reopen from disk before Review.
    await h.fw.stop();
    frameworks.pop();
    const reopenedStore = JsStore.open({ path: h.storePath });
    let persistedRows: StoredMessage[];
    let beforeSnapshot: StoredMessage[];
    try {
      const reopenedCm = await ContextManager.open({
        store: reopenedStore,
        namespace: `agents/${h.agentName}/context`,
      });
      persistedRows = reopenedCm.getAllMessages();
      expect(persistedRows).toHaveLength(4);
      beforeSnapshot = structuredClone(persistedRows);

      const [userRow, toolUseRow, toolResultRow, finalTextRow] = persistedRows;
      // Confirm rawItems and encrypted reasoning carriers survived Chronicle persistence & reopen.
      expect(toolUseRow!.content.map((b) => b.type)).toEqual(['redacted_thinking', 'tool_use']);
      expect((toolUseRow!.content[0] as unknown as Record<string, unknown>).rawItem).toBeDefined();
      expect((toolUseRow!.content[1] as unknown as Record<string, unknown>).rawItem).toBeDefined();
      expect((toolResultRow!.content[0] as unknown as Record<string, unknown>).rawItem).toBeUndefined();
      expect(finalTextRow!.content.map((b) => b.type)).toEqual(['redacted_thinking', 'text']);
      // AF stamps tokenEstimate on redacted_thinking when output_tokens exceeds visible estimate.
      expect(typeof (finalTextRow!.content[0] as unknown as Record<string, unknown>).tokenEstimate).toBe('number');

      // No splitting exchanges: incomplete exchange stops strictly before toolUseRow.
      const incompleteFrontier = findReviewableFrontier([userRow!, toolUseRow!], 0, () => 10);
      expect(incompleteFrontier.reviewableMessages.map((m) => m.sequence)).toEqual([userRow!.sequence]);
      expect(incompleteFrontier.maxSafeSequence).toBe(userRow!.sequence);

      // No splitting exchanges: watermark inside the exchange refuses to split.
      const midExchangeFrontier = findReviewableFrontier(persistedRows, toolUseRow!.sequence, () => 10);
      expect(midExchangeFrontier.reviewableMessages).toEqual([]);
      expect(midExchangeFrontier.maxSafeSequence).toBe(toolUseRow!.sequence);

      // No splitting exchanges: unrenderable tool_result (image) rejects the ENTIRE exchange,
      // never admitting toolUseRow alone or skipping to finalTextRow.
      const imageResultRow: StoredMessage = {
        ...toolResultRow!,
        content: [
          {
            type: 'tool_result',
            toolUseId: 'call_tool_1',
            content: [
              { type: 'text', text: 'partial' },
              { type: 'image', source: { type: 'url', url: 'https://example.invalid/img.png' } },
            ],
          },
        ],
      };
      const blockedExchange = findReviewableFrontier(
        [userRow!, toolUseRow!, imageResultRow, finalTextRow!],
        0,
        () => 10,
      );
      expect(blockedExchange.reviewableMessages.map((m) => m.sequence)).toEqual([userRow!.sequence]);
      expect(blockedExchange.maxSafeSequence).toBe(userRow!.sequence);

      // Full reopened history: all 4 rows admit cleanly!
      // The offline Review over the reopened store runs after the framework stopped.
      h.coordinator.setStopped(false);
      const rev = await runMemoryReview(h.coordinator, {
        messages: persistedRows,
        reviewedThroughSequence: 0,
        membrane: h.membrane,
        model: h.model,
        estimateTokens: () => 10,
      });
      expect(rev).toEqual({
        ok: true,
        reviewedThroughSequence: finalTextRow!.sequence,
        pendingGeneration: null,
        reviewedCount: 4,
        gitCommit: null,
        confirmedWrites: { notesCreated: 0, notesUpdated: 0, coreCreated: 0, coreUpdated: 0 },
        summary: 'nothing durable',
      });

      const reviewWire = h.wireCalls.at(-1)!;
      const quoted = extractQuotedTranscript(reviewWire);
      expect(quoted.lines).toHaveLength(4);
      expect(quoted.lines[0]!.content).toEqual([{ type: 'text', text: 'Call echo tool' }]);
      expect(quoted.lines[1]!.content).toEqual([
        {
          type: 'tool_use',
          id: 'call_tool_1',
          name: 'codex-inbox--echo_probe',
          input: { q: 'ping' },
        },
      ]);
      expect(quoted.lines[2]!.content).toEqual(toolResultRow!.content);
      expect(quoted.lines[3]!.content).toEqual([{ type: 'text', text: 'Tool finished.' }]);

      // Provider reasoning metadata & rawItems MUST NEVER be exported to the Review model.
      for (const secret of [
        encTool,
        encFinal,
        'encrypted_content',
        'redacted_thinking',
        'rs_tool_1',
        'rs_final_2',
        'fc_tool_1',
        'msg_final_2',
        'rawItem',
      ]) {
        expect(quoted.text).not.toContain(secret);
      }

      // Source rows remain completely untouched in memory and on disk.
      expect(persistedRows).toEqual(beforeSnapshot);
      expect(reopenedCm.getAllMessages()).toEqual(beforeSnapshot);
    } finally {
      reopenedStore.close();
    }

    // Reopen runtime and verify ordinary replay still transmits the preserved
    // reasoning, function_call, function_call_output, and message items verbatim.
    const h2 = await setupCodexHarness(
      [
        () =>
          sse([
            { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'After review.' },
            {
              type: 'response.completed',
              response: {
                id: 'resp_after_3',
                status: 'completed',
                model: 'gpt-5.4',
                output: [
                  {
                    type: 'message',
                    id: 'msg_after_3',
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'After review.' }],
                  },
                ],
                usage: { input_tokens: 80, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
              },
            },
          ]),
      ],
      { dir: h.dir, bundlePath: h.bundlePath, storePath: h.storePath },
    );
    h2.fw.start();
    h2.fw.pushEvent({ type: 'external-message', source: 'fixture', content: 'Continue after review' } as ProcessEvent);
    await h2.fw.runUntilIdle();
    const replayInput = h2.wireCalls[0]!.input;
    expect(replayInput).toContainEqual({
      type: 'reasoning',
      id: 'rs_tool_1',
      encrypted_content: encTool,
      summary: [],
    });
    expect(replayInput).toContainEqual({
      type: 'function_call',
      id: 'fc_tool_1',
      call_id: 'call_tool_1',
      name: 'codex-inbox--echo_probe',
      arguments: '{"q":"ping"}',
      status: 'completed',
    });
    expect(replayInput).toContainEqual({
      type: 'reasoning',
      id: 'rs_final_2',
      encrypted_content: encFinal,
      summary: [],
    });
    expect(replayInput).toContainEqual({
      type: 'message',
      id: 'msg_final_2',
      role: 'assistant',
      status: 'completed',
      phase: 'final_answer',
      content: [{ type: 'output_text', text: 'Tool finished.' }],
    });
  });

  const refusedSseCases: Array<{
    label: string;
    events: Array<Record<string, unknown>>;
  }> = [
    {
      label: 'refusal message part',
      events: [
        {
          type: 'response.completed',
          response: {
            id: 'resp_refusal',
            status: 'completed',
            model: 'gpt-5.4',
            output: [
              {
                type: 'message',
                id: 'msg_refusal',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'refusal', refusal: 'I cannot help with that.' }],
              },
            ],
            usage: { input_tokens: 30, output_tokens: 6, input_tokens_details: { cached_tokens: 0 } },
          },
        },
      ],
    },
    {
      label: 'mixed output_text and refusal message parts',
      events: [
        {
          type: 'response.completed',
          response: {
            id: 'resp_mixed_refusal',
            status: 'completed',
            model: 'gpt-5.4',
            output: [
              {
                type: 'message',
                id: 'msg_mixed_refusal',
                role: 'assistant',
                status: 'completed',
                content: [
                  { type: 'output_text', text: 'Partial answer.' },
                  { type: 'refusal', refusal: 'Refused remainder.' },
                ],
              },
            ],
            usage: { input_tokens: 30, output_tokens: 6, input_tokens_details: { cached_tokens: 0 } },
          },
        },
      ],
    },
    {
      label: 'encrypted reasoning carrying visible summary text',
      events: [
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            type: 'reasoning',
            id: 'rs_visible_summary',
            encrypted_content: 'enc_with_visible_summary',
            summary: [{ type: 'summary_text', text: 'Visible reasoning summary that must not be omitted.' }],
          },
        },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: {
            type: 'message',
            id: 'msg_after_summary',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Visible answer.' }],
          },
        },
        {
          type: 'response.completed',
          response: {
            id: 'resp_vis_summary',
            status: 'completed',
            model: 'gpt-5.4',
            output: [],
            usage: { input_tokens: 30, output_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
          },
        },
      ],
    },
    {
      label: 'plaintext visible thinking reasoning item',
      events: [
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            type: 'reasoning',
            id: 'rs_plain_thinking',
            summary: [{ type: 'summary_text', text: 'Plaintext thinking.' }],
          },
        },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: {
            type: 'message',
            id: 'msg_after_plain_thinking',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Visible answer.' }],
          },
        },
        {
          type: 'response.completed',
          response: {
            id: 'resp_plain_thinking',
            status: 'completed',
            model: 'gpt-5.4',
            output: [],
            usage: { input_tokens: 30, output_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
          },
        },
      ],
    },
    {
      label: 'unknown Responses item (web_search_call)',
      events: [
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: { type: 'web_search_call', id: 'ws_1', status: 'completed' },
        },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: {
            type: 'message',
            id: 'msg_after_ws',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Search answer.' }],
          },
        },
        {
          type: 'response.completed',
          response: {
            id: 'resp_unknown_ws',
            status: 'completed',
            model: 'gpt-5.4',
            output: [],
            usage: { input_tokens: 30, output_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
          },
        },
      ],
    },
    {
      label: 'compaction Responses item',
      events: [
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: { type: 'compaction', id: 'cmp_1', encrypted_content: 'cmp_blob' },
        },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: {
            type: 'message',
            id: 'msg_after_cmp',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'After compaction.' }],
          },
        },
        {
          type: 'response.completed',
          response: {
            id: 'resp_cmp',
            status: 'completed',
            model: 'gpt-5.4',
            output: [],
            usage: { input_tokens: 30, output_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
          },
        },
      ],
    },
    {
      label: 'output_text with non-empty annotations',
      events: [
        {
          type: 'response.completed',
          response: {
            id: 'resp_annotations',
            status: 'completed',
            model: 'gpt-5.4',
            output: [
              {
                type: 'message',
                id: 'msg_ann',
                role: 'assistant',
                status: 'completed',
                content: [
                  {
                    type: 'output_text',
                    text: 'Cited claim.',
                    annotations: [{ type: 'url_citation', url: 'https://example.invalid', title: 'Ref' }],
                  },
                ],
              },
            ],
            usage: { input_tokens: 30, output_tokens: 6, input_tokens_details: { cached_tokens: 0 } },
          },
        },
      ],
    },
  ];

  test.each(refusedSseCases)(
    'refused SSE control ($label) persists across reopen and holds Review frontier without crediting omissions',
    async (tc) => {
      const h = await setupCodexHarness([() => sse(tc.events)]);
      h.fw.start();
      h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: `Prompt for ${tc.label}` } as ProcessEvent);
      await h.fw.runUntilIdle();
      // Add a plain follow-up user row after the blocked assistant row to prove Review never skips over it.
      h.cm.addMessage('User', [{ type: 'text', text: 'Plain follow-up after blocked turn' }]);

      await h.fw.stop();
      frameworks.pop();
      const reopenedStore = JsStore.open({ path: h.storePath });
      try {
        const reopenedCm = await ContextManager.open({
          store: reopenedStore,
          namespace: `agents/${h.agentName}/context`,
        });
        const rows = reopenedCm.getAllMessages();
        expect(rows).toHaveLength(3);
        const [userRow] = rows;
        const snapshot = structuredClone(rows);

        // From watermark 0: admits ONLY userRow and holds before the offending assistant row.
        const from0 = findReviewableFrontier(rows, 0, () => 10);
        expect(from0.reviewableMessages.map((m) => m.sequence)).toEqual([userRow!.sequence]);
        expect(from0.maxSafeSequence).toBe(userRow!.sequence);

        // Once userRow is reviewed: Review MUST refuse with 0 model calls and hold before the offending row.
        const wireCountBefore = h.wireCalls.length;
        const rev = await runMemoryReview(h.coordinator, {
          messages: rows,
          reviewedThroughSequence: userRow!.sequence,
          membrane: h.membrane,
          model: h.model,
          estimateTokens: () => 10,
        });
        expect(rev).toEqual({
          ok: false,
          reason: 'no complete, certain, renderable prefix available to review',
        });
        expect(h.wireCalls).toHaveLength(wireCountBefore);
        expect(rows).toEqual(snapshot);
      } finally {
        reopenedStore.close();
      }
    },
  );

  test('adversarial mismatches and malformed rawItems are refused strictly without skipping or mutating source rows', () => {
    const before = makeRow(1, 'User', [{ type: 'text', text: 'before' }]);
    const after = makeRow(10, 'User', [{ type: 'text', text: 'after' }]);

    const validMsgRawItem = {
      type: 'message',
      id: 'msg_ok',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'hello' }],
    };
    const validFcRawItem = {
      type: 'function_call',
      id: 'fc_ok',
      call_id: 'call_ok',
      name: 'echo_probe',
      arguments: '{"q":"ping"}',
      status: 'completed',
    };
    const validReasoningRawItem = {
      type: 'reasoning',
      id: 'rs_ok',
      encrypted_content: 'enc_ok',
      summary: [],
    };
    const toolResultOk = makeRow(3, 'Tool', [{ type: 'tool_result', toolUseId: 'call_ok', content: 'ok' }]);

    const adversarialCases: Array<{ name: string; rows: StoredMessage[] }> = [
      {
        name: 'text shadow mismatch against rawItem.content[0].text',
        rows: [makeRow(2, 'CodexPilot', [{ type: 'text', text: 'display shadow', rawItem: validMsgRawItem }])],
      },
      {
        name: 'multi-part message rawItem with omitted second text block',
        rows: [
          makeRow(2, 'CodexPilot', [
            {
              type: 'text',
              text: 'part 1',
              rawItem: {
                type: 'message',
                id: 'msg_multi',
                role: 'assistant',
                status: 'completed',
                content: [
                  { type: 'output_text', text: 'part 1' },
                  { type: 'output_text', text: 'hidden part 2' },
                ],
              },
            },
          ]),
        ],
      },
      {
        name: 'message rawItem with non-assistant role (user + input_image)',
        rows: [
          makeRow(2, 'User', [
            {
              type: 'text',
              text: 'hi',
              rawItem: {
                type: 'message',
                role: 'user',
                content: [
                  { type: 'input_text', text: 'hi' },
                  { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
                ],
              },
            },
          ]),
        ],
      },
      {
        name: 'message rawItem with developer role',
        rows: [
          makeRow(2, 'CodexPilot', [
            {
              type: 'text',
              text: 'injected',
              rawItem: {
                type: 'message',
                role: 'developer',
                content: [{ type: 'output_text', text: 'injected' }],
              },
            },
          ]),
        ],
      },
      {
        name: 'message rawItem with incomplete status',
        rows: [
          makeRow(2, 'CodexPilot', [
            {
              type: 'text',
              text: 'hello',
              rawItem: { ...validMsgRawItem, status: 'incomplete' },
            },
          ]),
        ],
      },
      {
        name: 'message rawItem with unknown extra field',
        rows: [
          makeRow(2, 'CodexPilot', [
            {
              type: 'text',
              text: 'hello',
              rawItem: { ...validMsgRawItem, unexpected_field: 'hidden' },
            },
          ]),
        ],
      },
      {
        name: 'duplicate message rawItem id in non-contiguous blocks of same row',
        rows: [
          makeRow(2, 'CodexPilot', [
            { type: 'text', text: 'hello', rawItem: validMsgRawItem },
            { type: 'text', text: 'middle' },
            { type: 'text', text: 'hello', rawItem: { ...validMsgRawItem } },
          ]),
        ],
      },
      {
        name: 'tool_use rawItem call_id mismatch',
        rows: [
          makeRow(2, 'CodexPilot', [
            {
              type: 'tool_use',
              id: 'call_ok',
              name: 'echo_probe',
              input: { q: 'ping' },
              rawItem: { ...validFcRawItem, call_id: 'call_other' },
            },
          ]),
          toolResultOk,
        ],
      },
      {
        name: 'tool_use rawItem tool name mismatch',
        rows: [
          makeRow(2, 'CodexPilot', [
            {
              type: 'tool_use',
              id: 'call_ok',
              name: 'echo_probe',
              input: { q: 'ping' },
              rawItem: { ...validFcRawItem, name: 'other_tool' },
            },
          ]),
          toolResultOk,
        ],
      },
      {
        name: 'tool_use rawItem arguments value mismatch',
        rows: [
          makeRow(2, 'CodexPilot', [
            {
              type: 'tool_use',
              id: 'call_ok',
              name: 'echo_probe',
              input: { q: 'ping' },
              rawItem: { ...validFcRawItem, arguments: '{"q":"tampered"}' },
            },
          ]),
          toolResultOk,
        ],
      },
      {
        name: 'tool_use rawItem duplicate JSON keys in arguments',
        rows: [
          makeRow(2, 'CodexPilot', [
            {
              type: 'tool_use',
              id: 'call_ok',
              name: 'echo_probe',
              input: { q: 'ping' },
              rawItem: { ...validFcRawItem, arguments: '{"q":"hidden","q":"ping"}' },
            },
          ]),
          toolResultOk,
        ],
      },
      {
        name: 'tool_use rawItem with unparseableInput or non-object arguments',
        rows: [
          makeRow(2, 'CodexPilot', [
            {
              type: 'tool_use',
              id: 'call_ok',
              name: 'echo_probe',
              input: {},
              rawItem: { ...validFcRawItem, arguments: '["not-an-object"]' },
            },
          ]),
          toolResultOk,
        ],
      },
      {
        name: 'tool_use rawItem with incomplete status',
        rows: [
          makeRow(2, 'CodexPilot', [
            {
              type: 'tool_use',
              id: 'call_ok',
              name: 'echo_probe',
              input: { q: 'ping' },
              rawItem: { ...validFcRawItem, status: 'in_progress' },
            },
          ]),
          toolResultOk,
        ],
      },
      {
        name: 'tool_result carrying rawItem is refused',
        rows: [
          makeRow(2, 'CodexPilot', [
            { type: 'tool_use', id: 'call_ok', name: 'echo_probe', input: { q: 'ping' }, rawItem: validFcRawItem },
          ]),
          makeRow(3, 'Tool', [
            {
              type: 'tool_result',
              toolUseId: 'call_ok',
              content: 'ok',
              rawItem: { type: 'function_call_output', call_id: 'call_ok', output: 'ok' },
            },
          ]),
        ],
      },
      {
        name: 'redacted_thinking encrypted_content mismatch against data',
        rows: [
          makeRow(2, 'CodexPilot', [
            {
              type: 'redacted_thinking',
              data: 'enc_other',
              rawItem: validReasoningRawItem,
            },
            { type: 'text', text: 'hello', rawItem: validMsgRawItem },
          ]),
        ],
      },
      {
        name: 'redacted_thinking with visible reasoning content array',
        rows: [
          makeRow(2, 'CodexPilot', [
            {
              type: 'redacted_thinking',
              data: 'enc_ok',
              rawItem: { ...validReasoningRawItem, content: [{ type: 'reasoning_text', text: 'visible' }] },
            },
            { type: 'text', text: 'hello', rawItem: validMsgRawItem },
          ]),
        ],
      },
      {
        name: 'redacted_thinking alone (reasoning-only row with no visible content)',
        rows: [
          makeRow(2, 'CodexPilot', [
            { type: 'redacted_thinking', data: 'enc_ok', rawItem: validReasoningRawItem },
          ]),
        ],
      },
      {
        name: 'bare redacted_thinking without verified Responses reasoning rawItem',
        rows: [
          makeRow(2, 'CodexPilot', [
            { type: 'redacted_thinking', data: 'bare_opaque_blob' },
            { type: 'text', text: 'hello' },
          ]),
        ],
      },
      {
        name: 'row carrying metadata.openaiResponsesItems native override',
        rows: [
          makeRow(2, 'CodexPilot', [{ type: 'text', text: 'shadow' }], {
            openaiResponsesItems: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'native' }] }],
          }),
        ],
      },
    ];

    for (const tc of adversarialCases) {
      const input = [before, ...tc.rows, after];
      const snapshot = structuredClone(input);
      const frontier = findReviewableFrontier(input, 0, () => 1);
      expect(frontier.maxSafeSequence, tc.name).toBe(before.sequence);
      expect(frontier.reviewableMessages, tc.name).toEqual([before]);
      expect(input, tc.name).toEqual(snapshot);
    }
  });
});
