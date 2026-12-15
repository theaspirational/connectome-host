// AnthropicAdapter wrapper that appends each LLM call's RAW request, RAW
// response, and any error to a JSONL log file. Successful calls keep a
// compact request summary; the full raw request is retained only for
// refusals, anomalous responses and errors, where forensic inspection
// matters (a keepalive poke's only with full payloads: see below).
//
// "Raw" means the actual Anthropic API payload (post-buildRequest,
// including `thinking`, tool definitions in Anthropic shape, etc.) and the
// raw provider response — not the membrane-normalized intermediate.
//
// The summary also carries `effort` when the wire request set
// `output_config.effort`, so a reasoning_effort change is checkable here,
// and `lineage`, membrane's cache lineage key of the wire request (model,
// system and tools), which the call ledger measures cache gaps within. A
// call that fails before membrane builds its request names none, and a
// keepalive row names its receipt's key.
//
// One file per process lifetime (timestamped at construction). Each line is a
// JSON object with shape:
//   { type: 'call'|'error', kind: 'complete'|'stream'|'keepalive', timestamp, durationMs,
//     messageId?, requestId?, requestSummary, rawRequest?, rawResponse, anomaly?,
//     error?, errorType?, httpStatus?, providerErrorCode?, retryable?, errorChars?, truncated? }
// A failure's `error` is { name, message, stack } with its text bounded, or
// a non-Error's text. The request summary leaves out only the parts it
// can't read; a record whose response can't be read keeps only the head
// fields (summaryUnavailable: true). A keepalive row also carries
// `keepalive: { key, lane, startedAt }`: the lineage it refreshed, its
// lane, and when its send began. It keeps the replayed request only with
// full payloads on, whatever its outcome. Every line, newline included,
// stays within the shared 16 MiB UTF-8 cap: an oversized or unserializable
// record drops its raw request first, its raw response only if the line
// still doesn't fit, then its summaries, and `truncated` says what was
// dropped. Every step keeps `anomaly`, `messageId` and `requestId`.
//
// A complete() or stream() row also carries, when the provider response (or
// a failed call's error) exposes them, `messageId` (the provider's message
// id) and `requestId` (the provider's request id, the handle a provider needs
// to look a call up), so a call can be reported upstream without its
// content. Only this adapter's complete() and stream() rows do: keepalive
// rows, the Bedrock adapter's and the generic wrapper's don't.
//
// An anomalous response keeps its full raw request too, and its row carries
// `anomaly` (see responseAnomaly) plus one timestamped stderr line that
// says whether the row with the request was written, so the call can be
// replayed and reported. Anomalous: a response holding a client `tool_use`
// block whose stop reason is anything but 'tool_use'. The row is the
// provider's response as this adapter received it: membrane runs a round's
// complete calls when the provider stopped it with a literal `end_turn`
// (membrane#168), and none under any other reason or none.
//
// Private provider attempts (private-provider-attempt.ts, the opt-in native
// Memory Review) are honored on stream() for a native Messages request only
// (membrane's native formatter and tool mode); an XML-mode request and any
// complete() call are refused before anything is sent. An honored call is
// assembled as an ordinary stream call, except an effective adaptive thinking
// config keeps display 'omitted' and never opts into progress notes (binding,
// effort and identity unchanged). It is recorded head-only: { type, kind, timestamp,
// durationMs, private: true }, with no request, summary, ids, response,
// anomaly or error text; a read the gate failed for an unaccounted field adds
// only the fixed gateViolation and gateFailureSite codes. Its error observer (onProviderError, the credential
// monitor) receives only privateSafeProviderError's classification; it
// reaches no call-ledger observer (onCall), refusal alert or anomaly stderr
// line, and is not recorded as a cache-keepalive lineage, so no keepalive
// poke ever replays it.
//
// More conditions hold for an honored private call:
// - Its stream is read through PrivateMessagesGate (private-messages-gate.ts)
//   on the per-request SDK client membrane 0.8 builds for it
//   (`credentialSession`, a pinned seam this adapter hooks on itself at
//   construction): a silent SDK logger at level 'off' for that request
//   only (ANTHROPIC_LOG and the shared client untouched), and a strict
//   Messages event grammar whose first violation fails the call with fixed
//   text before the SDK or membrane sees, or prints anything about, that
//   event. Its message_delta reaches membrane only after a genuine
//   message_stop and the end of the stream. A client tool_use block fails
//   the call at its start. The read is bounded (bytes, line and event size,
//   block count, an overall and a post-message_stop deadline;
//   `privateReadLimits`, private-read-bounds.ts). Without the seam a private
//   attempt is refused before anything is sent.
// - The response membrane builds must match what the gate read: the same
//   provider stop_reason and block types in order, and no event membrane
//   kept as unhandled. Then the attempt's `completion` is set (Anthropic
//   Messages, the provider's own stop_reason); otherwise the call fails.
// - Its response's input-transformation report must be one membrane's
//   round report places (thinking_dropped / thinking_mismatch_allowed, read
//   from the message_start and message_delta events). Any other kind, or a
//   report that cannot be read, counts on the attempt (unaccountedInput) and
//   the round proves no exposure.

import type { PrivateFailureReason, ScreenedPilotHtml } from './screened-pilot-html.js';
import type { FictionalPilotCapture } from './fictional-pilot-capture.js';
import {
  currentPrivateProviderAttempt,
  markPrivateSafe,
  carriesEvery,
  onlyPlacedInputTransformations,
  privateCallCause,
  privateSafeProviderError,
  reportedInputTransformations,
  type ReportedInputTransformation,
  refusePrivateAttempt,
} from './private-provider-attempt.js';
import {
  installPrivateMessagesSessionHook,
  PrivateMessagesGate,
  withPrivateMessagesGate,
  type PrivateMessagesCompletion,
  type UnaccountedFieldSite,
} from './private-messages-gate.js';
import type { PrivateReadLimits } from './private-read-bounds.js';
import { AnthropicAdapter, cacheLineageKey, MembraneError } from '@animalabs/membrane';
import type {
  ProviderRequest,
  ProviderResponse,
  ProviderRequestOptions,
  StreamCallbacks,
  KeepaliveCall,
} from '@animalabs/membrane';
import { appendFileSync } from 'node:fs';
import type { PilotReviewItinerary } from './pilot-review-itinerary.js';
import { PILOT_GATE_BASE_URL } from './pilot-messages-wire.js';
import { parseLoggedCall, summarizeCacheControls, type ProviderCallRecord } from './call-ledger.js';
import { describeErrorObject } from './logging-error-fields.js';
import { serializeRecordOutcome, type RecordKept } from './logging-record.js';

