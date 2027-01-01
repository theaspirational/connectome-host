/**
 * #642: the generic wrapper and the Bedrock writer kept every failed attempt's
 * request in full, so an outage or a rate limit wrote the whole prompt once per
 * retry. They now share the Anthropic writer's rule, whose finer points (the
 * run's hour, the 256 runs, the refill) logging-adapter-error-storm.test.ts
 * covers on that writer.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  abortError, BedrockAdapter, invalidRequestError, Membrane, OpenAICompatibleAdapter, OpenAIResponsesAPIAdapter,
  OpenAIResponsesFormatter, rateLimitError, serverError,
} from '@animalabs/membrane';
import type { ProviderAdapter, ProviderRequest, ProviderResponse } from '@animalabs/membrane';
import { CallLedger } from '../src/call-ledger.js';
import { LoggingBedrockAdapter } from '../src/logging-bedrock-adapter.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';

type Row = Record<string, any>;
type Outcome = { error: unknown } | { response: ProviderResponse };

const sha = (raw: unknown) => createHash('sha256').update(JSON.stringify(raw)).digest('hex');
const response = {
  content: [{ type: 'text', text: 'zz-answer' }], stopReason: 'end_turn',
  usage: { inputTokens: 3, outputTokens: 2 }, raw: { id: 'zz', stop_reason: 'end_turn' },
} as unknown as ProviderResponse;
/** A request of its own lineage: the system text is part of the lineage. */
const ofLineage = (system: string, content = 'x'): ProviderRequest =>
  ({ model: 'zz-model', maxTokens: 16, system, messages: [{ role: 'user', content }] }) as unknown as ProviderRequest;

let dir: string;
let logPath: string;
const savedFlag = process.env.LLM_CALLS_FULL_PAYLOADS;
beforeEach(() => {
  delete process.env.LLM_CALLS_FULL_PAYLOADS;
  dir = mkdtempSync(join(tmpdir(), 'logging-failed-requests-'));
  logPath = join(dir, 'llm-calls.jsonl');
});
afterEach(() => {
  if (savedFlag === undefined) delete process.env.LLM_CALLS_FULL_PAYLOADS; else process.env.LLM_CALLS_FULL_PAYLOADS = savedFlag;
  rmSync(dir, { recursive: true, force: true });
});
const rows = (): Row[] => readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

const proto = BedrockAdapter.prototype as unknown as Record<'complete' | 'stream', unknown>;
const original = { complete: proto.complete, stream: proto.stream };
afterEach(() => { Object.assign(proto, original); });

/** Each writer, sending `request` to a provider that ends the call as `outcome` says; resolves to the call's row. */
const writers = {
  generic() {
    let next: Outcome;
    const answer = async () => { if ('error' in next) throw next.error; return next.response; };
    const inner = { name: 'zz', supportsModel: () => true, complete: answer, stream: answer } as unknown as ProviderAdapter;
    const adapter = new LoggingProviderAdapter(inner, logPath);
    return {
      adapter: adapter as unknown,
      async call(kind: 'complete' | 'stream', request: ProviderRequest, outcome: Outcome): Promise<Row> {
        next = outcome;
        await (kind === 'complete' ? adapter.complete(request) : adapter.stream(request, {} as never)).catch(() => {});
        return rows().at(-1)!;
      },
    };
  },
  bedrock() {
    let next: Outcome;
    // membrane's Bedrock request names its model `modelId`.
    const answer = async (request: ProviderRequest, a?: unknown, b?: unknown) => {
      const { model, maxTokens, ...rest } = request;
      (((b ?? a) as { onRequest?: (r: unknown) => void }).onRequest)!({ modelId: model, max_tokens: maxTokens, ...rest });
      if ('error' in next) throw next.error;
      return next.response;
    };
    proto.complete = answer;
    proto.stream = answer;
    const adapter = new LoggingBedrockAdapter({ region: 'us-east-1', accessKeyId: 'test', secretAccessKey: 'test' } as never, logPath);
    return {
      adapter: adapter as unknown,
      async call(kind: 'complete' | 'stream', request: ProviderRequest, outcome: Outcome): Promise<Row> {
        next = outcome;
        await (kind === 'complete' ? adapter.complete(request) : adapter.stream(request, {} as never)).catch(() => {});
        return rows().at(-1)!;
      },
    };
  },
};
const kept = (row: Row) => row.rawRequest !== undefined;
const limited = { error: rateLimitError('429 too many requests') };

