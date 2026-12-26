/**
 * Native Memory Review pass failures and the uncertain-write stop, told apart
 * by their exact `ops:alert` selectors (extensions/bundle-memory:
 * coordinator.ts), for the service home and the WebUI ops strip.
 *
 * - `failed`: kind `bundle-native-review-pass-failed` with data.code one of
 *   the fixed native pass failure codes below, and data.detail when it is a
 *   single lowercase code token (the specific stage, such as
 *   `no-json-object` under `invalid-decision`), and data.trigger when it is
 *   one of the fixed triggers (write-origin.ts). The coordinator raises it once
 *   per failure category while that category is active, and clears it (kind
 *   `bundle-native-review-pass-failed-clear`) when a later native pass is
 *   credited. The exact pressureRecovery flag selects bounded retry guidance.
 *   Withdrawals (yielding to ordinary work), budget blocks, unproven credit
 *   and uncertain writes are not raised under this kind:
 *   they are either intentional or already reported by their own notice.
 * - `write-uncertain`: kind `bundle-review-write-uncertain` (the coordinator's
 *   reconciliation stop, `recordUnreconciledWrite`). A native write plan types
 *   it: `data.cause` is one of a closed set and `data.inMemoryOnly === false`
 *   says a saved write journal backs the stop, which then survives a restart
 *   and is raised again by the next host process. Each cause has its own fixed
 *   sentence: an effect that is genuinely unknown (`uncertain-effect`), a plan
 *   whose stopping write is known not to have landed while earlier ones may
 *   have (`incomplete-plan`), writes that were confirmed but not credited
 *   (`credit-not-finalized`), and a plan found open after an earlier host
 *   process ended (`process-lost`). A stop without a recognized cause (the
 *   non-native Review lanes) keeps the one text that covers every case and
 *   asserts none.
 * - `write-uncertain-clear`: kind `bundle-review-write-uncertain-clear`, raised
 *   only when a reconciliation settled the stop: the operator's, or with
 *   gitPublication the host's own (`byHost`). It closes the stop and nothing
 *   else, and says that nothing was replayed, and whether the plan's stretch
 *   was credited in the timeline or is a recorded gap (`stretch`).
 *   The exact pressureStillHeld flag distinguishes a still-held ordinary turn.
 *
 * Neither the producer's message nor any non-allowlisted data field is read:
 * the result holds only fixed codes/categories, closed flags and causes,
 * and an allowlisted non-negative integer for the frontier.
 * Note ids and operation ids are omitted on every destination built from it
 * (service home and WebUI ops strip alike); the authenticated operator client
 * (scripts/memory-review-hold.ts) is where a durable stop's ids are listed.
 */

import { REVIEW_WRITE_TRIGGERS, reviewLabel, type ReviewWriteTrigger } from '../write-origin.js';

export const REVIEW_PASS_FAILED_KIND = 'bundle-native-review-pass-failed';
export const REVIEW_PASS_FAILED_CLEAR_KIND = `${REVIEW_PASS_FAILED_KIND}-clear`;
export const REVIEW_WRITE_UNCERTAIN_KIND = 'bundle-review-write-uncertain';
export const REVIEW_WRITE_UNCERTAIN_CLEAR_KIND = `${REVIEW_WRITE_UNCERTAIN_KIND}-clear`;

/** Why a native write plan stopped (extensions/bundle-memory: ReviewWriteHoldReason), as a closed set. */
export type ReviewWriteStopCause = 'uncertain-effect' | 'incomplete-plan' | 'credit-not-finalized' | 'process-lost';
export const REVIEW_WRITE_STOP_CAUSES: readonly ReviewWriteStopCause[] = [
  'uncertain-effect', 'incomplete-plan', 'credit-not-finalized', 'process-lost',
];

export type ReviewPassCategory =
  | 'reply-unusable'
  | 'lookup-failed'
  | 'plan-refused'
  | 'write-refused'
  | 'state-check-refused'
  | 'credit-not-saved'
  | 'unclassified';

export const REVIEW_PASS_CATEGORIES: readonly ReviewPassCategory[] = [
  'reply-unusable', 'lookup-failed', 'plan-refused', 'write-refused', 'state-check-refused', 'credit-not-saved', 'unclassified',
];

/**
 * Every pass outcome code that is raised, by category. A code missing here
 * (credited, withdrawn, round-exceeds-ceiling, credit-unproven,
 * write-unconfirmed, write-incomplete or anything unknown) is never raised or classified.
 */
