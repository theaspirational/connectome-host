// The private OpenAI Responses reader: completion evidence for a private
// provider attempt's call through LoggingProviderAdapter over membrane's
// OpenAIResponsesAPIAdapter (Codex and the Responses API), read at the
// boundary where the provider's events enter membrane.
//
// Membrane 0.8 keeps the response of either terminal event,
// `response.completed` or `response.incomplete`, as the same
// `terminalResponse` (its `raw`): the event's own name is not in what it
// returns, so a completed-looking object under `response.incomplete` would
// read as finished. This reader observes, for that one call, the events
// membrane reads and records the terminal event kind beside its status:
// the proof (`observed`) holds only when exactly one terminal event came, it
// is `response.completed`, its response's status is `completed` with no
// incomplete details or error, no event followed it, and the body ended.
// The bytes reach membrane unchanged; the reader proves, it never repairs.
//
// It frames exactly as membrane's reader does (SSELineParser multiline:
// lines split on LF with one trailing CR stripped, `data:` lines joined by
// LF, an event per blank line, the rest flushed at the end, '' and [DONE]
// skipped). Where it cannot read an event membrane would (not JSON, not an
// object), it proves nothing. Membrane reads only `data:`; an `event:` name,
// when the peer supplies one, must be the decoded event's own `type` (and
// carry data), else nothing is proved. Data-only framing is read as before.
// Every decoded event must also be one of an explicit set of Responses
// events (EVENT_ROLE), each with the fields membrane reads present, and
// what it says must be accounted for in the answer membrane builds (see
// "Accounting" below); any other event, however consistently named (an
// Anthropic message_stop, a vendor `response.*` extension, a refusal or
// annotation event), proves nothing.
//
// Accounting (pinned membrane 0.8 stream(): the answer is the terminal
// response's `output` when non-empty, else the items gathered from
// `response.output_item.added`/`.done` and `response.output_text.delta`,
// holes dropped; parseResponse never reads `input_transformations`):
// - every output event names an `output_index` (and a content part or a
//   text delta its `content_index`) that is an array index below
//   MAX_OUTPUT_INDEX, and the index is an element of that answer whose item
//   is of the event's kind (text and content parts: a message; argument
//   events: a function_call; reasoning summary events: a reasoning item),
//   with the same id where both give one;
// - a gathered answer has no holes (membrane would renumber it);
// - the answer holds only message, function_call and reasoning items, and
//   every final message part is one outputToContent makes a text block of:
//   `output_text` with string `text` (a message the reader gathers from a
//   text delta stands in for the part membrane builds, whose text is
//   always a string; a part from the wire is judged by its own fields);
// - no refusal at the inspected locations: a refusal part, an item or part
//   carrying a `refusal`, in an item or part event or in the terminal
//   output;
// - no transformation metadata (any key naming a transformation) on an
//   event or its response object: this route cannot place a reported input
//   change, so a report of one, even an empty list, proves nothing.
// Lifecycle events (`response.created`, `response.in_progress`) carry no
// output. Not supported (no proof, the call is ordinary-parsed as before):
// refusal, annotation, audio, image, web/file search, code interpreter, MCP,
// custom tool and `reasoning_text` events and anything else not listed.
//
// Bounds (private-read-bounds.ts): body bytes, line and event size, an
// overall deadline from the fetch to the body's end and a drain deadline
// after the terminal event. The fetch runs under the reader's own signal
// (the caller's, plus the deadline), so waiting for headers is bounded and
// cancelled too; a failed status's body is read here, within the same size
// and time bounds, before membrane reads it as error text. Passing the
// overall deadline aborts the fetch signal (whichever of its timer or a
// body read notices it first); every other bound cancels the body. Either
// fails the call with fixed text (`failure()`, non-retryable), so membrane
// neither reads further nor sends again.
//
// Pinned seam: membrane 0.8 OpenAIResponsesAPIAdapter's (TypeScript-private)
// instance method `fetchResponse(request, signal)` returning the fetch
// Response (stream and complete both call it once per call). The hook is
// installed on the adapter instance and acts only inside
// `withPrivateResponsesReader`; an ordinary call gets the original Response.
// Without the seam the adapter proves nothing and a private attempt over it
// is refused before sending (supportsPrivateCompletion).

