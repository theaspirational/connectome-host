// Which failing requests an llm-calls writer keeps in full: the first of each
// kind of error in a lineage's run of failures, within a budget per log. The
// run's later failures of that kind (each retry, each turn of an outage or a
// rate limit) record the request's hash and size instead. All three writers
// (Anthropic, Bedrock and the generic wrapper) hold one FailedRequestCopies.

import { cacheLineageKey } from '@animalabs/membrane';
import { createHash } from 'node:crypto';
import { MAX_RECORD_BYTES } from './logging-record.js';

const FAILING_RUNS_REMEMBERED = 256;

const FAILED_REQUEST_COPY_BUDGET = 64 * 1024 * 1024;

const FAILED_REQUEST_COPY_REFILL_MS = 24 * 60 * 60 * 1000;

/** membrane's default retry delays are at most five minutes, so a call's
 *  retries fall within one run. */
const FAILING_RUN_GAP_MS = 60 * 60 * 1000;

export type Written = { lineage: string | undefined; kind: string; bytes: number; requestSha256: string };

type FailingRun = { kinds: Map<string, string>; lastFailureAt: number };

/** membrane types every 5xx as `server`, and a 500 can be an invalid request,
 *  so the kind carries the HTTP status. `fields` are describeErrorObject's. */
export function failureKind(fields: Record<string, unknown> | undefined): string {
  const name = (fields?.error as { name?: unknown } | undefined)?.name;
  const type = typeof fields?.errorType === 'string' ? fields.errorType : `untyped ${typeof name === 'string' ? name : ''}`;
  return typeof fields?.httpStatus === 'number' ? `${type} ${fields.httpStatus}` : type;
}

/** The lineage of a request the generic wrapper logs, which is membrane's
 *  ProviderRequest rather than the wire body. Membrane's Responses formatter
 *  leaves `system` out where the input has a system or developer item, so those
 *  items stand in for it. */
export function providerRequestLineage(request: { model?: unknown; system?: unknown; tools?: unknown; messages?: unknown }): string | undefined {
  try {
    const messages = Array.isArray(request.messages) ? request.messages as Array<{ role?: unknown } | null> : [];
    const system = request.system ?? messages.filter((m) => m?.role === 'system' || m?.role === 'developer');
    return cacheLineageKey({ model: request.model, system, tools: request.tools });
  } catch {
    return undefined;
  }
}

export class FailedRequestCopies {
  /** Keyed by lineage, not request: agent-framework adds its failure marker
   *  and new messages to each turn's request. */
  private readonly failingRuns = new Map<string, FailingRun>();
  private readonly failedCopyBudget = FAILED_REQUEST_COPY_BUDGET;
  private failedCopyRoom: number | undefined;
  private failedCopyRefilledAt = 0;
  private budgetRefusalTold = false;

  /** With `fullPayloads` (LLM_CALLS_FULL_PAYLOADS=1), every failing request is kept. */
  constructor(private readonly fullPayloads: boolean) {}