for (const [name, make] of Object.entries(writers)) {
  describe(`the ${name} writer's failing requests`, () => {
    for (const kind of ['complete', 'stream'] as const) {
      test(`${kind}: a storm keeps the first request and its repeats' hash and size, each turn's new message included`, async () => {
        const { call } = make();
        const first = await call(kind, ofLineage('a', 'x'.repeat(50_000)), limited);
        expect(first.rawRequest.messages[0].content).toHaveLength(50_000);
        expect(first.requestSha256).toBe(sha(first.rawRequest));
        for (let turn = 1; turn < 4; turn++) {
          const repeat = await call(kind, ofLineage('a', `${'x'.repeat(50_000)} turn ${turn}`), limited);
          expect(kept(repeat)).toBe(false);
          expect(repeat).toMatchObject({ type: 'error', errorType: 'rate_limit', requestSummary: { model: 'zz-model' } });
          expect(repeat.rawRequestOmitted).toMatchObject({ copySha256: first.requestSha256 });
          expect(repeat.rawRequestOmitted.bytes).toBeGreaterThan(50_000);
          expect(repeat.requestSha256).not.toBe(first.requestSha256);
          expect(JSON.stringify(repeat).length).toBeLessThan(5_000);
        }
      });
    }

    test('a success ends its own lineage\'s run, and no other', async () => {
      const { call } = make();
      expect(kept(await call('stream', ofLineage('a'), limited))).toBe(true);
      expect(kept(await call('stream', ofLineage('b'), limited))).toBe(true);
      await call('stream', ofLineage('a', 'answered'), { response });
      expect(kept(await call('stream', ofLineage('b'), limited))).toBe(false);
      expect(kept(await call('stream', ofLineage('a'), limited))).toBe(true);
    });

    test('the model and the tools tell lineages apart as the system text does', async () => {
      const { call } = make();
      const seen = [
        ofLineage('a'), { ...ofLineage('a'), model: 'zz-other' }, { ...ofLineage('a'), tools: [{ name: 'zz_tool' }] }, ofLineage('a'),
      ];
      const keeps: boolean[] = [];
      for (const request of seen) keeps.push(kept(await call('stream', request, limited)));
      expect(keeps).toEqual([true, true, true, false]);
    });

    test('a failure of another kind is kept within the run: a bad request among 429s, a 500 among 529s, an untyped error by its name', async () => {
      const { call } = make();
      const keeps: boolean[] = [];
      for (const error of [
        rateLimitError('429'), invalidRequestError('400'), rateLimitError('429'), serverError('529', 529), serverError('500', 500),
        new Error('socket hang up'), new TypeError('x is not a function'), new Error('another text'),
      ]) keeps.push(kept(await call('stream', ofLineage('a'), { error })));
      expect(keeps).toEqual([true, true, false, true, true, true, true, false]);
    });

    test('a cancelled call keeps its hash and size, and begins no run', async () => {
      const { call } = make();
      const cancelled = await call('stream', ofLineage('a'), { error: abortError('aborted') });
      expect(kept(cancelled)).toBe(false);
      expect(cancelled.rawRequestOmitted.reason).toContain('a cancelled call');
      expect(cancelled.requestSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(kept(await call('stream', ofLineage('a'), limited))).toBe(true);
    });

    test('a log with no room left in its budget records size and hash, and says so once on stderr', async () => {
      const { adapter, call } = make();
      const size = Buffer.byteLength(JSON.stringify((await call('stream', ofLineage('a'), limited)).rawRequest), 'utf8');
      // Room for one more copy, refilled in a day.
      (adapter as { failedRequests: { failedCopyBudget: number } }).failedRequests.failedCopyBudget = size + 10;
      const told: string[] = [];
      const savedError = console.error;
      console.error = (...args: unknown[]) => { told.push(args.join(' ')); };
      try {
        expect(kept(await call('stream', ofLineage('b'), limited))).toBe(true);
        for (const other of ['c', 'd']) {
          const row = await call('stream', ofLineage(other), limited);
          expect(row.rawRequestOmitted).toMatchObject({ bytes: size, reason: expect.stringContaining('has no room for this one') });
        }
      } finally {
        console.error = savedError;
      }
      expect(told.filter((l) => l.includes('the budget for failing requests in full'))).toHaveLength(1);
    });

    test('a request over the line bound by itself is noted by size, and one whose row the bound cut is not named as a copy', async () => {
      const { call } = make();
      const over = await call('stream', ofLineage('a', 'x'.repeat(16 * 1024 * 1024)), limited);
      expect(over.truncated).toBeUndefined();
      expect(over.rawRequestOmitted.reason).toContain('at or over the 16 MiB line bound');
      // Under 16 MiB itself, over it with the row's other fields.
      const cut = await call('stream', ofLineage('a', 'x'.repeat(16 * 1024 * 1024 - 250)), limited);
      expect(cut.truncated).toBe('raw bodies dropped (record exceeded size guard)');
      expect(cut.rawRequestOmitted).toBeUndefined();
      expect(kept(await call('stream', ofLineage('a', 'small'), limited))).toBe(true);
    }, 30_000);

    test('LLM_CALLS_FULL_PAYLOADS=1 keeps the request of every call: repeats, cancellations and successes', async () => {
      process.env.LLM_CALLS_FULL_PAYLOADS = '1';
      const { call } = make();
      for (const outcome of [limited, limited, { error: abortError('aborted') }, { response }]) {
        expect(kept(await call('stream', ofLineage('a'), outcome))).toBe(true);
      }
    });
  });
}

test('bedrock: a success kept with LLM_CALLS_FULL_PAYLOADS=1 restores in the call ledger with its usage, not as a cache miss', async () => {
  process.env.LLM_CALLS_FULL_PAYLOADS = '1';
  logPath = join(dir, 'llm-calls.zz.jsonl');
  const { call } = writers.bedrock();
  const request = ofLineage('a');
  (request as { system: unknown }).system = [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral' } }];
  const usage = { input_tokens: 30, output_tokens: 2, cache_read_input_tokens: 1_000 };
  await call('stream', request, { response: { ...response, raw: { stop_reason: 'end_turn', usage } } as unknown as ProviderResponse });
  expect(new CallLedger({ dataDir: dir }).snapshot().rows).toMatchObject([{ verdict: 'HIT', tokens: { input: 30, output: 2, cacheRead: 1_000 } }]);
});

test('generic: where the Responses input has a developer item and `system` is left out, that item tells lineages apart, wherever it stands', async () => {
  const { call } = writers.generic();
  const say = (role: string, content: string) => ({ type: 'message', role, content });
  const asking = (...messages: unknown[]) => ({ model: 'zz-model', maxTokens: 16, messages }) as unknown as ProviderRequest;
  const opening = (text: string, ...turns: string[]) => asking(say('developer', text), ...turns.map((t) => say('user', t)));
  expect(kept(await call('stream', opening('a', 'one'), limited))).toBe(true);
  expect(kept(await call('stream', opening('b', 'one'), limited))).toBe(true);
  expect(kept(await call('stream', opening('a', 'one', 'two'), limited))).toBe(false);
  await call('stream', opening('b', 'answered'), { response });
  expect(kept(await call('stream', opening('a', 'one', 'three'), limited))).toBe(false);
  // After a user item too.
  expect(kept(await call('stream', asking(say('user', 'hi'), say('developer', 'c')), limited))).toBe(true);
  expect(kept(await call('stream', asking(say('user', 'hi'), say('developer', 'd')), limited))).toBe(true);
  expect(kept(await call('stream', asking(say('user', 'hi'), say('developer', 'c'), say('user', 'more')), limited))).toBe(false);
});

describe('membrane\'s own retries against a provider answering 429 (loopback)', () => {
  let server: ReturnType<typeof Bun.serve>;
  let hits = 0;
  beforeAll(() => {
    server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch() {
        hits++;
        return Response.json({ error: { type: 'rate_limit_error', message: 'zz slow down' } }, { status: 429 });
      },
    });
  });
  afterAll(() => { server.stop(true); });

  const lanes: Record<string, () => { adapter: ProviderAdapter; responses?: boolean }> = {
    'openai-responses': () => ({ responses: true, adapter: new LoggingProviderAdapter(new OpenAIResponsesAPIAdapter({ apiKey: 'zz', baseURL: String(server.url) }), logPath) }),
    'openai-compatible': () => ({ adapter: new LoggingProviderAdapter(new OpenAICompatibleAdapter({ apiKey: 'zz', baseURL: String(server.url), providerName: 'openai-compatible' }), logPath) }),
    bedrock: () => ({ adapter: new LoggingBedrockAdapter({ region: 'us-east-1', accessKeyId: 'zz', secretAccessKey: 'zz', baseURL: String(server.url).replace(/\/$/, '') } as never, logPath) }),
  };
  for (const [lane, make] of Object.entries(lanes)) {
    test(`${lane}: a call's attempts, each its own row, write its prompt once`, async () => {
      hits = 0;
      const { adapter, responses } = make();
      const membrane = new Membrane(adapter, {
        retry: { maxRetries: 2, retryDelayMs: 1, maxRetryDelayMs: 2 },
        ...(responses ? { formatter: new OpenAIResponsesFormatter() } : {}),
      } as never);
      const prompt = `zz-prompt ${'p'.repeat(20_000)}`;
      await expect(membrane.complete({
        messages: [{ participant: 'User', content: [{ type: 'text', text: prompt }] }],
        system: 'zz-system', config: { model: 'claude-haiku-4-5-20251001', maxTokens: 16 },
      } as never)).rejects.toMatchObject({ type: 'rate_limit' });
      expect(hits).toBeGreaterThan(1);
      const [first, ...repeats] = rows();
      expect(kept(first!)).toBe(true);
      expect(repeats).toHaveLength(hits - 1);
      for (const row of repeats) {
        expect(kept(row)).toBe(false);
        expect(JSON.stringify(row)).not.toContain(prompt);
        expect(row.rawRequestOmitted.copySha256).toBe(first!.requestSha256);
      }
    }, 60_000);
  }
});