import { AsyncLocalStorage } from 'node:async_hooks';
import { MembraneError } from '@animalabs/membrane';
import { markPrivateSafe } from './private-provider-attempt.js';
import {
  BoundedLines,
  privateReadLimits,
  releaseReader,
  settleBefore,
  type PrivateReadLimits,
} from './private-read-bounds.js';

/** The SSE stream's end sentinel, written with an escape so the host's log-tag check (bug-report.ts HOST_LOG_TAGS) doesn't read it as a tag. */
const SSE_DONE = '\u005bDONE]';

/** Fixed reason codes: never provider text. */
export type ResponsesReaderViolation =
  | 'second-response'
  | 'size-limit'
  | 'read-deadline'
  | 'drain-deadline';

const TERMINAL_EVENTS: ReadonlySet<string> = new Set(['response.completed', 'response.incomplete', 'response.failed', 'error']);

/**
 * The Responses events a private read accounts for, by role: what each
 * must say, and which answer item it must be accounted for by. Any other
 * decoded `type` (or none) is evidence this reader does not support:
 * membrane skips it, so nothing is proved. Agreement between an `event:`
 * name and the type is not membership; neither is a `response.` prefix.
 */
type EventRole = 'lifecycle' | 'notice' | 'item' | 'part' | 'text' | 'arguments' | 'summary' | 'terminal';
const EVENT_ROLE: ReadonlyMap<string, EventRole> = new Map<string, EventRole>([
  ['response.created', 'lifecycle'],
  ['response.in_progress', 'lifecycle'],
  ['response.metadata', 'notice'],
  ['response.output_item.added', 'item'],
  ['response.output_item.done', 'item'],
  ['response.content_part.added', 'part'],
  ['response.content_part.done', 'part'],
  ['response.output_text.delta', 'text'],
  ['response.output_text.done', 'text'],
  ['response.function_call_arguments.delta', 'arguments'],
  ['response.function_call_arguments.done', 'arguments'],
  ['response.reasoning_summary_part.added', 'summary'],
  ['response.reasoning_summary_part.done', 'summary'],
  ['response.reasoning_summary_text.delta', 'summary'],
  ['response.reasoning_summary_text.done', 'summary'],
  ['response.completed', 'terminal'],
  ['response.incomplete', 'terminal'],
  ['response.failed', 'terminal'],
  ['error', 'terminal'],
]);

/** The answer item kind an output event must be accounted for by (undefined: the event's own item's type). */
const ROLE_ITEM: Partial<Record<EventRole, string>> = { part: 'message', text: 'message', arguments: 'function_call', summary: 'reasoning' };

/** Answer item types a private read accounts for. */
const ANSWER_ITEMS: ReadonlySet<string> = new Set(['message', 'function_call', 'reasoning']);

/** A key naming an input transformation (any spelling): this route cannot place one. */
const TRANSFORMATION_KEY = /transform/i;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The provider's own report of what it altered in the input, as the Codex
 * route sends it on every lifecycle and terminal response (observed on
 * gpt-6.2-sol: `input_transformations: []`).
 */
const TRANSFORMATION_REPORT_KEY = 'input_transformations';

/** Exactly the keys a `response.metadata` notice carries, and exactly the keys of its `metadata` (as observed). */
const NOTICE_EVENT_KEYS: ReadonlySet<string> = new Set(['type', 'sequence_number', 'response_id', 'metadata']);
const NOTICE_METADATA_KEYS: ReadonlySet<string> = new Set(['openai_chatgpt_moderation_metadata']);

/** Whether `v` has every key of `keys` and no other. */
function exactKeys(v: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  const own = Object.keys(v);
  return own.length === keys.size && own.every((k) => keys.has(k));
}

/**
 * Whether `v` reports an input transformation this route cannot place. The
 * provider's report under its exact key, when it is an empty list, states that
 * nothing was altered: the same reading the Messages route gives an empty
 * report (reportedInputTransformations). Only that observed form is taken:
 * a non-empty report, a report of any other shape (null included), or any
 * other key naming a transformation is one this reader cannot place: no proof.
 */