export type ReasoningGetter = () => {
  enabled: boolean;
  budgetTokens: number;
  display?: 'summarized' | 'omitted';
  effort?: 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
};

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** Whether `model` accepts `output_config.effort` at `level`. An unsupported
 *  effort is a 400 on every turn — and the agent would have no turn left to
 *  undo the setting with — so anything not known to accept it is dropped.
 *  Opus 4.5 takes low/medium/high only; the 4.6 pair adds max; xhigh arrived
 *  with Opus 4.7. Sonnet 4.5, Haiku 4.5 and older reject the parameter. A
 *  level outside the known set (a corrupt or outdated saved setting) is never
 *  sent, whatever the model. */
export function modelAcceptsEffort(model: string, level: EffortLevel): boolean {
  if (!(EFFORT_LEVELS as readonly string[]).includes(level)) return false;
  if (/claude-opus-4-5/.test(model)) return level === 'low' || level === 'medium' || level === 'high';
  if (/claude-(opus|sonnet)-4-6/.test(model)) return level !== 'xhigh';
  return /claude-(fable|mythos)-|claude-opus-(4-[7-9]|[5-9])|claude-sonnet-[5-9]/.test(model);
}
/** Whether `model` accepts `thinking: { type: 'adaptive' }`. Adaptive
 *  thinking arrived with the 4.6 pair; Haiku 4.5, Sonnet 4.5, Opus 4.5 and
 *  older reject it with a 400 ("adaptive thinking is not supported on this
 *  model"). */
export function modelAcceptsAdaptiveThinking(model: string): boolean {
  return /claude-(fable|mythos)-|claude-opus-(4-[6-9]|[5-9])|claude-sonnet-(4-6|[5-9])|claude-haiku-5-5(?!\d|-\d{1,2}(?!\d))/.test(model);
}

/** Whether `model` returns the notes it writes between tool calls ("found X,
 *  checking Y next") as signed `thinking` blocks instead of `text`, and
 *  accepts `thinking.display: 'updates'` to get their text back: Fable 5 and
 *  5.1, Mythos 5.1, Opus 5.5 and Sonnet 5.5 (Anthropic's migration docs; on
 *  Opus 5.5 and Sonnet 5.5, notes longer than a sentence or two). Thinking
 *  can't be turned off on any of them, and under the default display
 *  ('omitted') those notes come back empty. A later model isn't assumed to
 *  accept 'updates': an unaccepted display is a 400 on every turn, the same
 *  fail-safe posture as modelAcceptsEffort. So the ID may go on with a dated
 *  snapshot (`-20260301`, `@20260301`) or a suffix such as the 1M-context
 *  marker ([1m]), but not with a version: a digit (`opus-5-50`) or a hyphen
 *  and one or two digits (`fable-5-2`, `fable-5-10`). */
export function modelReturnsNotesInThinking(model: string): boolean {
  return /claude-(fable-5(-1)?|mythos-5-1|opus-5-5|sonnet-5-5)(?!\d|-\d{1,2}(?!\d))/.test(model);
}

/** What a model does with its signed thinking (anima-research/context-manager#155). */
export interface ModelThinking {
  /** A reply's thinking is bound to the request it was minted in: in a later
   *  request whose earlier conversation or head (system text, tools, model)
   *  differs, an enforcing account refuses the block, and others drop it. */
  binds: boolean;
  /** It takes `block_binding: { prefix_mismatch_behavior: 'drop_block' }`,
   *  which has the provider drop such a block rather than refuse the request. */
  dropBlock: boolean;
  /** It thinks, minting signed thinking, when a request carries no thinking
   *  config. */
  thinksWithoutConfig: boolean;
  /** The provider's own refusal of a longer prompt showed its context window. */
  windowShownByRefusal?: true;
}

const BINDS_WITH_CONTROL: ModelThinking = { binds: true, dropBlock: true, thinksWithoutConfig: true, windowShownByRefusal: true };
const BINDS_WITHOUT_CONTROL: ModelThinking = { binds: true, dropBlock: false, thinksWithoutConfig: true };
const THINKS_UNBOUND: ModelThinking = { binds: false, dropBlock: false, thinksWithoutConfig: true };
const NEITHER: ModelThinking = { binds: false, dropBlock: false, thinksWithoutConfig: false };
const UNREACHED: ModelThinking = { binds: true, dropBlock: false, thinksWithoutConfig: false };

const MODEL_THINKING: ReadonlyArray<readonly [string, ModelThinking]> = [
  ['fable-5-1', BINDS_WITH_CONTROL],
  ['opus-5-5', BINDS_WITH_CONTROL],
  ['sonnet-5-5', BINDS_WITH_CONTROL],
  ['haiku-5-5', BINDS_WITH_CONTROL],
  // Membrane's changelog records the Mythos family refusing thinking configs
  // with a 400, so it isn't sent the control untried.
  ['mythos-5-1', BINDS_WITHOUT_CONTROL],
  ['mythos-5', BINDS_WITHOUT_CONTROL],
  ['mythos-preview', BINDS_WITHOUT_CONTROL],
  ['fable-5', THINKS_UNBOUND],
  ['opus-5', THINKS_UNBOUND],
  ['sonnet-5', THINKS_UNBOUND],
  ['opus-4-8', NEITHER],
  ['opus-4-7', NEITHER],
  ['opus-4-6', NEITHER],
  ['opus-4-5', NEITHER],
  ['sonnet-4-6', NEITHER],
  ['sonnet-4-5', NEITHER],
  ['haiku-4-5', NEITHER],
  ['opus-4-1', NEITHER],
  ['opus-4-0', NEITHER],
  ['opus-4', NEITHER],
  ['sonnet-4-0', NEITHER],
  ['sonnet-4', NEITHER],
];
const MODEL_THINKING_PATTERNS = MODEL_THINKING.map(
  ([name, facts]) => [new RegExp(`claude-${name}(?!\\d|-\\d{1,2}(?!\\d))`), facts] as const,
);

