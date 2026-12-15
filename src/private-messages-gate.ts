// The private Anthropic Messages reader: completion evidence and the
// diagnostic policy for a private provider attempt's stream() call through
// LoggingAnthropicAdapter (private-provider-attempt.ts), at the boundary
// where the provider's events enter the SDK and membrane.
//
// The call uses ordinary stream assembly and transport; the logging adapter
// keeps an effective adaptive thinking display omitted for private Review
// (no implicit updates beta). Membrane 0.8 AnthropicAdapter builds it;
// nothing here builds or sends a request of its own. Two things
// differ, for this one call only, on the per-request SDK client membrane
// creates for it (its `credentialSession`, see `adopt` below):
//
// - Its SDK logger is a silent one at level 'off' (@anthropic-ai/sdk 0.52
//   `logger` / `logLevel`), whatever ANTHROPIC_LOG says: the SDK's request
//   and response log lines (the request body at `debug`) never run. The
//   process environment, the shared client and the SDK's cached console
//   logger are left alone, so ordinary calls log as configured.
// - Its response body passes through `PrivateMessagesGate` before the SDK
//   decodes it. The gate reads the SSE events itself and hands the SDK, in
//   canonical form, only events of the Messages stream grammar below, in
//   order. The first event outside it fails the call with fixed text before
//   the SDK or membrane sees that event, so neither prints a diagnostic about
//   it (the SDK's unparseable-event dump, membrane's block-order,
//   server-tool-input, unmapped-stop and unconvertible-block warnings) and
//   neither consumes their once-per-process warning state.
//
// Completion: `message_delta` is held back until a genuine `message_stop`
// and then the end of the body have arrived, with nothing in between or
// after. Membrane ends its own read at `message_delta` (ordinary latency);
// for this call it only receives that event once completion is proven, so
// a cut-off stream, a late `error` event or trailing events fail the call
// instead of being read as finished. The proof (`completion`) carries the
// provider's own stop_reason, which the private consumer binds to this
// protocol (Anthropic `end_turn`).
//
// Grammar (anything else fails the call):
//   message_start (message.role assistant, content [])
//   per block i = 0, 1, ...: content_block_start (index i, a text, thinking
//     or redacted_thinking block, with empty initial content), its deltas
//     (text_delta / thinking_delta, signature_delta), content_block_stop
//     (index i)
//   message_delta (no block open; stop_reason one membrane maps)
//   message_stop
//   end of body
// `ping` may come anywhere before message_stop and is not passed on (the SDK
// drops it too). An SSE field other than event and data, an event without a
// name, an `error` event, an unknown event or block type, an extra key on a
// block event, a server tool block, a client tool_use block or a citations
// delta all fail the call: what membrane would drop, carry opaquely or warn
// about cannot be accounted for in a private answer. A client tool call is
// never a Review answer, and membrane prints its provider-chosen name and id
// (an end_turn tool_use anomaly, a tool input that does not parse), so it is
// refused at its block start, before the SDK or membrane sees it.
//
// Bounds (private-read-bounds.ts): body bytes, line and event size, block
// count, an overall deadline from the fetch to the body's end and a drain
// deadline after message_stop. The fetch runs under the gate's own signal
// (the SDK's, plus the deadline), so waiting for headers is bounded and the
// request itself aborted; a failed status's body is read by the gate,
// within the same size and time bounds, before the SDK reads it as error
// text. Passing a bound aborts the request, cancels the body (its reader
// cancelled and released) and fails the call with fixed text; nothing is
// accepted on a bound's account.
//
// Provider metadata (the message id, served model, usage) is data: it is
// passed on as read, and no Host diagnostic quotes it. Membrane's one
// warning keyed on the served model (the unpriced-model cost warning) does
// not run for a private attempt: the Host's Membrane registry prices every
// model inside the attempt (hostMembraneRegistry, private-provider-attempt.ts).
//
// Pinned seam: membrane 0.8 AnthropicAdapter's (TypeScript-private)
// `credentialSession(signal, observeBody)` returning `{ client, signal,
// failure }`, and @anthropic-ai/sdk 0.52's `client.fetch` /
// `withOptions({ fetch, logger, logLevel })`. LoggingAnthropicAdapter
// refuses a private attempt before sending when the seam is not there;
// `adopt` fails the call before sending when the session is not that shape.
// Pilot also requires the 0.10.4 companion's third argument, a direct
// transport wrapper installed inside the activity observer, so it can
// check the original Response before the observer rebuilds it.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { PilotFetch } from './pilot-messages-wire.js';
import { MembraneError } from '@animalabs/membrane';
import {
  markPrivateSafe,
  witnessSerializedMessagesBody,
  type SignedThinkingWireWitness,
  type SignedThinkingWitnessLimits,
} from './private-provider-attempt.js';
import {
  BoundedLines,
  privateReadLimits,
  releaseReader,
  settleBefore,
  type PrivateReadLimits,
} from './private-read-bounds.js';

