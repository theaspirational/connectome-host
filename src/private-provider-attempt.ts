// Local, attempt-scoped private logging disposition for Host provider log
// wrappers. A Host-owned private inference attempt (the opt-in native Memory
// Review) runs its provider calls inside `runPrivateProviderAttempt`; the
// Host log wrappers read the scope at call time. Nothing here changes the
// request or response, the wire, or ordinary logging: a call outside the
// scope is logged exactly as before.
//
// - LoggingProviderAdapter honors it when its inner adapter can prove a
//   finished response (supportsPrivateCompletion: membrane's
//   OpenAIResponsesAPIAdapter, i.e. Codex and the Responses API, or an
//   adapter declaring PRIVATE_COMPLETION_EVIDENCE): the call is still
//   recorded, as a head-only line (type, provider, kind, timestamp,
//   duration, private), with no request, summary, response, raw body or
//   error text. Over any other inner adapter (openrouter,
//   openai-compatible, mock) it refuses the call before sending.
// - LoggingAnthropicAdapter honors it on stream() for a native Messages
//   request (membrane's native formatter and tool mode): the same head-only
//   line, no call-ledger, refusal-alert or anomaly sink, and no
//   cache-keepalive lineage (logging-adapter.ts), its stream read through
//   PrivateMessagesGate (private-messages-gate.ts). It refuses an XML-mode
//   request and complete() before sending anything.
// - LoggingBedrockAdapter does not support it and refuses the call before
//   sending anything (PrivateAttemptUnsupportedError).
//
// A caller must also check, before it starts, that the Membrane it will send
// through was registered by the Host as a supported view
// (registerPrivateAttemptView, src/private-attempt-view.ts): one whose adapter
// is a LoggingProviderAdapter over such an inner adapter, or a
// LoggingAnthropicAdapter under the native
// formatter, and whose only request hooks are refusal guards. An
// unregistered Membrane (any other adapter chain or hook) is declined, not
// promised privacy.
//
// Scope propagation: Node's AsyncLocalStorage follows the async context in
// which the call is started. Membrane's yielding stream starts its provider
// call when it is first iterated, so a consumer iterating inside the scope
// carries it to the adapter.
//
// Input accounting: a supporting wrapper counts, on the attempt, a response
// whose input-transformation report holds a kind membrane's round report does
// not place (unaccountedInput); the private consumer then uses nothing of
// that round: no decision, no lookup, no credit. A known kind the round
// report could not place on a message occurrence fails the round the same
// way (native-review.ts).
//
// Cost bookkeeping: membrane 0.8 warns once per process about a model it has
// no pricing for, keyed on the served model the provider reports. A private
// attempt must neither print that provider-supplied string nor use up the
// warning an ordinary call with the same key would print. The Host's
// Membrane carries hostMembraneRegistry() (its only use in membrane 0.8 is
// getPricing): inside a private attempt it prices every model (placeholder
// zero rates; the private consumer discards usage), outside it answers
// nothing, so ordinary pricing and warnings are membrane's own, unchanged.
// registerPrivateAttemptView declines a Membrane without it.
//
// Completion: a supporting wrapper resets `completion` when it starts a call
// and sets it only from its reader's proof of a whole, finished response;
// the private consumer uses a round's answer (decision or lookup) only with
// that proof, in the producing protocol's own vocabulary.
//
// Error observers: a private attempt's provider error can quote the private
// request (a gateway or provider echo in its message, raw body, raw request
// or cause). Every Host-side observer that sees a private attempt's error
// receives `privateSafeProviderError(error)` instead, never the original:
// the log wrappers' onProviderError (the credential monitor) and
// the private round consumer's throw (which AF's auxiliary admission reads
// for a stated wait and the host hold policy before the Host runner does).

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  MembraneError,
  OpenAIResponsesAPIAdapter,
  type MembraneErrorType,
  type ModelPricing,
  type ModelRegistry,
  type ProviderResponse,
} from '@animalabs/membrane';

