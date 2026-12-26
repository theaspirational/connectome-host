// What a private provider attempt's stream needs beside membrane's own
// reading of it (PrivateStreamRead). Membrane sends the request and builds
// the answer, as for an ordinary turn; this stands where the provider's bytes
// enter it, through a pinned seam of each adapter (private-messages-gate.ts,
// private-responses-reader.ts), for that one call:
//
// - bounds: response bytes in all (`maxBodyBytes`, a failed status's body
//   included), the time from the fetch to the body's end (`overallMs`, the
//   wait for headers included; membrane's idle timer is re-armed by every
//   byte, an SSE comment too) and the time from the protocol's terminal event
//   to the body's end (`afterStopMs`: a terminal event is no answer until the
//   body ends). Passing one aborts the fetch and fails the call with fixed
//   text, not retryable. A caller's abort keeps its own reason. These are not
//   request limits: `max_tokens` bounds none of a stream's bytes or time;
// - one response: a second one under the same call fails it;
// - the body's SSE events, framed as membrane frames them (lines end at LF,
//   one CR before it stripped; `data:` lines joined by LF; an event per blank
//   line), given to the protocol's reader before membrane sees them.

import { AsyncLocalStorage } from 'node:async_hooks';
import { MembraneError } from '@animalabs/membrane';
import { markPrivateSafe } from './private-provider-attempt.js';

export interface PrivateReadLimits {
  readonly maxBodyBytes: number;
  readonly overallMs: number;
  readonly afterStopMs: number;
}

export const DEFAULT_PRIVATE_READ_LIMITS: PrivateReadLimits = Object.freeze({
  maxBodyBytes: 32 * 1024 * 1024,
  overallMs: 10 * 60_000,
  afterStopMs: 5_000,
});

/** Fixed reason codes, common to every protocol: never provider text. */
export const READ_VIOLATIONS = Object.freeze(['second-response', 'not-utf8', 'size-limit', 'read-deadline', 'drain-deadline'] as const);
export type ReadViolation = typeof READ_VIOLATIONS[number];

/** One SSE event: its `event:` name (null: none), its data lines, and whether it held a field that is neither. */
export interface SseEvent {
  name: string | null;
  data: string[];
  otherField: boolean;
}

const scope = new AsyncLocalStorage<PrivateStreamRead>();

/** The read the current provider call runs under, for the adapters' hooks. */
export function currentPrivateRead(): PrivateStreamRead | undefined {
  return scope.getStore();
}

class PrivateReadError extends Error {
  constructor(violation: string) {
    super(`the private stream was not read whole (${violation}); nothing in it is used`);
    this.name = 'PrivateReadError';
  }
}

export abstract class PrivateStreamRead<Violation extends string = string> {
  violation: Violation | ReadViolation | undefined;
  protected abstract readonly protocol: string;
  /** Decodes as membrane does (a byte that is not UTF-8 is replaced); a fatal one fails the call there. */
  protected readonly decoder: TextDecoder = new TextDecoder();
  private readonly limits: PrivateReadLimits;
  private readonly expired = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private deadline = Number.POSITIVE_INFINITY;
  private expire: () => void = () => {};
  private fetched = false;
  private rest = '';
  private pending: SseEvent | undefined;

  constructor(limits?: Partial<PrivateReadLimits>) {
    this.limits = { ...DEFAULT_PRIVATE_READ_LIMITS, ...limits };
  }

  /** One whole event of a successful response, before membrane reads it. */
  protected abstract onEvent(event: SseEvent): void;
  /** The body ended; `rest`: the event it ended in the middle of, if any. */
  protected abstract onEnd(rest: SseEvent | undefined): void;
  /** What membrane reads in place of `bytes` (undefined: the body's end) once their events were seen. */
  protected forward(bytes: Uint8Array | undefined): Uint8Array | undefined {
    return bytes;
  }