function hasTransformationKey(v: unknown): boolean {
  if (!isObject(v)) return false;
  return Object.entries(v).some(([k, value]) => {
    if (!TRANSFORMATION_KEY.test(k)) return false;
    if (k !== TRANSFORMATION_REPORT_KEY) return true;
    return !(Array.isArray(value) && value.length === 0);
  });
}

/** A refusal indication on a content part or output item (its parts included). */
function hasRefusal(v: unknown): boolean {
  if (!isObject(v)) return false;
  if (v.type === 'refusal' || v.refusal != null) return true;
  return Array.isArray(v.content) && v.content.some(hasRefusal);
}

/**
 * Output and content indices a private read accepts: integers in
 * [0, MAX_OUTPUT_INDEX), so each is an array index (membrane's assignment
 * at it makes an element, not a property `filter`/`forEach` skip) and the
 * reader's hole scan over a gathered answer is bounded.
 */
export const MAX_OUTPUT_INDEX = 1024;
export function validOutputIndex(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 0 && (v as number) < MAX_OUTPUT_INDEX;
}

/**
 * The reader's own stand-in for a text part membrane builds from a text
 * delta (applyTextDelta always gives it string text). Not wire data: a part
 * the peer supplied is judged by its own fields.
 */
const deltaParts = new WeakSet<object>();

/**
 * A final message content part membrane's outputToContent turns into a
 * text block: `output_text` with string `text` (or the reader's delta
 * stand-in). Anything else would be dropped from the normalized blocks.
 */
function accountedPart(part: unknown): boolean {
  if (!isObject(part) || part.type !== 'output_text') return false;
  return deltaParts.has(part) || typeof part.text === 'string';
}

/** An answer item the private read accounts for. */
export function accountedItem(v: unknown): boolean {
  if (!isObject(v) || typeof v.type !== 'string' || !ANSWER_ITEMS.has(v.type) || hasRefusal(v)) return false;
  if (v.type !== 'message') return true;
  return Array.isArray(v.content) && v.content.every(accountedPart);
}

const readerScope = new AsyncLocalStorage<PrivateResponsesReader>();
const hooked = new WeakSet<object>();

/** Run `fn` (the inner adapter's call) with `reader` observing its Responses body. */
export function withPrivateResponsesReader<T>(reader: PrivateResponsesReader, fn: () => Promise<T>): Promise<T> {
  return readerScope.run(reader, fn);
}

/**
 * Install the reader's hook on a membrane OpenAIResponsesAPIAdapter instance
 * (idempotent). Returns false when the pinned `fetchResponse` seam is not
 * there.
 */
export function installPrivateResponsesHook(adapter: object): boolean {
  if (hooked.has(adapter)) return true;
  const target = adapter as { fetchResponse?: unknown };
  const original = target.fetchResponse;
  if (typeof original !== 'function') return false;
  target.fetchResponse = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
    const call = original as (...a: unknown[]) => Promise<unknown>;
    const reader = readerScope.getStore();
    if (!reader) return call.apply(this, args);
    const [request, signal, ...rest] = args;
    return reader.fetch((own) => call.call(this, request, own, ...rest), signal);
  };
  hooked.add(adapter);
  return true;
}

/** Whether `adapter` carries the reader's hook (installPrivateResponsesHook). */
export function hasPrivateResponsesHook(adapter: unknown): boolean {
  return typeof adapter === 'object' && adapter !== null && hooked.has(adapter);
}

class ReaderFailure extends Error {
  constructor(readonly violation: ResponsesReaderViolation) {
    super(`the private Responses stream was not read within bounds (${violation}); nothing in it is used`);
    this.name = 'PrivateResponsesReaderError';
  }
}

export class PrivateResponsesReader {
  violation: ResponsesReaderViolation | undefined;
  private readonly limits: PrivateReadLimits;
  private deadline = Number.POSITIVE_INFINITY;
  private fetched = false;
  private ended = false;
  /** Something membrane would read that this reader could not: no proof. */
  private unreadable = false;
  private readonly terminals: Array<{ type: string; status: unknown; incomplete: boolean; error: boolean }> = [];
  /** Output events' claims on the answer: index, the item kind and id each names. */
  private readonly claims: Array<{ index: number; kind: string; id: unknown }> = [];
  /** The items membrane gathers from the events (its `output`), by index. */
  private readonly gathered: unknown[] = [];
  /** The terminal response's own output, as membrane reads it. */
  private terminalOutput: unknown;
  private afterTerminal = 0;
  /** Aborts this call's fetch (headers and body) when a bound fails it. */
  private readonly abort = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(limits?: Partial<PrivateReadLimits>) {
    this.limits = privateReadLimits(limits);
  }

