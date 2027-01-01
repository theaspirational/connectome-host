// Provider-agnostic ProviderAdapter decorator that appends each LLM call's
// request, response, usage, timing, and any error to the same
// `llm-calls.<iso>.jsonl` file the Anthropic and Bedrock paths use.
//
// Contents: a request summary and a summarized-but-complete response record
// (stop reason, usage, per-block shape, full text) on every call, plus the
// raw provider response, less the request echo (below). The raw request is kept:
//   - on a failure, by the rule all three writers share
//     (logging-failed-requests.ts): the first of each kind of error in a
//     lineage's run of failures, within a budget per log, and never on a
//     cancellation (membrane's `abort`); the run's other failures, each retry
//     attempt included, carry its hash and size;
//   - on a refusal, and on an anomalous response (responseAnomaly, and
//     anomalousToolCall: a client tool call whose arguments didn't parse as
//     an object, on any provider, or one in a Responses response whose
//     status is `incomplete`); the row carries `anomaly` and nothing is
//     printed to stderr for it, unlike the Anthropic writer's ANOMALY line;
//   - on a cancelled call only with LLM_CALLS_FULL_PAYLOADS=1, which keeps
//     the request on every call.
// On the OpenAI Responses path a request carries the whole compiled context,
// so keeping it on every success put ~3 MB per call into the file whose last
// ~64 MiB /bug reads on these hosts (#341); the call ledger reads the file
// only on an Anthropic host, so these rows reach it only if the data
// directory is later served by one.
//
// A Responses object also repeats the request's `instructions` (the system
// prompt) and `tools`, and a provider may repeat `input`. A success that keeps
// no raw request writes `rawResponse` without them, with each one's size in
// `rawResponseOmittedBytes`.
//
// Each line: { type: 'call'|'error', provider, kind: 'complete'|'stream',
//   timestamp, durationMs, requestSummary?, response?, anomaly?, rawRequest?,
//   requestSha256?, rawRequestOmitted?, rawResponse?, rawResponseOmittedBytes?,
//   error?, errorType?, httpStatus?, providerErrorCode?, retryable?,
//   errorChars?, truncated?, summaryUnavailable? }
// A record whose request or response couldn't be summarized keeps only the
// head fields and, for a failure, the error (summaryUnavailable: true).
//
// The error text is bounded: a provider can echo the whole rejected request
// in its error body.

import type {
  ProviderAdapter,
  ProviderRequest,
  ProviderResponse,
  ProviderRequestOptions,
  StreamCallbacks,
} from '@animalabs/membrane';
import { Buffer } from 'node:buffer';
import { appendFileSync } from 'node:fs';
import { summarizeCacheControls } from './call-ledger.js';
import { envFlag, responseAnomaly } from './logging-adapter.js';
import { describeError, describeErrorObject } from './logging-error-fields.js';
import { failureKind, FailedRequestCopies, providerRequestLineage, type Written } from './logging-failed-requests.js';
import { serializeRecordOutcome } from './logging-record.js';

function summarizeRequest(request: ProviderRequest): Record<string, unknown> {
  const msgs = (request.messages ?? []) as Array<{ role?: string; content?: unknown }>;
  const last = msgs[msgs.length - 1];
  const lastPreview = typeof last?.content === 'string'
    ? last.content.slice(0, 200)
    : Array.isArray(last?.content)
      ? (last.content as Array<{ type?: string; text?: string } | null>)
          .map((b) => (b?.type === 'text' ? (b.text ?? '').slice(0, 120) : `[${b?.type}]`))
          .join(' | ').slice(0, 300)
      : undefined;
  // The ledger reads cache flags from the summary first and from the raw
  // request only as a fallback, and counts `messages`; both are here so a
  // record without its raw request restores as it did with it. The cache
  // walk visits the whole request, so a request it can't walk (a cycle)
  // keeps the rest of its summary and no cache fields.
  let cache: { count: number; ttls: string[] } | undefined;
  try { cache = summarizeCacheControls(request); } catch { cache = undefined; }
  return {
    model: request.model,
    maxTokens: request.maxTokens,
    messageCount: msgs.length,
    messages: msgs.length,
    ...(cache ? { cacheBreakpoints: cache.count, cacheTtls: cache.ttls } : {}),
    systemChars: typeof request.system === 'string'
      ? request.system.length
      : Array.isArray(request.system)
        ? JSON.stringify(request.system).length
        : 0,
    toolNames: (request.tools as Array<{ name?: string } | null> | undefined)?.map((t) => t?.name) ?? null,
    toolCount: (request.tools as unknown[] | undefined)?.length ?? 0,
    lastMessageRole: last?.role,
    lastMessagePreview: lastPreview,
  };
}

