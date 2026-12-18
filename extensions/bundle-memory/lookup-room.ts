/**
 * Lookup room for a widened Review pass.
 *
 * A pass with wider lookup limits than the ordinary ones (today the idle
 * starts, nativeReview.v1IdleReview) needs more room under the Review
 * ceiling for what it reads. The ordinary lookup reserve is sized for the
 * ordinary limits only, so a widened pass that starts with that reserve can
 * run out of room mid-pass (round-exceeds-ceiling) and end with nothing
 * written. This module sizes the reserve from the limits the pass will
 * actually use, and narrows those limits when the room left after the first
 * round cannot hold them.
 *
 * Pure arithmetic over local configuration and measured token figures.
 */
import { defaultLookupReserveTokens } from './types.js';

export interface LookupLimits {
  maxRounds: number;
  maxReadCalls: number;
}

/** The per-call bounds the reserve is sized with (the ordinary Read-Before-Write caps). */
export interface LookupCallBounds extends LookupLimits {
  maxQueryTokens: number;
  maxShowChars: number;
}

export interface LookupRoomFit extends LookupLimits {
  /** Room this pass holds for its lookups. */
  lookupReserveTokens: number;
  /** The widened limits asked for, when the pass runs with fewer because the room could not hold them. */
  narrowedFrom?: LookupLimits;
}

/**
 * The lookup limits a widened pass can hold room for.
 *
 * The reserve for limits L is the ordinary reserve (as configured, so an
 * operator's explicit nativeReview.lookupReserveTokens still holds for the
 * ordinary part) plus the derived cost of the extra lookups above the
 * ordinary limits (defaultLookupReserveTokens(L) - defaultLookupReserveTokens(ordinary)).
 *
 * - The widened limits, when their reserve fits `roomTokens`.
 * - Otherwise the largest step between the ordinary and the widened limits
 *   (both grow together) whose reserve fits, marked `narrowedFrom`.
 * - The ordinary limits with the ordinary reserve, when no wider step fits
 *   but the ordinary reserve does (also marked `narrowedFrom` when wider
 *   limits were asked for).
 * - Null when not even the ordinary reserve fits: the pass should not start.
 *
 * `roomTokens` is the Review ceiling less the first round (assembled
 * request, suffix reserve, output reserve).
 */
export function fitLookupLimits(input: {
  roomTokens: number;
  ordinary: LookupCallBounds;
  ordinaryReserveTokens: number;
  widened?: LookupLimits;
}): LookupRoomFit | null {
  const { roomTokens, ordinary, ordinaryReserveTokens } = input;
  if (!(roomTokens >= ordinaryReserveTokens)) return null;
  const base: LookupLimits = { maxRounds: ordinary.maxRounds, maxReadCalls: ordinary.maxReadCalls };
  const widened = input.widened;
  const extraRounds = widened ? Math.max(0, widened.maxRounds - base.maxRounds) : 0;
  const extraReads = widened ? Math.max(0, widened.maxReadCalls - base.maxReadCalls) : 0;
  const steps = Math.max(extraRounds, extraReads);
  if (!widened || steps === 0) return { ...base, lookupReserveTokens: ordinaryReserveTokens };

  const baseDerived = defaultLookupReserveTokens(ordinary);
  const reserveFor = (limits: LookupLimits): number =>
    ordinaryReserveTokens + defaultLookupReserveTokens({ ...ordinary, ...limits }) - baseDerived;
  const asked: LookupLimits = { maxRounds: base.maxRounds + extraRounds, maxReadCalls: base.maxReadCalls + extraReads };
  for (let k = steps; k >= 1; k--) {
    const limits: LookupLimits = {
      maxRounds: base.maxRounds + Math.floor((k * extraRounds) / steps),
      maxReadCalls: base.maxReadCalls + Math.floor((k * extraReads) / steps),
    };
    const lookupReserveTokens = reserveFor(limits);
    if (lookupReserveTokens <= roomTokens) {
      return { ...limits, lookupReserveTokens, ...(k < steps ? { narrowedFrom: asked } : {}) };
    }
  }
  return { ...base, lookupReserveTokens: ordinaryReserveTokens, narrowedFrom: asked };
}
