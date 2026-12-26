/**
 * Why the Memory Review that makes a write started: the Host's own fact, fixed at the start of the pass.
 * Never the model's words, and never guessed: a start the Host cannot name is `unknown`.
 *
 * Kept once in the write journal of a plan (types.ts, ReviewWriteJournal.origin), so that every operation of
 * the plan has the same one, and sent to OKFy as the `note` of each write: one fixed line built here from the
 * record alone, so that the same record always gives the same request.
 */
export const REVIEW_WRITE_TRIGGERS = ['early', 'cache-ttl', 'quiet', 'context-full', 'gap', 'manual', 'proactive', 'unknown'] as const;
export type ReviewWriteTrigger = typeof REVIEW_WRITE_TRIGGERS[number];
/**
 * The triggers every OKFy that takes `write_origin` knows. A later one (`quiet`) goes as the structured field only
 * to an OKFy whose `okfy_write` lists it (okfy.ts, okfyWriteTakesOrigin); to any other, the write carries the
 * `note` alone, so an older OKFy never refuses the write for a word it does not know.
 */
export const FIRST_REVIEW_WRITE_TRIGGERS: readonly ReviewWriteTrigger[] = ['early', 'cache-ttl', 'context-full', 'gap', 'manual', 'proactive', 'unknown'];

/** What an operator is told a Review of each trigger is. The one place for these names. */
const REVIEW_NAMES: Readonly<Record<ReviewWriteTrigger, string>> = {
  early: 'Idle Review', 'cache-ttl': 'Idle Review', quiet: 'Idle Review',
  'context-full': 'Pressure Review',
  gap: 'Gap Review',
  manual: 'Memory Review', proactive: 'Memory Review', unknown: 'Memory Review',
};

/** `Idle Review · trigger=cache-ttl`: how an operator is told which Review it is, in notices and in the Host log. */
export function reviewLabel(trigger: ReviewWriteTrigger): string {
  return `${REVIEW_NAMES[trigger]} · trigger=${trigger}`;
}

/** How a Review ended for the stretch it was about. A number the Host does not have is told as unknown. */
export type ReviewEnd =
  | { end: 'reviewed'; fromSequence?: number; throughSequence?: number }
  | { end: 'gap'; fromSequence?: number; throughSequence?: number }
  /** Nothing was credited: what follows `reviewedThroughSequence` is reviewed later. `code`: why, a fixed code. */
  | { end: 'waiting'; reviewedThroughSequence?: number; code?: string };

/** The log line of a Review's end: which Review, and how far it reviewed, that it left a gap, or what waits. */
export function reviewEndText(trigger: ReviewWriteTrigger, end: ReviewEnd): string {
  const n = (sequence: number | undefined): string => sequence === undefined ? 'unknown' : String(sequence);
  const how = end.end === 'waiting'
    ? `nothing credited${end.code ? ` (${end.code})` : ''}; what follows sequence ${n(end.reviewedThroughSequence)} waits for a later Review`
    : end.end === 'gap'
      ? `sequences ${n(end.fromSequence)}–${n(end.throughSequence)} are a gap: not reviewed in full, kept in history`
      : end.fromSequence !== undefined
        ? `sequences ${n(end.fromSequence)}–${n(end.throughSequence)} reviewed`
        : `reviewed through sequence ${n(end.throughSequence)}`;
  return `${reviewLabel(trigger)} ended: ${how}.`;
}

/** What the rounds of one Review took, for its end line. Numbers only. */
export interface ReviewFigures {
  /** Rounds the model answered. The tokens are of these, as the provider reported them; the summary of a fold is not in them. */
  rounds: number;
  /** All input, what was read from the prompt cache and written to it included. */
  inputTokens: number;
  cachedTokens: number;
  cacheWrittenTokens: number;
  /** Reasoning included. */
  outputTokens: number;
  corrections: number;
  folds: number;
  /** nativeReview.carryReasoning: in how many of the rounds the request held reasoning of earlier ones. Absent without the option. */
  reasoning?: number;
}

/**
 * The figures as the end line gives them, after how the Review ended; empty where no round was answered. `ms`: from the start
 * of the pass to its end, its writes and its waits for ordinary turns included.
 */