function summarizeResponse(response: ProviderResponse, convention: ProviderAdapter['usageCacheConvention']): Record<string, unknown> {
  const content = (response.content ?? []) as Array<{ type?: string; text?: string; name?: string } | null>;
  return {
    stopReason: response.stopReason
      ?? (response.raw as { stop_reason?: string } | undefined)?.stop_reason
      ?? null,
    usage: response.usage ? { ...response.usage, cacheConvention: response.usage.cacheConvention ?? convention ?? 'unknown' } : null,
    blocks: content.map((b) => ({
      type: b?.type,
      ...(b?.type === 'text' ? { chars: (b.text ?? '').length, text: b.text } : {}),
      ...(b?.type === 'tool_use' ? { name: b.name } : {}),
    })),
  };
}

const REQUEST_ECHO_FIELDS = ['instructions', 'tools', 'input'];

/**
 * The raw response's record fields without what it repeats from the request,
 * with the UTF-8 bytes of JSON each dropped field took. Trims a copy: the
 * caller holds the response itself. An empty field stays.
 */
function withoutRequestEcho(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { rawResponse: raw ?? null };
  const rawResponse: Record<string, unknown> = { ...raw };
  const omitted: Record<string, number> = {};
  for (const field of REQUEST_ECHO_FIELDS) {
    const text = JSON.stringify(rawResponse[field]);
    if (text === undefined || text === 'null' || text === '""' || text === '[]') continue;
    omitted[field] = Buffer.byteLength(text, 'utf8');
    delete rawResponse[field];
  }
  return Object.keys(omitted).length > 0 ? { rawResponse, rawResponseOmittedBytes: omitted } : { rawResponse };
}

/** A response the provider ended as a refusal, by membrane's stop reason or the raw one. */
function isRefusal(response: ProviderResponse): boolean {
  const raw = (response as { raw?: { stop_reason?: unknown } | null }).raw;
  return response.stopReason === 'refusal' || raw?.stop_reason === 'refusal';
}

/**
 * A client tool call the response shows was not what the model meant to send,
 * which responseAnomaly can't see: on the Responses path membrane reports
 * `tool_use` whenever the output holds a function_call, before it reads
 * `status: 'incomplete'`, so a call cut under max_output_tokens survives only
 * as the response's `status` (and `incomplete_details`); and on any adapter a
 * tool_use block whose arguments didn't parse as an object carries membrane's
 * `unparseableInput` marker, which a cut and a model's malformed JSON both
 * produce. The two signs get their own kinds, since an operator reads them
 * differently: `tool_use_cut_off` when the response's status says so (with or
 * without the marker), `tool_use_unparseable_input` when only the marker fired.
 * A response with no tool_use block is never one of these: a text or reasoning
 * cut-off at the token limit is an ordinary row.
 */
function anomalousToolCall(response: ProviderResponse): Record<string, unknown> | undefined {
  const r = response as {
    content?: unknown;
    providerStopReason?: unknown;
    raw?: { status?: unknown; incomplete_details?: { reason?: unknown } | null } | null;
  };
  const blocks = Array.isArray(r.content) ? r.content as Array<{ type?: unknown; name?: unknown; unparseableInput?: unknown } | null> : [];
  const tools = blocks.filter((b) => !!b && typeof b === 'object' && b.type === 'tool_use');
  if (tools.length === 0) return undefined;
  const nameOf = (b: { name?: unknown } | null): string => (typeof b?.name === 'string' ? b.name : '?');
  const unparseableToolNames = tools.filter((b) => b!.unparseableInput !== undefined).map(nameOf);
  const raw = r.raw && typeof r.raw === 'object' ? r.raw : undefined;
  const incomplete = raw?.status === 'incomplete';
  if (unparseableToolNames.length === 0 && !incomplete) return undefined;
  return {
    kind: incomplete ? 'tool_use_cut_off' : 'tool_use_unparseable_input',
    toolNames: tools.map(nameOf),
    ...(unparseableToolNames.length > 0 ? { unparseableToolNames } : {}),
    ...(incomplete ? { status: 'incomplete', reason: typeof raw?.incomplete_details?.reason === 'string' ? raw.incomplete_details.reason : null } : {}),
    ...('providerStopReason' in r ? { providerStopReason: typeof r.providerStopReason === 'string' ? r.providerStopReason : null } : {}),
  };
}

export class LoggingProviderAdapter implements ProviderAdapter {
  readonly name: string;

  onProviderError?: (error: unknown, kind: 'complete' | 'stream') => void;
  onProviderSuccess?: (kind: 'complete' | 'stream') => void;

  /** Keep the raw request on successful calls too. Off unless the constructor
   *  says otherwise or LLM_CALLS_FULL_PAYLOADS is set to 1/true; read once. */
  private readonly fullPayloads: boolean;
  private readonly failedRequests: FailedRequestCopies;