export interface PrivateProviderAttempt {
  readonly label: string;
  /** Provider calls a supporting wrapper made under this scope. */
  honored: number;
  /** Provider calls an unsupported wrapper refused under this scope. */
  refused: number;
  /**
   * Provider responses under this scope whose report on what the provider
   * did with the request's input a supporting wrapper could not account for
   * (an input transformation of a kind membrane's round report does not
   * place, or a report it could not read). Nonzero: the attempt proves no
   * exposure.
   */
  unaccountedInput: number;
  /**
   * The input transformations the provider reported for the call that
   * stands (reset when a call starts): every entry of its final report, by
   * kind and request path, once the wrapper reconciled the report's own
   * events (a Messages start list a delta replaced must be carried by the
   * final one). Undefined: no supporting wrapper recorded them for that
   * call. The private consumer requires the round report to place exactly
   * these on message occurrences before any decision or read
   * (native-review.ts reconciledInput).
   */
  reportedInput: readonly ReportedInputTransformation[] | undefined;
  /**
   * What the wrapper read of how the provider ended the last call it honored
   * under this scope: reset when a call starts, set only when its reader
   * proved a whole, finished response (PrivateCompletionEvidence). Absent:
   * the call proves no finished answer.
   */
  completion: PrivateCompletionEvidence | undefined;
  /**
   * Diagnostic opt-in for the signed-thinking wire witness (set when the
   * attempt is created, never changed). Absent (the default): no request
   * body is read, parsed or hashed for it, and `signedThinkingWire` stays
   * undefined.
   */
  readonly signedThinkingWitness?: SignedThinkingWitnessLimits;
  /**
   * What the serialized request body of the call that stands carried of
   * signed thinking (SignedThinkingWireWitness): reset when a call starts,
   * set only by LoggingAnthropicAdapter, only under the diagnostic opt-in,
   * for a private Messages call its reader proved finished and that made
   * exactly one fetch whose body the gate read within the limits.
   * Content-free; never logged or returned by the consumer. Absent: the
   * call proves nothing about any carrier on the wire.
   */
  signedThinkingWire?: SignedThinkingWireWitness | undefined;
  /**
   * How the last call a supporting wrapper honored under this scope failed,
   * as one fixed local token (PrivateCallCause), decided by the wrapper where
   * the call was read: reset when a call starts, set only when that call
   * threw. Absent: the call did not fail, or no wrapper that records causes
   * honored it. Never provider text, an error message or content.
   */
  callCause?: PrivateCallCause | undefined;
  /**
   * Set by a Host request guard that refused this attempt's formatted
   * request before membrane handed it to the adapter, as one fixed local
   * token: nothing was sent. Membrane reports a guard's throw as an error of
   * its own, so the private consumer reads the reason here. Absent: no guard
   * refused the request.
   */
  refusedBeforeSend?: 'image-not-carried' | undefined;
}

/**
 * Why a private provider call failed, as far as the wrapper that read it
 * can tell, in a fixed vocabulary (no provider text, error message or body):
 *
 * - `reader-<violation>`: the Host's own private reader (PrivateMessagesGate,
 *   PrivateResponsesReader) failed the call at that fixed violation and
 *   cancelled the body: the Host closed the downlink. `reader-provider-error-event`
 *   is the one violation a provider's own event caused.
 * - `completion-mismatch` / `missing-completion`: the stream ended, but the
 *   response membrane built is not the one the reader read whole.
 * - `pilot-wire-closed`: the Pilot's one-use Messages wire was closed (its
 *   abort reaches the call in flight).
 * - `caller-abort`: the call's own signal had aborted (the private stream was
 *   cancelled: its hold ended, its consumer left, or it was stopped).
 * - `classified-<type>`: none of the above; membrane typed the error (a
 *   provider status, a network or timeout failure, ...). A type is
 *   membrane's classification, not proof of who closed the stream.
 * - `unattributed`: none of the above, and membrane could not type it
 *   either (`unknown`, or not a membrane error at all): provider, transport
 *   and Host internals are not told apart.
 */
