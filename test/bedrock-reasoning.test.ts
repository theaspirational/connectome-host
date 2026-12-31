import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModuleContext } from '@animalabs/agent-framework';
import type { ProviderRequest } from '@animalabs/membrane';
import { LoggingBedrockAdapter } from '../src/logging-bedrock-adapter.js';
import { SettingsModule } from '../src/modules/settings-module.js';
import { connectWhenAccepting } from './ipc-connect.js';

const INDEX_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.ts');
const OPUS_5_5 = 'global.anthropic.claude-opus-5-5';
const OPUS_4_5 = 'us.anthropic.claude-opus-4-5-20251101-v1:0';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bedrock-reasoning-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An answered stream: one AWS event-stream frame, whose checksums membrane doesn't read. */
function answeredStream(): Response {
  const headers = Buffer.from('\x0b:event-type\x07\x00\x05chunk', 'latin1');
  const payload = Buffer.from(JSON.stringify({ bytes: btoa('{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}') }));
  const frame = Buffer.alloc(16 + headers.length + payload.length);
  frame.writeUInt32BE(frame.length, 0);
  frame.writeUInt32BE(headers.length, 4);
  headers.copy(frame, 12);
  payload.copy(frame, 12 + headers.length);
  return new Response(frame);
}

/** A local bedrock-runtime that records each request body and, unless told to answer, refuses it. */
function bedrock(onBody: (body: Record<string, unknown>) => void = () => {}, answer?: () => Response) {
  const bodies: Array<Record<string, unknown>> = [];
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const body = await request.json() as Record<string, unknown>;
      bodies.push(body);
      onBody(body);
      return answer?.() ?? Response.json({ message: 'local request fixture' }, { status: 400 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { bodies, baseURL: `http://127.0.0.1:${server.port}` };
}

/** What Bedrock is sent for `request` after the agent changes its settings by `patch`. */
async function sent(
  kind: 'stream' | 'complete',
  patch: Record<string, unknown>,
  request: Partial<ProviderRequest> = {},
  answer?: () => Response,
): Promise<{ body: Record<string, unknown>; summary: Record<string, unknown> }> {
  const settings = new SettingsModule();
  let state: unknown;
  await settings.start({ getState: () => state, setState: (next: unknown) => { state = next; } } as unknown as ModuleContext);
  settings.getAgentSettingsExtension().update('agent', patch);
  const { bodies, baseURL } = bedrock(undefined, answer);
  const log = join(tempDir(), 'llm-calls.jsonl');
  const adapter = new LoggingBedrockAdapter(
    { baseURL, region: 'us-east-1', accessKeyId: 'test', secretAccessKey: 'test' },
    log,
    () => settings.getReasoning(),
  );
  const full: ProviderRequest = { model: OPUS_5_5, maxTokens: 1024, messages: [{ role: 'user', content: 'hi' }], ...request };
  const call = () => kind === 'stream' ? adapter.stream(full, { onChunk() {} }) : adapter.complete(full);
  if (answer) await call();
  else await expect(call()).rejects.toThrow('local request fixture');
  expect(bodies).toHaveLength(1);
  const row = JSON.parse(readFileSync(log, 'utf8').trim()) as { type: string; requestSummary: Record<string, unknown> };
  expect(row.type).toBe(answer ? 'call' : 'error');
  // Once more, so a line that belongs on stderr once shows if it repeats.
  await call().catch(() => {});
  return { body: bodies[0]!, summary: row.requestSummary };
}

describe("agent_settings' reasoning fields on Bedrock", () => {
  test.each(['summarized', 'omitted'])('reasoning_enabled sends adaptive thinking with display %s, on both kinds of call', async (display) => {
    for (const kind of ['stream', 'complete'] as const) {
      const { body } = await sent(kind, { reasoning_enabled: true, reasoning_display: display });
      expect(body.thinking).toEqual({ type: 'adaptive', display });
      expect(body.anthropic_beta).toBeUndefined();
    }
  });

  test('settings left alone change nothing in the request', async () => {
    const thinking = { type: 'adaptive', display: 'omitted' };
    const { body, summary } = await sent('stream', {}, { thinking, temperature: 0.5 } as Partial<ProviderRequest>);
    expect(body).toEqual({
      anthropic_version: 'bedrock-2023-05-31', max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }], thinking, temperature: 0.5,
    });
    expect('effort' in summary).toBe(false);
  });

  test('a request given thinking keeps no sampling parameter, which the API refuses beside it', async () => {
    for (const sampling of [
      { temperature: 0.5, topK: 10 },
      { topP: 0.5 },
      { extra: { temperature: 0.5, top_p: 0.5, top_k: 10, keep: 1 } },
    ] as Array<Partial<ProviderRequest>>) {
      const { body } = await sent('stream', { reasoning_enabled: true }, sampling);
      expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
      for (const field of ['temperature', 'top_p', 'top_k']) expect(body[field]).toBeUndefined();
      expect(body.keep).toBe((sampling.extra as { keep?: number } | undefined)?.keep);
    }
  });

  test('reasoning_effort goes as output_config.effort on a stream alone, with reasoning off, and into the call log', async () => {
    const extra = { output_config: { format: { type: 'json_schema' } } };
    const { body, summary } = await sent('stream', { reasoning_effort: 'xhigh' }, { extra });
    expect(body.output_config).toEqual({ format: { type: 'json_schema' }, effort: 'xhigh' });
    expect(body.thinking).toBeUndefined();
    expect(summary.effort).toBe('xhigh');
    expect((await sent('stream', { reasoning_effort: 'xhigh' }, {}, answeredStream)).summary.effort).toBe('xhigh');
    expect((await sent('complete', { reasoning_effort: 'xhigh' })).body.output_config).toBeUndefined();
  });

  test('Opus 4.5 gets the effort beta that Bedrock asks of it, beside any other beta, and no other model does', async () => {
    const { body } = await sent('stream', { reasoning_effort: 'low' }, { model: OPUS_4_5, extra: { anthropic_beta: ['another-beta'] } });
    expect(body.output_config).toEqual({ effort: 'low' });
    expect(body.anthropic_beta).toEqual(['another-beta', 'effort-2025-11-24']);
    const again = await sent('stream', { reasoning_effort: 'low' }, { model: OPUS_4_5, extra: { anthropic_beta: ['effort-2025-11-24'] } });
    expect(again.body.anthropic_beta).toEqual(['effort-2025-11-24']);
    expect((await sent('stream', { reasoning_effort: 'low' })).body.anthropic_beta).toBeUndefined();
  });

  test.each([
    ['anthropic.claude-opus-4-6-v1', true, 'max'],
    ['anthropic.claude-opus-4-6-v1', true, 'xhigh'],
    ['us.anthropic.claude-sonnet-4-6', true, 'low'],
    ['apac.anthropic.claude-sonnet-5-5', true, 'max'],
    ['bedrock:eu.anthropic.claude-opus-4-8', true, 'xhigh'],
    [OPUS_4_5, false, 'max'],
    ['us.anthropic.claude-opus-4-20250514-v1:0', false, 'low'],
    ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', false, 'high'],
    ['anthropic.claude-3-5-haiku-20241022-v1:0', false, 'high'],
  ])('%s: thinking %p at effort %s only where the model takes them, and a line says what was left out', async (model, thinks, effort) => {
    const lines: string[] = [];
    const error = spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
    cleanups.push(() => error.mockRestore());
    const { body } = await sent('stream', { reasoning_enabled: true, reasoning_effort: effort }, { model });
    const takesEffort = thinks && !(model.includes('opus-4-6') && effort === 'xhigh');
    expect(body.thinking).toEqual(thinks ? { type: 'adaptive', display: 'summarized' } : undefined);
    expect(body.output_config).toEqual(takesEffort ? { effort } : undefined);
    expect(lines.filter((line) => line.startsWith(`[reasoning] ${model} `))).toHaveLength(thinks ? 0 : 1);
    expect(lines.filter((line) => line.startsWith(`[reasoning-effort] ${model} `))).toHaveLength(takesEffort ? 0 : 1);
  });

  test("the host gives its Bedrock adapter the settings: a turn carries the recipe's effort", async () => {
    const dir = tempDir();
    let got!: (body: Record<string, unknown>) => void;
    const turn = new Promise<Record<string, unknown>>((done) => { got = done; });
    const { baseURL } = bedrock((body) => { if (JSON.stringify(body.messages).includes('Hello there')) got(body); });
    const recipePath = join(dir, 'recipe.json');
    writeFileSync(recipePath, JSON.stringify({
      name: 'Bedrock Reasoning Test',
      agent: { name: 'agent', provider: 'bedrock', model: 'us.anthropic.claude-opus-4-8', systemPrompt: 'You are a test.', thinking: { enabled: false, effort: 'low' } },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
    }));
    const host = spawn(process.execPath, ['--no-env-file', INDEX_PATH, recipePath, '--headless'], {
      cwd: dir,
      env: { ...process.env, MODEL: '', AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test', AWS_REGION: 'us-east-1', BEDROCK_BASE_URL: baseURL, DATA_DIR: dir },
      stdio: 'ignore',
    });
    const gone = new Promise<void>((done) => { host.once('exit', () => done()); });
    cleanups.push(async () => { host.kill('SIGKILL'); await gone; });
    const failed = gone.then(() => { throw new Error('the host exited before its turn reached Bedrock'); });
    failed.catch(() => {});
    const asked = (async () => {
      const socket: Socket = await connectWhenAccepting(join(dir, 'ipc.sock'), { timeoutMs: 20_000 });
      cleanups.push(() => socket.destroy());
      let buffered = '';
      let asking = false;
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        if (asking || !/"phase":"ready"/.test(buffered)) return;
        asking = true;
        socket.write(JSON.stringify({ type: 'text', content: 'Hello there', from: 'console' }) + '\n');
      });
      return turn;
    })();
    expect((await Promise.race([asked, failed])).output_config).toEqual({ effort: 'low' });
  }, 60_000);
});