/** The completion a private Messages read proved. */
export interface PrivateMessagesCompletion {
  readonly protocol: 'anthropic-messages';
  /** The provider's own message_delta stop_reason. */
  readonly token: string;
  /** Block types, in order, as the provider streamed them. */
  readonly blocks: readonly string[];
}

/** The stop reasons membrane 0.8 maps (Membrane.mapStopReason); any other one it warns about once per process. */
const MAPPED_STOP_REASONS: ReadonlySet<string> = new Set([
  'end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal',
]);

/** Fixed reason codes: never provider text. */
export const GATE_VIOLATIONS = Object.freeze([
  'seam-unavailable',
  'second-session',
  'not-utf8',
  'unsupported-sse-field',
  'unnamed-event',
  'unparseable-event',
  'event-type-mismatch',
  'provider-error-event',
  'unknown-event',
  'out-of-order',
  'unsupported-block',
  'client-tool-call',
  'unsupported-delta',
  'unaccounted-field',
  'unmapped-stop-reason',
  'event-after-stop',
  'missing-message-stop',
  'size-limit',
  'read-deadline',
  'drain-deadline',
] as const);
export type GateViolation = typeof GATE_VIOLATIONS[number];

/** Source-site codes only: never derive a label from event data. */
export type UnaccountedFieldSite =
  | 'message-start.message-shape'
  | 'message-start.message-role'
  | 'message-start.message-type'
  | 'message-start.message-content'
  | 'content-block-start.event-keys'
  | 'content-block-delta.event-keys'
  | 'content-block-stop.event-keys'
  | 'message-delta.event-keys'
  | 'message-delta.delta-shape'
  | 'message-delta.delta-keys'
  | 'message-delta.container-value'
  | 'message-stop.event-keys'
  | 'text.block-keys'
  | 'text.initial-text'
  | 'text.initial-citations'
  | 'thinking.block-keys'
  | 'thinking.initial-thinking'
  | 'thinking.signature-type'
  | 'redacted-thinking.block-keys'
  | 'redacted-thinking.data-type';

const SILENT_SDK_LOGGER = Object.freeze({
  error(): void {},
  warn(): void {},
  info(): void {},
  debug(): void {},
});

const gateScope = new AsyncLocalStorage<PrivateMessagesGate>();

/** Run `fn` (the adapter's stream call) with `gate` reading its private Messages response. */
export function withPrivateMessagesGate<T>(gate: PrivateMessagesGate, fn: () => Promise<T>): Promise<T> {
  return gateScope.run(gate, fn);
}

/**
 * Install the gate's session hook on a membrane AnthropicAdapter instance.
 * Returns false when the pinned `credentialSession` seam is not there (the
 * caller then refuses private attempts before sending).
 */
export function installPrivateMessagesSessionHook(adapter: object, refuseUnguarded?: () => never): boolean {
  const target = adapter as { credentialSession?: unknown };
  const original = target.credentialSession;
  if (typeof original !== 'function') return false;
  target.credentialSession = function (this: unknown, ...args: unknown[]): unknown {
    const gate = gateScope.getStore();
    const pilotFetch = gate?.pilotFetch;
    if (!gate || !pilotFetch) {
      refuseUnguarded?.();
      const session = (original as (...a: unknown[]) => unknown).apply(this, args);
      return gate ? gate.adopt(session) : session;
    }
    let directTransportWrapped = false;
    const wrapDirectTransport = (inner: typeof fetch): PilotFetch => {
      const wrapped = pilotFetch(inner);
      directTransportWrapped = true;
      return wrapped;
    };
    const session = (original as (...a: unknown[]) => unknown).call(this, args[0], args[1], wrapDirectTransport);
    // The stock 0.10.4 seam ignores the third argument. Do not fall back to
    // inspecting its activity-wrapped response: URL/redirected are lost there.
    return gate.adopt(session, directTransportWrapped);
  };
  return true;
}

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