export type PrivateCallCause =
  | `reader-${string}`
  | 'completion-mismatch'
  | 'missing-completion'
  | 'pilot-wire-closed'
  | 'caller-abort'
  | `classified-${string}`
  | 'unattributed';

/** A cause token's shape: lowercase, bounded, no content. */
export const PRIVATE_CALL_CAUSE_TOKEN = /^[a-z][a-z0-9-]{0,47}$/;

/**
 * The fixed cause of one private call's failure (PrivateCallCause), in order
 * of what the wrapper itself knows: its reader's violation, its own
 * completion check, the Pilot wire, the call's own aborted signal, then
 * membrane's type. A reader violation that is not a fixed token, or a type
 * membrane does not define, is `unattributed`.
 */
export function privateCallCause(facts: {
  readerViolation?: string | undefined;
  localCheck?: 'completion-mismatch' | 'missing-completion' | undefined;
  pilotWireClosed?: boolean;
  signalAborted?: boolean;
  error: unknown;
}): PrivateCallCause {
  if (facts.readerViolation !== undefined) {
    const cause = `reader-${facts.readerViolation}`;
    return PRIVATE_CALL_CAUSE_TOKEN.test(cause) ? cause as PrivateCallCause : 'unattributed';
  }
  if (facts.localCheck !== undefined) return facts.localCheck;
  if (facts.pilotWireClosed === true) return 'pilot-wire-closed';
  if (facts.signalAborted === true) return 'caller-abort';
  const error = facts.error;
  if (isErrorObject(error) && (error instanceof MembraneError || readField(error, 'name') === 'MembraneError')) {
    const type = readField(error, 'type');
    if (typeof type === 'string' && type !== 'unknown' && MEMBRANE_ERROR_TYPES.has(type)) {
      return `classified-${type.replace(/_/g, '-')}`;
    }
  }
  return 'unattributed';
}

/**
 * Bounds of the opt-in witness. A body longer than `maxBodyChars` is not
 * parsed at all; one with more `thinking` blocks than `maxOccurrences` is
 * abandoned. Either way the call itself goes on unchanged and simply
 * witnesses nothing.
 */
export interface SignedThinkingWitnessLimits {
  /** Serialized body length (UTF-16 code units) above which it is not inspected. */
  readonly maxBodyChars: number;
  /** `thinking` blocks above which the body witnesses nothing. */
  readonly maxOccurrences: number;
}

export const DEFAULT_SIGNED_THINKING_WITNESS_LIMITS: SignedThinkingWitnessLimits = Object.freeze({
  maxBodyChars: 4 * 1024 * 1024,
  maxOccurrences: 64,
});

/**
 * What the request body actually handed to transport (the string the SDK
 * passes to fetch, read by PrivateMessagesGate, private-messages-gate.ts)
 * carried of signed thinking. Not the request intent or the SDK params
 * object: the serialized bytes. Holds no text, signature or payload: per
 * occurrence only its position, whether its message is an assistant one,
 * its exact form and a SHA-256 digest of its signature, kept in memory for
 * an identity comparison and never written anywhere.
 */
export interface SignedThinkingWireWitness {
  readonly protocol: 'anthropic-messages';
  /** The body's `thinking.block_binding.prefix_mismatch_behavior` is `drop_block`. */
  readonly bindingControl: boolean;
  /** Every `thinking` block of the body's messages, in wire order. */
  readonly occurrences: readonly WireThinkingOccurrence[];
}

export interface WireThinkingOccurrence {
  /** Wire message index and block index within it. */
  readonly message: number;
  readonly block: number;
  /** The wire message's role is exactly 'assistant'. */
  readonly assistant: boolean;
  /** Members exactly `type`, `thinking`, `signature` (Anthropic's wire form), `thinking` a string. */
  readonly exactForm: boolean;
  /** `thinking` is the empty string (an empty-display carrier: no Host-visible text). */
  readonly emptyDisplay: boolean;
  /** SHA-256 (hex) of a non-empty string signature; undefined when unsigned. */
  readonly signatureDigest: string | undefined;
}

