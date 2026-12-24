/**
 * The operator's view of the Idle Review cache window (strategy.ts, getV1IdleReviewStatus): when, after the last
 * confirmed ordinary request began, the Host may start an Idle Review with trigger=cache-ttl.
 *
 * It is the Host's scheduling estimate, from the recipe's `nativeReview.cacheTtlMs` and `cacheTtlMarginMs` alone.
 * The Host cannot see what the provider cached or when it expires, so the provider's TTL is always `unknown` here.
 * Whatever is not configured or not known is `unknown`, never a default. Durations, one time and fixed words only:
 * no content, no IDs. Nothing here is announced, and nothing here decides a start (v1TtlStart does).
 */
import { idleReviewLabel } from './review-start-notice.js';
import type { TimelinePageMissingReason } from '../review-runner.js';

export const UNKNOWN = 'unknown';
export type Known<T> = T | typeof UNKNOWN;

export interface IdleReviewCacheWindow {
  basis: 'host-scheduling-estimate';
  /** The configured estimate (`cacheTtlMs`) and margin (`cacheTtlMarginMs`). */
  ttlMs: Known<number>;
  marginMs: Known<number>;
  /** The window [TTL - margin, TTL), in milliseconds after the anchor. A start is due from the first and no longer at the last. */
  opensAfterMs: Known<number>;
  closesAfterMs: Known<number>;
  /** The anchor: when the last request of the last confirmed ordinary turn of this window began (epoch milliseconds). */
  anchorAt: Known<number>;
  /** Never measured. */
  providerTtl: typeof UNKNOWN;
}

function anchorDate(at: unknown): Date | undefined {
  if (typeof at !== 'number' || !Number.isSafeInteger(at)) return undefined;
  const date = new Date(at);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

export function idleReviewCacheWindow(
  ttlMs: number | undefined, marginMs: number | undefined, anchorAt: number | undefined,
): IdleReviewCacheWindow {
  const configured = typeof ttlMs === 'number' && typeof marginMs === 'number';
  return {
    basis: 'host-scheduling-estimate',
    ttlMs: ttlMs ?? UNKNOWN,
    marginMs: marginMs ?? UNKNOWN,
    opensAfterMs: configured ? ttlMs - marginMs : UNKNOWN,
    closesAfterMs: configured ? ttlMs : UNKNOWN,
    anchorAt: anchorDate(anchorAt)?.getTime() ?? UNKNOWN,
    providerTtl: UNKNOWN,
  };
}

/** 270000 → `4m30s`, 3600000 → `1h`. */
function duration(ms: Known<number>): string {
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0) return UNKNOWN;
  const parts: Array<[number, string]> = [
    [Math.floor(ms / 3_600_000), 'h'], [Math.floor(ms / 60_000) % 60, 'm'], [Math.floor(ms / 1_000) % 60, 's'], [ms % 1_000, 'ms'],
  ];
  return parts.filter(([n]) => n > 0).map(([n, unit]) => `${n}${unit}`).join('') || '0s';
}

/** Only the last saved Review (a credit or recorded Gap Review), not necessarily an idle start. */
const MISSING_PAGE: Record<TimelinePageMissingReason, string> = {
  'source-period-unavailable': 'source period unavailable',
  'invalid-start': 'source start time missing or invalid',
  'invalid-end': 'source end time missing or invalid',
  'invalid-start-and-end': 'source start and end times missing or invalid',
};

/** One fixed line for an operator. `state` is where the start stands (strategy.ts, V1IdleStartFact). */
export function idleReviewStatusText(window: IdleReviewCacheWindow, state: string, missing?: TimelinePageMissingReason): string {
  const opens = duration(window.opensAfterMs);
  const closes = duration(window.closesAfterMs);
  const estimate = opens === UNKNOWN || closes === UNKNOWN ? UNKNOWN : `[${opens}, ${closes}) after the anchor`;
  const anchor = anchorDate(window.anchorAt)?.toISOString() ?? UNKNOWN;
  return `${idleReviewLabel('idle-cache-ttl')}: state ${state}; Host scheduling estimate [TTL - margin, TTL): ${estimate} ` +
    `(configured TTL ${duration(window.ttlMs)}, margin ${duration(window.marginMs)}); ` +
    `anchor (last confirmed ordinary request began) ${anchor}; actual provider TTL ${UNKNOWN}.` +
    (missing && Object.hasOwn(MISSING_PAGE, missing) ? ` Last recorded Review — Timeline page not written: ${MISSING_PAGE[missing]}.` : '');
}