const CODE_CATEGORY: Readonly<Record<string, ReviewPassCategory>> = Object.freeze({
  'round-failed': 'reply-unusable',
  'window-compaction-failed': 'reply-unusable',
  'completion-unproven': 'reply-unusable',
  'answer-shape-refused': 'reply-unusable',
  'input-accounting-refused': 'reply-unusable',
  'tool-refused': 'reply-unusable',
  'invalid-decision': 'reply-unusable',
  'reply-empty': 'reply-unusable',
  'itinerary-decision-refused': 'reply-unusable',
  'lookup-limit': 'lookup-failed',
  'lookup-unavailable': 'lookup-failed',
  'lookup-failed': 'lookup-failed',
  'lookup-repeated': 'lookup-failed',
  'candidate-search-required': 'plan-refused',
  'plan-scope-refused': 'plan-refused',
  'plan-read-context-unproven': 'plan-refused',
  'plan-search-required': 'plan-refused',
  'plan-target-unread': 'plan-refused',
  'plan-target-truncated': 'plan-refused',
  'plan-base-mismatch': 'plan-refused',
  'plan-read-evicted': 'plan-refused',
  'plan-write-preflight-failed': 'plan-refused',
  'write-refused': 'write-refused',
  'dna-unavailable': 'state-check-refused',
  'revalidation-refused': 'state-check-refused',
  'credit-revalidation-refused': 'state-check-refused',
  'persistence-failed': 'credit-not-saved',
  'pass-failed': 'unclassified',
  'internal-failure': 'unclassified',
});

/** The category of a raised pass outcome code; null for codes that are never raised. */
export function reviewPassCategory(code: unknown): ReviewPassCategory | null {
  return typeof code === 'string' && Object.hasOwn(CODE_CATEGORY, code) ? CODE_CATEGORY[code]! : null;
}

/** How a write stop was settled, as its clear carries it: closed flags only. */
export interface ReviewWriteSettlement {
  /** gitPublication: by the host itself. Absent: by the operator's reconciliation. */
  byHost?: true;
  /** What the settlement left of the stretch the plan's Review read: credited in the timeline, or at least partly a recorded gap. Absent: open. */
  stretch?: 'credited' | 'gap';
}

export type ReviewPassNotice =
  | {
      outcome: 'failed'; category: ReviewPassCategory; code: string;
      /** The specific stage (a fixed lowercase token such as `no-json-object` or `thinking-only`), when valid. */
      detail?: string;
      /** What started the pass, when the Host named it. */
      trigger?: ReviewWriteTrigger;
      pressureRecovery?: true;
    }
  | { outcome: 'write-uncertain'; reviewedThroughSequence?: number; cause?: ReviewWriteStopCause; durable?: true }
  | ({ outcome: 'write-uncertain-clear'; reviewedThroughSequence?: number; pressureStillHeld?: true } & ReviewWriteSettlement);

/** Classify an `ops:alert` trace (or its kind/data). null = none of the selectors. */
export function reviewPassNotice(kind: unknown, data: unknown): ReviewPassNotice | null {
  const record = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {};
  if (kind === REVIEW_WRITE_UNCERTAIN_KIND || kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND) {
    const seq = record.reviewedThroughSequence;
    const frontier = typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? { reviewedThroughSequence: seq } : {};
    if (kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND) return {
      outcome: 'write-uncertain-clear',
      ...frontier,
      ...(record.pressureStillHeld === true ? { pressureStillHeld: true } : {}),
      ...(record.byHost === true ? { byHost: true } : {}),
      ...(record.stretch === 'credited' || record.stretch === 'gap' ? { stretch: record.stretch } : {}),
    };
    const cause = REVIEW_WRITE_STOP_CAUSES.find((known) => known === record.cause);
    return {
      outcome: 'write-uncertain',
      ...frontier,
      ...(cause ? { cause } : {}),
      // Only the producer's exact `false` says a saved record backs the stop.
      ...(record.inMemoryOnly === false ? { durable: true as const } : {}),
    };
  }
  if (kind !== REVIEW_PASS_FAILED_KIND) return null;
  const category = reviewPassCategory(record.code);
  const detail = typeof record.detail === 'string' && PASS_DETAIL_RE.test(record.detail) ? record.detail : undefined;
  const trigger = REVIEW_WRITE_TRIGGERS.find((known) => known === record.trigger);
  return category ? {
    outcome: 'failed', category, code: record.code as string,
    ...(detail ? { detail } : {}),
    ...(trigger ? { trigger } : {}),
    ...(record.pressureRecovery === true ? { pressureRecovery: true } : {}),
  } : null;
}

/** A fixed lowercase stage token only: no spaces, no content. */
const PASS_DETAIL_RE = /^[a-z][a-z0-9-]{0,63}$/;