/** SHA-256 hex of a non-empty string signature, else undefined (in-memory identity only). */
export function signatureDigest(signature: unknown): string | undefined {
  return typeof signature === 'string' && signature.length > 0
    ? createHash('sha256').update(signature, 'utf8').digest('hex')
    : undefined;
}

/**
 * The signed-thinking witness of one serialized Messages request body, or
 * undefined when the body is not a JSON string with a `messages` list, is
 * longer than `limits.maxBodyChars` (checked before parsing) or holds more
 * than `limits.maxOccurrences` thinking blocks: nothing is witnessed. Never
 * throws; keeps nothing of the body.
 */
export function witnessSerializedMessagesBody(
  body: unknown,
  limits: SignedThinkingWitnessLimits = DEFAULT_SIGNED_THINKING_WITNESS_LIMITS,
): SignedThinkingWireWitness | undefined {
  try {
    if (typeof body !== 'string' || body.length > limits.maxBodyChars) return undefined;
    const parsed = JSON.parse(body) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const { messages, thinking } = parsed as { messages?: unknown; thinking?: unknown };
    if (!Array.isArray(messages)) return undefined;
    const binding = thinking !== null && typeof thinking === 'object'
      ? (thinking as { block_binding?: unknown }).block_binding
      : undefined;
    const bindingControl = binding !== null && typeof binding === 'object'
      && (binding as { prefix_mismatch_behavior?: unknown }).prefix_mismatch_behavior === 'drop_block';
    const occurrences: WireThinkingOccurrence[] = [];
    for (let m = 0; m < messages.length; m++) {
      const message: unknown = messages[m];
      if (message === null || typeof message !== 'object') continue;
      const { role, content } = message as { role?: unknown; content?: unknown };
      if (!Array.isArray(content)) continue;
      for (let b = 0; b < content.length; b++) {
        const block: unknown = content[b];
        if (block === null || typeof block !== 'object' || (block as { type?: unknown }).type !== 'thinking') continue;
        // Over the cap: abandon before hashing anything more.
        if (occurrences.length >= limits.maxOccurrences) return undefined;
        const keys = Object.keys(block).sort();
        const text = (block as { thinking?: unknown }).thinking;
        occurrences.push({
          message: m,
          block: b,
          assistant: role === 'assistant',
          exactForm: keys.length === 3 && keys[0] === 'signature' && keys[1] === 'thinking' && keys[2] === 'type' && typeof text === 'string',
          emptyDisplay: text === '',
          signatureDigest: signatureDigest((block as { signature?: unknown }).signature),
        });
      }
    }
    return { protocol: 'anthropic-messages', bindingControl, occurrences };
  } catch {
    return undefined;
  }
}

/**
 * A finished response's own terminal evidence, bound to the protocol that
 * produced it: Anthropic Messages (`message_delta.stop_reason` followed by a
 * genuine message_stop and the end of the stream, private-messages-gate.ts)
 * or OpenAI Responses (exactly one terminal event, `response.completed`,
 * whose response's status is `completed`, then the end of the stream,
 * private-responses-reader.ts).
 */
export interface PrivateCompletionEvidence {
  readonly protocol: 'anthropic-messages' | 'openai-responses';
  /** The provider's own token, in that protocol's vocabulary. */
  readonly token: string;
}

/**
 * An adapter (wrapped by LoggingProviderAdapter) that states its own
 * completion evidence for a response implements this method; it returns
 * undefined when the response proves no finished answer. Membrane's
 * OpenAIResponsesAPIAdapter (Codex) is read without it.
 */
export const PRIVATE_COMPLETION_EVIDENCE: unique symbol = Symbol('connectome-host.privateCompletionEvidence');