class GateFailure extends Error {
  constructor(readonly violation: GateViolation) {
    super(`the private Messages stream was not read whole (${violation}); nothing in it is used`);
    this.name = 'PrivateMessagesGateError';
  }
}

export class PrivateMessagesGate {
  violation: GateViolation | undefined;
  completion: PrivateMessagesCompletion | undefined;
  private fieldSite: UnaccountedFieldSite | undefined;
  private adopted = false;
  private state: 'init' | 'message' | 'delta' | 'stopped' = 'init';
  private openBlock: { index: number; type: string } | undefined;
  private readonly blocks: string[] = [];
  private stopReason: string | undefined;
  private readonly limits: PrivateReadLimits;
  /** Epoch ms by which the body must have ended (set when the call's fetch starts). */
  private deadline = Number.POSITIVE_INFINITY;
  /** Aborts this call's fetch (headers and body) when the deadline passes. */
  private readonly abort = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Diagnostic opt-in: absent, no body is read for the signed-thinking witness. */
  private readonly witnessLimits: SignedThinkingWitnessLimits | undefined;
  /** Fetches this call made (counted only under the opt-in). */
  private wireFetches = 0;
  /** The first fetch's witness; dropped (undefined) once a second fetch makes it ambiguous. */
  private wireWitness: SignedThinkingWireWitness | undefined;

  constructor(
    limits?: Partial<PrivateReadLimits>,
    witnessLimits?: SignedThinkingWitnessLimits,
    readonly pilotFetch?: (inner: typeof fetch) => PilotFetch,
  ) {
    this.limits = privateReadLimits(limits);
    this.witnessLimits = witnessLimits;
  }

  get unaccountedFieldSite(): UnaccountedFieldSite | undefined {
    return this.fieldSite;
  }

  /** The private-safe error for the call when the gate failed it, else undefined. */
  failure(): MembraneError | undefined {
    if (!this.violation) return undefined;
    return markPrivateSafe(new MembraneError({
      type: 'unknown',
      retryable: false,
      rawError: undefined,
      message: `private Messages stream not read whole (${this.violation}); provider text withheld`,
    }));
  }

  /**
   * The signed-thinking witness of the serialized body this call handed to
   * transport, under the diagnostic opt-in, when it made exactly one fetch
   * and that body was read within the limits; undefined otherwise (not
   * opted in, a retried, unread or over-limit send witnesses nothing).
   */
  signedThinkingWire(): SignedThinkingWireWitness | undefined {
    return this.wireFetches === 1 ? this.wireWitness : undefined;
  }

  /** Membrane's per-request session for this call, with the private client in place of its own. */
  adopt(session: unknown, directTransportWrapped = false): unknown {
    if (this.adopted) this.fail('second-session');
    this.adopted = true;
    const client = session !== null && typeof session === 'object' ? (session as { client?: unknown }).client : undefined;
    const sdk = client as { fetch?: unknown; withOptions?: unknown } | undefined;
    if (!sdk || typeof sdk.fetch !== 'function' || typeof sdk.withOptions !== 'function' ||
        (this.pilotFetch && !directTransportWrapped)) this.fail('seam-unavailable');
    const inner = sdk!.fetch as typeof fetch;
    const sdkFetch = (input: unknown, init: unknown) => this.fetchThrough(inner, input, init);
    const privateClient = (sdk!.withOptions as (o: Record<string, unknown>) => unknown).call(sdk, {
      fetch: sdkFetch,
      ...(this.pilotFetch ? { maxRetries: 0 } : {}),
      logger: SILENT_SDK_LOGGER,
      logLevel: 'off',
    }) as { fetch?: unknown; maxRetries?: unknown; logger?: unknown; logLevel?: unknown; messages?: { stream?: unknown } } | undefined;
    if (
      !privateClient || privateClient.logger !== SILENT_SDK_LOGGER || privateClient.logLevel !== 'off' ||
      typeof privateClient.messages?.stream !== 'function' ||
      (this.pilotFetch && (privateClient.fetch !== sdkFetch || privateClient.maxRetries !== 0))
    ) this.fail('seam-unavailable');
    return { ...(session as object), client: privateClient };
  }

  /** The overall deadline passed: abort the fetch (headers or body) and record it. */
  private deadlinePassed(): void {
    this.violation ??= 'read-deadline';
    this.abort.abort(new GateFailure(this.violation));
    this.stop();
  }