  /** The inner adapter's call, its response read here; a violation stands for whatever membrane made of it. */
  async run<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await scope.run(this, call);
    } catch (error) {
      if (!this.violation) throw error;
      throw markPrivateSafe(new MembraneError({
        type: 'unknown',
        retryable: false,
        rawError: undefined,
        message: `private ${this.protocol} stream not read whole (${this.violation}); provider text withheld`,
      }));
    } finally {
      clearTimeout(this.timer);
    }
  }

  /** The call's one fetch, under the caller's signal and this read's deadline. */
  async fetch(send: (signal: AbortSignal) => Promise<Response>, caller?: AbortSignal | null): Promise<Response> {
    if (this.fetched) this.fail('second-response');
    this.fetched = true;
    this.endWithin(this.limits.overallMs, 'read-deadline');
    const signal = caller ? AbortSignal.any([caller, this.expired.signal]) : this.expired.signal;
    const response = await send(signal);
    if (!response.body) {
      if (response.ok) this.onEnd(undefined);
      return response;
    }
    const { status, statusText } = response;
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    return new Response(response.body.pipeThrough(this.reading(response.ok), { signal }), { status, statusText, headers });
  }

  protected fail(violation: Violation | ReadViolation): never {
    this.violation ??= violation;
    throw new PrivateReadError(this.violation);
  }

  /** The protocol's terminal event came: only the body's end may follow, soon. */
  protected terminalSeen(): void {
    this.endWithin(this.limits.afterStopMs, 'drain-deadline');
  }

  /** The body must end within `ms`, unless it already must sooner. */
  private endWithin(ms: number, violation: ReadViolation): void {
    const at = Date.now() + ms;
    if (at >= this.deadline) return;
    this.deadline = at;
    clearTimeout(this.timer);
    this.expire = () => {
      this.violation ??= violation;
      this.expired.abort(new PrivateReadError(this.violation));
    };
    this.timer = setTimeout(this.expire, ms);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** A failed status's body is only bounded: membrane classifies it as it does any other. */
  private reading(events: boolean): TransformStream<Uint8Array, Uint8Array> {
    let bodyBytes = 0;
    return new TransformStream<Uint8Array, Uint8Array>({
      transform: (bytes, out) => {
        // A body that is always ready can keep the timer from running.
        if (Date.now() >= this.deadline) this.expire();
        if (this.expired.signal.aborted) throw this.expired.signal.reason;
        bodyBytes += bytes.byteLength;
        if (bodyBytes > this.limits.maxBodyBytes) this.fail('size-limit');
        if (events) this.lines(this.decode(bytes));
        const next = events ? this.forward(bytes) : bytes;
        if (next) out.enqueue(next);
      },
      flush: (out) => {
        clearTimeout(this.timer);
        if (!events) return;
        this.lines(this.decode());
        if (this.rest) this.line(this.rest.replace(/\r$/, ''));
        this.onEnd(this.pending);
        const last = this.forward(undefined);
        if (last) out.enqueue(last);
      },
    });
  }

  private decode(bytes?: Uint8Array): string {
    try {
      return this.decoder.decode(bytes, { stream: bytes !== undefined });
    } catch {
      this.fail('not-utf8');
    }
  }

  private lines(text: string): void {
    const lines = (this.rest + text).split('\n');
    this.rest = lines.pop()!;
    for (const line of lines) this.line(line.replace(/\r$/, ''));
  }

  private line(line: string): void {
    if (line === '') {
      const event = this.pending;
      this.pending = undefined;
      if (event) this.onEvent(event);
      return;
    }
    if (line.startsWith(':')) return;
    const event = this.pending ??= { name: null, data: [], otherField: false };
    if (line.startsWith('data:')) event.data.push(line.slice(5).replace(/^ /, ''));
    else if (/^event(:|$)/.test(line)) event.name = line.slice(6).replace(/^ /, '');
    else event.otherField = true;
  }
}