  /** The private-safe error for the call when a bound failed it, else undefined. */
  failure(): MembraneError | undefined {
    if (!this.violation) return undefined;
    return markPrivateSafe(new MembraneError({
      type: 'unknown',
      retryable: false,
      rawError: undefined,
      message: `private Responses stream not read within bounds (${this.violation}); provider text withheld`,
    }));
  }

  /**
   * The terminal event's own kind and status, when the body was read to its
   * end and held exactly one terminal event, `response.completed` with
   * status `completed` (no incomplete details, no error), and nothing after
   * it. Undefined otherwise.
   */
  get observed(): { readonly type: 'response.completed'; readonly status: 'completed' } | undefined {
    if (this.violation || !this.ended || this.unreadable || this.afterTerminal !== 0) return undefined;
    if (this.terminals.length !== 1) return undefined;
    const t = this.terminals[0]!;
    if (t.type !== 'response.completed' || t.status !== 'completed' || t.incomplete || t.error) return undefined;
    if (!this.accounted()) return undefined;
    return { type: 'response.completed', status: 'completed' };
  }

  /**
   * Whether the answer membrane builds (the terminal output when non-empty,
   * else the gathered items) accounts for every output event, and holds only
   * items a private read supports.
   */
  private accounted(): boolean {
    let answer: unknown[];
    if (Array.isArray(this.terminalOutput) && this.terminalOutput.length > 0) {
      answer = this.terminalOutput;
    } else {
      answer = this.gathered;
      // membrane drops holes, renumbering what follows
      for (let i = 0; i < answer.length; i++) if (!(i in answer) || !answer[i]) return false;
    }
    if (!answer.every(accountedItem)) return false;
    // every claim resolves to an element of the selected answer
    return this.claims.every(({ index, kind, id }) => {
      if (index >= answer.length || !(index in answer)) return false;
      const item = answer[index] as Json | undefined;
      if (!item || item.type !== kind) return false;
      return typeof id !== 'string' || typeof item.id !== 'string' || id === item.id;
    });
  }

  private fail(violation: ResponsesReaderViolation): never {
    this.violation ??= violation;
    throw new ReaderFailure(this.violation);
  }

