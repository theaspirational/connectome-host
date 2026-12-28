// Provider-agnostic ProviderAdapter decorator that appends each LLM call's
// request, response, usage, timing, and any error to the same
// `llm-calls.<iso>.jsonl` file the Anthropic and Bedrock paths use.
//
// Contents: full raw request and a summarized-but-complete response record
// (stop reason, usage, per-block shape, full text) on every call, plus the
// raw provider response.
//
// Each line: { type: 'call'|'error', provider, kind: 'complete'|'stream',
//   timestamp, durationMs, requestSummary?, response?, rawRequest?,
//   rawResponse?, error?, errorType?, httpStatus?, providerErrorCode?,
//   retryable?, errorChars?, truncated?, summaryUnavailable? }
// A record whose request or response couldn't be summarized keeps only the
// head fields and, for a failure, the error (summaryUnavailable: true).
//
// The error text is bounded: a provider can echo the whole rejected request
// in its error body.
//
// A call made under a private provider attempt (private-provider-attempt.ts)
// is recorded head-only: { type, provider, kind, timestamp, durationMs,
// private: true } with no request, summary, response, raw body or error text,
// and its onProviderError observer receives only privateSafeProviderError's
// classification (fixed text; no message, body, request or cause). It is
// honored only over an inner adapter that proves a finished response
// (supportsPrivateCompletion: membrane's OpenAIResponsesAPIAdapter, Codex
// included, read through PrivateResponsesReader on its pinned
// `fetchResponse` seam, or a declared PRIVATE_COMPLETION_EVIDENCE); over any
// other (openrouter, openai-compatible, mock), or a Responses adapter
// without the seam, it is refused before sending. Over a Responses adapter
// the proof is the actual terminal event's kind and status
// (private-responses-reader.ts), not the terminal response object alone.
//
// Over a Responses adapter, a user-turn stream that completes with no
// assistant text or tool call is reported as a failure (providerErrorCode
// `empty_response`, not retryable) instead of a blank answer, with the
// response kept on its error record. When nothing was streamed and the
// provider's payload is itself empty, isEmptyProviderTurn tells it apart, so
// EmptyResponseWakePolicy (empty-response-wake.ts) can continue it once.

