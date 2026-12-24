/**
 * An actual automatic start of a v1 Native Memory Review pass
 * (extensions/bundle-memory: strategy.ts, nativeReview.v1AutoStart), told
 * apart by its exact `ops:alert` selector, for the service home.
 *
 * - kind `bundle-native-review-started`, with data.reason exactly one of
 *   the fixed reasons below. Emitted once, when the pass has begun (never
 *   for an assessment that started nothing, a manual pass or a bounded
 *   recovery pass). It has no clear and is not an incident. Its delivery is
 *   best effort and not awaited: a failed post neither stops nor changes the
 *   pass, and a post's own timestamp is its delivery, which may come after
 *   the pass ended.
 *
 * Neither the producer's message nor any other data field is read: the
 * result holds only the fixed reason. The three idle reasons are told as one
 * thing, an Idle Review, each with its own trigger; `context-limit` is not one
 * of them. The reasons themselves are stored values and keep their names.
 */

import { knownEpisodeDetail } from './review-detail-vocabulary.js';
import type { ReviewWriteTrigger } from '../write-origin.js';

export const REVIEW_STARTED_KIND = 'bundle-native-review-started';

export type ReviewStartReason = 'idle-cache-ttl' | 'idle-window-fill' | 'idle-quiet' | 'context-limit';
export const REVIEW_START_REASONS: readonly ReviewStartReason[] = ['idle-cache-ttl', 'idle-window-fill', 'idle-quiet', 'context-limit'];

export interface ReviewStartNotice { reason: ReviewStartReason }

/** The trigger each idle reason is told with: the word its writes carry too (write-origin.ts, ReviewWriteTrigger). */
const IDLE_TRIGGER = {
  'idle-window-fill': 'early',
  'idle-cache-ttl': 'cache-ttl',
  'idle-quiet': 'quiet',
} as const satisfies Partial<Record<ReviewStartReason, ReviewWriteTrigger>>;
export type IdleReviewStartReason = keyof typeof IDLE_TRIGGER;

/** `Idle Review · trigger=cache-ttl`: how an operator is told an idle start. */
export function idleReviewLabel(reason: IdleReviewStartReason): string {
  return `Idle Review · trigger=${IDLE_TRIGGER[reason]}`;
}

const WHY: Record<ReviewStartReason, string> = {
  'idle-cache-ttl': idleReviewLabel('idle-cache-ttl'),
  'idle-window-fill': idleReviewLabel('idle-window-fill'),
  'idle-quiet': idleReviewLabel('idle-quiet'),
  'context-limit': 'approaching context limit',
};

/** Classify an `ops:alert` trace (or its kind/data). null = not an automatic start of a fixed reason. */
export function reviewStartNotice(kind: unknown, data: unknown): ReviewStartNotice | null {
  if (kind !== REVIEW_STARTED_KIND || !data || typeof data !== 'object' || Array.isArray(data)) return null;
  const reason = REVIEW_START_REASONS.find((r) => r === (data as Record<string, unknown>).reason);
  return reason ? { reason } : null;
}

/** The fixed reason phrase. */
export function reviewStartReasonText(reason: ReviewStartReason): string {
  return WHY[reason];
}

/** Fixed text built only from the reason. */
export function reviewStartText(notice: ReviewStartNotice): string {
  return `Native Memory Review started automatically: ${WHY[notice.reason]}.`;
}