  /** What a failed call's record says of its request. Once the record is
   *  written whole, pass `remember` to rememberFailedRequest.
   *
   *  A rate-limit error's request is kept like any other's: Anthropic answers
   *  an OAuth request whose first system block isn't the Claude Code identity
   *  with a masked 429. */
  errorRequestFields(rawRequest: unknown, lineage: string | undefined, kind: string, aborted: boolean): {
    fields: Record<string, unknown>;
    remember?: Written;
  } {
    if (rawRequest == null) return { fields: { rawRequest } };
    let text: string | undefined;
    try { text = JSON.stringify(rawRequest); } catch { }
    if (typeof text !== 'string') return { fields: { rawRequest } };
    const requestSha256 = createHash('sha256').update(text).digest('hex');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (this.fullPayloads) return { fields: { rawRequest, requestSha256 } };
    const omitted = (because: string) => ({
      fields: {
        requestSha256,
        rawRequestOmitted: {
          bytes,
          reason: `${because}; LLM_CALLS_FULL_PAYLOADS=1, read when the host starts, keeps the full request of every call, successes and keepalive pokes included (within the 16 MiB line bound), so it's for a capture, not for leaving on`,
        },
      },
    });
    if (aborted) return omitted('a cancelled call (membrane types it `abort`) is never the request\'s doing');
    const run = lineage === undefined ? undefined : this.followRun(lineage);
    const copySha256 = run?.kinds.get(kind);
    if (copySha256 !== undefined) {
      const note = omitted('this lineage has failed with this kind of error (its type, or for an untyped error its name, '
        + 'with its HTTP status when it has one) since a call on it last succeeded, with no more than an hour between its '
        + 'failures, and an earlier error record in this log, whose requestSha256 is copySha256, has in full the first '
        + 'request of this kind that the log kept '
        + `since it began following this run (it follows the runs of the ${FAILING_RUNS_REMEMBERED} lineages whose runs began `
        + 'latest), unless the file was rotated, truncated or removed since');
      return { fields: { ...note.fields, rawRequestOmitted: { ...note.fields.rawRequestOmitted, copySha256 } } };
    }
    if (bytes >= MAX_RECORD_BYTES) {
      return omitted('the request alone is at or over the 16 MiB line bound, so no record of it can be written whole');
    }
    if (bytes > this.failedCopyRoomNow()) {
      this.tellBudgetRefusal(bytes);
      return omitted(`this log's budget for failing requests in full (${this.failedCopyBudget} bytes, refilled at that `
        + 'much a day) has no room for this one now');
    }
    return { fields: { rawRequest, requestSha256 }, remember: { lineage, kind, bytes, requestSha256 } };
  }

  private followRun(lineage: string): FailingRun {
    const now = Date.now();
    const run = this.failingRuns.get(lineage);
    if (run && now - run.lastFailureAt <= FAILING_RUN_GAP_MS) {
      run.lastFailureAt = Math.max(run.lastFailureAt, now);
      return run;
    }
    if (run) this.failingRuns.delete(lineage);
    const started: FailingRun = { kinds: new Map(), lastFailureAt: now };
    this.failingRuns.set(lineage, started);
    if (this.failingRuns.size > FAILING_RUNS_REMEMBERED) {
      for (const [other, otherRun] of this.failingRuns) {
        if (now - otherRun.lastFailureAt > FAILING_RUN_GAP_MS) this.failingRuns.delete(other);
      }
      while (this.failingRuns.size > FAILING_RUNS_REMEMBERED) {
        this.failingRuns.delete(this.failingRuns.keys().next().value as string);
      }
    }
    return started;
  }

  private failedCopyRoomNow(): number {
    const now = Date.now();
    const room = this.failedCopyRoom === undefined
      ? this.failedCopyBudget
      : Math.min(this.failedCopyBudget,
        this.failedCopyRoom + (Math.max(0, now - this.failedCopyRefilledAt) * this.failedCopyBudget) / FAILED_REQUEST_COPY_REFILL_MS);
    this.failedCopyRoom = room;
    this.failedCopyRefilledAt = Math.max(this.failedCopyRefilledAt, now);
    return room;
  }

  private tellBudgetRefusal(bytes: number): void {
    if (this.budgetRefusalTold) return;
    this.budgetRefusalTold = true;
    try {
      console.error(`[llm-calls] ${new Date().toISOString()} the budget for failing requests in full `
        + `(${this.failedCopyBudget} bytes, refilled at that much a day) has no room for one of ${bytes} bytes: `
        + 'a failing request is kept in full only while the budget has room for its size, and is otherwise recorded '
        + 'by size and hash. LLM_CALLS_FULL_PAYLOADS=1, read when the host starts, keeps the full request '
        + "of every call, successes and keepalive pokes included (within the 16 MiB line bound), so it's for a capture, "
        + 'not for leaving on.');
    } catch { }
  }

  rememberFailedRequest({ lineage, kind, bytes, requestSha256 }: Written): void {
    this.failedCopyRoom = this.failedCopyRoomNow() - bytes;
    this.budgetRefusalTold = false;
    if (lineage !== undefined) this.failingRuns.get(lineage)?.kinds.set(kind, requestSha256);
  }

  /** A call on the lineage succeeded. Not called for a keepalive poke:
   *  membrane's poke replays the lineage's latest request the provider began
   *  answering, with max_tokens 0 and no stream, so it can succeed while every
   *  new call fails. */
  endFailingRun(lineage: unknown): void {
    if (typeof lineage === 'string') this.failingRuns.delete(lineage);
  }
}
