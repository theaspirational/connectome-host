// The private Anthropic Messages reader: what a private provider attempt's
// stream() call through LoggingAnthropicAdapter needs beside membrane's own
// reading of it. Membrane's AnthropicAdapter builds the request, sends it and
// builds the answer as for an ordinary turn; the bounds and the SSE framing
// are private-read-bounds.ts. Added here, for this one call only, on the
// per-request SDK client membrane creates for it (its `credentialSession`,
// see `adopt`):
//
// - A silent SDK logger at level 'off' (@anthropic-ai/sdk 0.52 `logger` /
//   `logLevel`), whatever ANTHROPIC_LOG says: the SDK's request and response
//   log lines (the request body at `debug`) never run. The process
//   environment and the shared client are left alone, so ordinary calls log
//   as configured. Membrane has no option for it.
// - The events of the response are held to the grammar below before the SDK
//   decodes them, which gets them in canonical form. The first one outside it
//   fails the call with fixed text, so neither the SDK (its dump of an event
//   that does not parse) nor membrane (its block-order, server-tool-input,
//   unmapped-stop and unconvertible-block warnings) prints anything about it
//   or uses up a once-per-process warning; and an event they drop without a
//   word (an unknown name, an extra key) is not taken for an answer read
//   whole.
//
// Completion: `message_delta` is held back until a genuine `message_stop` and
// then the end of the body have come, with nothing in between or after.
// Membrane ends its own read at `message_delta` (ordinary latency); here a
// cut-off stream, a late `error` event or trailing events fail the call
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
// drops it too). An `error` event before message_delta is passed on as it is:
// the SDK throws at it without printing it, and membrane classifies it (its
// type, and whether it may be sent again) as it does a failed status. A client
// tool call is never a Review answer, and membrane
// prints its provider-chosen name and id (an end_turn tool_use anomaly, a tool
// input that does not parse), so it is refused at its block start.
//
// Provider metadata (the message id, served model, usage) is data: it is
// passed on as read, and no Host diagnostic quotes it. Membrane's one
// warning keyed on the served model (the unpriced-model cost warning) does
// not run for a private attempt (hostMembraneRegistry,
// private-provider-attempt.ts).
//
// Pinned seam: membrane AnthropicAdapter's (TypeScript-private)
// `credentialSession(signal, observeBody)` returning `{ client, ... }`, and
// @anthropic-ai/sdk 0.52's `client.fetch` / `withOptions({ fetch, logger,
// logLevel })`. LoggingAnthropicAdapter refuses a private attempt before
// sending when the seam is not there; `adopt` fails the call before sending
// when the session is not that shape.

import { currentPrivateRead, PrivateStreamRead, READ_VIOLATIONS, type SseEvent } from './private-read-bounds.js';

/** The completion a private Messages read proved. */
export interface PrivateMessagesCompletion {
  readonly protocol: 'anthropic-messages';
  /** The provider's own message_delta stop_reason. */
  readonly token: string;
  /** Block types, in order, as the provider streamed them. */
  readonly blocks: readonly string[];
}

/** The stop reasons membrane maps (Membrane.mapStopReason); any other one it warns about once per process. */
const MAPPED_STOP_REASONS: ReadonlySet<string> = new Set([
  'end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal',
]);

/** Fixed reason codes: never provider text. */
export const GATE_VIOLATIONS = Object.freeze([
  ...READ_VIOLATIONS,
  'seam-unavailable',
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
] as const);
export type GateViolation = typeof GATE_VIOLATIONS[number];

/** Where a field was not accounted for: fixed source codes, never event data. */
export type UnaccountedFieldSite = `${string}.${string}`;

const SILENT_SDK_LOGGER = Object.freeze({
  error(): void {},
  warn(): void {},
  info(): void {},
  debug(): void {},
});

