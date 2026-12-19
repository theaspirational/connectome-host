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
import { MembraneError, OpenAIResponsesAPIAdapter } from '@animalabs/membrane';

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

export class LoggingProviderAdapter implements ProviderAdapter {
  readonly name: string;

  onProviderError?: (error: unknown, kind: 'complete' | 'stream') => void;
  onProviderSuccess?: (kind: 'complete' | 'stream') => void;

  constructor(
    private readonly inner: ProviderAdapter,
    private readonly logPath: string,
  ) {
    this.name = inner.name;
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
    let response: ProviderResponse | undefined;
    try {
      if (this.inner instanceof OpenAIResponsesAPIAdapter &&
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
      this.recordSafely('stream', request, started, response ? { response, error } : { error });
      throw error;
    }
    this.recordSafely('stream', request, started, { response });
    return response;
  }
}
