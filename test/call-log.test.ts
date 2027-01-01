import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { AnthropicAdapter, BedrockAdapter, MockAdapter, rateLimitError, type KeepaliveCall } from '@animalabs/membrane';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CALL_LOG_MAX_BYTES, RotatingCallLog } from '../src/call-log.js';
import { LoggingAnthropicAdapter } from '../src/logging-adapter.js';
import { LoggingBedrockAdapter } from '../src/logging-bedrock-adapter.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';

let dir: string;
const savedFullPayloads = process.env.LLM_CALLS_FULL_PAYLOADS;

beforeEach(() => {
  delete process.env.LLM_CALLS_FULL_PAYLOADS;
  dir = mkdtempSync(join(tmpdir(), 'call-log-'));
});
afterEach(() => {
  setSystemTime();
  rmSync(dir, { recursive: true, force: true });
  if (savedFullPayloads === undefined) delete process.env.LLM_CALLS_FULL_PAYLOADS;
  else process.env.LLM_CALLS_FULL_PAYLOADS = savedFullPayloads;
});

const files = (): string[] => readdirSync(dir).sort();
const rows = (name: string): Record<string, unknown>[] =>
  readFileSync(join(dir, name), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);

describe('a process\'s call log', () => {
  test('goes on in a new file once one reaches the limit, and every row is in one file whole, in order', () => {
    const log = new RotatingCallLog(dir, 1000);
    for (let n = 0; n < 50; n++) log.append(`${JSON.stringify({ n, pad: 'x'.repeat(200) })}\n`);
    expect(files().length).toBeGreaterThan(5);
    // The rows come back in the order of the files' names, each name one the doctor and the ledger read.
    expect(files().flatMap(rows).map((row) => row.n)).toEqual(Array.from({ length: 50 }, (_, n) => n));
    for (const name of files()) {
      expect(name).toMatch(/^llm-calls\.\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.jsonl$/);
      expect(statSync(join(dir, name)).size).toBeLessThan(1000 + 250);
    }
  });

  test('takes 64 MiB before it goes on', () => {
    const log = new RotatingCallLog(dir);
    const first = log.path;
    log.append('x'.repeat(CALL_LOG_MAX_BYTES - 1));
    expect(log.path).toBe(first);
    log.append('\n');
    expect(log.path).not.toBe(first);
    expect(CALL_LOG_MAX_BYTES).toBe(64 * 1024 * 1024);
  });

  test('a file begun after the clock stepped back still sorts after the one before it', () => {
    setSystemTime(new Date('2026-10-30T10:00:00Z'));
    const log = new RotatingCallLog(dir, 1);
    log.append('first\n');
    setSystemTime(new Date('2026-10-30T09:00:00Z'));
    log.append('second\n');
    expect(files().map((name) => readFileSync(join(dir, name), 'utf8'))).toEqual(['first\n', 'second\n']);
  });

  test('a write that fails throws, as the writers count on, and the log stays where it is', () => {
    const log = new RotatingCallLog(dir, 1);
    mkdirSync(log.path);
    const path = log.path;
    expect(() => log.append('row\n')).toThrow();
    expect(log.path).toBe(path);
  });
});

describe('the writers that share it', () => {
  const anthropic = AnthropicAdapter.prototype as unknown as Record<'stream', unknown>;
  const bedrock = BedrockAdapter.prototype as unknown as Record<'complete', unknown>;
  const original = { stream: anthropic.stream, complete: bedrock.complete };
  const request = { model: 'claude-fable-5', messages: [], maxTokens: 10 } as never;
  const lineage = (text: string) => ({ model: 'claude-fable-5', system: [{ type: 'text', text: 'a' }], messages: [{ role: 'user', content: text.repeat(1000) }] });
  afterEach(() => { anthropic.stream = original.stream; bedrock.complete = original.complete; });

  const failWith = (raw: unknown): void => {
    anthropic.stream = async (_req: unknown, _callbacks: unknown, opts?: { onRequest?: (r: unknown) => void }) => {
      opts?.onRequest?.(raw);
      throw rateLimitError('429 too many requests');
    };
  };

  test('each goes on in the new file, keepalive pokes and calls in flight over the change included', async () => {
    const log = new RotatingCallLog(dir, 1);
    const response = { content: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, raw: {} };
    let answer!: () => void;
    anthropic.stream = () => new Promise((resolve) => { answer = () => resolve(response); });
    bedrock.complete = async () => response;
    const first = new LoggingAnthropicAdapter({ apiKey: 'test-key' }, log);
    const inFlight = first.stream(request, {} as never);
    await new LoggingBedrockAdapter({ accessKeyId: 'test', secretAccessKey: 'test', region: 'us-west-2' }, log).complete(request);
    await new LoggingProviderAdapter(new MockAdapter(), log).complete({ model: 'mock', messages: [{ role: 'user', content: 'hi' }] } as never);
    (first as unknown as { logKeepaliveCall(call: KeepaliveCall): void }).logKeepaliveCall(
      { outcome: 'success', key: 'k', lane: 'primary', startedAt: 0, durationMs: 1, request: { model: 'm' }, response: {} } as never);
    answer();
    await inFlight;
    expect(files().map((name) => rows(name).map((row) => row.kind))).toEqual([['complete'], ['complete'], ['keepalive'], ['stream']]);
  });

  test('a repeated failure after a change of file still names the run\'s full copy, and says it can be in an earlier file', async () => {
    const log = new RotatingCallLog(dir, 1);
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'test-key' }, log);
    for (const text of ['a', 'b']) {
      failWith(lineage(text));
      await adapter.stream(request, {} as never).catch(() => {});
    }
    const [[first], [repeat]] = files().map(rows) as [Record<string, unknown>[], Record<string, unknown>[]];
    expect(first!.rawRequest).toEqual(lineage('a'));
    expect(repeat!.rawRequest).toBeUndefined();
    expect(repeat!.rawRequestOmitted).toMatchObject({
      copySha256: first!.requestSha256, reason: expect.stringContaining('in this file, or in one this process wrote before it'),
    });
  });
});

test('a running host goes on in new files, and its /bug counts the calls of them all', async () => {
  const recipe = JSON.parse(readFileSync('recipes/mock-test.json', 'utf8')) as { modules?: object };
  writeFileSync(join(dir, 'recipe.json'), JSON.stringify({ ...recipe, modules: { ...recipe.modules, webui: false } }));
  // The host as it is, but for a limit that a call's row passes.
  writeFileSync(join(dir, 'small-limit.ts'), `Bun.plugin({ name: 'small-limit', setup(build) {
    build.onLoad({ filter: /src\\/call-log\\.ts$/ }, async ({ path }) => ({
      contents: (await Bun.file(path).text()).replace('64 * 1024 * 1024', '1'), loader: 'ts',
    }));
  } });`);
  const data = join(dir, 'data');
  const host = Bun.spawn(['bun', '--preload', join(dir, 'small-limit.ts'), resolve('src/index.ts'), 'recipe.json'], {
    cwd: dir, env: { ...process.env, DATA_DIR: data }, stdin: new TextEncoder().encode('one\ntwo\n/bug probe\n'),
    stdout: 'pipe', stderr: 'pipe', timeout: 30_000,
  });
  const [out, errors] = await Promise.all([new Response(host.stdout).text(), new Response(host.stderr).text()]);
  expect(await host.exited, errors).toBe(0);
  const logs = readdirSync(data).filter((name) => name.startsWith('llm-calls.'));
  expect(logs.length).toBeGreaterThan(1);
  expect(out + errors).toContain(`Provider calls, last hour: ${logs.length}, 0 failed`);
}, 60_000);