export function modelThinking(model: string): ModelThinking {
  const id = model.toLowerCase().replace(/(\d)\.(\d)/g, '$1-$2');
  if (!/(^|[/.:])claude-/.test(id)) return NEITHER;
  // Before Claude 4, Anthropic's ids named the version before the family
  // (claude-3-5-sonnet, claude-2-1, Bedrock's claude-v2), or were Instant.
  if (/(^|[/.:])claude-([1-3]|v[12]|instant)(?!\d)/.test(id)) return NEITHER;
  return MODEL_THINKING_PATTERNS.find(([pattern]) => pattern.test(id))?.[1] ?? UNREACHED;
}

const DROP_BLOCK = { prefix_mismatch_behavior: 'drop_block' } as const;
export type ProviderCallObserver = (record: ProviderCallRecord) => void;

/** Exact first-system-block identity Anthropic requires on subscription
 *  (sk-ant-oat…) OAuth traffic. Any other first block — including this text
 *  with a suffix appended in the SAME block — is rejected with a masked 429
 *  rate_limit_error; this block followed by arbitrary persona blocks is
 *  accepted (the mechanism the Agent SDK's system-prompt-append uses). */
const OAUTH_SYSTEM_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

function guarded<T>(get: () => T): T | undefined {
  try { return get(); } catch { return undefined; }
}

function envFlag(value: string | undefined, name = 'LLM_CALLS_FULL_PAYLOADS'): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return true;
  if (!['', '0', 'false', 'off', 'no'].includes(normalized)) {
    console.error(
      `[llm-calls] ${name}=${JSON.stringify(value)} is not a recognized value — ` +
        `treating as DISABLED (fail-closed). Use ${name}=1 (or true) to enable.`,
    );
  }
  return false;
}

/** A response the provider shaped inconsistently, as its llm-calls row names it. */
export interface ResponseAnomaly {
  kind: 'tool_use_with_stop_reason';
  /** The stop reason membrane acts on: the raw response's when it names
   *  one, otherwise membrane's normalized one, which defaults a missing
   *  reason to 'end_turn' on complete() and stream() alike. Null only when
   *  neither names one. */
  stopReason: string | null;
  /** The provider's own terminal reason, before any default was applied:
   *  null when the provider reported none (a defaulted `end_turn` then
   *  reads as stopReason 'end_turn', providerStopReason null, on both
   *  paths). Absent when the response doesn't say. */
  providerStopReason?: string | null;
  /** Names of the response's client tool_use blocks, in order. */
  toolNames: string[];
}

/**
 * Whether a provider response is anomalous. A client `tool_use` block under
 * any stop reason but 'tool_use' is one: the provider asked for no tool
 * round. That includes `max_tokens` and `refusal` (a call cut off
 * mid-input) as well as `end_turn`, `stop_sequence` and a missing reason,
 * since such a call is worth a replayable record whatever stopped it.
 * Membrane runs a round's complete calls when the provider stopped it with
 * a literal `end_turn` (membrane#168). This reads the provider's response
 * as the adapter returns it, before membrane decides. Server-side tool
 * blocks (`server_tool_use`) are not client calls and don't count. Reading
 * never throws.
 */
