// Fixed resource bounds for reading a private provider attempt's response
// body (private-messages-gate.ts, private-responses-reader.ts). A private
// read keeps its own state per request and is cancelled, with fixed text,
// once any bound is passed; nothing is accepted on a bound's account. These
// are not provider or request limits: a request's max_tokens and the Review
// runner's round/read limits do not bound the bytes, lines or time of a
// response stream, and membrane 0.8's idle timer re-arms on every SSE byte
// (comments included).
//
// - maxBodyBytes: response body bytes read in all.
// - maxLineChars: one SSE line, and the unterminated rest held for the next
//   chunk.
// - maxEventChars: one SSE event's data lines together.
// - maxBlocks: content blocks in one Messages response (Messages only; the
//   Responses reader has no block-count bound).
// - overallMs: from the call's fetch to the body's end, response headers
//   included (the SDK's own request timeout covers only the headers, and
//   membrane's idle timer is re-armed by body activity). The fetch runs
//   under the reader's own signal, aborted when this passes; a failed
//   status's error body is read within it and maxBodyBytes.
// - afterStopMs: from the protocol's terminal event to the body's end. A
//   terminal event is not an answer until the body ends (EOF); a peer that
//   keeps the body open past it fails the call instead.
//
// What passing a bound does, exactly: the overall deadline aborts the
// read's own fetch signal (headers, body and any resend alike), whether
// its timer or a body read notices it first, and fails the call. The size, line, event, block and drain bounds cancel the body
// (its reader cancelled and released) and fail the call; they do not
// separately abort the fetch signal, which the cancelled body has ended.
// The byte bounds limit what is read, not peak memory: a failed status's
// error body (up to maxBodyBytes) is held as its chunks and then one
// contiguous copy before the SDK or membrane parses it, and an event's
// data (up to maxEventChars) is held whole while it is decoded. The timer
// is cleared whenever the read ends (EOF, failure, cancellation, an error
// status's body read, or a successful status without a body).

export interface PrivateReadLimits {
  readonly maxBodyBytes: number;
  readonly maxLineChars: number;
  readonly maxEventChars: number;
  readonly maxBlocks: number;
  readonly overallMs: number;
  readonly afterStopMs: number;
}

export const DEFAULT_PRIVATE_READ_LIMITS: PrivateReadLimits = Object.freeze({
  maxBodyBytes: 32 * 1024 * 1024,
  maxLineChars: 8 * 1024 * 1024,
  maxEventChars: 8 * 1024 * 1024,
  maxBlocks: 256,
  overallMs: 10 * 60_000,
  afterStopMs: 5_000,
});

/** `limits` with every field a positive finite number (else the default for that field). */
export function privateReadLimits(limits: Partial<PrivateReadLimits> | undefined): PrivateReadLimits {
  const out: Record<string, number> = { ...DEFAULT_PRIVATE_READ_LIMITS };
  for (const key of Object.keys(DEFAULT_PRIVATE_READ_LIMITS) as Array<keyof PrivateReadLimits>) {
    const value = limits?.[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) out[key] = value;
  }
  return Object.freeze(out) as unknown as PrivateReadLimits;
}

/**
 * `promise`, or 'timeout' once `deadline` (epoch ms) has passed. The losing
 * promise's rejection is observed, so no unhandled rejection follows a
 * cancelled read.
 */
export async function settleBefore<T>(promise: Promise<T>, deadline: number): Promise<T | 'timeout'> {
  promise.catch(() => {});
  const remaining = deadline - Date.now();
  if (remaining <= 0) return 'timeout';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), remaining); });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Cancel a body reader and release its lock; never throws. */
export function releaseReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    void reader.cancel().catch(() => {});
  } catch {
    // already released
  }
  try {
    reader.releaseLock();
  } catch {
    // a pending read or an already-released lock: the cancel above ends it
  }
}

/**
 * Splits decoded body text into lines in linear time: each chunk is scanned
 * once, and an unterminated line is held as its pieces (joined once, when
 * its terminator comes), at most `maxLineChars` of it.
 *
 * - 'sse': the SSE terminators CRLF, LF and CR (a CR ends its line at once;
 *   an LF right after it, in the same chunk or the next, is skipped).
 * - 'lf': LF only, one trailing CR stripped from each line: what membrane
 *   0.8's SSELineParser (multiline) reads, so a mirror of it frames the same
 *   lines.
 */
export class BoundedLines {
  private parts: string[] = [];
  private pending = 0;
  private skipLF = false;

  constructor(private readonly mode: 'sse' | 'lf', private readonly maxLineChars: number) {}

  /** The unterminated rest held so far. */
  get rest(): string {
    return this.parts.join('');
  }

  /**
   * Add `chunk` and pass every complete line to `onLine`. False when a line,
   * or the unterminated rest, is longer than the bound; nothing more is
   * passed.
   */
  feed(chunk: string, onLine: (line: string) => void): boolean {
    const n = chunk.length;
    let pos = 0;
    if (this.skipLF && n > 0) {
      this.skipLF = false;
      if (chunk.charCodeAt(0) === 10) pos = 1;
    }
    for (let i = pos; i < n; i++) {
      const c = chunk.charCodeAt(i);
      if (c !== 10 && !(c === 13 && this.mode === 'sse')) continue;
      if (this.pending + (i - pos) > this.maxLineChars) return false;
      const piece = chunk.slice(pos, i);
      let line = this.parts.length ? this.parts.join('') + piece : piece;
      this.parts = [];
      this.pending = 0;
      if (this.mode === 'lf' && line.endsWith('\r')) line = line.slice(0, -1);
      onLine(line);
      if (c === 13) {
        if (i + 1 >= n) this.skipLF = true;
        else if (chunk.charCodeAt(i + 1) === 10) i++;
      }
      pos = i + 1;
    }
    if (pos < n) {
      this.parts.push(chunk.slice(pos));
      this.pending += n - pos;
    }
    return this.pending <= this.maxLineChars;
  }

  /** Take the unterminated rest (membrane's flush reads it as a last line). */
  takeRest(): string {
    const rest = this.parts.join('');
    this.parts = [];
    this.pending = 0;
    return rest;
  }
}