const WHAT: Record<ReviewPassCategory, string> = {
  'reply-unusable': 'the private model round failed or its reply could not be used. No memory write was sent',
  'lookup-failed': 'a private memory lookup failed, or the Review asked for the same one again. No memory write was sent',
  'plan-refused': 'the proposed memory update (note or core) was refused before writing. No memory write was sent',
  'write-refused': 'the memory store refused the note or core write and reported no commit',
  'state-check-refused': 'a DNA, source or state check refused the pass. No memory write was sent',
  'credit-not-saved': 'the host could not save its Review state (the reviewed position, or a write plan\'s record ' +
    'before its first write). No memory write was sent',
  'unclassified': 'the pass ended without a fixed classification',
};

const ACTION: Record<ReviewPassCategory, string> = {
  'reply-unusable': 'Check the host logs and the provider route.',
  'lookup-failed': 'Check the memory store connector.',
  'plan-refused': 'If this repeats, check the host logs.',
  'write-refused': 'Check the memory bundle store and its logs.',
  'state-check-refused': 'Check DNA verification and the host logs.',
  'credit-not-saved': '', // STORAGE_FAULT carries the action.
  'unclassified': 'Check the host logs.',
};

/** Retry guidance for an ordinary failure: the backlog is only eligible for reassessment, never promised a pass. */
const REASSESSMENT = 'This backlog is not retried automatically in this host process; once newer history becomes ' +
  'reviewable, a later native pass is eligible for reassessment, subject to the remaining Review gates ' +
  '(budget, DNA, ordinary-work priority, quiescence).';

const PRESSURE_REASSESSMENT = 'A bounded automatic retry may follow only if this pressure episode has an attempt ' +
  'left and the remaining Review gates allow it. New history does not reopen a stopped pressure episode.';

/** A save failure leaves the strategy in a storage fault that refuses every later pass until it is re-initialized:
 * newer history does not resume Review. */
const STORAGE_FAULT = 'Native Memory Review stays stopped in this host process after this storage fault; newer ' +
  'history does not resume it. Fix the host data directory (disk space, permissions), then restart the host so ' +
  'the memory strategy reloads its saved state.';

/** What happened, per typed cause. Each sentence says only what that cause establishes. */
const STOP_WHAT: Record<ReviewWriteStopCause, string> = {
  'uncertain-effect': 'Native Memory Review dispatched a memory write whose outcome is unknown: it may or may not ' +
    'have landed',
  'incomplete-plan': 'A Native Memory Review write plan stopped before all of its writes were confirmed: the write ' +
    'it stopped at was refused or never sent and did not land, and any earlier write of that plan that was ' +
    'confirmed is kept',
  'credit-not-finalized': 'Native Memory Review wrote memory and the write was confirmed, but the reviewed ' +
    'position could not be credited or saved. Do not repeat the write',
  'process-lost': 'A Native Memory Review write plan was still open when an earlier host process ended: whether ' +
    'its open write landed is not known',
};

/** A stop a saved write journal backs. */
const STOP_DURABLE = 'This stop is saved and is kept across a restart; nothing is replayed. It is cleared only by ' +
  'a reconciliation from committed bundle evidence: the authenticated operator reconciliation ' +
  '(scripts/memory-review-hold.ts: list, then reconcile), or the host\'s own for an interrupted Git publication. It ' +
  'never repeats a write and makes no new Review; the most it credits is the stretch this plan\'s Review already read.';

/** A typed stop the host could not confirm saved: an earlier record of the plan may or may not be stored. */
const STOP_UNSAVED = 'The host could not confirm that this stop was saved: do not rely on it being kept across a ' +
  'restart. Reconcile the bundle before restarting the host: check whether the write landed, and do not repeat it ' +
  'if it did.';

/** The fixed stop text. Typed (a native write plan): one sentence per cause, and whether the stop is saved.
 * Untyped: the one text that is true whether the dispatched write's effect is unknown or was confirmed and a later
 * settlement step failed (that producer does not say which). */
export function reviewWriteUncertainText(
  reviewedThroughSequence?: number, cause?: ReviewWriteStopCause, durable = false,
): string {
  const frontier = reviewedThroughSequence === undefined ? '' : ` (${reviewedThroughSequence})`;
  if (cause !== undefined || durable) {
    const what = cause !== undefined ? STOP_WHAT[cause]
      : 'Native Memory Review dispatched a memory write that could not be settled';
    return `${what}. Nothing was credited. Memory Review and rollover are stopped; raw history and the last saved ` +
      `reviewed position${frontier} are kept. ${durable ? STOP_DURABLE : STOP_UNSAVED} ` +
      'Note and operation ids are omitted here.';
  }
  return 'Native Memory Review dispatched a memory write that could not be settled: either its outcome is ' +
    'unknown, or it was confirmed and a later step (such as a core check, crediting or saving the reviewed ' +
    'position) failed. This ' +
    'notice does not say which. Memory Review and rollover are stopped; raw history and the last saved reviewed ' +
    `position${frontier} are kept. Reconcile the bundle before restarting the host: check whether that write ` +
    'landed, and do not repeat it if it did. This stop is held in memory only and is not kept across a restart. ' +
    'Note and operation ids are omitted here; they are in failures.log.';
}

