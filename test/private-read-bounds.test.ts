// Private provider reads are bounded and bound to the actual terminal event.
// Real Host adapters (LoggingAnthropicAdapter over membrane's
// AnthropicAdapter and the Anthropic SDK; LoggingProviderAdapter over the
// Host CodexSubscriptionAdapter, membrane's OpenAIResponsesAPIAdapter) send
// to a local Bun.serve endpoint on 127.0.0.1 that answers with fixed,
// synthetic SSE. Synthetic key and token; no other network, provider,
// live credential or live state.
import { afterEach, describe, expect, test } from 'bun:test';
import { Membrane, NativeFormatter, type ProviderRequest } from '@animalabs/membrane';
import { CodexAppServerAuth, CodexSubscriptionAdapter } from '../src/codex-subscription-adapter.js';
import { codexLoginFixture } from './fixtures/codex-login.js';
import { LoggingAnthropicAdapter } from '../src/logging-adapter.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import { supportsPrivateAttemptView } from '../src/private-attempt-view.js';
import {
  hostMembraneRegistry,
  isPrivateAttemptViewSupported,
  PrivateAttemptUnsupportedError,
  registerPrivateAttemptView,
  runPrivateProviderAttempt,
  type PrivateCompletionEvidence,
} from '../src/private-provider-attempt.js';
import { BoundedLines, DEFAULT_PRIVATE_READ_LIMITS, type PrivateReadLimits } from '../src/private-read-bounds.js';
import { PrivateMessagesGate } from '../src/private-messages-gate.js';
import { MAX_OUTPUT_INDEX, PrivateResponsesReader, accountedItem, validOutputIndex } from '../src/private-responses-reader.js';