export function reviewFiguresText(figures: ReviewFigures | undefined, ms: number): string {
  if (!figures) return '';
  const { rounds, inputTokens, cachedTokens, cacheWrittenTokens, outputTokens, corrections, folds, reasoning } = figures;
  return ` [rounds=${rounds} input=${inputTokens} cached=${cachedTokens} cache-written=${cacheWrittenTokens} output=${outputTokens} ` +
    `corrections=${corrections} folds=${folds}${reasoning !== undefined ? ` reasoning-rounds=${reasoning}` : ''} seconds=${Math.round(ms / 1000)}]`;
}

export interface ReviewWriteOrigin {
  /**
   * early: idle with the window filling (`idle-window-fill`). cache-ttl: idle before the cache TTL ends
   * (`idle-cache-ttl`). quiet: idle after a long quiet (`idle-quiet`, v1IdleReview.quietAfterMs). context-full: the context start, the recovery of a held turn (`context-limit`), or
   * the Review of a rollover that has no safe cut. gap: a late Review of a gap of the timeline. manual: an
   * explicit request. proactive: the Review outside the native pass, started by its own schedule (proactiveReview,
   * removed; kept so a journal written before can still be read). unknown:
   * none of these could be named.
   */
  trigger: ReviewWriteTrigger;
  /** `gap` only, and always then: the number of the timeline entry. */
  gap?: number;
  /**
   * The bounds of the source: the first and last sequence of the stretch of Chronicle the pass is about (for
   * a gap, the gap's own bounds). Not a claim that every row between them was read: a late pass may read its
   * stretch shortened. Both or neither; left out when the Host has no reliable bounds.
   */
  fromSequence?: number;
  throughSequence?: number;
}

const whole = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * True for a record this Host could have written: a trigger of the closed list; `gap` exactly when the
 * trigger is `gap`; the bounds both or neither, whole numbers, first not after last; no other field.
 */
export function isReviewWriteOrigin(value: unknown): value is ReviewWriteOrigin {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  if (typeof o.trigger !== 'string' || !(REVIEW_WRITE_TRIGGERS as readonly string[]).includes(o.trigger)) return false;
  const gap = o.trigger === 'gap';
  const bounds = 'fromSequence' in o || 'throughSequence' in o;
  const allowed = ['trigger', ...(gap ? ['gap'] : []), ...(bounds ? ['fromSequence', 'throughSequence'] : [])];
  const keys = Object.keys(o);
  if (keys.length !== allowed.length || !allowed.every(key => keys.includes(key))) return false;
  if (gap && !whole(o.gap)) return false;
  return !bounds || (whole(o.fromSequence) && whole(o.throughSequence) && o.fromSequence <= o.throughSequence);
}

/**
 * The record as OKFy's `okfy_write` takes it in its field `write_origin` (OKFy's okfy-label-2): OKFy checks it
 * against its own closed list and forms the commit subject from it (`memory(cache-ttl): ...`,
 * `memory(gap #3): ...`), with the bounds in a trailer. From the record alone; undefined for no record or
 * one that is not valid. Sent only to an OKFy that lists the field (okfy.ts, okfyWriteTakesOrigin).
 */
export function reviewWriteWire(origin: ReviewWriteOrigin | undefined): Record<string, unknown> | undefined {
  if (origin === undefined || !isReviewWriteOrigin(origin)) return undefined;
  return {
    kind: 'memory-review',
    trigger: origin.trigger,
    ...(origin.gap !== undefined ? { gap: origin.gap } : {}),
    ...(origin.fromSequence !== undefined ? { seq: [origin.fromSequence, origin.throughSequence] } : {}),
  };
}

/** The fixed `note` line of a write, from its record alone; undefined for no record or one that is not valid. */
export function reviewWriteNote(origin: ReviewWriteOrigin | undefined): string | undefined {
  if (origin === undefined || !isReviewWriteOrigin(origin)) return undefined;
  const label = origin.trigger === 'gap' ? `gap#${origin.gap}` : origin.trigger;
  return `review=${label}` + (origin.fromSequence !== undefined ? ` seq=${origin.fromSequence}-${origin.throughSequence}` : '');
}
