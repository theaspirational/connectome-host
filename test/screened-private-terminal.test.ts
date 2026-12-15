import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { LoggingAnthropicAdapter } from '../src/logging-adapter.js';
import { FictionalPilotCapture } from '../src/fictional-pilot-capture.js';
import { privateSafeProviderError, runPrivateProviderAttempt } from '../src/private-provider-attempt.js';
import { ScreenedPilotHtml } from '../src/screened-pilot-html.js';

const baseURL = 'https://screened-fixture.invalid';
const apiKey = 'not-a-real-key';
const canary = 'private-terminal-fixture-canary';
const novel = 'A wind-up heron filed the amber atlas.\nNothing else moved.';
const model = 'claude-haiku-4-5';
const messages = [{ role: 'user' as const, content: canary }];
const events = [
  { type: 'message_start', message: { id: canary, type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: novel } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
];
const sse = <T extends { type: string }>(event: T) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const start = events.slice(0, -1).map(sse).join('');
const withNoContainer = events.slice(0, 4).map(sse).join('') +
  sse({ ...events[4], delta: { ...events[4].delta, container: null } });
const stop = sse(events[5]);
const native = { requestContext: { formatterName: 'native', toolMode: 'native' as const,
  toolsDeclared: false, requiresAssistantPrefill: false } };
const callbacks = { onChunk() {} };

for (const { name, chunks, reason } of [
  { name: 'canonical direct', chunks: [start + stop], reason: undefined },
  { name: 'byte-preserving relay', chunks: [start.slice(0, 37), start.slice(37), stop], reason: undefined },
  { name: 'documented no-container metadata', chunks: [withNoContainer, stop], reason: undefined },
  { name: 'SSE id field', chunks: [`id: ${canary}\n`, start, stop], reason: 'unsupported-sse-field' },
  { name: 'EOF before message_stop', chunks: [start], reason: 'missing-message-stop' },
  { name: 'no-container metadata without message_stop', chunks: [withNoContainer], reason: 'missing-message-stop' },
] as const) {
  test(`${name}: bare SDK events vs the ordinary and genuine private adapter rows`, async () => {
    let sends = 0;
    const fetchFixture = async () => {
      sends++;
      return new Response(new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          controller.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    };
    const sdk = new Anthropic({ apiKey, baseURL, fetch: fetchFixture, maxRetries: 0, logLevel: 'off' });
    const events = [];
    for await (const event of sdk.messages.stream({ model, max_tokens: 16, messages })) events.push(event.type);
    expect(events.indexOf('message_delta')).toBeGreaterThan(0);
    expect(events.includes('message_stop')).toBe(reason !== 'missing-message-stop');
    expect(sends).toBe(1);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchFixture as typeof fetch;
    try {
      const preview = new ScreenedPilotHtml({});
      const staged: unknown[] = [];
      const adapter = new LoggingAnthropicAdapter({ apiKey, baseURL, cacheKeepalive: { enabled: false } },
        '/dev/null', undefined, undefined, undefined, preview, content => staged.push(content));
      const request = { model, maxTokens: 16, messages };
      expect((await adapter.stream(request, callbacks, native)).providerStopReason).toBe('end_turn');
      expect(sends).toBe(2);
      expect(staged).toEqual([]);
      await runPrivateProviderAttempt('native-review round 1', async attempt => {
        const run = adapter.stream(request, callbacks, native);
        if (reason) {
          await expect(run).rejects.toThrow(`private Messages stream not read whole (${reason}); provider text withheld`);
          expect(attempt.completion).toBeUndefined();
        } else {
          await run;
          expect(attempt.completion).toEqual({ protocol: 'anthropic-messages', token: 'end_turn' });
        }
      });
      expect(sends).toBe(3);
      expect(staged).toEqual(reason ? [] : [[{ type: 'text', text: novel }]]);
      const [, ordinary, review] = preview.html().split(/<section id="call-\d+">/);
      expect(ordinary).toContain('"status": "adapter returned"');
      expect(ordinary).not.toContain('"reason"');
      expect(review).toContain('[withheld]');
      expect(preview.html()).not.toContain(novel.split('\n')[0]!);
      if (reason) {
        expect(review).toContain('"status": "private adapter failed; details withheld"');
        expect(review).toContain(`"reason": "${reason}"`);
      } else {
        expect(review).toContain('"status": "private reader matched terminal"');
        expect(review).not.toContain('"reason"');
      }
      expect(preview.html()).not.toContain(canary);
      expect(preview.html()).not.toContain(baseURL);
      expect(preview.html()).not.toContain(apiKey);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test('a later unmatched private attempt invalidates an otherwise complete fictional capture', async () => {
  const originalFetch = globalThis.fetch;
  let sends = 0;
  globalThis.fetch = (async () => new Response(++sends <= 2 ? start + stop : start,
    { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;
  try {
    const capture = new FictionalPilotCapture();
    const adapter = new LoggingAnthropicAdapter({ apiKey, baseURL, cacheKeepalive: { enabled: false } },
      '/dev/null', undefined, undefined, undefined, undefined, undefined, capture);
    const send = () => adapter.stream({ model, maxTokens: 16, messages }, callbacks, native);
    await send();
    await runPrivateProviderAttempt('native-review round 1', send);
    expect(capture.html()).toContain(novel);
    await expect(runPrivateProviderAttempt('native-review round 2', send)).rejects.toThrow('missing-message-stop');
    expect(capture.html()).toBeUndefined();
    expect(sends).toBe(3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a non-reader provider error stays sanitized and gets only the fallback code', async () => {
  const originalFetch = globalThis.fetch;
  let sends = 0;
  globalThis.fetch = (async () => {
    sends++;
    return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: canary } }, { status: 400 });
  }) as typeof fetch;
  try {
    const preview = new ScreenedPilotHtml({});
    const adapter = new LoggingAnthropicAdapter({ apiKey, baseURL, cacheKeepalive: { enabled: false } },
      '/dev/null', undefined, undefined, undefined, preview);
    const stream = runPrivateProviderAttempt('native-review round 1', () =>
      adapter.stream({ model, maxTokens: 16, messages }, callbacks, native));
    await expect(stream.catch(error => { throw privateSafeProviderError(error); }))
      .rejects.toThrow(/private provider attempt failed .*HTTP 400.*; provider text withheld/);
    expect(sends).toBe(1);
    expect(preview.html()).toContain('"status": "private adapter failed; details withheld"');
    expect(preview.html()).toContain('"reason": "adapter-error"');
    expect(preview.html()).not.toContain(canary);
    expect(preview.html()).not.toContain('400');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const privateKeyCanary = 'unknown-provider-key-canary';
const extra = { [privateKeyCanary]: canary };
const message = events[0].message!;
const blockStart = events[1];
const delta = events[4].delta!;

test.each([
  ['message-start.message-shape', 0, { message: canary }],
  ['message-start.message-role', 0, { message: { ...message, role: canary } }],
  ['message-start.message-type', 0, { message: { ...message, type: canary } }],
  ['message-start.message-content', 0, { message: { ...message, content: [canary] } }],
  ['content-block-start.event-keys', 1, extra],
  ['content-block-delta.event-keys', 2, extra],
  ['content-block-stop.event-keys', 3, extra],
  ['message-delta.event-keys', 4, extra],
  ['message-delta.delta-shape', 4, { delta: canary }],
  ['message-delta.delta-keys', 4, { delta: { ...delta, ...extra } }],
  ['message-delta.delta-keys', 4, { delta: { ...delta, container: null, ...extra } }],
  ['message-delta.container-value', 4, { delta: { ...delta, container: canary } }],
  ['message-delta.container-value', 4, { delta: { ...delta, container: { id: canary, expires_at: '2026-12-01T00:00:00Z', skills: null } } }],
  ['message-stop.event-keys', 5, extra],
  ['text.block-keys', 1, { content_block: { ...blockStart.content_block, ...extra } }],
  ['text.initial-text', 1, { content_block: { type: 'text', text: canary } }],
  ['text.initial-citations', 1, { content_block: { type: 'text', text: '', citations: [canary] } }],
  ['thinking.block-keys', 1, { content_block: { type: 'thinking', thinking: '', ...extra } }],
  ['thinking.initial-thinking', 1, { content_block: { type: 'thinking', thinking: canary } }],
  ['thinking.signature-type', 1, { content_block: { type: 'thinking', thinking: '', signature: [canary] } }],
  ['redacted-thinking.block-keys', 1, { content_block: { type: 'redacted_thinking', data: canary, ...extra } }],
  ['redacted-thinking.data-type', 1, { content_block: { type: 'redacted_thinking', data: [canary] } }],
] as const)('%s: only fixed metadata in the live private call log', async (site, at, patch) => {
  const body = events.map((event, index) => sse(index === at ? { ...event, ...patch } : event)).join('');
  const dir = mkdtempSync(join(tmpdir(), 'private-field-site-'));
  const logPath = join(dir, 'calls.jsonl');
  const originalFetch = globalThis.fetch;
  let sends = 0;
  globalThis.fetch = (async () => {
    sends++;
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  try {
    // No HTML configuration or shutdown is needed to read the diagnostic.
    const adapter = new LoggingAnthropicAdapter({ apiKey, baseURL, cacheKeepalive: { enabled: false } }, logPath);
    await runPrivateProviderAttempt('native-review round 1', async attempt => {
      await expect(adapter.stream({ model, maxTokens: 16, messages }, callbacks, native))
        .rejects.toThrow('private Messages stream not read whole (unaccounted-field); provider text withheld');
      expect(attempt.completion).toBeUndefined();
    });
    expect(sends).toBe(1);
    const log = readFileSync(logPath, 'utf8');
    expect(JSON.parse(log)).toEqual({
      type: 'error',
      kind: 'stream',
      timestamp: expect.any(String),
      durationMs: expect.any(Number),
      private: true,
      gateViolation: 'unaccounted-field',
      gateFailureSite: site,
    });
    for (const secret of [canary, privateKeyCanary, apiKey, baseURL]) expect(log).not.toContain(secret);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