export interface DeclaresPrivateCompletionEvidence {
  [PRIVATE_COMPLETION_EVIDENCE](response: ProviderResponse): PrivateCompletionEvidence | undefined;
}

const scope = new AsyncLocalStorage<PrivateProviderAttempt>();

export function runPrivateProviderAttempt<T>(
  label: string,
  fn: (attempt: PrivateProviderAttempt) => Promise<T>,
  options: { signedThinkingWitness?: SignedThinkingWitnessLimits } = {},
): Promise<T> {
  const attempt: PrivateProviderAttempt = {
    label, honored: 0, refused: 0, unaccountedInput: 0, reportedInput: undefined, completion: undefined, signedThinkingWire: undefined,
    ...(options.signedThinkingWitness ? { signedThinkingWitness: options.signedThinkingWitness } : {}),
  };
  return scope.run(attempt, () => fn(attempt));
}

// Diagnostics inside a private attempt. Nothing here touches the console or
// any process-wide state: a private attempt's diagnostic policy sits where
// its provider's events are read. LoggingAnthropicAdapter reads a private
// Messages stream through PrivateMessagesGate (private-messages-gate.ts),
// which gives that one request a silent SDK logger and fails the call, with
// fixed text, at the first event the SDK or membrane would print a
// diagnostic about, before either sees it (so their once-per-process
// warning state is untouched, and an ordinary call with the same key still
// warns). A route with no such reader is not offered private attempts
// (supportsPrivateCompletion below). Membrane's own once-per-process cost
// warning, keyed on the provider-reported served model, is kept from a
// private attempt by the Host's Membrane registry (hostMembraneRegistry
// below), not by any console or logger change.

export function currentPrivateProviderAttempt(): PrivateProviderAttempt | undefined {
  return scope.getStore();
}

export class PrivateAttemptUnsupportedError extends Error {
  constructor(wrapper: string) {
    super(`${wrapper} does not support private provider attempts; the call was refused before it was sent`);
    this.name = 'PrivateAttemptUnsupportedError';
  }
}

/** Refuse a private attempt in a wrapper that cannot keep its payloads out of its log. */
export function refusePrivateAttempt(wrapper: string): void {
  const attempt = scope.getStore();
  if (!attempt) return;
  attempt.refused++;
  throw new PrivateAttemptUnsupportedError(wrapper);
}

/**
 * Credential refresh inside a private attempt: never started, never awaited.
 *
 * Membrane resolves a request's credential, and on a 401 asks again with
 * `forceRefresh`. A refresh (an OAuth token request, a Codex app-server or
 * device login) is shared, process-wide credential work: it can outlive the
 * private call's own bounds, update or persist shared state after the call
 * was cancelled, and is owned by whoever started it. A private attempt
 * starts none: a resolver calls this first, and inside a private attempt a
 * forced refresh fails the call (fixed text, auth, non-retryable) before any
 * refresh work starts and before anything is sent again. The private call
 * uses only the credential as it stands; refresh is left to ordinary calls,
 * whose behavior is unchanged (outside a private attempt this does nothing).
 */
export function declinePrivateRefresh(context: { forceRefresh?: boolean } | undefined): void {
  if (!context?.forceRefresh || !scope.getStore()) return;
  throw markPrivateSafe(new MembraneError({
    type: 'auth',
    retryable: false,
    rawError: undefined,
    message: 'private attempt: the credential was rejected and a private call does not refresh it; refresh is left to ordinary calls',
  }));
}

/** The input-transformation kinds membrane 0.8's round report places (RoundReport.thinking); it skips any other. */
const PLACED_INPUT_TRANSFORMATIONS: ReadonlySet<string> = new Set(['thinking_dropped', 'thinking_mismatch_allowed']);

/**
 * True when every entry of a provider's input-transformation report (absent
 * or null: none) is an object of a kind the round report places. A report
 * that is not a list, or holds any other entry, is not accounted for: a
 * supporting wrapper counts it on the attempt (unaccountedInput).
 */