  /**
   * The call's one fetch, `send(signal)`, under this reader's own signal:
   * the caller's signal (membrane's, with the caller's abort and timeout)
   * and this reader's deadline, which aborts the fetch itself (waiting for
   * headers, credential refresh and its resend included) and then the
   * body. A caller's abort keeps its own reason. A failed status's body
   * (membrane reads it as error text) is read here first, within the same
   * size and time bounds, and handed on whole, so membrane's error
   * classification and credential refresh are unchanged.
   */
  async fetch(send: (signal: AbortSignal) => Promise<unknown>, callerSignal: unknown): Promise<unknown> {
    if (this.violation) this.fail(this.violation);
    if (this.fetched) this.fail('second-response');
    this.fetched = true;
    this.deadline = Date.now() + this.limits.overallMs;
    this.timer = setTimeout(() => {
      this.violation ??= 'read-deadline';
      this.abort.abort(new ReaderFailure(this.violation));
    }, this.limits.overallMs);
    (this.timer as { unref?: () => void }).unref?.();
    const signal = callerSignal instanceof AbortSignal
      ? AbortSignal.any([callerSignal, this.abort.signal])
      : this.abort.signal;
    let response: unknown;
    try {
      const settled = await settleBefore(send(signal), this.deadline);
      if (settled === 'timeout') this.deadlinePassed();
      response = settled;
    } catch (error) {
      this.stop();
      if (this.violation) this.fail(this.violation);
      throw error;
    }
    if (!(response instanceof Response) || !response.body) {
      this.stop();
      return response;
    }
    if (!response.ok) {
      try {
        const body = await this.readErrorBody(response.body);
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      } finally {
        this.stop();
      }
    }
    return new Response(this.observeBody(response.body), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  /** The deadline passed: abort the fetch and fail. */
  private deadlinePassed(): never {
    this.violation ??= 'read-deadline';
    this.abort.abort(new ReaderFailure(this.violation));
    this.stop();
    this.fail(this.violation);
  }

  /** The call's reading is over (its timer no longer needed). */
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
        if (read === 'timeout') this.deadlinePassed();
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

  /**
   * One event's joined data, and the name its `event:` field gave (null:
   * none). A supplied name must be the decoded event's own `type`: membrane
   * reads only the data, so a name saying otherwise is evidence this
   * reader cannot reconcile, and nothing is proved. Data-only framing (no
   * name) is read as membrane reads it.
   */
  private onEvent(name: string | null, data: string[]): void {
    if (data.length === 0) {
      // A named event without data: SSE dispatches nothing, membrane reads
      // nothing, but the peer framed something unaccounted for.
      if (name !== null) this.unreadable = true;
      return;
    }
    const joined = data.join('\n');
    if (name !== null) {
      if (!joined || joined === SSE_DONE) {
        this.unreadable = true;
        return;
      }
      let type: unknown;
      try {
        const event = JSON.parse(joined) as unknown;
        type = event !== null && typeof event === 'object' && !Array.isArray(event) ? (event as { type?: unknown }).type : undefined;
      } catch {
        type = undefined;
      }
      if (type !== name) this.unreadable = true;
    }
    this.onData(joined);
  }

  private onData(data: string): void {
    if (!data || data === SSE_DONE) return;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      this.unreadable = true;
      return;
    }
    if (event === null || typeof event !== 'object' || Array.isArray(event)) {
      this.unreadable = true;
      return;
    }
    if (this.terminals.length > 0) this.afterTerminal++;
    const ev = event as Json;
    const type = ev.type;
    const role = typeof type === 'string' ? EVENT_ROLE.get(type) : undefined;
    if (!role || !this.accountEvent(role, ev)) {
      this.unreadable = true;
      return;
    }
    if (!TERMINAL_EVENTS.has(type as string)) return;
    const response = ev.response;
    const r = isObject(response)
      ? response as { status?: unknown; incomplete_details?: unknown; error?: unknown; output?: unknown }
      : undefined;
    if (type === 'response.completed') this.terminalOutput = r?.output;
    this.terminals.push({
      type: type as string,
      status: r?.status,
      incomplete: r?.incomplete_details != null,
      error: r === undefined || r.error != null,
    });
  }

  /**
   * One supported event's claims, recorded for the end of the read (and the
   * items membrane gathers from it, mirrored). False when it says something
   * the answer cannot account for: no proof.
   */
  private accountEvent(role: EventRole, ev: Json): boolean {
    if (hasTransformationKey(ev) || hasTransformationKey(ev.response)) return false;
    if (role === 'terminal') {
      const out = isObject(ev.response) ? ev.response.output : undefined;
      // A supplied output that is not a list (membrane then selects none) is
      // not one the gathered items can be judged against.
      if (out !== undefined && !Array.isArray(out)) return false;
      return out === undefined || !out.some(hasRefusal);
    }
    if (role === 'notice') {
      // A side notice about the response (observed on gpt-6.2-sol:
      // `response.metadata` with exactly these keys, its `metadata` holding
      // only the provider's moderation metadata). membrane does not read it
      // and its value is not interpreted here, so it is accounted for only
      // in exactly the observed form: all four keys and no other on the
      // event (so no response object, item, part, text or position), a
      // non-empty string `response_id`, an integer `sequence_number`, and a
      // `metadata` object holding exactly the one observed key. A missing
      // key, another key or another type is a form this reader cannot place.
      return exactKeys(ev, NOTICE_EVENT_KEYS) &&
        typeof ev.response_id === 'string' && ev.response_id.length > 0 &&
        typeof ev.sequence_number === 'number' && Number.isInteger(ev.sequence_number) && ev.sequence_number >= 0 &&
        isObject(ev.metadata) && exactKeys(ev.metadata, NOTICE_METADATA_KEYS);
    }
    if (role === 'lifecycle') {
      if (ev.response === undefined) return true;
      if (!isObject(ev.response)) return false;
      const out = ev.response.output;
      return out === undefined || (Array.isArray(out) && out.length === 0);
    }
    const at = ev.output_index;
    if (!validOutputIndex(at)) return false;
    if (role === 'item') {
      // membrane: output[output_index] = item
      if (!isObject(ev.item) || typeof ev.item.type !== 'string' || hasRefusal(ev.item)) return false;
      this.gathered[at] = ev.item;
      this.claims.push({ index: at, kind: ev.item.type, id: ev.item.id });
      return true;
    }
    if (role === 'part') {
      if (!validOutputIndex(ev.content_index) || !isObject(ev.part) || hasRefusal(ev.part)) return false;
    }
    // membrane places a text delta at content_index when it is an integer
    if (role === 'text' && Number.isInteger(ev.content_index) && !validOutputIndex(ev.content_index)) return false;
    if (role === 'text' || role === 'arguments' || role === 'summary') {
      const field = (ev.type as string).endsWith('.delta') ? 'delta' : role === 'arguments' ? 'arguments' : role === 'summary' && (ev.type as string).includes('_part.') ? 'part' : 'text';
      if (field === 'part' ? !isObject(ev[field]) : typeof ev[field] !== 'string') return false;
    }
    if (ev.type === 'response.output_text.delta') {
      // membrane: a text delta makes the item at its index a message
      const existing = this.gathered[at] as Json | undefined;
      if (existing?.type !== 'message') {
        const part = { type: 'output_text' };
        deltaParts.add(part);
        this.gathered[at] = { type: 'message', id: ev.item_id, content: [part] };
      }
    }
    this.claims.push({ index: at, kind: ROLE_ITEM[role]!, id: ev.item_id });
    return true;
  }

  private observeBody(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    const reader = source.getReader();
    const decoder = new TextDecoder();
    const limits = this.limits;
    const splitter = new BoundedLines('lf', limits.maxLineChars);
    let bodyBytes = 0;
    let data: string[] = [];
    let name: string | null = null;
    let chars = 0;
    let terminalAt: number | undefined;
    const take = (line: string): void => {
      if (line === '') {
        this.onEvent(name, data);
        data = [];
        name = null;
        chars = 0;
        if (terminalAt === undefined && this.terminals.length > 0) terminalAt = Date.now();
      } else if (line === 'event' || line.startsWith('event:')) {
        name = line.slice(6).replace(/^ /, '');
        chars += name.length + 1;
        if (chars > limits.maxEventChars) this.fail('size-limit');
      } else if (line.startsWith('data:')) {
        const value = line.slice(5).replace(/^ /, '');
        chars += value.length + 1;
        if (chars > limits.maxEventChars) this.fail('size-limit');
        data.push(value);
      }
    };
    const feed = (chunk: string): void => {
      if (!splitter.feed(chunk, take)) this.fail('size-limit');
    };
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const until = terminalAt === undefined ? this.deadline : Math.min(this.deadline, terminalAt + limits.afterStopMs);
          const read = await settleBefore(reader.read(), until);
          if (read === 'timeout') {
            // The overall deadline (whichever bound came first) aborts the
            // fetch itself, as its timer would; drain expiry only cancels
            // the body.
            if (terminalAt === undefined || until >= this.deadline || Date.now() >= this.deadline) this.deadlinePassed();
            this.fail('drain-deadline');
          }
          const { done, value } = read as ReadableStreamReadResult<Uint8Array>;
          if (done) {
            feed(decoder.decode());
            const rest = splitter.takeRest();
            if (rest) take(rest.replace(/\r$/, ''));
            take('');
            this.ended = true;
            this.stop();
            try { reader.releaseLock(); } catch { /* released */ }
            controller.close();
            return;
          }
          bodyBytes += value.byteLength;
          if (bodyBytes > limits.maxBodyBytes) this.fail('size-limit');
          feed(decoder.decode(value, { stream: true }));
          controller.enqueue(value);
        } catch (error) {
          this.stop();
          releaseReader(reader);
          controller.error(this.violation ? new ReaderFailure(this.violation) : error);
        }
      },
      cancel: () => {
        this.stop();
        releaseReader(reader);
      },
    });
  }
}