  /** The call's reading is over (its deadline timer no longer needed). */
  private stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** A failed status's body, whole, within the body-size bound and the deadline. */
  private async readErrorBody(source: ReadableStream<Uint8Array>): Promise<ArrayBuffer> {
    const reader = source.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const read = await settleBefore(reader.read(), this.deadline);
        if (read === 'timeout') {
          this.deadlinePassed();
          this.fail('read-deadline');
        }
        const { done, value } = read as ReadableStreamReadResult<Uint8Array>;
        if (done) break;
        bytes += value.byteLength;
        if (bytes > this.limits.maxBodyBytes) this.fail('size-limit');
        chunks.push(value);
      }
    } catch (error) {
      releaseReader(reader);
      if (this.violation) this.fail(this.violation);
      throw error;
    }
    try { reader.releaseLock(); } catch { /* released */ }
    const out = new Uint8Array(new ArrayBuffer(bytes));
    let at = 0;
    for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
    return out.buffer as ArrayBuffer;
  }

  private fail(violation: GateViolation): never {
    this.violation ??= violation;
    throw new GateFailure(this.violation);
  }

  private failField(site: UnaccountedFieldSite): never {
    if (!this.violation) this.fieldSite = site;
    this.fail('unaccounted-field');
  }

  private async fetchThrough(inner: typeof fetch, input: unknown, init: unknown): Promise<Response> {
    // Nothing is sent again once the gate failed the call.
    if (this.violation) this.fail(this.violation);
    // The fetch runs under the gate's own signal: the SDK's (the caller's
    // abort and the SDK's timeout, reasons kept) and the overall deadline,
    // which aborts the request itself, headers and body alike.
    if (!Number.isFinite(this.deadline)) this.deadline = Date.now() + this.limits.overallMs;
    const requestInit = (init ?? {}) as RequestInit;
    // Opt-in only: the exact body handed to transport (the SDK's serialized
    // string), read for the content-free signed-thinking witness; it is sent
    // unchanged whatever the witness makes of it. A second fetch makes the
    // witness ambiguous: the first one's evidence is dropped and the retry's
    // body is not read at all.
    if (this.witnessLimits) {
      this.wireFetches++;
      this.wireWitness = this.wireFetches === 1 ? witnessSerializedMessagesBody(requestInit.body, this.witnessLimits) : undefined;
    }
    const callerSignal = requestInit.signal ?? undefined;
    const remaining = Math.max(0, this.deadline - Date.now());
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.deadlinePassed(), remaining);
    (this.timer as { unref?: () => void }).unref?.();
    const signal = callerSignal ? AbortSignal.any([callerSignal, this.abort.signal]) : this.abort.signal;
    let settled: Response | 'timeout';
    try {
      settled = await settleBefore(
        inner.call(undefined, input as Parameters<typeof fetch>[0], { ...requestInit, signal }),
        this.deadline,
      );
    } catch (error) {
      this.stop();
      if (this.violation) this.fail(this.violation);
      throw error;
    }
    if (settled === 'timeout') {
      this.deadlinePassed();
      this.fail('read-deadline');
    }
    const response = settled as Response;
    // A failed status's body (the SDK reads it as error text) is read here
    // first, within the same size and time bounds, and handed to the SDK
    // whole: its error path and classification are unchanged, and its
    // observers see only the private-safe form.
    if (!response.ok) {
      if (!response.body) {
        this.stop();
        return response;
      }
      try {
        const text = await this.readErrorBody(response.body);
        return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
      } finally {
        this.stop();
      }
    }
    const body = response.body;
    if (!body) {
      // A successful status without a body (e.g. 204): nothing to gate, and
      // the deadline timer is no longer needed.
      this.stop();
      this.fail('missing-message-stop');
    }
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    return new Response(this.gateBody(body!), { status: response.status, statusText: response.statusText, headers });
  }

  private gateBody(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    const reader = source.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const encoder = new TextEncoder();
    const limits = this.limits;
    const splitter = new BoundedLines('sse', limits.maxLineChars);
    let bodyBytes = 0;
    let stoppedAt: number | undefined;
    let field: { event: string | null; data: string[]; chars: number; any: boolean } = { event: null, data: [], chars: 0, any: false };
    const held: string[] = [];
    const ready: string[] = [];
    const take = (line: string): void => {
      if (line === '') {
        if (!field.any) return;
        const out = this.accept(field.event, field.data);
        field = { event: null, data: [], chars: 0, any: false };
        if (this.state === 'stopped') stoppedAt ??= Date.now();
        if (out === undefined) return;
        if (this.state === 'delta' || this.state === 'stopped') held.push(out);
        else ready.push(out);
        return;
      }
      if (line.startsWith(':')) return;
      const colon = line.indexOf(':');
      const name = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      field.any = true;
      if (name === 'event') field.event = value;
      else if (name === 'data') {
        field.chars += value.length + 1;
        if (field.chars > limits.maxEventChars) this.fail('size-limit');
        field.data.push(value);
      } else this.fail('unsupported-sse-field');
    };
    const lines = (chunk: string): void => {
      if (!splitter.feed(chunk, take)) this.fail('size-limit');
    };
    const abandon = (): void => releaseReader(reader);
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          for (;;) {
            if (ready.length) {
              controller.enqueue(encoder.encode(ready.splice(0).join('')));
              return;
            }
            // After message_stop only the end of the body may follow, soon.
            const until = stoppedAt === undefined ? this.deadline : Math.min(this.deadline, stoppedAt + limits.afterStopMs);
            const read = await settleBefore(reader.read(), until);
            if (read === 'timeout') {
              // The overall deadline (whichever bound came first) aborts
              // the fetch itself, as its timer would; drain expiry only
              // cancels the body.
              if (stoppedAt === undefined || until >= this.deadline || Date.now() >= this.deadline) {
                this.deadlinePassed();
                this.fail('read-deadline');
              }
              this.fail('drain-deadline');
            }
            const { done, value } = read as ReadableStreamReadResult<Uint8Array>;
            if (done) {
              let tail = '';
              try { tail = decoder.decode(); } catch { this.fail('not-utf8'); }
              lines(tail);
              // An event the body ended in the middle of was not sent whole.
              if (splitter.rest !== '' || field.any || this.state !== 'stopped') this.fail('missing-message-stop');
              this.completion = { protocol: 'anthropic-messages', token: this.stopReason!, blocks: [...this.blocks] };
              const rest = [...ready.splice(0), ...held.splice(0)].join('');
              if (rest) controller.enqueue(encoder.encode(rest));
              this.stop();
              try { reader.releaseLock(); } catch { /* released */ }
              controller.close();
              return;
            }
            bodyBytes += value.byteLength;
            if (bodyBytes > limits.maxBodyBytes) this.fail('size-limit');
            let chunk = '';
            try { chunk = decoder.decode(value, { stream: true }); } catch { this.fail('not-utf8'); }
            lines(chunk);
          }
        } catch (error) {
          // A grammar or bound failure (fail() recorded it) or the
          // transport's own error or abort, passed on as it is.
          this.stop();
          abandon();
          controller.error(this.violation ? new GateFailure(this.violation) : error);
        }
      },
      cancel: () => {
        this.stop();
        abandon();
      },
    });
  }

  /** One SSE event: its canonical form to pass on, undefined to drop (ping), or a failure. */
  private accept(name: string | null, dataLines: readonly string[]): string | undefined {
    if (this.state === 'stopped') this.fail('event-after-stop');
    if (name === null) this.fail('unnamed-event');
    if (name === 'error') this.fail('provider-error-event');
    let event: unknown;
    try {
      event = JSON.parse(dataLines.join('\n'));
    } catch {
      this.fail('unparseable-event');
    }
    if (!plain(event)) this.fail('unparseable-event');
    const ev = event as Record<string, unknown>;
    if (ev.type !== name) this.fail('event-type-mismatch');
    switch (name) {
      case 'ping':
        return undefined;
      case 'message_start': {
        if (this.state !== 'init' || !onlyKeys(ev, ['type', 'message'])) this.fail('out-of-order');
        const message = ev.message;
        if (!plain(message)) this.failField('message-start.message-shape');
        if (message.role !== 'assistant') this.failField('message-start.message-role');
        if (message.type !== undefined && message.type !== 'message') this.failField('message-start.message-type');
        const content = message.content;
        if (content !== undefined && !(Array.isArray(content) && content.length === 0)) {
          this.failField('message-start.message-content');
        }
        this.state = 'message';
        break;
      }
      case 'content_block_start': {
        if (this.state !== 'message' || this.openBlock || ev.index !== this.blocks.length) this.fail('out-of-order');
        if (!onlyKeys(ev, ['type', 'index', 'content_block'])) this.failField('content-block-start.event-keys');
        if (this.blocks.length >= this.limits.maxBlocks) this.fail('size-limit');
        const type = this.startBlock(ev.content_block);
        this.openBlock = { index: this.blocks.length, type };
        this.blocks.push(type);
        break;
      }
      case 'content_block_delta': {
        if (this.state !== 'message' || !this.openBlock || ev.index !== this.openBlock.index) this.fail('out-of-order');
        if (!onlyKeys(ev, ['type', 'index', 'delta'])) this.failField('content-block-delta.event-keys');
        this.checkDelta(this.openBlock!.type, ev.delta);
        break;
      }
      case 'content_block_stop':
        if (this.state !== 'message' || !this.openBlock || ev.index !== this.openBlock.index) this.fail('out-of-order');
        if (!onlyKeys(ev, ['type', 'index'])) this.failField('content-block-stop.event-keys');
        this.openBlock = undefined;
        break;
      case 'message_delta': {
        if (this.state !== 'message' || this.openBlock) this.fail('out-of-order');
        if (!onlyKeys(ev, ['type', 'delta', 'usage', 'input_transformations'])) this.failField('message-delta.event-keys');
        const delta = ev.delta;
        if (!plain(delta)) this.failField('message-delta.delta-shape');
        if (!onlyKeys(delta, ['stop_reason', 'stop_sequence', 'stop_details', 'container'])) {
          this.failField('message-delta.delta-keys');
        }
        // Anthropic uses null for no container. A non-null container reports
        // container-tool use, outside this reader's supported block grammar.
        if (Object.hasOwn(delta, 'container') && delta.container !== null) {
          this.failField('message-delta.container-value');
        }
        const reason = delta.stop_reason;
        if (typeof reason !== 'string' || !MAPPED_STOP_REASONS.has(reason)) this.fail('unmapped-stop-reason');
        this.stopReason = reason as string;
        this.state = 'delta';
        break;
      }
      case 'message_stop':
        if (this.state !== 'delta') this.fail('out-of-order');
        if (!onlyKeys(ev, ['type'])) this.failField('message-stop.event-keys');
        this.state = 'stopped';
        break;
      default:
        this.fail('unknown-event');
    }
    return `event: ${name}\ndata: ${JSON.stringify(ev)}\n\n`;
  }

  private startBlock(block: unknown): string {
    if (!plain(block)) this.fail('unsupported-block');
    const b = block as Record<string, unknown>;
    switch (b.type) {
      case 'text':
        if (!onlyKeys(b, ['type', 'text', 'citations'])) this.failField('text.block-keys');
        if (b.text !== '') this.failField('text.initial-text');
        if (b.citations !== undefined && b.citations !== null && !(Array.isArray(b.citations) && b.citations.length === 0)) {
          this.failField('text.initial-citations');
        }
        return 'text';
      case 'thinking':
        if (!onlyKeys(b, ['type', 'thinking', 'signature'])) this.failField('thinking.block-keys');
        if (b.thinking !== '') this.failField('thinking.initial-thinking');
        if (b.signature !== undefined && typeof b.signature !== 'string') this.failField('thinking.signature-type');
        return 'thinking';
      case 'redacted_thinking':
        if (!onlyKeys(b, ['type', 'data'])) this.failField('redacted-thinking.block-keys');
        if (typeof b.data !== 'string') this.failField('redacted-thinking.data-type');
        return 'redacted_thinking';
      case 'tool_use':
        // Never an answer; its name and id are not handed on (see the grammar above).
        return this.fail('client-tool-call');
      default:
        // Server tool calls and results, and any type membrane does not normalize.
        return this.fail('unsupported-block');
    }
  }

  private checkDelta(blockType: string, delta: unknown): void {
    if (!plain(delta)) this.fail('unsupported-delta');
    const d = delta as Record<string, unknown>;
    const ok = (type: string, key: string): boolean => d.type === type && typeof d[key] === 'string' && onlyKeys(d, ['type', key]);
    const accepted =
      blockType === 'text' ? ok('text_delta', 'text')
        : blockType === 'thinking' ? ok('thinking_delta', 'thinking') || ok('signature_delta', 'signature')
          : false;
    if (!accepted) this.fail('unsupported-delta');
  }
}