export function onlyPlacedInputTransformations(listed: unknown): boolean {
  if (listed === undefined || listed === null) return true;
  if (!Array.isArray(listed)) return false;
  return listed.every((entry) => {
    const type = entry !== null && typeof entry === 'object' ? (entry as { type?: unknown }).type : undefined;
    return typeof type === 'string' && PLACED_INPUT_TRANSFORMATIONS.has(type);
  });
}

/** One provider-reported input transformation: its kind and request path (membrane's RoundReport keeps both). */
export interface ReportedInputTransformation {
  readonly type: string;
  /** The provider's path (e.g. `messages.3.content.0`); '' when it gave none, as membrane's round report records it. */
  readonly path: string;
}

/**
 * The entries of a provider's input-transformation report (absent or null:
 * none), or undefined when it is not a list of objects each with a string
 * kind (and a string path, when it has one).
 */
export function reportedInputTransformations(listed: unknown): ReportedInputTransformation[] | undefined {
  if (listed === undefined || listed === null) return [];
  if (!Array.isArray(listed)) return undefined;
  const out: ReportedInputTransformation[] = [];
  for (const entry of listed) {
    if (entry === null || typeof entry !== 'object') return undefined;
    const { type, path } = entry as { type?: unknown; path?: unknown };
    if (typeof type !== 'string') return undefined;
    if (path !== undefined && typeof path !== 'string') return undefined;
    out.push({ type, path: path ?? '' });
  }
  return out;
}

/** Whether every entry of `part` is in `whole`, as many times as `part` lists it. */
export function carriesEvery(whole: readonly ReportedInputTransformation[], part: readonly ReportedInputTransformation[]): boolean {
  const left = new Map<string, number>();
  for (const e of whole) left.set(transformationKey(e), (left.get(transformationKey(e)) ?? 0) + 1);
  for (const e of part) {
    const k = transformationKey(e);
    const n = left.get(k) ?? 0;
    if (n === 0) return false;
    left.set(k, n - 1);
  }
  return true;
}

export function transformationKey(e: ReportedInputTransformation): string {
  return `${e.type}\u0000${e.path}`;
}

/**
 * Whether a LoggingProviderAdapter's inner adapter can prove a finished
 * private response: membrane's OpenAIResponsesAPIAdapter (Codex and the
 * Responses API) when the wrapper also has the Responses reader's hook on it
 * (private-responses-reader.ts; checked by the wrapper), or an adapter that
 * declares its own evidence. Any other (openrouter, openai-compatible, mock)
 * reports a stop token no reader here binds to a protocol, so a private
 * attempt is refused before sending.
 */
export function supportsPrivateCompletion(inner: unknown): boolean {
  if (inner instanceof OpenAIResponsesAPIAdapter) return true;
  return inner !== null && typeof inner === 'object'
    && typeof (inner as Partial<DeclaresPrivateCompletionEvidence>)[PRIVATE_COMPLETION_EVIDENCE] === 'function';
}

/** What the Responses reader observed of a call's terminal event (PrivateResponsesReader.observed). */
export interface ObservedResponsesTerminal {
  readonly type: 'response.completed';
  readonly status: 'completed';
}

/**
 * The completion evidence `inner` gives for `response` (supportsPrivateCompletion), or undefined.
 * Over an OpenAIResponsesAPIAdapter, `observed` is what the Responses reader
 * saw of the actual terminal event; without it nothing is proved.
 */