import type {
  ProviderAdapter,
  ProviderRequest,
  ProviderResponse,
  ProviderRequestOptions,
  StreamCallbacks,
} from '@animalabs/membrane';
import { appendFileSync } from 'node:fs';
import { describeError } from './logging-error-fields.js';
import { serializeRecord } from './logging-record.js';
import {
  currentPrivateProviderAttempt,
  honorPrivateCall,
  onlyPlacedInputTransformations,
  privateCompletionEvidence,
  privateCallCause,
  privateSafeProviderError,
  refusePrivateAttempt,
  supportsPrivateCompletion,
  reportedInputTransformations,
  type PrivateProviderAttempt,
} from './private-provider-attempt.js';
import { MembraneError, OpenAIResponsesAPIAdapter } from '@animalabs/membrane';
import { installPrivateResponsesHook, PrivateResponsesReader } from './private-responses-reader.js';
import type { PrivateReadLimits } from './private-read-bounds.js';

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
  return {
    model: request.model,
    maxTokens: request.maxTokens,
    messageCount: msgs.length,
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

// A formatter dropping unfamiliar output must not manufacture a wake.
// Match the actual provider payload as well as the normalized blocks.
function emptyProviderOutput(raw: unknown): boolean {
  const r = raw as { status?: unknown; error?: unknown; incomplete_details?: unknown; output?: unknown } | undefined;
  return r?.status === 'completed' && r.error == null && r.incomplete_details == null &&
    Array.isArray(r.output) && r.output.every(item =>
      (item?.status == null || item.status === 'completed') &&
      (item?.type === 'reasoning' || (item?.type === 'message' && item.role === 'assistant' &&
        Array.isArray(item.content) && item.content.every((part: { type?: unknown; text?: unknown }) =>
          part?.type === 'output_text' && typeof part.text === 'string' && !part.text.trim()))));
}

class EmptyProviderTurn extends MembraneError {}

/** Whether an error is a verified blank Responses turn (no streamed text, an empty completed payload). */
export function isEmptyProviderTurn(error: Error): boolean {
  return error instanceof EmptyProviderTurn;
}

// A successful terminal event can still contain no answer. The framework marks
// the user's input answered on completion, so report this through its bounded
// failure policy before it stores a blank assistant row. After a tool result,
// silence can be deliberate (e.g. the tool already delivered the message).
function checkResponsesTurn(response: ProviderResponse, streamedText: boolean): void {
  if (response.stopReason !== 'end_turn' || !Array.isArray(response.content)) return;
  const empty = response.content.every(block =>
    block?.type === 'thinking' || block?.type === 'redacted_thinking' ||
    (block?.type === 'text' && typeof block.text === 'string' && !block.text.trim()));
  if (!empty) return;
  const Failure = !streamedText && emptyProviderOutput(response.raw) ? EmptyProviderTurn : MembraneError;
  throw new Failure({
    type: 'server', providerErrorCode: 'empty_response', rawError: undefined,
    message: 'Responses stream ended without assistant text or a tool call',
    // No generic retries or delayed AF re-arms. Only EmptyResponseWakePolicy
    // may continue a verified blank once, never a visible partial answer.
    retryable: false,
  });
}

/** A reasoning effort that the agent chose for itself (own-settings.ts), and the recipe's, which stands in where the provider refuses it. */
export interface OwnEffort {
  readonly own: string;
  readonly recipe: string;
  /** Told once, when a request that the provider refused with `own` went through with `recipe`. */
  readonly refused: () => void;
}

const effortOf = (request: ProviderRequest): unknown =>
  (request.extra as { reasoning?: { effort?: unknown } | null } | undefined)?.reasoning?.effort;

const withEffort = (request: ProviderRequest, effort: string): ProviderRequest =>
  ({ ...request, extra: { ...request.extra, reasoning: { ...(request.extra as { reasoning: object }).reasoning, effort } } });

/** Whether the provider refused the request as it was asked, before it generated anything. */
const refusedAsAsked = (error: unknown): boolean =>
  error instanceof MembraneError && error.type === 'invalid_request' && (error.httpStatus === 400 || error.httpStatus === 422);

export class LoggingProviderAdapter implements ProviderAdapter {
  readonly name: string;

  /**
   * An effort that the model does not take is refused on every request, and
   * the agent would have no turn left to change it back with. So until a
   * request with it went through, a refused one is sent again with the
   * recipe's; where that goes through, the effort was the cause, and each
   * later request has the recipe's.
   */
  ownEffort?: OwnEffort;
  private ownEffortIs: 'untried' | 'taken' | 'refused' = 'untried';

  private async sendWithEffort(request: ProviderRequest, send: (request: ProviderRequest) => Promise<ProviderResponse>): Promise<ProviderResponse> {
    const effort = this.ownEffort;
    if (effort === undefined || effort.own === effort.recipe || effortOf(request) !== effort.own) return send(request);
    if (this.ownEffortIs === 'refused') return send(withEffort(request, effort.recipe));
    try {
      const response = await send(request);
      this.ownEffortIs = 'taken';
      return response;
    } catch (error) {
      if (this.ownEffortIs !== 'untried' || currentPrivateProviderAttempt() !== undefined || !refusedAsAsked(error)) throw error;
      const response = await send(withEffort(request, effort.recipe));
      this.ownEffortIs = 'refused';
      try {
        effort.refused();
      } catch (failed) {
        console.error('[own-settings] a refused reasoning effort could not be reported:', failed);
      }
      return response;
    }
  }

  onProviderError?: (error: unknown, kind: 'complete' | 'stream') => void;
  onProviderSuccess?: (kind: 'complete' | 'stream') => void;

  constructor(
    private readonly inner: ProviderAdapter,
    private readonly logPath: string,
  ) {
    this.name = inner.name;
    // A private attempt's Responses body is observed through
    // PrivateResponsesReader (private-responses-reader.ts); ordinary calls
    // are not affected (the hook acts only inside the reader's run).
    this.responsesReaderSeam = inner instanceof OpenAIResponsesAPIAdapter ? installPrivateResponsesHook(inner) : false;
  }

  /** Whether the inner adapter is a Responses adapter carrying the reader's hook. */
  private readonly responsesReaderSeam: boolean;

  /**
   * Resource bounds for this wrapper's private Responses reads (fields not
   * given keep DEFAULT_PRIVATE_READ_LIMITS, private-read-bounds.ts).
   */
  privateReadLimits: Partial<PrivateReadLimits> | undefined;

  /**
   * Whether this wrapper can ever honor a private provider attempt: its
   * structure, fixed at construction (the inner adapter proves completion,
   * the Responses reader's seam is installed, and the credential is one a
   * private call never refreshes: CodexSubscriptionAdapter
   * privateCredentialsBounded). The Host registers its resident view on this
   * (private-attempt-view.ts); the current mode is checked per call
   * (supportsPrivateAttempts), so toggling fast mode never leaves a stale
   * registration.
   */
  get privateAttemptsEligible(): boolean {
    if (this.inner instanceof OpenAIResponsesAPIAdapter && !this.responsesReaderSeam) return false;
    if ((this.inner as { privateCredentialsBounded?: unknown }).privateCredentialsBounded === false) return false;
    return supportsPrivateCompletion(this.inner);
  }

  /** Whether a private provider attempt is honored through this wrapper now (checked at each private call's start). */
  get supportsPrivateAttempts(): boolean {
    if (!this.privateAttemptsEligible) return false;
    // Fast (priority) mode: membrane reports a served-tier fallback through
    // the adapter's once-per-instance callback (the Codex adapter prints
    // the provider-reported tier) and sets that instance's once flag,
    // before any completion evidence is read. Neither can be kept to a
    // private call, so a private attempt is declined before sending
    // while fast mode is on; ordinary calls keep both unchanged.
    if (this.inner instanceof OpenAIResponsesAPIAdapter
      && (this.inner as { isFastMode?: () => unknown }).isFastMode?.() !== false) return false;
    return true;
  }

  /** At a private call's start: refused before sending unless the inner adapter proves completion. */
  private beginPrivate(attempt: PrivateProviderAttempt): PrivateResponsesReader | undefined {
    if (!this.supportsPrivateAttempts) {
      refusePrivateAttempt(`LoggingProviderAdapter (over ${this.name}, which proves no finished response)`);
    }
    honorPrivateCall(attempt);
    return this.inner instanceof OpenAIResponsesAPIAdapter ? new PrivateResponsesReader(this.privateReadLimits) : undefined;
  }

  /** The inner call, inside the Responses reader when there is one. */
  private async callPrivate<T>(
    attempt: PrivateProviderAttempt,
    reader: PrivateResponsesReader | undefined,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return reader ? await reader.run(fn) : await fn();
    } catch (error) {
      // The call's fixed cause, decided here where it was read (privateCallCause).
      attempt.callCause = privateCallCause({ readerViolation: reader?.violation, signalAborted: signal?.aborted === true, error });
      throw error;
    }
  }

  /** After a private call's response: input accounting and the inner adapter's completion evidence. */
  private endPrivate(attempt: PrivateProviderAttempt, response: ProviderResponse, reader: PrivateResponsesReader | undefined): void {
    if (!onlyPlacedInputTransformations(response.inputTransformations)) attempt.unaccountedInput++;
    const reported = reportedInputTransformations(response.inputTransformations);
    if (!reported) attempt.unaccountedInput++;
    attempt.reportedInput = reported;
    attempt.completion = privateCompletionEvidence(this.inner, response, reader?.proved);
  }

  get usageCacheConvention(): ProviderAdapter['usageCacheConvention'] {
    return this.inner.usageCacheConvention;
  }

  /**
   * Whether the inner adapter reports what it alters (membrane request
   * fidelity), forwarded only for a private provider attempt, which is the
   * one consumer that reads the round's fidelity (native Review exposure
   * proof). This wrapper passes the request and options, `onContentAltered`
   * included, to the inner adapter unchanged, so the inner adapter's reports
   * stand; ordinary rounds keep the wrapper's former (undeclared) value.
   */
  get reportsContentAlterations(): boolean | undefined {
    return currentPrivateProviderAttempt() !== undefined ? this.inner.reportsContentAlterations === true : undefined;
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

  private log(record: Record<string, unknown>): void {
    try {
      appendFileSync(this.logPath, serializeRecord(record));
    } catch {
    }
  }

  private record(
    kind: 'complete' | 'stream',
    request: ProviderRequest,
    started: number,
    outcome: { response: ProviderResponse } | { error: unknown },
    privateAttempt: boolean,
  ): void {
    const failed = 'error' in outcome;
    try {
      // A private attempt's error can quote its private request: its
      // observers (the credential monitor) get only the private-safe form.
      if (failed) this.onProviderError?.(privateAttempt ? privateSafeProviderError(outcome.error) : outcome.error, kind);
      else this.onProviderSuccess?.(kind);
    } catch { }
    const head = {
      type: failed ? 'error' : 'call',
      provider: this.name,
      kind,
      timestamp: new Date(started).toISOString(),
      durationMs: Date.now() - started,
    };
    if (privateAttempt) {
      this.log({ ...head, private: true });
      return;
    }
    let record: Record<string, unknown>;
    try {
      record = {
        ...head,
        requestSummary: summarizeRequest(request),
        rawRequest: request,
        ...('response' in outcome
          ? { response: summarizeResponse(outcome.response, this.usageCacheConvention), rawResponse: outcome.response.raw ?? null }
          : {}),
        ...(failed ? describeError(outcome.error) : {}),
      };
    } catch {
      record = { ...head, summaryUnavailable: true, ...(failed ? describeError(outcome.error) : {}) };
    }
    this.log(record);
  }

  private recordSafely(
    kind: 'complete' | 'stream',
    request: ProviderRequest,
    started: number,
    outcome: { response: ProviderResponse } | { error: unknown },
    privateAttempt: boolean,
  ): void {
    try {
      this.record(kind, request, started, outcome, privateAttempt);
    } catch {
    }
  }

  complete(request: ProviderRequest, options?: ProviderRequestOptions): Promise<ProviderResponse> {
    return this.sendWithEffort(request, (asked) => this.completeOnce(asked, options));
  }

  stream(request: ProviderRequest, callbacks: StreamCallbacks, options?: ProviderRequestOptions): Promise<ProviderResponse> {
    return this.sendWithEffort(request, (asked) => this.streamOnce(asked, callbacks, options));
  }

  private async completeOnce(
    request: ProviderRequest,
    options?: ProviderRequestOptions,
  ): Promise<ProviderResponse> {
    const started = Date.now();
    // Read once, at call time, in the caller's async context.
    const attempt = currentPrivateProviderAttempt();
    const reader = attempt ? this.beginPrivate(attempt) : undefined;
    const privateAttempt = attempt !== undefined;
    let response: ProviderResponse;
    try {
      response = attempt
        ? await this.callPrivate(attempt, reader, options?.signal, () => this.inner.complete(request, options))
        : await this.inner.complete(request, options);
    } catch (error) {
      this.recordSafely('complete', request, started, { error }, privateAttempt);
      throw error;
    }
    if (attempt) this.endPrivate(attempt, response, reader);
    this.recordSafely('complete', request, started, { response }, privateAttempt);
    return response;
  }

  private async streamOnce(
    request: ProviderRequest,
    callbacks: StreamCallbacks,
    options?: ProviderRequestOptions,
  ): Promise<ProviderResponse> {
    const started = Date.now();
    // Read once, at call time, in the caller's async context.
    const attempt = currentPrivateProviderAttempt();
    const reader = attempt ? this.beginPrivate(attempt) : undefined;
    const privateAttempt = attempt !== undefined;
    let response: ProviderResponse | undefined;
    try {
      if (attempt) {
        response = await this.callPrivate(attempt, reader, options?.signal, () => this.inner.stream(request, callbacks, options));
      } else if (this.inner instanceof OpenAIResponsesAPIAdapter &&
          (request.messages.at(-1) as { role?: string } | undefined)?.role === 'user') {
        let streamedText = false;
        response = await this.inner.stream(request, {
          ...callbacks,
          onChunk(chunk) {
            if (chunk.trim()) streamedText = true;
            callbacks.onChunk(chunk);
          },
        }, options);
        checkResponsesTurn(response, streamedText);
      } else {
        response = await this.inner.stream(request, callbacks, options);
      }
    } catch (error) {
      // A rejected empty answer can still be billed. Keep the provider's
      // usage and stop reason on its one error record.
      this.recordSafely('stream', request, started, response ? { response, error } : { error }, privateAttempt);
      throw error;
    }
    if (attempt) this.endPrivate(attempt, response, reader);
    this.recordSafely('stream', request, started, { response }, privateAttempt);
    return response;
  }
}