  constructor(
    private readonly inner: ProviderAdapter,
    private readonly logPath: string,
    options: { fullPayloads?: boolean } = {},
  ) {
    this.name = inner.name;
    this.fullPayloads = options.fullPayloads ?? envFlag(process.env.LLM_CALLS_FULL_PAYLOADS);
    this.failedRequests = new FailedRequestCopies(this.fullPayloads);
  }

  get usageCacheConvention(): ProviderAdapter['usageCacheConvention'] {
    return this.inner.usageCacheConvention;
  }

  get requiresNativeResponsesInput(): ProviderAdapter['requiresNativeResponsesInput'] {
    return this.inner.requiresNativeResponsesInput;
  }

  get toolResultImageMediaTypes(): ReadonlySet<string> | undefined {
    return (this.inner as ProviderAdapter & {
      readonly toolResultImageMediaTypes?: ReadonlySet<string>;
    }).toolResultImageMediaTypes;
  }

  supportsModel(modelId: string): boolean {
    return this.inner.supportsModel(modelId);
  }

  /** Whether the whole record was written. */
  private log(record: Record<string, unknown>): boolean {
    try {
      const { line, kept } = serializeRecordOutcome(record);
      appendFileSync(this.logPath, line);
      return kept === 'whole';
    } catch {
      return false;
    }
  }

  private record(
    kind: 'complete' | 'stream',
    request: ProviderRequest,
    started: number,
    outcome: { response: ProviderResponse } | { error: unknown },
  ): void {
    const failed = 'error' in outcome;
    try {
      if (failed) this.onProviderError?.(outcome.error, kind);
      else this.onProviderSuccess?.(kind);
    } catch { }
    const head = {
      type: failed ? 'error' : 'call',
      provider: this.name,
      kind,
      timestamp: new Date(started).toISOString(),
      durationMs: Date.now() - started,
    };
    const lineage = providerRequestLineage(request);
    if (!failed) this.failedRequests.endFailingRun(lineage);
    let record: Record<string, unknown>;
    let remember: Written | undefined;
    try {
      const errorFields = failed ? describeError(outcome.error) : undefined;
      const anomaly = failed ? undefined : (responseAnomaly(outcome.response) ?? anomalousToolCall(outcome.response));
      const requestSummary = summarizeRequest(request);
      let kept: Record<string, unknown>;
      // A row that keeps the request for inspection keeps the response whole.
      const inspected = !failed && (this.fullPayloads || anomaly !== undefined || isRefusal(outcome.response));
      if (failed) {
        // describeErrorObject names an untyped error's class apart from its text.
        const failure = failureKind(describeErrorObject(outcome.error, false));
        const copy = this.failedRequests.errorRequestFields(request, lineage, failure, errorFields?.errorType === 'abort');
        kept = copy.fields;
        remember = copy.remember;
      } else {
        kept = inspected ? { rawRequest: request } : {};
      }
      record = {
        ...head,
        requestSummary,
        ...kept,
        ...('response' in outcome
          ? {
              response: summarizeResponse(outcome.response, this.usageCacheConvention),
              ...(inspected ? { rawResponse: outcome.response.raw ?? null } : withoutRequestEcho(outcome.response.raw)),
            }
          : {}),
        ...(anomaly ? { anomaly } : {}),
        ...(errorFields ?? {}),
      };
    } catch {
      record = { ...head, summaryUnavailable: true, ...(failed ? describeError(outcome.error) : {}) };
    }
    const whole = this.log(record);
    if (whole && remember) this.failedRequests.rememberFailedRequest(remember);
  }

  private recordSafely(
    kind: 'complete' | 'stream',
    request: ProviderRequest,
    started: number,
    outcome: { response: ProviderResponse } | { error: unknown },
  ): void {
    try {
      this.record(kind, request, started, outcome);
    } catch {
    }
  }

  async complete(
    request: ProviderRequest,
    options?: ProviderRequestOptions,
  ): Promise<ProviderResponse> {
    const started = Date.now();
    let response: ProviderResponse;
    try {
      response = await this.inner.complete(request, options);
    } catch (error) {
      this.recordSafely('complete', request, started, { error });
      throw error;
    }
    this.recordSafely('complete', request, started, { response });
    return response;
  }

  async stream(
    request: ProviderRequest,
    callbacks: StreamCallbacks,
    options?: ProviderRequestOptions,
  ): Promise<ProviderResponse> {
    const started = Date.now();
    let response: ProviderResponse;
    try {
      response = await this.inner.stream(request, callbacks, options);
    } catch (error) {
      this.recordSafely('stream', request, started, { error });
      throw error;
    }
    this.recordSafely('stream', request, started, { response });
    return response;
  }
}