export function privateCompletionEvidence(
  inner: unknown,
  response: ProviderResponse,
  observed?: ObservedResponsesTerminal,
): PrivateCompletionEvidence | undefined {
  try {
    if (inner instanceof OpenAIResponsesAPIAdapter) {
      // The terminal event's own kind and status (the reader), and the
      // terminal response membrane kept as `raw` (its status, no incomplete
      // details and no error) agreeing with it.
      if (!observed || observed.type !== 'response.completed' || observed.status !== 'completed') return undefined;
      const raw = response.raw as { status?: unknown; incomplete_details?: unknown; error?: unknown } | null | undefined;
      if (raw === null || typeof raw !== 'object' || raw.status !== observed.status) return undefined;
      if (raw.incomplete_details != null || raw.error != null) return undefined;
      if (response.providerStopReason !== raw.status) return undefined;
      return { protocol: 'openai-responses', token: observed.status };
    }
    const declared = (inner as Partial<DeclaresPrivateCompletionEvidence>)[PRIVATE_COMPLETION_EVIDENCE];
    if (typeof declared !== 'function') return undefined;
    const evidence = declared.call(inner, response);
    if (evidence === null || typeof evidence !== 'object') return undefined;
    const { protocol, token } = evidence;
    if ((protocol !== 'anthropic-messages' && protocol !== 'openai-responses') || typeof token !== 'string') return undefined;
    return { protocol, token };
  } catch {
    return undefined;
  }
}

const supportedViews = new WeakSet<object>();

/** Placeholder rates for a private attempt's rounds: their usage is discarded, never billed or shown. */
const PRIVATE_ATTEMPT_PRICING: ModelPricing = Object.freeze({ inputPerMillion: 0, outputPerMillion: 0, currency: 'USD' });

const hostRegistries = new WeakSet<object>();

/**
 * The model registry the Host gives its Membrane (membrane 0.8 reads only
 * `getPricing` from it). Inside a private attempt every model is priced
 * (placeholder rates), so membrane's once-per-process unpriced-model warning
 * neither prints the provider-reported served model nor is used up for the
 * next ordinary call with that key. Outside one it answers nothing, and
 * membrane's own pricing (its built-in table) and warning stand unchanged.
 */
export function hostMembraneRegistry(): ModelRegistry {
  const registry: ModelRegistry = {
    getCapabilities: () => undefined,
    getPricing: () => (scope.getStore() ? PRIVATE_ATTEMPT_PRICING : undefined),
    getQuirks: () => undefined,
    getModel: () => undefined,
    resolveModel: (idOrAlias: string) => idOrAlias,
    listModels: () => [],
  };
  hostRegistries.add(registry);
  return registry;
}

/**
 * Whether `membrane` (membrane 0.8 Membrane; its TypeScript-private
 * `registry`, a pinned seam) carries hostMembraneRegistry().
 */
function hasHostRegistry(membrane: object): boolean {
  try {
    const registry = (membrane as { registry?: unknown }).registry;
    return typeof registry === 'object' && registry !== null && hostRegistries.has(registry);
  } catch {
    return false;
  }
}

/**
 * The Host declares that `membrane` sends through a supported log wrapper
 * (private-attempt-view.ts) and carries no request hook other than refusal
 * guards, so a private attempt's payloads reach no Host sink. A Membrane
 * without hostMembraneRegistry() is not registered (false): the pass is then
 * declined before anything is sent.
 */
export function registerPrivateAttemptView(membrane: object): boolean {
  if (!hasHostRegistry(membrane)) return false;
  supportedViews.add(membrane);
  return true;
}

export function isPrivateAttemptViewSupported(membrane: unknown): boolean {
  return typeof membrane === 'object' && membrane !== null && supportedViews.has(membrane);
}

const MEMBRANE_ERROR_TYPES: ReadonlySet<string> = new Set<MembraneErrorType>([
  'rate_limit', 'context_length', 'invalid_request', 'auth', 'server', 'network', 'timeout', 'abort', 'safety',
  'unsupported', 'unknown',
]);

const privateSafe = new WeakSet<object>();

/**
 * A finite stand-in for a stated wait that cannot end (NaN or +Infinity):
 * past the Date range from any instant, so AF's ProviderWaits (waitDeadline)
 * still holds it until released, as it holds the original.
 */
export const PRIVATE_RELEASE_ONLY_RETRY_AFTER_MS = Number.MAX_SAFE_INTEGER;

