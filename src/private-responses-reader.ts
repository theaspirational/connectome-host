// The private OpenAI Responses reader: what a private provider attempt's call
// through LoggingProviderAdapter over membrane's OpenAIResponsesAPIAdapter
// (Codex and the Responses API) needs beside membrane's own reading of it.
// Membrane sends the request, reads the body to its end and builds the
// answer; the bounds and the SSE framing are private-read-bounds.ts.
//
// What membrane's response does not say, and this reader proves (`proved`)
// from the events themselves: that exactly one terminal event came, that it
// was `response.completed` (membrane keeps the response of that and of
// `response.incomplete` alike as its `raw`, without the event's name) with
// status `completed` and no incomplete details or error, that no event
// followed it, that no event was one membrane skipped, and that the answer
// membrane built accounts for every output event.
// The bytes reach membrane unchanged; the reader proves, it never repairs.
//
// Every event must be a JSON object. Membrane reads only `data:`; an `event:`
// name, when the peer supplies one, must be the decoded event's own `type`
// (and carry data), else nothing is proved. Every decoded event must also be one of an explicit set of Responses
// events (EVENT_ROLE), each with the fields membrane reads present, and
// what it says must be accounted for in the answer membrane builds (see
// "Accounting" below); any other event, however consistently named (an
// Anthropic message_stop, a vendor `response.*` extension, a refusal or
// annotation event), proves nothing.
//
// Accounting (membrane's answer is the terminal response's `output` when
// non-empty, else the items gathered from `response.output_item.added`/`.done`
// and `response.output_text.delta`, holes dropped; it never reads
// `input_transformations`):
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
//   change. Only the provider's own empty report (`input_transformations:
//   []`), which says nothing was altered, is taken.
// Lifecycle events (`response.created`, `response.in_progress`) carry no
// output. Not supported (no proof, the call is ordinary-parsed as before):
// refusal, annotation, audio, image, web/file search, code interpreter, MCP,
// custom tool and `reasoning_text` events and anything else not listed.
//
// Pinned seam: membrane OpenAIResponsesAPIAdapter's (TypeScript-private)
// instance method `fetchResponse(request, signal)` returning the fetch
// Response (stream and complete both call it once per call). The hook is
// installed on the adapter instance and acts only inside the reader's
// `run`; an ordinary call gets the original Response.
// Without the seam the adapter proves nothing and a private attempt over it
// is refused before sending (supportsPrivateCompletion).

import { currentPrivateRead, PrivateStreamRead, type SseEvent } from './private-read-bounds.js';

/** The SSE stream's end sentinel, written with an escape so the host's log-tag check (bug-report.ts HOST_LOG_TAGS) doesn't read it as a tag. */
const SSE_DONE = '\u005bDONE]';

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

const hooked = new WeakSet<object>();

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
    const reader = currentPrivateRead();
    if (!(reader instanceof PrivateResponsesReader)) return call.apply(this, args);
    const [request, signal, ...rest] = args;
    return reader.fetch((own) => call.call(this, request, own, ...rest) as Promise<Response>, signal as AbortSignal | undefined);
  };
  hooked.add(adapter);
  return true;
}

export class PrivateResponsesReader extends PrivateStreamRead {
  protected readonly protocol = 'Responses';
  private ended = false;
  /** Something the answer cannot account for: no proof. */
  private unproved = false;
  /** The terminal event's own output, as membrane reads it, once `response.completed` came. */
  private terminal: { output: unknown } | undefined;
  /** Output events' claims on the answer: index, the item kind and id each names. */
  private readonly claims: Array<{ index: number; kind: string; id: unknown }> = [];
  /** The items membrane gathers from the events (its `output`), by index. */
  private readonly gathered: unknown[] = [];

  /**
   * Whether the body was read to its end and held exactly one terminal event,
   * `response.completed` with status `completed` (no incomplete details, no
   * error), nothing after it, and an answer that accounts for every event.
   */
  get proved(): boolean {
    return this.ended && !this.violation && !this.unproved && this.terminal !== undefined && this.accounted(this.terminal.output);
  }

  /**
   * Whether the answer membrane builds (the terminal output when non-empty,
   * else the gathered items) accounts for every output event, and holds only
   * items a private read supports.
   */
  private accounted(output: unknown): boolean {
    let answer: unknown[];
    if (Array.isArray(output) && output.length > 0) {
      answer = output;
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

  /**
   * One event's joined data. A supplied `event:` name must be the decoded
   * event's own `type`: membrane reads only the data, so a name saying
   * otherwise (or a named event without data) is evidence this reader cannot
   * reconcile. Data-only framing (no name) is read as membrane reads it.
   */
  protected onEvent({ name, data }: SseEvent): void {
    const joined = data.join('\n');
    if (!joined || joined === SSE_DONE) {
      if (name !== null) this.unproved = true;
      return;
    }
    let ev: unknown;
    try {
      ev = JSON.parse(joined);
    } catch { /* not an event membrane reads */ }
    if (!isObject(ev) || this.terminal || (name !== null && ev.type !== name)) this.unproved = true;
    if (!isObject(ev)) return;
    const role = typeof ev.type === 'string' ? EVENT_ROLE.get(ev.type) : undefined;
    if (!role || !this.accountEvent(role, ev)) this.unproved = true;
    if (role !== 'terminal') return;
    const response = isObject(ev.response) ? ev.response : {};
    if (ev.type !== 'response.completed' || response.status !== 'completed' || response.incomplete_details != null || response.error != null) {
      this.unproved = true;
    }
    this.terminal = { output: response.output };
    this.terminalSeen();
  }

  protected onEnd(rest: SseEvent | undefined): void {
    // membrane's parser flushes an event the body ended in
    if (rest) this.onEvent(rest);
    this.ended = true;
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
}
