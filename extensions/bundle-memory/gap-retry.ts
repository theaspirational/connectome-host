/**
 * nativeReview.v1GapReview: whether a gap may be given a Gap Review by the Host itself, and when
 * (PersistedV1Recovery.gaps). Each gap has one account: how many long retries it had, one time and one fixed word.
 *
 * No pass is taken over a gap the bundle's history has a note change for (BundleStore.gapHistory): the account can
 * be older than that history, as after a fork of the Chronicle. A long retry, and any pass over a gap with no account
 * (recorded by an earlier Host, which may have had a pass that wrote and left nothing behind), is taken only where
 * the history also shows that no note was changed; otherwise it is `history-unproven`. A pass that a restart cut off
 * (`started`) is a failed one by the same proof, unless its first write was on its way (PersistedV1Recovery.wrote).
 * There is no limit on how many gaps are taken in a day: each has its own pause, and they are taken one at a time.
 * A gap whose anchor is followed
 * by a write with no rows, while the history also holds a Review of rows the Chronicle branch in use does not have,
 * is not taken at all (`history-ahead`).
 */
import type { Sequence } from '@animalabs/context-manager';
import type { PersistedV1GapRetry, V1GapReason } from './types.js';

/** The pause after a failure and after the first long retry, and from then on. */
export const V1_GAP_RETRY_MS = 24 * 3_600_000;
export const V1_GAP_RETRY_LATE_MS = 7 * V1_GAP_RETRY_MS;

export const V1_GAP_RETRY_REASONS = ['not-tried', 'started', 'no-effect', 'notes-written', 'write-unknown', 'closed'] as const;
export type V1GapRetryReason = typeof V1_GAP_RETRY_REASONS[number];

/** Why the Host does not take a gap by itself again (fixed words). */
export type V1GapHeld = 'history-ahead' | 'history-unproven' | 'interrupted' | 'notes-written' | 'write-unknown';

/** The account a gap starts with, in the state write that records it. A gap whose Review may have written gets none to try. */
export function newGapAccount(gap: { throughSequence: Sequence; reason: V1GapReason }, now: number): PersistedV1GapRetry {
  return { throughSequence: gap.throughSequence, attempts: 0, at: now, reason: gap.reason === 'write-unconfirmed' ? 'write-unknown' : 'not-tried' };
}

/** Whether the last pass of a gap ended without a note written, as far as its account says: `started` never said how. */
export const gapFailed = (account: PersistedV1GapRetry): boolean => account.reason === 'no-effect' || account.reason === 'started';

/** Why a gap's account forbids a further pass, or null. `sent`: a write of a pass over it was on its way. No account
 * forbids nothing by itself: the history must then prove it. */
export function gapHeld(account: PersistedV1GapRetry | undefined, sent = false): V1GapHeld | null {
  if (!account) return null;
  if (account.reason === 'started') return sent ? 'interrupted' : null;
  return account.reason === 'notes-written' || account.reason === 'write-unknown' ? account.reason : null;
}

/** A clock put back by more than this was moved, by a correction or by hand; by less, it is only kept in step. */
export const CLOCK_JUMP_MS = 60_000;

/**
 * When an account that may be taken is due: at once when never tried, else after its pause. A time ahead of the clock
 * was written before the clock was put back, and nothing waits for it.
 */
export function gapDueAt(account: PersistedV1GapRetry, now: number): number {
  if (account.at > now + CLOCK_JUMP_MS) return now;
  if (!gapFailed(account)) return account.at;
  return account.at + (account.attempts < 2 ? V1_GAP_RETRY_MS : V1_GAP_RETRY_LATE_MS);
}

export function validGapAccounts(value: unknown, isSequence: (n: unknown) => boolean): boolean {
  if (value === undefined) return true;
  return Array.isArray(value) && new Set(value.map((one: { throughSequence?: unknown } | null) => one?.throughSequence)).size === value.length &&
    value.every((raw: unknown) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
      const a = raw as Record<string, unknown>;
      return isSequence(a.throughSequence) && Number.isSafeInteger(a.attempts) && (a.attempts as number) >= 0 &&
        Number.isFinite(a.at) && (V1_GAP_RETRY_REASONS as readonly unknown[]).includes(a.reason);
    });
}