export function responseAnomaly(response: unknown): ResponseAnomaly | undefined {
  return guarded(() => {
    const r = response as {
      content?: unknown;
      stopReason?: unknown;
      providerStopReason?: unknown;
      raw?: { content?: unknown; stop_reason?: unknown } | null;
    } | null | undefined;
    if (!r || typeof r !== 'object') return undefined;
    const raw = r.raw && typeof r.raw === 'object' ? r.raw : undefined;
    const blocks = Array.isArray(raw?.content) ? raw!.content as unknown[]
      : Array.isArray(r.content) ? r.content as unknown[] : [];
    const toolNames = blocks
      .filter((b): b is { type: string; name?: unknown } =>
        !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_use')
      .map((b) => (typeof b.name === 'string' ? b.name : '?'));
    // The raw response's reason when it names one; otherwise membrane's
    // normalized one. complete()'s raw response is the API message, whose
    // stop_reason is null when the provider sent none, while stream()'s raw
    // carries membrane's defaulted 'end_turn': reading on to the normalized
    // reason gives both paths 'end_turn' for the same case.
    const rawStop = typeof raw?.stop_reason === 'string' ? raw.stop_reason : r.stopReason;
    const stopReason = typeof rawStop === 'string' ? rawStop : null;
    if (toolNames.length === 0 || stopReason === 'tool_use') return undefined;
    const anomaly: ResponseAnomaly = { kind: 'tool_use_with_stop_reason', stopReason, toolNames };
    if ('providerStopReason' in r) {
      anomaly.providerStopReason = typeof r.providerStopReason === 'string' ? r.providerStopReason : null;
    }
    return anomaly;
  });
}

/** The provider's message id and request id, where the response exposes
 *  them: membrane's raw response (the API message on complete(), whose
 *  request id the SDK attaches as `_request_id`), or fields a provider
 *  adapter adds (`request_id`, `requestId`). Each is a non-empty string or
 *  absent. Reading never throws. */
export function responseIds(response: unknown): { messageId?: string; requestId?: string } {
  const out: { messageId?: string; requestId?: string } = {};
  guarded(() => {
    const r = response as { raw?: Record<string, unknown> | null; requestId?: unknown } | null | undefined;
    const raw = r?.raw && typeof r.raw === 'object' ? r.raw : undefined;
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
    const messageId = str(raw?.id);
    const requestId = str(raw?.request_id) ?? str(raw?.requestId) ?? str(raw?._request_id) ?? str(r?.requestId);
    if (messageId) out.messageId = messageId;
    if (requestId) out.requestId = requestId;
  });
  return out;
}

/** The provider's request id a failed call's error carries, where it does:
 *  the error itself (`requestID`, `request_id`, `requestId`) or, for a
 *  membrane error, the provider SDK error it wraps (`rawError`), including
 *  its `request-id` response header. A non-empty string or undefined.
 *  Reading never throws. */
export function errorRequestId(error: unknown): string | undefined {
  return guarded(() => {
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
    const fromObject = (o: unknown): string | undefined => {
      if (!o || typeof o !== 'object') return undefined;
      const e = o as { requestID?: unknown; request_id?: unknown; requestId?: unknown; _request_id?: unknown; headers?: unknown };
      const direct = guarded(() => str(e.requestID) ?? str(e.request_id) ?? str(e.requestId) ?? str(e._request_id));
      if (direct) return direct;
      return guarded(() => {
        const h = e.headers as { get?: (name: string) => unknown } & Record<string, unknown> | null | undefined;
        if (!h || typeof h !== 'object') return undefined;
        return typeof h.get === 'function' ? str(h.get('request-id')) : str(h['request-id']);
      });
    };
    return fromObject(error) ?? fromObject((error as { rawError?: unknown } | null | undefined)?.rawError);
  });
}

export type LogOutcome =
  | { written: true; kept: RecordKept; truncated?: string }
  | { written: false; error: string };

function requestFate(saved: LogOutcome | undefined, requestCaptured: boolean): string {
  if (!requestCaptured) return 'no request was captured for this call';
  if (!saved) return 'full request kept in this call\'s llm-calls row';
  if (!saved.written) return `request could not be saved: the llm-calls write failed (${saved.error})`;
  if (saved.kept === 'whole') return 'full request kept in this call\'s llm-calls row';
  return `request not kept: ${saved.truncated ?? saved.kept}`;
}

export function anomalyLogLine(
  timestamp: string,
  kind: 'complete' | 'stream',
  model: unknown,
  anomaly: ResponseAnomaly,
  ids: { messageId?: string; requestId?: string },
  saved?: LogOutcome,
  requestCaptured = true,
): string {
  const provider = anomaly.providerStopReason === undefined ? ''
    : ` (provider: ${anomaly.providerStopReason ?? 'none'})`;
  const fate = anomaly.stopReason === 'end_turn' || anomaly.stopReason === null
    ? 'membrane with membrane#168 may have run these calls; earlier membrane drops them'
    : 'membrane runs no calls under this stop reason';
  return `[llm-calls] ${timestamp} ANOMALY tool_use with stop_reason=${anomaly.stopReason ?? 'none'}${provider}`
    + ` kind=${kind} model=${typeof model === 'string' ? model : '?'}`
    + ` tools=${anomaly.toolNames.join(',') || '-'}`
    + (ids.requestId ? ` request=${ids.requestId}` : '')
    + (ids.messageId ? ` message=${ids.messageId}` : '')
    + ` — provider response; ${fate} — ${requestFate(saved, requestCaptured)}`;
}

export interface OffPathRefusal {
  kind: 'complete';
  category?: string;
  model: string;
  messages: number;
  inputTokens: number;
}

export function offPathRefusalAlert(info: OffPathRefusal): {
  kind: 'refusal-offpath';
  message: string;
  data: Record<string, unknown>;
} {
  const category = info.category ?? 'unknown';
  const size = `~${Math.round(info.inputTokens / 1000)}k tok`;
  const message = `off-path refusal (category=${category}) on a ${info.messages}-message complete() call ` +
    `(${size}) — likely compression/summarizer`;
  const { kind: call, ...rest } = info;
  return { kind: 'refusal-offpath', message, data: { call, ...rest } };
}

export class LoggingAnthropicAdapter extends AnthropicAdapter {
  private readonly logPath: string;
  private readonly getReasoning?: ReasoningGetter;
  private readonly onCall?: ProviderCallObserver;
  private readonly oauthMode: boolean;
  /** LLM_CALLS_FULL_PAYLOADS=1 (or true, in any case): retain the full raw
   *  request on EVERY call, not just refusals/errors, within the 16 MiB a log
   *  line may take. Costs disk. */
  private readonly fullPayloads: boolean = envFlag(process.env.LLM_CALLS_FULL_PAYLOADS);

  constructor(
    config: ConstructorParameters<typeof AnthropicAdapter>[0],
    logPath: string,
    getReasoning?: ReasoningGetter,
    onCall?: ProviderCallObserver,
    private readonly pilot?: PilotReviewItinerary,
    private readonly screenedHtml?: ScreenedPilotHtml,
    private readonly stageReviewText?: (content: unknown) => void,
    private readonly fictionalCapture?: FictionalPilotCapture,
  ) {
    // The background replay bypasses complete/stream by design. Observe its
    // terminal receipt instead of rebuilding or re-sending the cached payload.
    let observeKeepalive: ((call: KeepaliveCall) => void) | undefined;
    const callerOnCall = config?.cacheKeepalive?.onCall;
    super({
      ...config,
      cacheKeepalive: {
        ...config?.cacheKeepalive,
        onCall(call) {
          try { observeKeepalive?.(call); } catch { }
          // Membrane isolates sync errors and returned promise rejections. The
          // caller's observer runs with the `this` membrane gives this one, as
          // it did when membrane called it directly.
          return callerOnCall?.call(this, call);
        },
      },
    });
    observeKeepalive = (call) => this.logKeepaliveCall(call);
    // A private attempt's request is never kept as a lineage snapshot: the
    // background poke would replay it later, outside the attempt. Membrane
    // records from within the stream call, in its async context.
    const keepalive = this.cacheKeepalive;
    if (keepalive) {
      const record = keepalive.record.bind(keepalive);
      keepalive.record = (...args: Parameters<typeof record>): void => {
        if (currentPrivateProviderAttempt() !== undefined) return;
        record(...args);
      };
    }
    // A private attempt's stream is read through PrivateMessagesGate on the
    // per-request client (private-messages-gate.ts); ordinary calls are not
    // affected unless the Pilot is selected. The Pilot refuses a session
    // without a guarded stream and disables any use of the shared SDK fetch.
    this.privateReaderSeam = installPrivateMessagesSessionHook(this, pilot ? () => pilot.refuse() : undefined);
    if (pilot && (!this.privateReaderSeam || this.cacheKeepalive ||
        !config?.apiKey || config.authToken !== undefined || config.credentials || config.dynamicHeaders ||
        config.baseURL !== PILOT_GATE_BASE_URL)) pilot.refuse();
    this.logPath = logPath;
    this.getReasoning = getReasoning;
    this.onCall = onCall;
    this.oauthMode = Boolean(config?.authToken);
    if (pilot) {
      const base = (this as unknown as { client?: { fetch?: unknown; logLevel?: string; maxRetries?: number } }).client;
      if (typeof base?.fetch !== 'function') return pilot.refuse();
      base.fetch = async () => pilot.refuse();
      base.logLevel = 'off';
      base.maxRetries = 0;
    }
  }

  /** Whether the pinned per-request session seam was found (else private attempts are refused before sending). */
  private readonly privateReaderSeam: boolean;

  /**
   * Resource bounds for this adapter's private Messages reads (fields not
   * given keep DEFAULT_PRIVATE_READ_LIMITS, private-read-bounds.ts).
   */
  privateReadLimits: Partial<PrivateReadLimits> | undefined;

  /** Whether a private provider attempt can be honored by this adapter (on a native Messages stream). */
  get supportsPrivateAttempts(): boolean {
    return this.privateReaderSeam;
  }

  private withOAuthIdentity(request: ProviderRequest): ProviderRequest {
    if (!this.oauthMode) return request;
    const sys = request.system;
    const blocks: unknown[] =
      typeof sys === 'string' && sys.length > 0
        ? [{ type: 'text', text: sys }]
        : Array.isArray(sys) ? sys : [];
    const first = blocks[0] as { type?: string; text?: string } | undefined;
    if (first?.type === 'text' && first.text === OAUTH_SYSTEM_IDENTITY) return request;
    return {
      ...request,
      system: [{ type: 'text', text: OAUTH_SYSTEM_IDENTITY }, ...blocks],
    };
  }

  /** The Anthropic adapter forwards provider-specific params carried in
   *  `request.extra`. */
  private withReasoning(request: ProviderRequest): ProviderRequest {
    const r = this.getReasoning?.();
    if (!r || !r.enabled) return request;
    if (!modelAcceptsAdaptiveThinking(request.model)) {
      if (!this.warnedThinking.has(request.model)) {
        this.warnedThinking.add(request.model);
        console.error(
          `[reasoning] ${request.model} does not accept adaptive thinking — not sent ` +
            `(reasoning stays enabled for models that do).`,
        );
      }
      return request;
    }
    // Use ADAPTIVE thinking, not the legacy { type:'enabled', budget_tokens }
    // form. Current Anthropic models (opus-4-6/4-7/4-8, …) reject the legacy
    // form with: `"thinking.type.enabled" is not supported for this model.
    // Use "thinking.type.adaptive"`. Under adaptive the model sizes its own
    // thinking, so `budgetTokens` is no longer sent.
    //
    // `display`: models 4.7+ default to 'omitted' (empty `thinking` text,
    // signature only).
    return {
      ...request,
      extra: {
        ...request.extra,
        thinking: { type: 'adaptive', display: r.display ?? 'summarized' },
      },
    };
  }

  /** Membrane applies request.extra after the config it builds, so the
   *  reasoning setting's config replaces that one whole, control included:
   *  this step runs after withReasoning. With no thinking config, a model that
   *  thinks anyway is sent an adaptive 'omitted' config to carry the control:
   *  membrane sends none there. Needs membrane >= 0.7.0, which adds the
   *  `thinking-binding-controls-2026-08-01` beta whenever the body carries
   *  the control. */
  private withBinding(request: ProviderRequest): ProviderRequest {
    const facts = modelThinking(request.model);
    if (!facts.binds || !facts.dropBlock) return request;
    const extraThinking = (request.extra as { thinking?: unknown } | undefined)?.thinking;
    const current = (extraThinking ?? request.thinking) as Record<string, unknown> | null | undefined;
    let thinking: Record<string, unknown>;
    if (current) {
      const type = current.type ?? 'enabled';
      if (type !== 'adaptive' && type !== 'enabled') return request;
      if (current.block_binding !== undefined && current.block_binding !== null) return request;
      thinking = { ...current, block_binding: DROP_BLOCK };
    } else {
      if (!facts.thinksWithoutConfig) return request;
      thinking = { type: 'adaptive', display: 'omitted', block_binding: DROP_BLOCK };
    }
    return { ...request, extra: { ...request.extra, thinking } };
  }

  /** Needs membrane >= 0.7.0, which adds the
   *  `thinking-display-updates-2026-08-18` beta whenever the body it sends asks
   *  for 'updates'; without the beta the API refuses the value. */
  private withProgressNotes(request: ProviderRequest): ProviderRequest {
    if (!modelReturnsNotesInThinking(request.model)) return request;
    const extraThinking = (request.extra as { thinking?: unknown } | undefined)?.thinking;
    const current = (extraThinking ?? request.thinking) as Record<string, unknown> | null | undefined;
    if (current) {
      const type = current.type ?? 'enabled';
      if (type !== 'adaptive' && type !== 'enabled') return request;
      if (current.display === 'summarized' || current.display === 'updates') return request;
    }
    return {
      ...request,
      extra: {
        ...request.extra,
        thinking: { ...(current ?? { type: 'adaptive' }), display: 'updates' },
      },
    };
  }

  /** Private Review needs signed carriers, not progress text. Only change
   *  the display of an existing adaptive config; legacy/disabled configs
   *  and explicit beta policy are outside this override. extra wins on the
   *  wire, just as it does for binding and ordinary progress notes. */
  private withPrivateThinkingDisplay(request: ProviderRequest): ProviderRequest {
    const current = ((request.extra as { thinking?: unknown } | undefined)?.thinking
      ?? request.thinking) as Record<string, unknown> | null | undefined;
    if (current?.type !== 'adaptive') return request;
    return {
      ...request,
      extra: { ...request.extra, thinking: { ...current, display: 'omitted' } },
    };
  }

  private withEffort(request: ProviderRequest): ProviderRequest {
    const effort = this.getReasoning?.()?.effort;
    if (!effort || effort === 'default') return request;
    if (!modelAcceptsEffort(request.model, effort)) {
      const key = `${request.model}:${effort}`;
      if (!this.warnedEffort.has(key)) {
        this.warnedEffort.add(key);
        console.error(
          `[reasoning-effort] ${request.model} does not accept effort=${effort} — not sent ` +
            `(reasoning_effort stays set; the model default applies).`,
        );
      }
      return request;
    }
    const existing = (request.extra as { output_config?: Record<string, unknown> } | undefined)?.output_config;
    return {
      ...request,
      extra: {
        ...request.extra,
        output_config: { ...existing, effort },
      },
    };
  }

  private readonly warnedEffort = new Set<string>();
  private readonly warnedThinking = new Set<string>();

  private log(record: Record<string, unknown>): LogOutcome {
    try {
      const { line, kept, truncated } = serializeRecordOutcome(record);
      appendFileSync(this.logPath, line);
      return truncated === undefined ? { written: true, kept } : { written: true, kept, truncated };
    } catch (err) {
      const message = guarded(() => (err instanceof Error ? err.message : String(err)));
      return { written: false, error: typeof message === 'string' && message ? message.slice(0, 200) : 'unknown error' };
    }
  }

  /** One row per timer-driven send, including SDK retries, with terminal usage. */
  private logKeepaliveCall(call: KeepaliveCall): void {
    const raw = call.request;
    const cache = summarizeCacheControls(raw);
    const response = call.outcome === 'success' ? call.response : undefined;
    const errorFields = call.outcome === 'error' ? describeErrorObject(call.error, true) : undefined;
    const effort = (raw.output_config as { effort?: unknown } | undefined)?.effort;
    const record: Record<string, unknown> = {
      type: call.outcome === 'success' ? 'call' : 'error',
      kind: 'keepalive',
      timestamp: new Date(call.startedAt + call.durationMs).toISOString(),
      durationMs: call.durationMs,
      keepalive: { key: call.key, lane: call.lane, startedAt: call.startedAt },
      requestSummary: {
        model: raw.model,
        maxTokens: raw.max_tokens,
        messages: Array.isArray(raw.messages) ? raw.messages.length : 0,
        tools: Array.isArray(raw.tools) ? raw.tools.length : 0,
        ...(typeof effort === 'string' ? { effort } : {}),
        cacheBreakpoints: cache.count,
        cacheTtls: cache.ttls,
        lineage: call.key,
      },
      rawRequest: this.fullPayloads ? raw : undefined,
      ...(response ? { rawResponse: response } : {}),
      ...errorFields,
    };
    this.log(record);
    // membrane pokes an idle lineage for a day after its last real request by
    // default (cacheKeepalive.maxIdleHours).
    try {
      if (call.outcome === 'error') this.onProviderError?.(call.error, 'keepalive');
      else this.onProviderSuccess?.('keepalive');
    } catch { }
    const observed = parseLoggedCall(record);
    if (observed) this.onCall?.(observed);
  }

  private requestSummary(request: ProviderRequest, rawRequest: unknown): Record<string, unknown> {
    const cache = rawRequest ? guarded(() => summarizeCacheControls(rawRequest)) : undefined;
    const effort = guarded(() => (rawRequest as { output_config?: { effort?: unknown } } | null | undefined)?.output_config?.effort);
    // membrane's key for the request's cache lineage (model, system and
    // tools), which the keepalive names a poke's lineage by: membrane records
    // the lineage from the same request it hands onRequest.
    const lineage = rawRequest && typeof rawRequest === 'object'
      ? guarded(() => cacheLineageKey(rawRequest as Record<string, unknown>))
      : undefined;
    return {
      model: guarded(() => request.model),
      maxTokens: guarded(() => request.maxTokens),
      messages: guarded(() => request.messages.length),
      tools: guarded(() => request.tools?.length ?? 0),
      ...(typeof effort === 'string' ? { effort } : {}),
      ...(cache ? { cacheBreakpoints: cache.count, cacheTtls: cache.ttls } : {}),
      ...(typeof lineage === 'string' ? { lineage } : {}),
    };
  }

  /**
   * Agent turns stream, and agent-framework reports their refusals itself
   * (noteRefusal), so this fires only for complete().
   */
  onRefusal?: (info: OffPathRefusal) => void;

  onProviderError?: (error: unknown, kind: 'complete' | 'stream' | 'keepalive') => void;
  onProviderSuccess?: (kind: 'complete' | 'stream' | 'keepalive') => void;

  private observeCall(
    kind: 'complete' | 'stream',
    timestamp: string,
    durationMs: number,
    request: ProviderRequest,
    summary: Record<string, unknown>,
    outcome: { response: ProviderResponse } | { error: unknown },
    errorText: string | undefined,
  ): void {
    try {
      if ('error' in outcome) this.onProviderError?.(outcome.error, kind);
      else this.onProviderSuccess?.(kind);
    } catch { }
    const response = 'response' in outcome ? outcome.response : undefined;
    const raw0 = (response as { raw?: { stop_reason?: string; stop_details?: { category?: string } } } | undefined)?.raw;
    if (kind === 'complete' && raw0?.stop_reason === 'refusal' && this.onRefusal) {
      try {
        this.onRefusal({
          kind,
          category: raw0.stop_details?.category,
          model: request.model,
          messages: request.messages.length,
          inputTokens: (response?.usage.inputTokens ?? 0) + (response?.usage.cacheReadTokens ?? 0)
            + (response?.usage.cacheCreationTokens ?? 0),
        });
      } catch { }
    }
    if (!this.onCall) return;
    const raw = (response as { raw?: Record<string, unknown> } | undefined)?.raw;
    const rawUsage = raw?.usage as Record<string, unknown> | undefined;
    const cacheCreation = rawUsage?.cache_creation as Record<string, unknown> | undefined;
    const finite = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    const text = (value: unknown): string | undefined =>
      typeof value === 'string' && value.length > 0 ? value : undefined;
    try {
      this.onCall({
        timestamp,
        kind,
        durationMs,
        model: typeof summary.model === 'string' ? summary.model : '',
        messages: typeof summary.messages === 'number' ? summary.messages : 0,
        inputTokens: response?.usage.inputTokens ?? 0,
        outputTokens: response?.usage.outputTokens ?? 0,
        cacheReadTokens: response?.usage.cacheReadTokens ?? 0,
        cacheWriteTokens: response?.usage.cacheCreationTokens ?? 0,
        cacheWrite5mTokens: finite(cacheCreation?.ephemeral_5m_input_tokens),
        cacheWrite1hTokens: finite(cacheCreation?.ephemeral_1h_input_tokens),
        cacheWriteBucketsAuthoritative: cacheCreation !== undefined,
        inferenceGeo: text(rawUsage?.inference_geo) ?? text(raw?.inference_geo),
        serviceTier: text(rawUsage?.service_tier) ?? text(raw?.service_tier),
        cacheBreakpoints: summary.cacheBreakpoints as number | undefined,
        cacheTtls: summary.cacheTtls as string[] | undefined,
        stopReason: response?.stopReason,
        error: errorText,
        lineage: text(summary.lineage),
      });
    } catch {
    }
  }

  private retainedRawRequest(
    response: ProviderResponse,
    rawRequest: unknown,
    anomaly: ResponseAnomaly | undefined = responseAnomaly(response),
  ): unknown {
    if (this.fullPayloads) return rawRequest;
    const raw = (response as { raw?: { stop_reason?: string } }).raw;
    return raw?.stop_reason === 'refusal' || anomaly ? rawRequest : undefined;
  }

  private captureRawRequest(
    options: ProviderRequestOptions | undefined,
    sink: { rawRequest: unknown },
  ): ProviderRequestOptions {
    const callerOnRequest = options?.onRequest;
    return {
      ...options,
      onRequest: (req: unknown) => {
        sink.rawRequest = req;
        try { callerOnRequest?.(req as never); } catch { }
      },
    } as ProviderRequestOptions;
  }

  private recordCall(
    kind: 'complete' | 'stream',
    request: ProviderRequest,
    t0: number,
    rawRequest: unknown,
    outcome: { response: ProviderResponse } | { error: unknown },
  ): void {
    try {
      const timestamp = new Date().toISOString();
      const durationMs = Date.now() - t0;
      const errorFields = 'error' in outcome ? describeErrorObject(outcome.error, true) : undefined;
      const summary = this.requestSummary(request, rawRequest);
      const head = { type: errorFields ? 'error' : 'call', kind, timestamp, durationMs };
      const anomaly = 'response' in outcome ? responseAnomaly(outcome.response) : undefined;
      const errorId = 'error' in outcome ? errorRequestId(outcome.error) : undefined;
      const ids = 'response' in outcome ? responseIds(outcome.response) : errorId ? { requestId: errorId } : {};
      let record: Record<string, unknown>;
      try {
        record = 'response' in outcome
          ? {
              ...head,
              ...ids,
              requestSummary: summary,
              rawRequest: this.retainedRawRequest(outcome.response, rawRequest, anomaly),
              rawResponse: (outcome.response as { raw?: unknown }).raw ?? null,
              ...(anomaly ? { anomaly } : {}),
            }
          : { ...head, ...ids, requestSummary: summary, rawRequest, ...errorFields };
      } catch {
        record = { ...head, ...ids, summaryUnavailable: true, ...errorFields };
      }
      const saved = this.log(record);
      if (anomaly) {
        try {
          const captured = rawRequest !== null && rawRequest !== undefined;
          console.error(anomalyLogLine(timestamp, kind, summary.model, anomaly, ids, saved, captured));
        } catch { }
      }
      try {
        const error = errorFields?.error;
        const errorText = error === undefined ? undefined
          : typeof error === 'string' ? error : (error as { message: string }).message;
        this.observeCall(kind, timestamp, durationMs, request, summary, outcome, errorText);
      } catch { }
    } catch {
    }
  }

  private observeOrdinary(kind: 'complete' | 'stream', request: ProviderRequest) {
    if (this.fictionalCapture) return this.fictionalCapture.start('Ordinary', kind, request);
    try { return this.screenedHtml?.ordinary(kind, request); } catch { return undefined; }
  }

  override async complete(
    request: ProviderRequest,
    options?: ProviderRequestOptions,
  ): Promise<ProviderResponse> {
    this.pilot?.refuse();
    refusePrivateAttempt('LoggingAnthropicAdapter');
    const observe = this.observeOrdinary('complete', request);
    const t0 = Date.now();
    const effective = this.withOAuthIdentity(this.withReasoning(request));
    const sink: { rawRequest: unknown } = { rawRequest: null };
    const wrapped = this.captureRawRequest(options, sink);
    let response: ProviderResponse;
    try {
      response = await super.complete(effective, wrapped);
    } catch (err) {
      try { observe?.(); } catch { }
      this.recordCall('complete', request, t0, sink.rawRequest, { error: err });
      throw err;
    }
    try { observe?.(response); } catch { }
    this.recordCall('complete', request, t0, sink.rawRequest, { response });
    return response;
  }

  override async stream(
    request: ProviderRequest,
    callbacks: StreamCallbacks,
    options?: ProviderRequestOptions,
  ): Promise<ProviderResponse> {
    // Read once, at call time, in the caller's async context.
    const attempt = currentPrivateProviderAttempt();
    const pilot = this.pilot;
    const pilotClaim = pilot?.claim(attempt !== undefined);
    const pilotFetch = pilotClaim && ((inner: typeof fetch) =>
      pilotClaim(inner, () => currentPrivateProviderAttempt() === attempt));
    if (pilot && (options?.requestContext?.formatterName !== 'native' ||
        options.requestContext.toolMode !== 'native' || options.requestContext.toolsDeclared ||
        options.requestContext.requiresAssistantPrefill)) pilot.refuse();
    const normalReview = !pilot && attempt && /^native-review round [0-9]+$/.test(attempt.label);
    const observeFictionalReview = normalReview
      ? this.fictionalCapture?.start('Native Review', 'stream', request)
      : undefined;
    if (attempt) {
      const context = options?.requestContext;
      if (context?.formatterName !== 'native' || context.toolMode !== 'native') {
        refusePrivateAttempt('LoggingAnthropicAdapter (on a request that is not native Messages)');
      }
      if (!this.privateReaderSeam) {
        refusePrivateAttempt('LoggingAnthropicAdapter (membrane\'s per-request session seam is not available)');
      }
      attempt.honored++;
      attempt.completion = undefined;
      attempt.reportedInput = undefined;
      attempt.signedThinkingWire = undefined;
      attempt.callCause = undefined;
    }
    const observe = !pilot && !attempt ? this.observeOrdinary('stream', request) : undefined;
    let observeReview: ReturnType<ScreenedPilotHtml['nativeReview']>;
    if (normalReview) {
      try { observeReview = this.screenedHtml?.nativeReview(request); } catch { }
    }
    const t0 = Date.now();
    const bound = this.withBinding(this.withReasoning(request));
    const displayed = attempt ? this.withPrivateThinkingDisplay(bound) : this.withProgressNotes(bound);
    const effective = this.withOAuthIdentity(this.withEffort(displayed));
    const sink: { rawRequest: unknown } = { rawRequest: null };
    const wrapped = pilot ? options : this.captureRawRequest(options, sink);
    if (!attempt) {
      let response: ProviderResponse;
      try {
        if (pilot) {
          // On the pinned stack an ordinary read otherwise ends at
          // message_delta. A cut-off stream must not qualify as an exchange.
          const gate = new PrivateMessagesGate(this.privateReadLimits, undefined, pilotFetch);
          try {
            response = await withPrivateMessagesGate(gate, () => super.stream(effective, callbacks, wrapped));
          } catch (err) {
            throw gate.failure() ?? err;
          }
          pilot.assertOpen();
          if (gate.completion?.token !== 'end_turn' || !responseMatchesCompletion(response, gate.completion)) {
            throw new Error('Pilot ordinary Messages requires a complete end_turn response');
          }
          pilot.ordinaryEnd();
          pilot.previewResponse(gate.completion.token, response.content);
        } else {
          response = await super.stream(effective, callbacks, wrapped);
        }
      } catch (err) {
        if (pilot) pilot.refuse();
        try { observe?.(); } catch { }
        this.recordCall('stream', request, t0, sink.rawRequest, { error: err });
        throw err;
      }
      try { observe?.(response); } catch { }
      // Do not persist the Pilot's raw calls (including errors/refusals).
      if (!pilot) this.recordCall('stream', request, t0, sink.rawRequest, { response });
      return response;
    }
    const gate = new PrivateMessagesGate(this.privateReadLimits, attempt.signedThinkingWitness, pilotFetch);
    let response: ProviderResponse;
    let failureReason: PrivateFailureReason = 'adapter-error';
    try {
      try {
        response = await withPrivateMessagesGate(gate, () => super.stream(effective, callbacks, wrapped));
      } catch (err) {
        // The gate's fixed-text failure stands for whatever membrane made of it.
        throw gate.failure() ?? err;
      }
      pilot?.assertOpen();
      const completion = gate.completion;
      if (!completion || !responseMatchesCompletion(response, completion)) {
        failureReason = completion ? 'completion-mismatch' : 'missing-completion';
        throw markPrivateSafe(new MembraneError({
          type: 'unknown',
          retryable: false,
          rawError: undefined,
          message: 'private Messages response does not match the stream read whole; provider text withheld',
        }));
      }
      const reported = anthropicReportedInput(response);
      if (!reported) attempt.unaccountedInput++;
      attempt.reportedInput = reported;
      attempt.signedThinkingWire = gate.signedThinkingWire();
      attempt.completion = { protocol: 'anthropic-messages', token: completion.token };
      pilot?.previewResponse(completion.token, response.content);
      try { observeReview?.(response); } catch { }
      observeFictionalReview?.(response);
      if (normalReview) {
        try { this.stageReviewText?.(response.content); } catch { /* Observation cannot affect Review. */ }
      }
    } catch (err) {
      // The call's fixed cause, decided here where it was read (before the
      // Pilot wire is closed below on this failure's account).
      attempt.callCause = privateCallCause({
        readerViolation: gate.violation,
        localCheck: failureReason === 'completion-mismatch' || failureReason === 'missing-completion' ? failureReason : undefined,
        pilotWireClosed: pilot?.isClosed === true,
        signalAborted: options?.signal?.aborted === true,
        error: err,
      });
      pilot?.close();
      // Project only the reader's code or the local stage, never the exception.
      try { observeReview?.(undefined, gate.violation ?? failureReason); } catch { }
      observeFictionalReview?.();
      this.recordPrivateCall('stream', t0, { error: err, fieldSite: gate.unaccountedFieldSite });
      throw err;
    }
    this.recordPrivateCall('stream', t0, { response });
    return response;
  }

  /** A private attempt's row: head fields only; its error observer gets the private-safe form. */
  private recordPrivateCall(
    kind: 'stream',
    t0: number,
    outcome: { response: ProviderResponse } | { error: unknown; fieldSite?: UnaccountedFieldSite },
  ): void {
    try {
      const failed = 'error' in outcome;
      try {
        if (failed) this.onProviderError?.(privateSafeProviderError(outcome.error), kind);
        else this.onProviderSuccess?.(kind);
      } catch { }
      this.log({
        type: failed ? 'error' : 'call',
        kind,
        timestamp: new Date().toISOString(),
        durationMs: Date.now() - t0,
        private: true,
        ...(failed && outcome.fieldSite
          ? { gateViolation: 'unaccounted-field', gateFailureSite: outcome.fieldSite }
          : {}),
      });
    } catch {
    }
  }
}

/**
 * The response membrane built is the one the gate read whole: the same
 * provider stop_reason, the same block types in order, and no provider
 * event membrane kept as unhandled (provider_events.unhandled /
 * unhandled_omitted).
 */
function responseMatchesCompletion(response: ProviderResponse, completion: PrivateMessagesCompletion): boolean {
  try {
    if (response.providerStopReason !== completion.token || response.stopReason !== completion.token) return false;
    const content = response.content as unknown;
    if (!Array.isArray(content) || content.length !== completion.blocks.length) return false;
    if (!content.every((block, i) => (block as { type?: unknown } | null)?.type === completion.blocks[i])) return false;
    const events = (response.raw as { provider_events?: Record<string, unknown> } | null | undefined)?.provider_events;
    if (events === null || typeof events !== 'object') return false;
    return events.unhandled === undefined && events.unhandled_omitted === undefined;
  } catch {
    return false;
  }
}

/**
 * The input transformations a streamed Messages response reported, when
 * every one is accounted for; undefined otherwise. Read from the provider's
 * own events as membrane kept them (raw.provider_events): message_start's
 * list and a message_delta's list, which membrane takes as replacing it.
 * Every entry is of a kind the round report places; and every entry of
 * either list must be carried by the final report (the list membrane
 * reports and places), so an occurrence a replacement discarded is not
 * silently lost. An event membrane truncated or could not serialize, or a
 * response without them, is not accounted for.
 */
function anthropicReportedInput(response: ProviderResponse): ReportedInputTransformation[] | undefined {
  try {
    const events = (response.raw as { provider_events?: Record<string, unknown> } | null | undefined)?.provider_events;
    if (events === null || typeof events !== 'object') return undefined;
    const start = events.message_start as { truncated?: unknown; unserializable?: unknown; message?: unknown } | undefined;
    const delta = events.message_delta as { truncated?: unknown; unserializable?: unknown; input_transformations?: unknown } | undefined;
    if (!start || start.truncated || start.unserializable || start.message === null || typeof start.message !== 'object') return undefined;
    if (delta && (delta.truncated || delta.unserializable)) return undefined;
    const startListed = (start.message as { input_transformations?: unknown }).input_transformations;
    if (!onlyPlacedInputTransformations(startListed)) return undefined;
    if (delta && !onlyPlacedInputTransformations(delta.input_transformations)) return undefined;
    if (!onlyPlacedInputTransformations(response.inputTransformations)) return undefined;
    const final = reportedInputTransformations(response.inputTransformations);
    const fromStart = reportedInputTransformations(startListed);
    const fromDelta = delta ? reportedInputTransformations(delta.input_transformations) : [];
    if (!final || !fromStart || !fromDelta) return undefined;
    if (!carriesEvery(final, fromStart) || !carriesEvery(final, fromDelta)) return undefined;
    return final;
  } catch {
    return undefined;
  }
}