type Json = Record<string, unknown>;
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const enc = new TextEncoder();
const frame = (e: Json) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`;

/** Everything printed through the console while `fn` runs. */
async function printedDuring<T>(fn: () => Promise<T>): Promise<{ value: T; printed: string }> {
  const printed: string[] = [];
  const methods = ['debug', 'log', 'info', 'warn', 'error', 'trace', 'dir'] as const;
  const saved = Object.fromEntries(methods.map((m) => [m, console[m]]));
  for (const m of methods) {
    (console as unknown as Record<string, unknown>)[m] = (...args: unknown[]) => {
      printed.push(args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
  }
  try {
    return { value: await fn(), printed: printed.join('\n') };
  } finally {
    Object.assign(console, saved);
  }
}

/**
 * A local endpoint whose body is scripted per request: `script` writes to the
 * controller (and may wait); `cancelled` turns true when the client cancels
 * the body.
 */
function endpoint(script: (c: ReadableStreamDefaultController<Uint8Array>, req: Request) => Promise<void> | void, opts: { headerDelayMs?: number } = {}) {
  const state = { cancelled: false, requests: 0 };
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 30,
    async fetch(req) {
      state.requests++;
      await req.text();
      if (opts.headerDelayMs) await Bun.sleep(opts.headerDelayMs);
      return new Response(new ReadableStream<Uint8Array>({
        async start(c) {
          try { await script(c, req); } catch { /* the client went away */ }
        },
        cancel() { state.cancelled = true; },
      }), { headers: { 'content-type': 'text/event-stream', 'request-id': 'req_synthetic' } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: server.url.origin, state };
}
const waitFor = async (cond: () => boolean, ms = 3_000) => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await Bun.sleep(10);
  return cond();
};

// --- Anthropic Messages -----------------------------------------------------

function messageEvents(text: string, extraBlocks = 0): Json[] {
  const ev: Json[] = [{
    type: 'message_start',
    message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } },
  }];
  for (let i = 0; i <= extraBlocks; i++) {
    ev.push({ type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
    ev.push({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text } });
    ev.push({ type: 'content_block_stop', index: i });
  }
  ev.push({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
  ev.push({ type: 'message_stop' });
  return ev;
}
const anthropicRequest = { model: 'claude-sonnet-4-5', maxTokens: 16, messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }] } as unknown as ProviderRequest;
const native = { requestContext: { formatterName: 'native', toolMode: 'native' as const, toolsDeclared: false, requiresAssistantPrefill: false } };

function anthropicAdapter(origin: string, limits?: Partial<PrivateReadLimits>) {
  const adapter = new LoggingAnthropicAdapter({ apiKey: 'synthetic-key', baseURL: origin, cacheKeepalive: { enabled: false } }, '/dev/null');
  adapter.privateReadLimits = limits;
  return adapter;
}
/** One private stream: its outcome (content or error message) and the proof. */
async function privateAnthropic(adapter: LoggingAnthropicAdapter, signal?: AbortSignal) {
  let completion: PrivateCompletionEvidence | undefined;
  const t0 = Date.now();
  const outcome = await runPrivateProviderAttempt('bounds', async (attempt) => {
    try {
      const r = await adapter.stream(anthropicRequest, { onChunk() {} }, { ...native, ...(signal ? { signal } : {}) });
      return { ok: true as const, content: JSON.stringify(r.content) };
    } catch (e) {
      return { ok: false as const, message: e instanceof Error ? e.message : String(e) };
    } finally {
      completion = attempt.completion;
    }
  });
  return { outcome, completion, ms: Date.now() - t0 };
}

describe('private Messages read (real LoggingAnthropicAdapter, local SSE): EOF still required, now bounded', () => {
  test('held open after message_stop, then closed: the whole read is the answer (EOF dependence kept)', async () => {
    let close!: () => void;
    const closed = new Promise<void>((r) => { close = r; });
    const ep = endpoint(async (c) => {
      // Byte by byte, CRLF framing, non-ASCII text.
      for (const b of enc.encode(messageEvents('héllo 😀').map(frame).join('').replaceAll('\n', '\r\n'))) c.enqueue(Uint8Array.of(b));
      await closed;
      c.close();
    });
    const adapter = anthropicAdapter(ep.origin);
    let settled = false;
    const p = privateAnthropic(adapter).finally(() => { settled = true; });
    await Bun.sleep(250);
    expect(settled).toBe(false);
    close();
    const r = await p;
    expect(r.outcome).toEqual({ ok: true, content: expect.stringContaining('héllo 😀') });
    expect(r.completion).toEqual({ protocol: 'anthropic-messages', token: 'end_turn' });
  }, 10_000);

  for (const mode of ['abort', 'late-error'] as const) {
    test(`held open after message_stop, then ${mode}: no answer, no proof, the body is cancelled`, async () => {
      let next!: () => void;
      const go = new Promise<void>((r) => { next = r; });
      const ep = endpoint(async (c) => {
        c.enqueue(enc.encode(messageEvents('fixture').map(frame).join('')));
        await go;
        if (mode === 'late-error') c.enqueue(enc.encode('event: error\ndata: {"type":"error"}\n\n'));
        await Bun.sleep(5_000);
      });
      const ac = new AbortController();
      const p = privateAnthropic(anthropicAdapter(ep.origin), ac.signal);
      await Bun.sleep(150);
      if (mode === 'abort') ac.abort();
      else next();
      const r = await p;
      expect(r.outcome.ok).toBe(false);
      expect(r.completion).toBeUndefined();
      expect(await waitFor(() => ep.state.cancelled)).toBe(true);
    }, 10_000);
  }

  test('drain bound: a body kept open after message_stop (SSE comments re-arming activity) fails with fixed text and is cancelled', async () => {
    const ep = endpoint(async (c) => {
      c.enqueue(enc.encode(messageEvents('fixture').map(frame).join('')));
      for (let i = 0; i < 200; i++) { await Bun.sleep(20); c.enqueue(enc.encode(': keep-alive\n\n')); }
    });
    const r = await privateAnthropic(anthropicAdapter(ep.origin, { afterStopMs: 200 }));
    expect(r.outcome).toEqual({ ok: false, message: expect.stringContaining('(drain-deadline); provider text withheld') });
    expect(r.completion).toBeUndefined();
    expect(r.ms).toBeLessThan(2_500);
    expect(await waitFor(() => ep.state.cancelled)).toBe(true);
  }, 10_000);

  test('overall bound: a body that trickles comments and never reaches message_stop fails with fixed text and is cancelled', async () => {
    const ep = endpoint(async (c) => {
      c.enqueue(enc.encode(messageEvents('fixture').slice(0, 3).map(frame).join('')));
      for (let i = 0; i < 200; i++) { await Bun.sleep(20); c.enqueue(enc.encode(': keep-alive\n\n')); }
    });
    const r = await privateAnthropic(anthropicAdapter(ep.origin, { overallMs: 400 }));
    expect(r.outcome).toEqual({ ok: false, message: expect.stringContaining('(read-deadline); provider text withheld') });
    expect(r.ms).toBeLessThan(2_500);
    expect(await waitFor(() => ep.state.cancelled)).toBe(true);
  }, 10_000);

  test('overall bound covers the wait for response headers', async () => {
    const ep = endpoint((c) => { c.enqueue(enc.encode(messageEvents('fixture').map(frame).join(''))); c.close(); }, { headerDelayMs: 1_500 });
    const r = await privateAnthropic(anthropicAdapter(ep.origin, { overallMs: 300 }));
    expect(r.outcome).toEqual({ ok: false, message: expect.stringContaining('(read-deadline); provider text withheld') });
    expect(r.ms).toBeLessThan(1_400);
    expect(ep.state.requests).toBe(1);
  }, 10_000);

  const UNTERMINATED = 'synthetic-unterminated-line-61c0';
  for (const [label, limits, script] of [
    ['an unterminated line past the line bound', { maxLineChars: 4_096 }, async (c: ReadableStreamDefaultController<Uint8Array>) => {
      c.enqueue(enc.encode(frame(messageEvents('x')[0]!) + `data: ${UNTERMINATED}`));
      for (let i = 0; i < 64; i++) { c.enqueue(enc.encode('y'.repeat(256))); await Bun.sleep(1); }
      await Bun.sleep(5_000);
    }],
    ['one event\'s data lines past the event bound', { maxEventChars: 4_096 }, async (c: ReadableStreamDefaultController<Uint8Array>) => {
      c.enqueue(enc.encode(frame(messageEvents('x')[0]!) + 'event: ping\n'));
      for (let i = 0; i < 64; i++) c.enqueue(enc.encode(`data: ${UNTERMINATED}${'z'.repeat(200)}\n`));
      await Bun.sleep(5_000);
    }],
    ['the body past the byte bound (pings)', { maxBodyBytes: 4_096 }, async (c: ReadableStreamDefaultController<Uint8Array>) => {
      c.enqueue(enc.encode(frame(messageEvents('x')[0]!)));
      for (let i = 0; i < 400; i++) c.enqueue(enc.encode(frame({ type: 'ping' })));
      await Bun.sleep(5_000);
    }],
    ['more content blocks than the block bound', { maxBlocks: 2 }, (c: ReadableStreamDefaultController<Uint8Array>) => {
      c.enqueue(enc.encode(messageEvents('x', 2).map(frame).join('')));
      c.close();
    }],
  ] as const) {
    test(`size bound: ${label} fails with fixed text, prints nothing and cancels the body`, async () => {
      const ep = endpoint(script);
      const { value: r, printed } = await printedDuring(() => privateAnthropic(anthropicAdapter(ep.origin, limits)));
      expect(r.outcome).toEqual({ ok: false, message: expect.stringContaining('(size-limit); provider text withheld') });
      expect(r.completion).toBeUndefined();
      expect(printed).toBe('');
      expect(JSON.stringify(r)).not.toContain(UNTERMINATED);
    }, 10_000);
  }

  test('ordinary control: the same tiny bounds do not apply to an ordinary stream on the same adapter', async () => {
    const ep = endpoint(async (c) => {
      c.enqueue(enc.encode(frame(messageEvents('x')[0]!)));
      for (let i = 0; i < 100; i++) c.enqueue(enc.encode(frame({ type: 'ping' })));
      c.enqueue(enc.encode(messageEvents('ordinary answer', 2).slice(1).map(frame).join('')));
      await Bun.sleep(400);
      c.close();
    });
    const adapter = anthropicAdapter(ep.origin, { maxBodyBytes: 1_024, maxBlocks: 1, afterStopMs: 50, overallMs: 100 });
    const r = await adapter.stream(anthropicRequest, { onChunk() {} }, native);
    expect(JSON.stringify(r.content)).toContain('ordinary answer');
    expect(r.content).toHaveLength(3);
  }, 10_000);

  test('the default bounds are fixed and finite', () => {
    for (const v of Object.values(DEFAULT_PRIVATE_READ_LIMITS)) expect(Number.isFinite(v) && v > 0).toBe(true);
  });
});

describe('BoundedLines: linear, bounded line framing', () => {
  test('SSE terminators (CRLF split across chunks, CR, LF) and a bounded unterminated rest', () => {
    const lines: string[] = [];
    const s = new BoundedLines('sse', 16);
    for (const chunk of ['a\r', '', '\nb\rc\n', 'd']) expect(s.feed(chunk, (l) => lines.push(l))).toBe(true);
    expect(lines).toEqual(['a', 'b', 'c']);
    expect(s.rest).toBe('d');
    expect(s.feed('e'.repeat(16), () => {})).toBe(false);
  });
  test('LF framing as membrane reads it: one trailing CR stripped, a lone CR is not a terminator', () => {
    const lines: string[] = [];
    const s = new BoundedLines('lf', 64);
    s.feed('a\r\nb\rc\n', (l) => lines.push(l));
    expect(lines).toEqual(['a', 'b\rc']);
  });
  test('a 1 MiB line in 1-byte chunks is scanned once (no rescan per chunk)', () => {
    const s = new BoundedLines('sse', 2 * 1024 * 1024);
    const t0 = Date.now();
    for (let i = 0; i < 1024 * 1024; i++) s.feed('x', () => {});
    let got = '';
    s.feed('\n', (l) => { got = l; });
    expect(got.length).toBe(1024 * 1024);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});

// --- OpenAI Responses (Codex) -----------------------------------------------

const usage = { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 0 } };
function responsesEvents(text: string, terminal: Json = { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', model: 'gpt-5.4', output: [], usage } }): Json[] {
  return [
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] } },
    terminal,
  ];
}
const responsesRequest = { model: 'gpt-5.4', maxTokens: 64, messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }] } as unknown as ProviderRequest;

function codexWrapper(origin: string, limits?: Partial<PrivateReadLimits>, mutate?: (codex: CodexSubscriptionAdapter) => void) {
  const codex = new CodexSubscriptionAdapter({ baseURL: origin, authProvider: { getAccessToken: async () => 'synthetic-token', staticToken: true } });
  mutate?.(codex);
  const wrapper = new LoggingProviderAdapter(codex, '/dev/null');
  wrapper.privateReadLimits = limits;
  return wrapper;
}
async function privateResponses(wrapper: LoggingProviderAdapter) {
  let completion: PrivateCompletionEvidence | undefined;
  const t0 = Date.now();
  const outcome = await runPrivateProviderAttempt('bounds', async (attempt) => {
    try {
      const r = await wrapper.stream(responsesRequest, { onChunk() {} }, {});
      return { ok: true as const, content: JSON.stringify(r.content) };
    } catch (e) {
      return { ok: false as const, message: e instanceof Error ? e.message : String(e) };
    } finally {
      completion = attempt.completion;
    }
  });
  return { outcome, completion, ms: Date.now() - t0 };
}
const once = (events: Json[], tail = '') => (c: ReadableStreamDefaultController<Uint8Array>) => {
  c.enqueue(enc.encode(events.map(frame).join('') + tail));
  c.close();
};

describe('private Responses read (real LoggingProviderAdapter over CodexSubscriptionAdapter, local SSE): the terminal event kind and status together', () => {
  test('control: one response.completed (status completed) read to EOF is proved', async () => {
    const ep = endpoint(once(responsesEvents('fixture answer')));
    const r = await privateResponses(codexWrapper(ep.origin));
    expect(r.outcome).toEqual({ ok: true, content: expect.stringContaining('fixture answer') });
    expect(r.completion).toEqual({ protocol: 'openai-responses', token: 'completed' });
  }, 10_000);

  const completedResponse = { id: 'resp_fixture', status: 'completed', model: 'gpt-5.4', output: [], usage };
  test('a private empty response stays with Review and does not trigger ordinary turn recovery', async () => {
    const ep = endpoint(once([{ type: 'response.completed', response: completedResponse }]));
    const r = await privateResponses(codexWrapper(ep.origin));
    expect(r.outcome).toEqual({ ok: true, content: '[]' });
  });

  for (const [label, events] of [
    ['response.incomplete carrying a completed-status response (the event kind decides)', responsesEvents('x', { type: 'response.incomplete', response: completedResponse })],
    ['response.incomplete then response.completed (two terminal events)', [...responsesEvents('x', { type: 'response.incomplete', response: completedResponse }), { type: 'response.completed', response: completedResponse }]],
    ['an event after response.completed', [...responsesEvents('x'), { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'late' }]],
    ['response.completed whose response status is incomplete', responsesEvents('x', { type: 'response.completed', response: { ...completedResponse, status: 'incomplete' } })],
    ['response.completed with incomplete_details', responsesEvents('x', { type: 'response.completed', response: { ...completedResponse, incomplete_details: { reason: 'max_output_tokens' } } })],
  ] as const) {
    test(`no proof: ${label}`, async () => {
      const ep = endpoint(once(events as unknown as Json[]));
      const r = await privateResponses(codexWrapper(ep.origin));
      expect(r.completion).toBeUndefined();
    }, 10_000);
  }

  test('no proof: an unreadable data event (membrane skips it; the reader cannot account for it)', async () => {
    const ep = endpoint(once(responsesEvents('x'), 'data: {not-json\n\n'));
    const r = await privateResponses(codexWrapper(ep.origin));
    expect(r.completion).toBeUndefined();
  }, 10_000);

  test('drain bound: a body kept open after response.completed fails with fixed text and is cancelled', async () => {
    const ep = endpoint(async (c) => {
      c.enqueue(enc.encode(responsesEvents('x').map(frame).join('')));
      for (let i = 0; i < 200; i++) { await Bun.sleep(20); c.enqueue(enc.encode(': keep-alive\n\n')); }
    });
    const r = await privateResponses(codexWrapper(ep.origin, { afterStopMs: 200 }));
    expect(r.outcome).toEqual({ ok: false, message: expect.stringContaining('(drain-deadline); provider text withheld') });
    expect(r.completion).toBeUndefined();
    expect(r.ms).toBeLessThan(2_500);
    expect(await waitFor(() => ep.state.cancelled)).toBe(true);
  }, 10_000);

  test('overall bound: comments without a terminal event fail with fixed text and are cancelled', async () => {
    const ep = endpoint(async (c) => {
      c.enqueue(enc.encode(responsesEvents('x').slice(0, 1).map(frame).join('')));
      for (let i = 0; i < 200; i++) { await Bun.sleep(20); c.enqueue(enc.encode(': keep-alive\n\n')); }
    });
    const r = await privateResponses(codexWrapper(ep.origin, { overallMs: 400 }));
    expect(r.outcome).toEqual({ ok: false, message: expect.stringContaining('(read-deadline); provider text withheld') });
    expect(await waitFor(() => ep.state.cancelled)).toBe(true);
  }, 10_000);

  test('size bound: an unterminated line past the line bound fails with fixed text', async () => {
    const ep = endpoint(async (c) => {
      c.enqueue(enc.encode('data: '));
      for (let i = 0; i < 64; i++) { c.enqueue(enc.encode('y'.repeat(256))); await Bun.sleep(1); }
      await Bun.sleep(5_000);
    });
    const r = await privateResponses(codexWrapper(ep.origin, { maxLineChars: 4_096 }));
    expect(r.outcome).toEqual({ ok: false, message: expect.stringContaining('(size-limit); provider text withheld') });
  }, 10_000);

  test('ordinary control: an ordinary call on the same wrapper is not bounded or proved (membrane reads it as before)', async () => {
    const ep = endpoint(async (c) => {
      c.enqueue(enc.encode(responsesEvents('ordinary answer', { type: 'response.incomplete', response: completedResponse }).map(frame).join('')));
      await Bun.sleep(400);
      c.close();
    });
    const wrapper = codexWrapper(ep.origin, { afterStopMs: 50, overallMs: 100 });
    const r = await wrapper.stream(responsesRequest, { onChunk() {} }, {});
    expect(JSON.stringify(r.content)).toContain('ordinary answer');
  }, 10_000);

  test('the seam missing: a Responses adapter without fetchResponse is not offered private attempts; refused before sending', async () => {
    const ep = endpoint(once(responsesEvents('x')));
    const wrapper = codexWrapper(ep.origin, undefined, (codex) => {
      Object.defineProperty(codex, 'fetchResponse', { value: undefined, configurable: true });
    });
    expect(wrapper.supportsPrivateAttempts).toBe(false);
    expect(supportsPrivateAttemptView(wrapper, new NativeFormatter())).toBe(false);
    const outcome = await runPrivateProviderAttempt('unit', () => wrapper.stream(responsesRequest, { onChunk() {} }, {}).then(() => 'sent', (e: unknown) => e));
    expect(outcome).toBeInstanceOf(PrivateAttemptUnsupportedError);
    expect(ep.state.requests).toBe(0);
  }, 10_000);
});

describe('Host Membrane registry: private pricing apart from ordinary pricing', () => {
  test('a Membrane without the Host registry is not registered as a private view; with it, it is', () => {
    const ep = { origin: 'http://127.0.0.1:9' };
    const adapter = anthropicAdapter(ep.origin);
    const bare = new Membrane(adapter, { formatter: new NativeFormatter() });
    expect(registerPrivateAttemptView(bare)).toBe(false);
    expect(isPrivateAttemptViewSupported(bare)).toBe(false);
    const host = new Membrane(adapter, { formatter: new NativeFormatter(), registry: hostMembraneRegistry() });
    expect(registerPrivateAttemptView(host)).toBe(true);
    expect(isPrivateAttemptViewSupported(host)).toBe(true);
  });
  test('it answers nothing outside a private attempt (membrane\'s own pricing stands) and prices every model inside one', async () => {
    const registry = hostMembraneRegistry();
    expect(registry.getPricing('synthetic-unlisted-model')).toBeUndefined();
    expect(registry.getPricing('claude-sonnet-4-5')).toBeUndefined();
    await runPrivateProviderAttempt('unit', async () => {
      expect(registry.getPricing('synthetic-unlisted-model')).toMatchObject({ inputPerMillion: 0, outputPerMillion: 0 });
    });
  });
});

// --- FIX4: header wait, failed-status bodies, named events, fast mode --------

/**
 * A local endpoint answering `status` after `headerDelayMs`, its body
 * `body` then (after `eofDelayMs`) EOF. `aborted` turns true when the
 * client abandons the request (request signal or body cancel).
 */
function slowEndpoint(opts: { status?: number; headerDelayMs?: number; body?: string; eofDelayMs?: number; contentType?: string }) {
  const state = { aborted: false, requests: 0 };
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 30,
    async fetch(req) {
      state.requests++;
      req.signal.addEventListener('abort', () => { state.aborted = true; });
      await req.text();
      if (opts.headerDelayMs) await Bun.sleep(opts.headerDelayMs);
      return new Response(new ReadableStream<Uint8Array>({
        async start(c) {
          try {
            if (opts.body) c.enqueue(enc.encode(opts.body));
            if (opts.eofDelayMs) await Bun.sleep(opts.eofDelayMs);
            c.close();
          } catch { /* the client went away */ }
        },
        cancel() { state.aborted = true; },
      }), { status: opts.status ?? 200, headers: { 'content-type': opts.contentType ?? 'text/event-stream', 'request-id': 'req_synthetic' } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: server.url.origin, state };
}
const ERROR_MARK = 'synthetic-error-body-marker-3f9a';
const errorBody = (bytes: number) => JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: ERROR_MARK + 'e'.repeat(Math.max(0, bytes - 100)) } });

describe('private reads: the deadline aborts the request itself while waiting for headers', () => {
  test('Messages: headers delayed past the overall bound; fails promptly and the request is aborted', async () => {
    const ep = slowEndpoint({ headerDelayMs: 1_500, body: messageEvents('x').map(frame).join('') });
    const r = await privateAnthropic(anthropicAdapter(ep.origin, { overallMs: 150 }));
    expect(r.outcome).toEqual({ ok: false, message: expect.stringContaining('(read-deadline); provider text withheld') });
    expect(r.ms).toBeLessThan(700);
    expect(await waitFor(() => ep.state.aborted, 1_000)).toBe(true);
  }, 10_000);

  test('Responses: headers delayed past the overall bound; fails promptly (not at the body read) and the request is aborted', async () => {
    const ep = slowEndpoint({ headerDelayMs: 1_500, body: responsesEvents('x').map(frame).join('') });
    const r = await privateResponses(codexWrapper(ep.origin, { overallMs: 150 }));
    expect(r.outcome).toEqual({ ok: false, message: expect.stringContaining('(read-deadline); provider text withheld') });
    expect(r.completion).toBeUndefined();
    expect(r.ms).toBeLessThan(700);
    expect(await waitFor(() => ep.state.aborted, 1_000)).toBe(true);
  }, 10_000);

  test('caller abort while waiting for headers keeps the caller\'s abort (not a bound failure)', async () => {
    const ep = slowEndpoint({ headerDelayMs: 1_500, body: messageEvents('x').map(frame).join('') });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const r = await privateAnthropic(anthropicAdapter(ep.origin, { overallMs: 5_000 }), controller.signal);
    expect(r.outcome.ok).toBe(false);
    expect((r.outcome as { message: string }).message).not.toContain('read-deadline');
    expect(r.ms).toBeLessThan(1_200);
    expect(await waitFor(() => ep.state.aborted, 1_000)).toBe(true);
  }, 10_000);
});

describe('private reads: a failed status\'s error body is read within the bounds', () => {
  test('Messages: a 400 whose body EOF comes after the deadline fails at the deadline, aborted', async () => {
    const ep = slowEndpoint({ status: 400, body: errorBody(512), eofDelayMs: 1_500, contentType: 'application/json' });
    const r = await privateAnthropic(anthropicAdapter(ep.origin, { overallMs: 150, maxBodyBytes: 4_096 }));
    expect(r.outcome).toEqual({ ok: false, message: expect.stringContaining('(read-deadline); provider text withheld') });
    expect(r.ms).toBeLessThan(700);
    expect(JSON.stringify(r)).not.toContain(ERROR_MARK);
    expect(await waitFor(() => ep.state.aborted, 1_000)).toBe(true);
  }, 10_000);

  test('Responses: a 400 whose body EOF comes after the deadline fails at the deadline, aborted', async () => {
    const ep = slowEndpoint({ status: 400, body: errorBody(512), eofDelayMs: 1_500, contentType: 'application/json' });
    const r = await privateResponses(codexWrapper(ep.origin, { overallMs: 150, maxBodyBytes: 4_096 }));
    expect(r.outcome).toEqual({ ok: false, message: expect.stringContaining('(read-deadline); provider text withheld') });
    expect(r.ms).toBeLessThan(700);
    expect(JSON.stringify(r)).not.toContain(ERROR_MARK);
    expect(await waitFor(() => ep.state.aborted, 1_000)).toBe(true);
  }, 10_000);

  test('Messages and Responses: a 400 body past the byte bound fails with size-limit', async () => {
    for (const run of [
      (o: string) => privateAnthropic(anthropicAdapter(o, { maxBodyBytes: 128 })),
      (o: string) => privateResponses(codexWrapper(o, { maxBodyBytes: 128 })),
    ]) {
      const ep = slowEndpoint({ status: 400, body: errorBody(512), contentType: 'application/json' });
      const r = await run(ep.origin);
      expect(r.outcome).toEqual({ ok: false, message: expect.stringContaining('(size-limit); provider text withheld') });
      expect(JSON.stringify(r)).not.toContain(ERROR_MARK);
    }
  }, 10_000);

  test('control: a bounded 400 keeps its ordinary classification (not a bound failure, sent once)', async () => {
    for (const run of [
      (o: string) => privateAnthropic(anthropicAdapter(o, { maxBodyBytes: 4_096, overallMs: 3_000 })),
      (o: string) => privateResponses(codexWrapper(o, { maxBodyBytes: 4_096, overallMs: 3_000 })),
    ]) {
      const ep = slowEndpoint({ status: 400, body: errorBody(200), contentType: 'application/json' });
      const r = await run(ep.origin);
      expect(r.outcome.ok).toBe(false);
      const message = (r.outcome as { message: string }).message;
      expect(message).not.toContain('within bounds');
      expect(message).not.toContain('read-deadline');
      expect(message).not.toContain('size-limit');
      expect(ep.state.requests).toBe(1);
    }
  }, 10_000);

  test('Codex 401 inside a private read: no refresh is asked for and nothing is resent; an ordinary call still refreshes', async () => {
    let calls = 0;
    const tokens: boolean[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        await req.text();
        calls++;
        if (calls === 1 || calls === 2) return new Response(errorBody(200), { status: 401, headers: { 'content-type': 'application/json' } });
        return new Response(responsesEvents('after refresh').map(frame).join(''), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    cleanups.push(() => server.stop(true));
    const codex = new CodexSubscriptionAdapter({
      baseURL: server.url.origin,
      authProvider: { getAccessToken: async (force?: boolean) => { tokens.push(force === true); return 'synthetic-token'; }, staticToken: true },
    });
    const wrapper = new LoggingProviderAdapter(codex, '/dev/null');
    wrapper.privateReadLimits = { overallMs: 3_000 };
    const r = await privateResponses(wrapper);
    expect(r.outcome.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(ERROR_MARK);
    expect(r.completion).toBeUndefined();
    expect(calls).toBe(1);
    expect(tokens).toEqual([false]);
    // Ordinary: membrane's refresh-and-resend is unchanged.
    const ordinary = await wrapper.stream(responsesRequest, { onChunk() {} }, {});
    expect(JSON.stringify(ordinary.content)).toContain('after refresh');
    expect(calls).toBe(3);
    expect(tokens).toEqual([false, false, true]);
  }, 10_000);

  test('Anthropic OAuth (refreshable, auto-refresh on): a private 401 starts no token refresh; an ordinary 401 still does', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { AnthropicOAuthCredentials } = await import('../src/anthropic-credentials.js');
    const dir = mkdtempSync(join(tmpdir(), 'local-synthetic-oauth-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'credentials.json');
    writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-old', refreshToken: 'synthetic-refresh' } }));
    let refreshes = 0;
    const creds = new AnthropicOAuthCredentials({
      credentialsFile: file,
      autoRefresh: true,
      tokenEndpoint: 'http://127.0.0.1:9/never',
      fetchImpl: (async () => {
        refreshes++;
        return new Response(JSON.stringify({ access_token: 'synthetic-new', expires_in: 3600 }), { headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch,
    });
    const auths: string[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        await req.text();
        const auth = req.headers.get('authorization') ?? '';
        auths.push(auth);
        if (!auth.endsWith('synthetic-new')) {
          return new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: ERROR_MARK } }), { status: 401, headers: { 'content-type': 'application/json' } });
        }
        return new Response(messageEvents('refreshed').map(frame).join(''), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    cleanups.push(() => server.stop(true));
    const adapter = new LoggingAnthropicAdapter({ authToken: creds.tokenResolver(), baseURL: server.url.origin, cacheKeepalive: { enabled: false } }, '/dev/null');
    adapter.privateReadLimits = { overallMs: 3_000 };
    const r = await privateAnthropic(adapter);
    expect(r.outcome.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(ERROR_MARK);
    expect(r.completion).toBeUndefined();
    expect(refreshes).toBe(0);
    expect(auths.length).toBe(1);
    const ordinary = await adapter.stream(anthropicRequest, { onChunk() {} }, native);
    expect(JSON.stringify(ordinary.content)).toContain('refreshed');
    expect(refreshes).toBe(1);
    expect(auths.length).toBe(3);
  }, 10_000);

  test('device subscription: resumed Review, rotation, 401 and account changes stay outside the login flow', async () => {
    const login = codexLoginFixture();
    cleanups.push(login.remove);
    login.signedIn();
    const seen: Array<[string | null, string | null]> = [];
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        await req.text();
        seen.push([req.headers.get('authorization'), req.headers.get('chatgpt-account-id')]);
        if (seen.length === 2) return new Response('expired', { status: 401 });
        return new Response(responsesEvents('accepted').map(frame).join(''), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    cleanups.push(() => server.stop(true));
    const codex = new CodexSubscriptionAdapter({ ...login.config, baseURL: server.url.origin });
    cleanups.push(() => codex.dispose());
    const wrapper = new LoggingProviderAdapter(codex, '/dev/null');
    expect(supportsPrivateAttemptView(wrapper, new NativeFormatter())).toBe(true);
    expect((await privateResponses(wrapper)).outcome.ok).toBe(false);
    expect(login.methods()).toEqual([]);
    await codex.prepareForReview();
    const boot = login.methods();
    expect(boot).toEqual(['initialize', 'initialized', 'account/read']);
    expect((await privateResponses(wrapper)).completion?.token).toBe('completed');
    expect((await privateResponses(wrapper)).outcome.ok).toBe(false);
    expect(seen).toEqual(Array(2).fill(['Bearer fixture-one', 'account-one']));
    expect(login.methods()).toEqual(boot);
    login.signedIn('two');
    await codex.refreshCredentials();
    expect((await privateResponses(wrapper)).completion?.token).toBe('completed');
    expect(seen.at(-1)).toEqual(['Bearer fixture-two', 'account-two']);
    expect(login.methods()).toEqual([...boot, 'account/read/refresh']);
    await codex.readRateLimits(); // Fixture emits account/updated before its reply.
    expect((await privateResponses(wrapper)).outcome.ok).toBe(false);
    expect(seen).toHaveLength(3);
    await codex.prepareForReview();
    codex.dispose();
    expect((await privateResponses(wrapper)).outcome.ok).toBe(false);
    expect(seen).toHaveLength(3);
  }, 10_000);

  test('device subscription: only an ordinary call starts login, Review works after completion and stops after logout', async () => {
    const login = codexLoginFixture();
    cleanups.push(login.remove);
    const ep = endpoint(once(responsesEvents('accepted')));
    const auth = new CodexAppServerAuth({ ...login.config, onLoginRequired() {}, loginTimeoutMs: 5000 });
    cleanups.push(() => auth.dispose());
    const codex = new CodexSubscriptionAdapter({ authProvider: auth, baseURL: ep.origin });
    const wrapper = new LoggingProviderAdapter(codex, '/dev/null');
    const ordinary = wrapper.stream(responsesRequest, { onChunk() {} }, {});
    expect(await waitFor(() => auth.waiterCount === 1)).toBe(true);
    login.signedIn();
    login.completeLogin();
    await auth.readRateLimits();
    await ordinary;
    expect(login.methods().filter(m => m === 'account/login/start')).toHaveLength(1);
    const before = login.methods();
    expect((await privateResponses(wrapper)).completion?.token).toBe('completed');
    expect(login.methods()).toEqual(before);
    await auth.logout();
    expect((await privateResponses(wrapper)).outcome.ok).toBe(false);
    expect(ep.state.requests).toBe(2);
    expect(login.methods()).toEqual([...before, 'account/logout']);
  }, 10_000);

  test('device subscription: private Review neither starts nor waits on a pending login', async () => {
    const login = codexLoginFixture();
    cleanups.push(login.remove);
    const ep = endpoint(once(responsesEvents('never')));
    let prompts = 0;
    const auth = new CodexAppServerAuth({ ...login.config, onLoginRequired() { prompts++; }, loginTimeoutMs: 5000 });
    cleanups.push(() => auth.dispose());
    const codex = new CodexSubscriptionAdapter({ authProvider: auth, baseURL: ep.origin });
    const wrapper = new LoggingProviderAdapter(codex, '/dev/null');
    await codex.prepareForReview();
    expect((await privateResponses(wrapper)).outcome.ok).toBe(false);
    expect(prompts).toBe(0);
    const pending = auth.getAccessToken().catch(() => 'cancelled');
    expect(await waitFor(() => prompts === 1)).toBe(true);
    const methods = login.methods();
    expect((await privateResponses(wrapper)).outcome.ok).toBe(false);
    expect(auth.waiterCount).toBe(1);
    expect(login.methods()).toEqual(methods);
    expect(ep.state.requests).toBe(0);
    expect(await auth.cancelLogin()).toBe(true);
    expect(await pending).toBe('cancelled');
  }, 10_000);

  test('an injected Codex resolver without a fixed token is refused before sending', async () => {
    const ep = endpoint(once(responsesEvents('x')));
    let asked = 0;
    const codex = new CodexSubscriptionAdapter({ baseURL: ep.origin, authProvider: { getAccessToken: async () => { asked++; return 'synthetic-token'; } } });
    expect(codex.privateCredentialsBounded).toBe(false);
    const wrapper = new LoggingProviderAdapter(codex, '/dev/null');
    expect(wrapper.privateAttemptsEligible).toBe(false);
    expect(wrapper.supportsPrivateAttempts).toBe(false);
    expect(supportsPrivateAttemptView(wrapper, new NativeFormatter())).toBe(false);
    const outcome = await runPrivateProviderAttempt('unit', () => wrapper.stream(responsesRequest, { onChunk() {} }, {}).then(() => 'sent', (e: unknown) => e));
    expect(outcome).toBeInstanceOf(PrivateAttemptUnsupportedError);
    expect(ep.state.requests).toBe(0);
    expect(asked).toBe(0);
  }, 10_000);
});

describe('private Responses read: a supplied SSE event name must agree with the decoded event', () => {
  const completedResponse = { id: 'resp_fixture', status: 'completed', model: 'gpt-5.4', output: [], usage };
  const dataOnly = (e: Json) => `data: ${JSON.stringify(e)}\n\n`;
  test('no proof: event name response.incomplete over a JSON response.completed (completed status, EOF)', async () => {
    const events = responsesEvents('x');
    const body = events.slice(0, -1).map(frame).join('') + `event: response.incomplete\ndata: ${JSON.stringify(events.at(-1))}\n\n`;
    const ep = endpoint((c) => { c.enqueue(enc.encode(body)); c.close(); });
    const r = await privateResponses(codexWrapper(ep.origin));
    expect(r.completion).toBeUndefined();
  }, 10_000);

  test('no proof: a non-terminal event under a contrary name, or a named event without data', async () => {
    const events = responsesEvents('x');
    for (const body of [
      `event: response.output_text.done\ndata: ${JSON.stringify(events[0])}\n\n` + events.slice(1).map(frame).join(''),
      events.map(frame).join('') + 'event: response.completed\n\n',
    ]) {
      const ep = endpoint((c) => { c.enqueue(enc.encode(body)); c.close(); });
      const r = await privateResponses(codexWrapper(ep.origin));
      expect(r.completion).toBeUndefined();
    }
  }, 10_000);

  test('no proof: a consistently named event of another protocol (Anthropic message_stop) before the Responses terminal', async () => {
    const events = responsesEvents('x');
    const foreign = { type: 'message_stop' };
    for (const body of [
      frame(foreign) + events.map(frame).join(''),
      dataOnly(foreign) + events.map(dataOnly).join(''),
      events.slice(0, -1).map(frame).join('') + dataOnly({ no_type: true }) + frame(events.at(-1)!),
      events.slice(0, -1).map(frame).join('') + frame({ type: 'vendor.extension' }) + frame(events.at(-1)!),
    ]) {
      const ep = endpoint((c) => { c.enqueue(enc.encode(body)); c.close(); });
      const r = await privateResponses(codexWrapper(ep.origin));
      expect(r.completion).toBeUndefined();
    }
  }, 10_000);

  test('control: the foreign event on an ordinary call is not judged (membrane reads it as before)', async () => {
    const body = frame({ type: 'message_stop' }) + responsesEvents('ordinary foreign').map(frame).join('');
    const ep = endpoint((c) => { c.enqueue(enc.encode(body)); c.close(); });
    const r = await codexWrapper(ep.origin).stream(responsesRequest, { onChunk() {} }, {});
    expect(JSON.stringify(r.content)).toContain('ordinary foreign');
  }, 10_000);

  test('control: data-only framing (no event names) is read and proved as before', async () => {
    const ep = endpoint((c) => { c.enqueue(enc.encode(responsesEvents('data only').map(dataOnly).join(''))); c.close(); });
    const r = await privateResponses(codexWrapper(ep.origin));
    expect(r.outcome).toEqual({ ok: true, content: expect.stringContaining('data only') });
    expect(r.completion).toEqual({ protocol: 'openai-responses', token: 'completed' });
  }, 10_000);

  test('control: the contrary name on an ordinary call is not judged (membrane reads it as before)', async () => {
    const events = responsesEvents('ordinary named', { type: 'response.completed', response: completedResponse });
    const body = events.slice(0, -1).map(frame).join('') + `event: response.incomplete\ndata: ${JSON.stringify(events.at(-1))}\n\n`;
    const ep = endpoint((c) => { c.enqueue(enc.encode(body)); c.close(); });
    const r = await codexWrapper(ep.origin).stream(responsesRequest, { onChunk() {} }, {});
    expect(JSON.stringify(r.content)).toContain('ordinary named');
  }, 10_000);
});

describe('private Responses read: only the explicit event set, accounted for in the answer membrane builds', () => {
  const completedWith = (output: Json[], extra: Json = {}): Json => ({ type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', model: 'gpt-5.4', output, usage, ...extra } });
  const msg = (id: string, text: string): Json => ({ type: 'message', id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
  const refusalMsg: Json = { type: 'message', id: 'msg_r', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'synthetic refusal' }] };
  const proved = async (events: Json[]) => {
    const ep = endpoint(once(events));
    return (await privateResponses(codexWrapper(ep.origin))).completion;
  };

  test('no proof: an unlisted response.* event (vendor extension, refusal, annotation), however well formed', async () => {
    const base = responsesEvents('x');
    for (const extra of [
      { type: 'response.vendor.aborted' },
      { type: 'response.refusal.delta', output_index: 1, content_index: 0, item_id: 'msg_r', delta: 'synthetic' },
      { type: 'response.refusal.done', output_index: 1, content_index: 0, item_id: 'msg_r', refusal: 'synthetic' },
      { type: 'response.output_text.annotation.added', output_index: 0, content_index: 0, annotation_index: 0, annotation: {} },
      { type: 'response.reasoning_text.delta', output_index: 0, content_index: 0, delta: 'synthetic' },
    ]) {
      expect(await proved([extra, ...base])).toBeUndefined();
    }
  }, 15_000);

  test('no proof: any refusal indication (item event, content part, terminal output)', async () => {
    const base = responsesEvents('x');
    for (const events of [
      [{ type: 'response.output_item.added', output_index: 1, item: refusalMsg }, ...base],
      [{ type: 'response.content_part.added', output_index: 0, content_index: 1, item_id: 'msg_fixture', part: { type: 'refusal', refusal: '' } }, ...base],
      [...base.slice(0, -1), completedWith([msg('msg_fixture', 'x'), refusalMsg])],
    ]) {
      expect(await proved(events)).toBeUndefined();
    }
  }, 15_000);

  test('no proof: a terminal output that is supplied but is not a list', async () => {
    const base = responsesEvents('x');
    for (const output of [{ length: 1, 0: msg('msg_fixture', 'x') }, 'x', null]) {
      const terminal = { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', model: 'gpt-5.4', output, usage } };
      expect(await proved([...base.slice(0, -1), terminal])).toBeUndefined();
    }
  }, 15_000);

  test('no proof: reported transformation metadata on a route that cannot place it (non-empty, another shape or another key; terminal or lifecycle)', async () => {
    const base = responsesEvents('x');
    const created = (extra: Json): Json => ({ type: 'response.created', response: { id: 'resp_fixture', status: 'in_progress', output: [], ...extra } });
    for (const events of [
      [...base.slice(0, -1), completedWith([], { input_transformations: [{ type: 'thinking_dropped', path: 'messages.999.content.0' }] })],
      [created({ input_transformations: [{ type: 'thinking_dropped' }] }), ...base],
      [created({ input_transformations: null }), ...base],
      [...base.slice(0, -1), completedWith([], { input_transformations: null })],
      [created({ input_transformations: {} }), ...base],
      [created({ input_transformations: 'none' }), ...base],
      [created({ input_transformations: 0 }), ...base],
      [created({ input_transformations: false }), ...base],
      // any other key naming a transformation, even when empty
      [created({ inputTransformations: [] }), ...base],
      [created({ transformations: [] }), ...base],
      [...base.slice(0, -1), completedWith([], { input_transforms: null })],
      // on the event itself rather than its response
      [{ ...created({}), input_transformations: [{ type: 'thinking_dropped' }] }, ...base],
    ]) {
      expect(await proved(events as Json[])).toBeUndefined();
    }
  }, 30_000);

  test('the provider\'s own empty transformation report (exactly input_transformations: []) says nothing was altered: proved', async () => {
    const base = responsesEvents('x');
    const created = { type: 'response.created', response: { id: 'resp_fixture', status: 'in_progress', output: [], input_transformations: [] } };
    const inProgress = { ...created, type: 'response.in_progress' };
    expect(await proved([created, inProgress, ...base.slice(0, -1), completedWith([], { input_transformations: [] })]))
      .toEqual({ protocol: 'openai-responses', token: 'completed' });
  }, 15_000);

  test('response.metadata: a side notice in exactly the observed form is accounted for; any other key on it or in its metadata, or a notice after the terminal event, is not', async () => {
    const base = responsesEvents('x');
    const without = (ev: Json, key: string): Json => Object.fromEntries(Object.entries(ev).filter(([k]) => k !== key));
    // The moderation payload's value is not interpreted: any value under the observed key is accepted.
    const notice = (extra: Json = {}): Json => ({ type: 'response.metadata', response_id: 'resp_fixture', sequence_number: 5, metadata: { openai_chatgpt_moderation_metadata: {} }, ...extra });
    expect(await proved([base[0]!, notice(), ...base.slice(1)])).toEqual({ protocol: 'openai-responses', token: 'completed' });
    expect(await proved([notice(), ...base])).toEqual({ protocol: 'openai-responses', token: 'completed' });
    for (const payload of [null, 'x', 0, [], { flagged: true }]) {
      expect(await proved([base[0]!, notice({ metadata: { openai_chatgpt_moderation_metadata: payload } }), ...base.slice(1)]))
        .toEqual({ protocol: 'openai-responses', token: 'completed' });
    }
    for (const events of [
      [base[0]!, notice({ response: { id: 'resp_fixture', status: 'completed', output: [] } }), ...base.slice(1)],
      [base[0]!, notice({ item: msg('msg_fixture', 'x') }), ...base.slice(1)],
      [base[0]!, notice({ output_index: 0 }), ...base.slice(1)],
      [base[0]!, notice({ delta: 'late text' }), ...base.slice(1)],
      [base[0]!, notice({ input_transformations: [{ type: 'thinking_dropped' }] }), ...base.slice(1)],
      [base[0]!, notice({ input_transformations: [] }), ...base.slice(1)],
      // unknown semantics: a key not observed, on the event or inside its metadata; metadata of another shape
      [base[0]!, notice({ status: 'completed' }), ...base.slice(1)],
      [base[0]!, notice({ metadata: { openai_chatgpt_moderation_metadata: {}, other_metadata: {} } }), ...base.slice(1)],
      [base[0]!, notice({ metadata: { other_metadata: {} } }), ...base.slice(1)],
      [base[0]!, notice({ metadata: null }), ...base.slice(1)],
      [base[0]!, notice({ metadata: 'x' }), ...base.slice(1)],
      [base[0]!, notice({ metadata: [] }), ...base.slice(1)],
      // a missing key or a wrong type: not the observed form
      [base[0]!, notice({ metadata: {} }), ...base.slice(1)],
      [base[0]!, without(notice(), 'metadata'), ...base.slice(1)],
      [base[0]!, without(notice(), 'response_id'), ...base.slice(1)],
      [base[0]!, without(notice(), 'sequence_number'), ...base.slice(1)],
      [base[0]!, notice({ response_id: '' }), ...base.slice(1)],
      [base[0]!, notice({ response_id: 7 }), ...base.slice(1)],
      [base[0]!, notice({ response_id: null }), ...base.slice(1)],
      [base[0]!, notice({ sequence_number: '5' }), ...base.slice(1)],
      [base[0]!, notice({ sequence_number: 5.5 }), ...base.slice(1)],
      [base[0]!, notice({ sequence_number: -1 }), ...base.slice(1)],
      [base[0]!, notice({ sequence_number: null }), ...base.slice(1)],
      [...base, notice()],
    ]) {
      expect(await proved(events as Json[])).toBeUndefined();
    }
  }, 20_000);

  test('control: the gpt-6.2-sol Codex stream shape (key names from a live trace, synthetic values) is proved', async () => {
    const report = { input_transformations: [] };
    const lifecycle = (type: string, sequence_number: number): Json => ({ type, sequence_number, safety_buffering: null,
      response: { id: 'resp_fixture', object: 'response', status: 'in_progress', output: [], usage: null, error: null, incomplete_details: null, truncation: 'disabled', ...report } });
    const message = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', phase: 'final_answer', metadata: {},
      content: [{ type: 'output_text', text: 'ok', annotations: [], logprobs: [] }] };
    const events: Json[] = [
      lifecycle('response.created', 0),
      lifecycle('response.in_progress', 1),
      { type: 'response.output_item.added', sequence_number: 2, output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', sequence_number: 3, output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [], logprobs: [] } },
      { type: 'response.output_text.delta', sequence_number: 4, output_index: 0, content_index: 0, item_id: 'msg_1', delta: 'ok', logprobs: [], obfuscation: 'synthetic', safety_buffering: null },
      { type: 'response.metadata', sequence_number: 5, response_id: 'resp_fixture', metadata: { openai_chatgpt_moderation_metadata: {} } },
      { type: 'response.output_text.done', sequence_number: 6, output_index: 0, content_index: 0, item_id: 'msg_1', text: 'ok', logprobs: [] },
      { type: 'response.content_part.done', sequence_number: 7, output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: 'ok', annotations: [], logprobs: [] } },
      { type: 'response.output_item.done', sequence_number: 8, output_index: 0, item: message },
      { type: 'response.completed', sequence_number: 9, safety_buffering: null,
        response: { id: 'resp_fixture', object: 'response', status: 'completed', model: 'gpt-6.2-sol', output: [message], usage, error: null, incomplete_details: null, ...report } },
    ];
    expect(await proved(events)).toEqual({ protocol: 'openai-responses', token: 'completed' });
  }, 15_000);

  test('no proof: output events the answer does not account for', async () => {
    const text = { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'x' };
    const done = { type: 'response.output_item.done', output_index: 0, item: msg('msg_fixture', 'x') };
    for (const events of [
      // a delta for an item the authoritative terminal output does not hold
      [text, { ...text, output_index: 1 }, done, completedWith([msg('msg_fixture', 'x')])],
      // an item event whose item the terminal output replaces with another
      [text, done, completedWith([msg('msg_other', 'x')])],
      // arguments for a message, not a function_call
      [text, done, { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{}' }, completedWith([])],
      // a gathered answer with a hole (membrane would renumber it)
      [{ type: 'response.output_item.done', output_index: 1, item: msg('msg_fixture', 'x') }, completedWith([])],
      // an item type the private read does not account for
      [text, done, { type: 'response.output_item.done', output_index: 1, item: { type: 'web_search_call', id: 'ws', status: 'completed' } }, completedWith([])],
      // fields membrane needs missing
      [{ type: 'response.output_text.delta', content_index: 0, delta: 'x' }, done, completedWith([])],
      // a lifecycle event carrying output
      [{ type: 'response.in_progress', response: { id: 'resp_fixture', status: 'in_progress', output: [msg('msg_fixture', 'x')] } }, text, done, completedWith([])],
    ]) {
      expect(await proved(events as Json[])).toBeUndefined();
    }
  }, 20_000);

  test('control: a full listed sequence (lifecycle, parts, text, reasoning summary, function call) with a matching terminal output is proved', async () => {
    const reasoning = { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }], encrypted_content: 'synthetic-placeholder' };
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'fixture_tool', arguments: '{}', status: 'completed' };
    const message = msg('msg_1', 'hello');
    const events: Json[] = [
      { type: 'response.created', response: { id: 'resp_fixture', status: 'in_progress', output: [] } },
      { type: 'response.in_progress', response: { id: 'resp_fixture', status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } },
      { type: 'response.reasoning_summary_part.added', output_index: 0, item_id: 'rs_1', summary_index: 0, part: { type: 'summary_text', text: '' } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: 'rs_1', summary_index: 0, delta: 'plan' },
      { type: 'response.reasoning_summary_text.done', output_index: 0, item_id: 'rs_1', summary_index: 0, text: 'plan' },
      { type: 'response.reasoning_summary_part.done', output_index: 0, item_id: 'rs_1', summary_index: 0, part: { type: 'summary_text', text: 'plan' } },
      { type: 'response.output_item.done', output_index: 0, item: reasoning },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', output_index: 1, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', output_index: 1, content_index: 0, item_id: 'msg_1', delta: 'hello' },
      { type: 'response.output_text.done', output_index: 1, content_index: 0, item_id: 'msg_1', text: 'hello' },
      { type: 'response.content_part.done', output_index: 1, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: 'hello', annotations: [] } },
      { type: 'response.output_item.done', output_index: 1, item: message },
      { type: 'response.output_item.added', output_index: 2, item: { ...call, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_1', delta: '{}' },
      { type: 'response.function_call_arguments.done', output_index: 2, item_id: 'fc_1', arguments: '{}' },
      { type: 'response.output_item.done', output_index: 2, item: call },
    ];
    expect(await proved([...events, completedWith([reasoning, message, call])])).toEqual({ protocol: 'openai-responses', token: 'completed' });
    // Codex-style: the items only via output_item.done, the terminal output empty
    expect(await proved([...events, completedWith([])])).toEqual({ protocol: 'openai-responses', token: 'completed' });
  }, 15_000);

  test('control: unlisted and refusal events on an ordinary call are not judged (membrane reads them as before)', async () => {
    const body = [{ type: 'response.vendor.aborted' }, { type: 'response.refusal.done', output_index: 1, content_index: 0, refusal: 'r' }, ...responsesEvents('ordinary unlisted')].map(frame).join('');
    const ep = endpoint((c) => { c.enqueue(enc.encode(body)); c.close(); });
    const r = await codexWrapper(ep.origin).stream(responsesRequest, { onChunk() {} }, {});
    expect(JSON.stringify(r.content)).toContain('ordinary unlisted');
  }, 10_000);
});

describe('private reads: the overall deadline aborts the fetch even when a body read notices it first', () => {
  // A body that is always ready (comment lines), so the elapsed deadline is
  // seen by the body pull rather than by the deadline timer.
  const alwaysReady = () => new Response(new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(enc.encode(': keep\n\n')); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const drain = async (body: ReadableStream<Uint8Array> | null) => {
    const reader = body!.getReader();
    try { for (;;) { const { done } = await reader.read(); if (done) return 'eof'; } } catch { return 'failed'; }
  };

  test('Responses reader', async () => {
    const reader = new PrivateResponsesReader({ overallMs: 30 });
    let seen: AbortSignal | undefined;
    const response = await reader.fetch(async (signal) => { seen = signal; return alwaysReady(); }, undefined) as Response;
    expect(await drain(response.body)).toBe('failed');
    expect(reader.violation).toBe('read-deadline');
    expect(seen!.aborted).toBe(true);
  }, 10_000);

  test('Messages gate', async () => {
    const gate = new PrivateMessagesGate({ overallMs: 30 });
    let seen: AbortSignal | undefined;
    const inner = async (_input: unknown, init?: RequestInit) => { seen = init?.signal ?? undefined; return alwaysReady(); };
    const sdk = {
      fetch: inner,
      withOptions(o: Record<string, unknown>) { return { ...o, messages: { stream() {} } }; },
    };
    const session = gate.adopt({ client: sdk }) as { client: { fetch: (i: unknown, init: unknown) => Promise<Response> } };
    const response = await session.client.fetch('http://placeholder.invalid/v1/messages', {});
    expect(await drain(response.body)).toBe('failed');
    expect(gate.violation).toBe('read-deadline');
    expect(seen!.aborted).toBe(true);
  }, 10_000);
});

describe('Codex fast (priority) mode: private attempts declined before sending; ordinary fallback warning unchanged', () => {
  const TIER = 'fixture_fallback_tier_8d21';
  const fallback = () => responsesEvents('fast', { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', model: 'gpt-5.4', output: [], usage, service_tier: TIER } });
  test('fast mode on: not offered, refused pre-send, nothing printed; the next ordinary call still warns once', async () => {
    const ep = endpoint(once(fallback()));
    const wrapper = codexWrapper(ep.origin, undefined, (codex) => codex.setFastMode(true));
    expect(wrapper.supportsPrivateAttempts).toBe(false);
    // Structural eligibility (what the resident view registers on) is not the mode.
    expect(wrapper.privateAttemptsEligible).toBe(true);
    expect(supportsPrivateAttemptView(wrapper, new NativeFormatter())).toBe(true);
    const { value: outcome, printed } = await printedDuring(() =>
      runPrivateProviderAttempt('unit', () => wrapper.stream(responsesRequest, { onChunk() {} }, {}).then(() => 'sent', (e: unknown) => e)));
    expect(outcome).toBeInstanceOf(PrivateAttemptUnsupportedError);
    expect(ep.state.requests).toBe(0);
    expect(printed).not.toContain(TIER);
    const ordinary = await printedDuring(() => wrapper.stream(responsesRequest, { onChunk() {} }, {}));
    expect(ordinary.printed).toContain(TIER);
    expect(ep.state.requests).toBe(1);
  }, 10_000);

  test('registered while fast mode is on, then switched off: the resident view stays registered and the next private call is proved', async () => {
    const ep = endpoint(once(responsesEvents('after toggle')));
    let codexRef: CodexSubscriptionAdapter | undefined;
    const wrapper = codexWrapper(ep.origin, undefined, (codex) => { codex.setFastMode(true); codexRef = codex; });
    const membrane = new Membrane(wrapper, { registry: hostMembraneRegistry() });
    if (supportsPrivateAttemptView(wrapper, new NativeFormatter())) registerPrivateAttemptView(membrane);
    expect(isPrivateAttemptViewSupported(membrane)).toBe(true);
    codexRef!.setFastMode(false);
    expect(wrapper.supportsPrivateAttempts).toBe(true);
    const r = await privateResponses(wrapper);
    expect(r.completion).toEqual({ protocol: 'openai-responses', token: 'completed' });
  }, 10_000);

  test('fast mode off (default): offered and proved', async () => {
    const ep = endpoint(once(responsesEvents('x')));
    const wrapper = codexWrapper(ep.origin);
    expect(wrapper.supportsPrivateAttempts).toBe(true);
    const r = await privateResponses(wrapper);
    expect(r.completion).toEqual({ protocol: 'openai-responses', token: 'completed' });
  }, 10_000);
});

describe('private Responses read: validators agree with what membrane selects', () => {
  test('output and content indices: bounded array indices only', () => {
    for (const ok of [0, 1, MAX_OUTPUT_INDEX - 1]) expect(validOutputIndex(ok)).toBe(true);
    for (const no of [-1, 1.5, MAX_OUTPUT_INDEX, 2 ** 32 - 1, Number.MAX_SAFE_INTEGER, '0', null, undefined]) expect(validOutputIndex(no)).toBe(false);
  });

  test('a message is accounted for only when every part becomes a text block (output_text with string text)', () => {
    const message = (content: unknown) => ({ type: 'message', id: 'msg_1', role: 'assistant', content });
    expect(accountedItem(message([{ type: 'output_text', text: 'hello', annotations: [] }]))).toBe(true);
    expect(accountedItem(message([]))).toBe(true);
    expect(accountedItem(message([{ type: 'output_text' }]))).toBe(false);
    expect(accountedItem(message([{ type: 'output_text', text: 'a' }, { type: 'output_text', text: 1 }]))).toBe(false);
    expect(accountedItem({ type: 'function_call', id: 'fc_1', call_id: 'c', name: 'n', arguments: '{}' })).toBe(true);
  });
});