/**
 * The end of a v1 ordinary admission pressure episode (nativeReview.v1AutoStart),
 * by exact `ops:alert` selector, for the service home. Plain announcements:
 * no clear, not incidents, best effort.
 *
 * - kind `bundle-native-review-finished`: Review credited everything through
 *   the episode's boundary; the context window moves past it. Also emitted
 *   for every automatically started pass (one with a start notice) whose
 *   credit committed, through its credited frontier, with attempts 1.
 * - kind `bundle-native-review-failed`, data.outcome:
 *   - `gap`: Review did not complete; the stretch was recorded as an
 *     unreviewed gap (rows kept in history) and the window moves past it
 *     without Review credit. data.cause tells a Review that never sent a model
 *     round (`review-not-started`) from a model round that failed
 *     (`review-failed`) and from an unconfirmed write that is not retried
 *     (`write-unconfirmed`).
 *   - `held`: nothing could be moved; the turn stays held, nothing dropped.
 *   - `ended`: nothing could be moved and the waiting turn had no window to
 *     go on in (it was a continuation, a retry or a start refused at its
 *     compile), so the Host ended it: its stored rows are kept, it has no
 *     final answer, and no tool is run again.
 *   - `stalled`: a turn has waited with the episode unchanged for
 *     data.waitedMinutes and no stop was reached; data.cause is a fixed label
 *     of what keeps recovery from moving (REVIEW_STALL_CAUSES). The Host
 *     changed nothing.
 *
 * Only data.reason, data.outcome and data.cause from fixed lists, data.detail
 * by closed membership (review-detail-vocabulary.ts knownEpisodeDetail: the
 * specific cause, such as `revalidation-prefix-content-changed`; a known
 * category with an unknown stage keeps the category only, anything else is
 * dropped), and the allowlisted non-negative integers are read; never the
 * producer's message.
 */
export const REVIEW_FINISHED_KIND = 'bundle-native-review-finished';
export const REVIEW_FAILED_KIND = 'bundle-native-review-failed';

export type ReviewFailedCause =
  | 'review-not-started' | 'review-failed' | 'write-unconfirmed'
  | 'held-input-exceeds-cap' | 'held-input-exceeds-room' | 'no-coherent-cut' | 'recovery-fault';
export const REVIEW_FAILED_CAUSES: readonly ReviewFailedCause[] = [
  'review-not-started', 'review-failed', 'write-unconfirmed', 'held-input-exceeds-cap', 'held-input-exceeds-room',
  'no-coherent-cut', 'recovery-fault',
];
const GAP_CAUSES: readonly ReviewFailedCause[] = ['review-not-started', 'review-failed', 'write-unconfirmed'];
/** What keeps recovery from moving when a wait is reported as `stalled`: only with that outcome. */
export type ReviewStallCause =
  | 'review-in-flight' | 'move-not-taken' | 'assessment-busy' | 'host-quiesced' | 'turn-alive' | 'retry-wait' | 'no-progress';
export const REVIEW_STALL_CAUSES: readonly ReviewStallCause[] = [
  'review-in-flight', 'move-not-taken', 'assessment-busy', 'host-quiesced', 'turn-alive', 'retry-wait', 'no-progress',
];

const EPISODE_FIGURES = [
  'attempts', 'fromSequence', 'throughSequence', 'reviewedThroughSequence', 'actualTokens', 'capTokens',
  'heldInputTokens', 'ordinaryRoomTokens', 'waitedMinutes', 'fixedTokens',
] as const;
export type ReviewEpisodeFigures = Partial<Record<typeof EPISODE_FIGURES[number], number>>;

/**
 * Actual confirmed OKFy write counts for a credited Review finish: present
 * ONLY when every credited pass in the reported scope has verified confirmed
 * write counts (never from offered/refused/uncertain writes, and absent when
 * effects are unknown such as historical credit or legacy persisted state).
 */
export interface ReviewConfirmedWrites {
  notesCreated: number;
  notesUpdated: number;
  coreCreated: number;
  coreUpdated: number;
  /** Notes an idle Review deleted (okfy_reorganize action "delete"); absent when none. */
  notesDeleted?: number;
  /** Notes an idle Review moved to a new ID (okfy_reorganize action "move"); absent when none. */
  notesMoved?: number;
  /** Timeline pages an idle Review marked `folded: true` (v1IdleReview.fold); absent when none. */
  timelineFolded?: number;
}

const CONFIRMED_WRITE_FIELDS = ['notesCreated', 'notesUpdated', 'coreCreated', 'coreUpdated'] as const;

export type ReviewEpisodeNotice =
  | { phase: 'finished'; reason: ReviewStartReason; figures: ReviewEpisodeFigures; confirmedWrites?: ReviewConfirmedWrites }
  | {
      phase: 'failed'; reason: ReviewStartReason; outcome: 'gap' | 'held' | 'ended' | 'blocked' | 'stalled';
      cause: ReviewFailedCause | ReviewStallCause;
      /** The specific fixed code (such as `revalidation-prefix-content-changed`), by closed membership only. */
      detail?: string; figures: ReviewEpisodeFigures;
    };