/**
 * The retry delay an observer receives, always a finite number or absent,
 * with AF's wait disposition (provider-waits.ts waitDeadline) unchanged:
 * - not a number: absent (no stated wait is recorded);
 * - a finite number: unchanged (AF rounds, clamps and treats an
 *   out-of-range end as release-only itself);
 * - -Infinity: 0 (already over, as AF treats any nonpositive wait);
 * - NaN or +Infinity: PRIVATE_RELEASE_ONLY_RETRY_AFTER_MS (held until
 *   released, never dropped or shortened).
 */
export function privateSafeRetryAfterMs(value: unknown): number | undefined {
  if (typeof value !== 'number') return undefined;
  if (Number.isFinite(value)) return value;
  if (value === Number.NEGATIVE_INFINITY) return 0;
  return PRIVATE_RELEASE_ONLY_RETRY_AFTER_MS;
}

function readField(error: unknown, key: string): unknown {
  try {
    return (error as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isErrorObject(error: unknown): error is Error {
  try {
    return error instanceof Error;
  } catch {
    return false;
  }
}

function validStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

/**
 * The private-safe form of a private attempt's provider error, for every
 * observer that sees it (credential monitor, AF stated-wait and hold
 * policy, the Host runner). Only validated classification is kept: a
 * MembraneError's `type` (from the closed set), `retryable`, `retryAfterMs`
 * (finite, see privateSafeRetryAfterMs), `httpStatus` (an HTTP status) and
 * `systemChangeRefused`, or, for any other thrown value, a valid
 * `httpStatus`/`status`. The message is fixed text built only from those
 * fields; no message, raw error, raw request, cause, stack, provider error
 * code or other field of the original is copied. A MembraneError stays a
 * MembraneError (by name, as AF recognises one), so a stated wait, a
 * retryable/terminal disposition and an auth classification behave as
 * before. Idempotent: an error this function returned is returned as is.
 */
export function privateSafeProviderError(error: unknown): Error {
  if (typeof error === 'object' && error !== null && privateSafe.has(error)) return error as Error;
  let safe: Error;
  const isMembrane = isErrorObject(error)
    && (error instanceof MembraneError || readField(error, 'name') === 'MembraneError');
  if (isMembrane) {
    const rawType = readField(error, 'type');
    const type: MembraneErrorType = typeof rawType === 'string' && MEMBRANE_ERROR_TYPES.has(rawType)
      ? rawType as MembraneErrorType
      : 'unknown';
    const retryableField = readField(error, 'retryable');
    const retryable = typeof retryableField === 'boolean' ? retryableField : false;
    const retryAfterField = readField(error, 'retryAfterMs');
    const retryAfterMs = privateSafeRetryAfterMs(retryAfterField);
    const httpStatus = validStatus(readField(error, 'httpStatus'));
    const systemChangeRefused = readField(error, 'systemChangeRefused') === true;
    safe = new MembraneError({
      type,
      retryable,
      // No raw error, request or provider code is carried.
      rawError: undefined,
      message: `private provider attempt failed (${type}${httpStatus !== undefined ? `, HTTP ${httpStatus}` : ''}` +
        `${retryAfterMs !== undefined ? `, retry-after ${String(retryAfterMs)}ms` : ''}); provider text withheld`,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(systemChangeRefused ? { systemChangeRefused: true } : {}),
    });
  } else {
    const status = validStatus(readField(error, 'httpStatus')) ?? validStatus(readField(error, 'status'));
    safe = new Error(
      `private provider attempt failed${status !== undefined ? ` (HTTP ${status})` : ''}; provider text withheld`,
    );
    safe.name = 'PrivateProviderAttemptError';
    if (status !== undefined) Object.assign(safe, { httpStatus: status, status });
  }
  // The stack would name this function, not the provider; it carries no text of the original.
  privateSafe.add(safe);
  return safe;
}

/** Mark a Host-authored error whose text is fixed (no provider or private text) as private-safe. */
export function markPrivateSafe<E extends Error>(error: E): E {
  privateSafe.add(error);
  return error;
}
