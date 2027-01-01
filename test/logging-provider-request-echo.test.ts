import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAIResponsesAPIAdapter, type ProviderAdapter, type ProviderRequest, type ProviderResponse } from '@animalabs/membrane';
import { parseLoggedCall } from '../src/call-ledger.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';

// #651: a Responses object repeats the request's instructions and tools (and,
// from some providers, its input), so every successful llm-calls row carried
// the system prompt and tool schemas again. An ordinary success now logs
// rawResponse without them and says how many bytes each took. A row that keeps
// the raw request (refusal, anomaly, LLM_CALLS_FULL_PAYLOADS=1) keeps the
// response whole too, and the caller's object is never touched.

const dirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) s.stop(true);
});

function logFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'logging-provider-request-echo-'));
  dirs.push(dir);
  return join(dir, 'llm-calls.jsonl');
}

function record(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf-8').trim());
}

// Not ASCII, so a size in characters would differ from one in bytes.
const instructions = 'zz-system-prompt — ünïcode';
const tools = [{ type: 'function', name: 'zz_tool', description: 'zz-tool-schema', parameters: { type: 'object' } }];
const input = [{ role: 'user', content: 'zz-input' }];
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

const kept = {
  id: 'resp_zz',
  object: 'response',
  status: 'completed',
  model: 'zz-model',
  service_tier: 'default',
  tool_choice: 'auto',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'zz-answer' }] }],
  usage: { input_tokens: 3, output_tokens: 2 },
};

const answer = (overrides: Record<string, unknown> = {}): ProviderResponse => ({
  content: [{ type: 'text', text: 'zz-answer' }],
  stopReason: 'end_turn',
  usage: { inputTokens: 3, outputTokens: 2 },
  raw: { ...kept, instructions, tools, input },
  ...overrides,
}) as unknown as ProviderResponse;

function answering(response: ProviderResponse): ProviderAdapter {
  return {
    name: 'echo-fixture',
    usageCacheConvention: 'cache-excluded',
    requiresNativeResponsesInput: false,
    supportsModel: () => true,
    complete: async () => response,
    stream: async () => response,
  } as ProviderAdapter;
}

const request = { model: 'zz-model', maxTokens: 16, messages: [{ role: 'user', content: 'zz-prompt' }] } as unknown as ProviderRequest;

async function call(adapter: ProviderAdapter, kind: 'complete' | 'stream', sent = request): Promise<ProviderResponse> {
  return kind === 'complete' ? adapter.complete(sent) : adapter.stream(sent, { onChunk: () => {} });
}

describe('LoggingProviderAdapter and the request echo in rawResponse', () => {
  for (const kind of ['complete', 'stream'] as const) {
    test(`${kind}: a success logs the response without the echo, with each field's size, and returns it whole`, async () => {
      const path = logFile();
      const response = answer();
      const before = structuredClone(response);
      const returned = await call(new LoggingProviderAdapter(answering(response), path, { fullPayloads: false }), kind);

      expect(returned).toBe(response);
      expect(returned).toEqual(before);

      const row = record(path);
      expect(row.rawResponse).toEqual(kept);
      expect(row.rawResponseOmittedBytes).toEqual({ instructions: bytes(instructions), tools: bytes(tools), input: bytes(input) });
      expect(row.response).toMatchObject({ stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2 } });
      const line = readFileSync(path, 'utf-8');
      expect(line).not.toContain('zz-system-prompt');
      expect(line).not.toContain('zz-tool-schema');
      expect(line).not.toContain('zz-input');
    });

    test(`${kind}: with the opt-in the response is logged whole`, async () => {
      const path = logFile();
      await call(new LoggingProviderAdapter(answering(answer()), path, { fullPayloads: true }), kind);
      const row = record(path);
      expect(row.rawResponse).toEqual({ ...kept, instructions, tools, input });
      expect('rawResponseOmittedBytes' in row).toBe(false);
    });
  }

  for (const [what, overrides] of [
    ['a refusal', { stopReason: 'refusal' }],
    ['an anomalous response', { content: [{ type: 'tool_use', id: 'fc_1', name: 'zz_tool', input: {} }] }],
  ] as const) {
    test(`${what} is logged whole, beside its request`, async () => {
      const path = logFile();
      await call(new LoggingProviderAdapter(answering(answer(overrides)), path, { fullPayloads: false }), 'complete');
      const row = record(path);
      expect(row.rawRequest).toEqual(request);
      expect(row.rawResponse).toEqual({ ...kept, instructions, tools, input });
      expect('rawResponseOmittedBytes' in row).toBe(false);
    });
  }

  test('a field with nothing in it stays, and a response without an echo gets no marker', async () => {
    for (const raw of [kept, { ...kept, instructions: null, tools: [], input: '' }]) {
      const path = logFile();
      await call(new LoggingProviderAdapter(answering(answer({ raw })), path, { fullPayloads: false }), 'complete');
      const row = record(path);
      expect(row.rawResponse).toEqual(raw);
      expect('rawResponseOmittedBytes' in row).toBe(false);
    }
  });

  test('an adapter that gives no raw response logs null, as before', async () => {
    const path = logFile();
    await call(new LoggingProviderAdapter(answering(answer({ raw: undefined })), path, { fullPayloads: false }), 'complete');
    const row = record(path);
    expect(row.rawResponse).toBeNull();
    expect('rawResponseOmittedBytes' in row).toBe(false);
  });

  test('a raw response that is an array is logged as one', async () => {
    const path = logFile();
    await call(new LoggingProviderAdapter(answering(answer({ raw: [kept] })), path, { fullPayloads: false }), 'complete');
    expect(record(path).rawResponse).toEqual([kept]);
  });

  // Through membrane's Responses adapter, whose `raw` is the terminal
  // response object as the endpoint sent it. Public recordings of Codex backend
  // streams end in one that repeats `instructions` and `tools`, with no `input`:
  // https://github.com/agents-sdk/agent/tree/ec6b888d25f55e8439da6729ec48099938f2fa38/agent/providers/openai-codex/tests/streams
  for (const kind of ['complete', 'stream'] as const) {
    test(`${kind}: the Responses adapter's raw response loses the echo in the log, and the ledger reads the row as before`, async () => {
      const terminal = { ...kept, instructions, tools };
      const server = Bun.serve({
        port: 0,
        fetch: async (incoming) => ((await incoming.json()) as { stream?: boolean }).stream
          ? new Response(`data: ${JSON.stringify({ type: 'response.completed', response: terminal })}\n\n`,
            { headers: { 'content-type': 'text/event-stream' } })
          : Response.json(terminal),
      });
      servers.push(server);
      const path = logFile();
      const adapter = new LoggingProviderAdapter(
        new OpenAIResponsesAPIAdapter({ apiKey: 'zz', baseURL: String(server.url) }), path, { fullPayloads: false });
      const returned = await call(adapter, kind,
        { model: 'gpt-5.4', maxTokens: 16, messages: [{ role: 'user', content: 'zz-prompt' }] } as unknown as ProviderRequest);

      expect(returned.raw).toEqual(terminal);

      const row = record(path);
      expect(row.kind).toBe(kind);
      expect(row.rawResponse).toEqual(kept);
      expect(row.rawResponseOmittedBytes).toEqual({ instructions: bytes(instructions), tools: bytes(tools) });
      expect(parseLoggedCall(row)).toMatchObject({ inputTokens: 3, outputTokens: 2, serviceTier: 'default' });
    });
  }
});