const safeNonNeg = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

function episodeFigures(data: Record<string, unknown>): ReviewEpisodeFigures {
  const out: ReviewEpisodeFigures = {};
  for (const key of EPISODE_FIGURES) {
    const v = safeNonNeg(data[key]);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/**
 * Read confirmed write counts ONLY when all four fields are safe non-negative
 * integers. Missing or partial counts mean effects are unknown (legacy event
 * or untracked scope) and are never defaulted to zero.
 */
function parseConfirmedWrites(data: Record<string, unknown>): ReviewConfirmedWrites | undefined {
  const vals: Partial<ReviewConfirmedWrites> = {};
  for (const key of CONFIRMED_WRITE_FIELDS) {
    const v = safeNonNeg(data[key]);
    if (v === undefined) return undefined;
    vals[key] = v;
  }
  const deleted = safeNonNeg(data.notesDeleted);
  if (deleted !== undefined && deleted > 0) vals.notesDeleted = deleted;
  const moved = safeNonNeg(data.notesMoved);
  if (moved !== undefined && moved > 0) vals.notesMoved = moved;
  const folded = safeNonNeg(data.timelineFolded);
  if (folded !== undefined && folded > 0) vals.timelineFolded = folded;
  return vals as ReviewConfirmedWrites;
}

/** Classify an `ops:alert` trace (or its kind/data). null = not a pressure episode end of fixed values. */
export function reviewEpisodeNotice(kind: unknown, data: unknown): ReviewEpisodeNotice | null {
  if ((kind !== REVIEW_FINISHED_KIND && kind !== REVIEW_FAILED_KIND) || !data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const d = data as Record<string, unknown>;
  const reason = REVIEW_START_REASONS.find((r) => r === d.reason);
  if (!reason) return null;
  if (kind === REVIEW_FINISHED_KIND) {
    const confirmedWrites = parseConfirmedWrites(d);
    return {
      phase: 'finished',
      reason,
      figures: episodeFigures(d),
      ...(confirmedWrites ? { confirmedWrites } : {}),
    };
  }
  const outcome = d.outcome === 'gap' || d.outcome === 'held' || d.outcome === 'ended' || d.outcome === 'blocked' ||
    d.outcome === 'stalled' ? d.outcome : null;
  if (outcome === 'stalled') {
    const stall = REVIEW_STALL_CAUSES.find((c) => c === d.cause);
    return stall ? { phase: 'failed', reason, outcome, cause: stall, figures: episodeFigures(d) } : null;
  }
  const cause = REVIEW_FAILED_CAUSES.find((c) => c === d.cause);
  if (!outcome || !cause || (outcome === 'gap') !== GAP_CAUSES.includes(cause)) return null;
  const detail = knownEpisodeDetail(d.detail);
  return { phase: 'failed', reason, outcome, cause, ...(detail ? { detail } : {}), figures: episodeFigures(d) };
}

const num = (v: number | undefined): string => v === undefined ? '?' : String(v);

const CAUSE_TEXT: Record<ReviewFailedCause, string> = {
  'review-not-started': 'no Review model round was sent',
  'review-failed': 'a Review model round was sent and the pass failed',
  'write-unconfirmed': 'a Review write is unconfirmed and is not retried before reconciliation',
  'held-input-exceeds-cap': 'no complete exchange precedes the held input, and that input alone is over the cap',
  'held-input-exceeds-room': 'the input held after the last complete exchange is by itself over the ordinary room ' +
    '(the configured context limit less the reply reserve), so no context window can carry it',
  'no-coherent-cut': 'no context window can start at the boundary now, and none at the newest whole messages either',
  'recovery-fault': 'the memory state could not be read or saved',
};

const STALL_TEXT: Record<ReviewStallCause, string> = {
  'review-in-flight': 'a Memory Review pass has not ended',
  'move-not-taken': 'the context window can move, and no ordinary start has taken the move',
  'assessment-busy': 'another Review assessment holds the slot',
  'host-quiesced': 'the Host is quiesced',
  'turn-alive': 'the agent framework reports a turn alive or parked, so recovery does not run',
  'retry-wait': 'recovery waits for its next attempt',
  'no-progress': 'recovery can run and has changed nothing',
};
const isStallCause = (c: ReviewFailedCause | ReviewStallCause): c is ReviewStallCause =>
  (REVIEW_STALL_CAUSES as readonly string[]).includes(c);

function confirmedWritesClause(c: ReviewConfirmedWrites | undefined): string {
  if (!c) return '';
  const total = c.notesCreated + c.notesUpdated + c.coreCreated + c.coreUpdated + (c.notesDeleted ?? 0) + (c.notesMoved ?? 0) +
    (c.timelineFolded ?? 0);
  if (total === 0) return '; no memory writes';
  const parts: string[] = [];
  if (c.notesCreated > 0) parts.push(`${c.notesCreated} note${c.notesCreated === 1 ? '' : 's'} created`);
  if (c.notesUpdated > 0) parts.push(`${c.notesUpdated} note${c.notesUpdated === 1 ? '' : 's'} updated`);
  if ((c.notesDeleted ?? 0) > 0) parts.push(`${c.notesDeleted} note${c.notesDeleted === 1 ? '' : 's'} deleted`);
  if ((c.notesMoved ?? 0) > 0) parts.push(`${c.notesMoved} note${c.notesMoved === 1 ? '' : 's'} moved`);
  if ((c.timelineFolded ?? 0) > 0) {
    parts.push(`${c.timelineFolded} timeline ${c.timelineFolded === 1 ? 'entry' : 'entries'} folded`);
  }
  if (c.coreCreated > 0) parts.push(`${c.coreCreated} core created`);
  if (c.coreUpdated > 0) parts.push(`${c.coreUpdated} core updated`);
  return `; confirmed memory writes: ${parts.join(', ')}`;
}

/** Fixed text built only from the classified values. */
export function reviewFinishedText(
  f: ReviewEpisodeFigures & { reason: ReviewStartReason; confirmedWrites?: ReviewConfirmedWrites },
): string {
  return `Native Memory Review finished (${WHY[f.reason]}): reviewed through sequence ${num(f.throughSequence)} ` +
    `after ${num(f.attempts)} attempt(s)${confirmedWritesClause(f.confirmedWrites)}; the context window moves past it.`;
}

/** Fixed text built only from the classified values. */
export function reviewFailedText(f: ReviewEpisodeFigures & {
  reason: ReviewStartReason; outcome: 'gap' | 'held' | 'ended' | 'blocked' | 'stalled';
  cause: ReviewFailedCause | ReviewStallCause; detail?: string;
}): string {
  if (f.outcome === 'stalled' || isStallCause(f.cause)) {
    return `Native Memory Review recovery has not moved (${WHY[f.reason]}): an ordinary turn has waited about ` +
      `${num(f.waitedMinutes)} minute(s) with nothing changed, after ${num(f.attempts)} attempt(s): ` +
      `${isStallCause(f.cause) ? STALL_TEXT[f.cause] : 'the reason is not known'}. Nothing was dropped, no tool is run again, and ` +
      'the Host ended, retried and restarted nothing. If it stays so, it needs an operator: a restart ends the waiting turn.';
  }
  if (f.outcome === 'gap') {
    const known = knownEpisodeDetail(f.detail);
    const detail = known !== undefined ? ` (${known})` : '';
    return `Native Memory Review failed (${WHY[f.reason]}): ${CAUSE_TEXT[f.cause]}${detail}, after ${num(f.attempts)} attempt(s). ` +
      `Sequences ${num(f.fromSequence)}–${num(f.throughSequence)} are recorded as an unreviewed gap and kept in history; ` +
      'the context window moves past them without Review credit.';
  }
  if (f.outcome === 'ended' && f.cause === 'held-input-exceeds-cap') {
    const next = f.fixedTokens !== undefined && f.capTokens !== undefined && f.fixedTokens >= f.capTokens
      ? 'System and tools alone need ~' + num(f.fixedTokens) + ' tokens. Reduce them before sending again.'
      : 'Send a shorter message without large attachments. If it repeats, check the system prompt, tools and pending writes.';
    return 'Native Memory Review could not make room. The waiting ordinary turn was ended ' +
      '(~' + num(f.actualTokens) + ' tokens, cap ' + num(f.capTokens) + ', ' + num(f.attempts) + ' attempts). ' +
      'No final answer. Stored rows are kept and no tool is run again. ' + next;
  }
  const ended = f.outcome === 'ended'
    ? 'The waiting ordinary turn was ended, as no context window can carry it: its stored rows are kept, it has no final answer, ' +
      'and no tool is run again. ' +
      'The next message starts a new turn.'
    : f.outcome === 'blocked'
      ? 'An ordinary turn waits and the Host could not confirm that it ended, so it is blocked: nothing was dropped, no ' +
        'tool is run again, and the ending is not repeated blindly. If it stays so, it needs an operator: a restart ends ' +
        'the waiting turn.'
      : null;
  if (f.cause === 'held-input-exceeds-room') {
    return `Native Memory Review could not make room (${WHY[f.reason]}): ${CAUSE_TEXT[f.cause]} ` +
      `(held input ~${num(f.heldInputTokens)} tokens, ordinary room ${num(f.ordinaryRoomTokens)}), after ${num(f.attempts)} ` +
      'attempt(s). ' + (ended ?? 'The ordinary turn stays held until the input or the configuration changes; nothing was dropped.');
  }
  return `Native Memory Review could not make room (${WHY[f.reason]}): ${CAUSE_TEXT[f.cause]}, after ${num(f.attempts)} ` +
    'attempt(s). ' + (ended ??
      `The ordinary turn stays held (~${num(f.actualTokens)} tokens, cap ${num(f.capTokens)}); nothing was dropped.`);
}

/** Fixed text for a classified episode notice. */
export function reviewEpisodeText(notice: ReviewEpisodeNotice): string {
  return notice.phase === 'finished'
    ? reviewFinishedText({
        reason: notice.reason,
        ...notice.figures,
        ...(notice.confirmedWrites ? { confirmedWrites: notice.confirmedWrites } : {}),
      })
    : reviewFailedText({ reason: notice.reason, outcome: notice.outcome, cause: notice.cause,
      ...(notice.detail ? { detail: notice.detail } : {}), ...notice.figures });
}

const RESERVED_EPISODE_KINDS: readonly string[] = [REVIEW_STARTED_KIND, REVIEW_FINISHED_KIND, REVIEW_FAILED_KIND];
/** Fixed text for a reserved start/finished/failed kind whose data does not classify. */
export const UNCLASSIFIED_EPISODE_TEXT =
  'Native Memory Review reported an episode notice the Host could not classify. Check the host logs.';

/** An `ops:alert` start/finished/failed trace with its producer message and data
 * replaced by the fixed text and allowlisted fields only (no content or IDs);
 * a reserved kind that does not classify carries fixed text and no data;
 * any other event as given. */
export function withReviewEpisodeText<E extends { type: string; [k: string]: unknown }>(event: E): E {
  if (event.type !== 'ops:alert') return event;
  const start = reviewStartNotice(event.kind, event.data);
  if (start) {
    return { ...event, message: reviewStartText(start), data: { reason: start.reason } };
  }
  const episode = reviewEpisodeNotice(event.kind, event.data);
  if (!episode) {
    // A reserved episode kind that does not classify (malformed or version-skewed producer input) fails closed:
    // fixed text and no data, never the producer's message or fields.
    return RESERVED_EPISODE_KINDS.includes(event.kind as string)
      ? { ...event, message: UNCLASSIFIED_EPISODE_TEXT, data: {} }
      : event;
  }
  if (episode.phase === 'finished') {
    return {
      ...event,
      message: reviewEpisodeText(episode),
      data: {
        reason: episode.reason,
        ...episode.figures,
        ...(episode.confirmedWrites ? { ...episode.confirmedWrites } : {}),
      },
    };
  }
  return {
    ...event,
    message: reviewEpisodeText(episode),
    data: {
      reason: episode.reason,
      outcome: episode.outcome,
      cause: episode.cause,
      ...(episode.detail ? { detail: episode.detail } : {}),
      ...episode.figures,
    },
  };
}