/**
 * Install the gate's session hook on a membrane AnthropicAdapter instance.
 * Returns false when the pinned `credentialSession` seam is not there (the
 * caller then refuses private attempts before sending).
 */
export function installPrivateMessagesSessionHook(adapter: object): boolean {
  const target = adapter as { credentialSession?: unknown };
  const original = target.credentialSession;
  if (typeof original !== 'function') return false;
  target.credentialSession = function (this: unknown, ...args: unknown[]): unknown {
    const gate = currentPrivateRead();
    const session = (original as (...a: unknown[]) => unknown).apply(this, args);
    return gate instanceof PrivateMessagesGate ? gate.adopt(session) : session;
  };
  return true;
}

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

const encoder = new TextEncoder();

export class PrivateMessagesGate extends PrivateStreamRead<GateViolation> {
  completion: PrivateMessagesCompletion | undefined;
  /** The field that failed the call, when one did (`unaccounted-field`). */
  unaccountedFieldSite: UnaccountedFieldSite | undefined;
  protected readonly protocol = 'Messages';
  protected override readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private state: 'init' | 'message' | 'delta' | 'stopped' | 'error' = 'init';
  private openBlock: { index: number; type: string } | undefined;
  private readonly blocks: string[] = [];
  private stopReason: string | undefined;
  /** Events the SDK may read now, and those it may read once the body has ended. */
  private ready = '';
  private held = '';

  /** Membrane's per-request session for this call, with the private client in place of its own. */
  adopt(session: unknown): unknown {
    const sdk = (session as { client?: { fetch?: unknown; withOptions?: unknown } } | null)?.client;
    if (typeof sdk?.fetch !== 'function' || typeof sdk.withOptions !== 'function') this.fail('seam-unavailable');
    const inner = sdk.fetch as typeof fetch;
    const client = sdk.withOptions({
      fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        this.fetch((signal) => inner.call(undefined, input, { ...init, signal }), init?.signal),
      logger: SILENT_SDK_LOGGER,
      logLevel: 'off',
    }) as { logger?: unknown; logLevel?: unknown; messages?: { stream?: unknown } } | undefined;
    if (client?.logger !== SILENT_SDK_LOGGER || client.logLevel !== 'off' || typeof client.messages?.stream !== 'function') {
      this.fail('seam-unavailable');
    }
    return { ...(session as object), client };
  }

  private failField(site: UnaccountedFieldSite): never {
    this.unaccountedFieldSite = site;
    this.fail('unaccounted-field');
  }

  protected onEvent({ name, data, otherField }: SseEvent): void {
    if (otherField) this.fail('unsupported-sse-field');
    const text = this.accept(name, data);
    if (text === undefined) return;
    if (this.state === 'delta' || this.state === 'stopped') this.held += text;
    else this.ready += text;
    if (this.state === 'stopped') this.terminalSeen();
  }

  protected onEnd(rest: SseEvent | undefined): void {
    // An event the body ended in the middle of was not sent whole.
    if (this.state === 'error') return;
    if (rest || this.state !== 'stopped') this.fail('missing-message-stop');
    this.completion = { protocol: 'anthropic-messages', token: this.stopReason!, blocks: this.blocks };
    this.ready += this.held;
  }

  protected override forward(): Uint8Array | undefined {
    if (!this.ready) return undefined;
    const text = this.ready;
    this.ready = '';
    return encoder.encode(text);
  }

  /** One SSE event: its canonical form to pass on, undefined to drop (ping), or a failure. */
  private accept(name: string | null, dataLines: readonly string[]): string | undefined {
    if (this.state === 'error') return undefined;
    if (this.state === 'stopped') this.fail('event-after-stop');
    if (name === null) this.fail('unnamed-event');
    if (name === 'error') {
      if (this.state === 'delta') this.fail('provider-error-event');
      this.state = 'error';
      return `event: error\n${dataLines.map((line) => `data: ${line}\n`).join('')}\n`;
    }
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