/** The fixed text of the stop's clear: only a reconciliation raises it. */
export function reviewWriteUncertainClearText(
  reviewedThroughSequence?: number, pressureStillHeld = false, settlement: ReviewWriteSettlement = {},
): string {
  const frontier = reviewedThroughSequence === undefined ? '' : ` (${reviewedThroughSequence})`;
  const { byHost, stretch } = settlement;
  const what = stretch === 'credited'
    ? 'No write was repeated and no new Review was made: all writes of the plan are proven published, so the timeline ' +
      `credits exactly the stretch its Review had read. The reviewed position${frontier} is unchanged`
    : `No write was repeated and nothing was credited: the reviewed position${frontier} is unchanged`;
  const history = stretch === 'credited' ? ''
    : stretch === 'gap' ? '. What the window moved past of that history stays stored as a recorded gap, which only a ' +
      'late gap Review (where enabled) reads again; any other rows of it are reviewed again by a later pass'
    : pressureStillHeld ? '' : ', and that history is reviewed again by a later pass';
  return `The Native Memory Review write stop was settled by ${byHost ? 'the host itself' : 'an explicit operator reconciliation'} ` +
    `from committed bundle evidence. ${what}${history}. ` +
    (pressureStillHeld ? 'The ordinary turn remains held by v1 pressure recovery.' : 'Memory Review and rollover may resume.');
}

/** Fixed text built only from the classified notice and its allowlisted fields. */
export function reviewPassText(notice: ReviewPassNotice): string {
  if (notice.outcome === 'write-uncertain-clear') {
    return reviewWriteUncertainClearText(notice.reviewedThroughSequence, notice.pressureStillHeld === true, notice);
  }
  if (notice.outcome === 'write-uncertain') {
    return reviewWriteUncertainText(notice.reviewedThroughSequence, notice.cause, notice.durable === true);
  }
  const reassessment = notice.pressureRecovery === true ? PRESSURE_REASSESSMENT : REASSESSMENT;
  const detail = notice.detail !== undefined && PASS_DETAIL_RE.test(notice.detail) ? `: ${notice.detail}` : '';
  const which = notice.trigger !== undefined ? `${reviewLabel(notice.trigger)}; ` : '';
  return `Native Memory Review pass failed (${which}${notice.code}${detail}): ${WHAT[notice.category]}. Nothing was credited; ` +
    'the reviewed frontier is unchanged and raw history is kept. ' +
    `${notice.category === 'credit-not-saved' ? STORAGE_FAULT : `${reassessment} ${ACTION[notice.category]}`}`;
}

/** An `ops:alert` pass-failure, uncertain-write stop or stop-clear trace with its producer message and data replaced by the
 * fixed text and allowlisted fields only (no note or operation ids); any other event as given. */
export function withReviewPassText<E extends { type: string; [k: string]: unknown }>(event: E): E {
  if (event.type !== 'ops:alert') return event;
  const notice = reviewPassNotice(event.kind, event.data);
  if (!notice) return event;
  if (notice.outcome === 'write-uncertain-clear') {
    return {
      ...event,
      message: reviewPassText(notice),
      data: {
        ...(notice.reviewedThroughSequence !== undefined ? { reviewedThroughSequence: notice.reviewedThroughSequence } : {}),
        ...(notice.pressureStillHeld ? { pressureStillHeld: true } : {}),
        ...(notice.byHost ? { byHost: true } : {}),
        ...(notice.stretch ? { stretch: notice.stretch } : {}),
      },
    };
  }
  if (notice.outcome === 'write-uncertain') {
    return {
      ...event,
      message: reviewPassText(notice),
      data: {
        ...(notice.reviewedThroughSequence !== undefined ? { reviewedThroughSequence: notice.reviewedThroughSequence } : {}),
        reconciliationRequired: true,
        inMemoryOnly: notice.durable !== true,
        ...(notice.cause ? { cause: notice.cause } : {}),
      },
    };
  }
  return {
    ...event,
    message: reviewPassText(notice),
    data: {
      code: notice.code, category: notice.category,
      ...(notice.detail ? { detail: notice.detail } : {}),
      ...(notice.trigger ? { trigger: notice.trigger } : {}),
      ...(notice.pressureRecovery ? { pressureRecovery: true } : {}),
    },
  };
}
