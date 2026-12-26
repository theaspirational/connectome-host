/**
 * Native Memory Review budget and exposure-withheld notices, told apart by
 * their exact `ops:alert` selectors (extensions/bundle-memory: native-review.ts,
 * strategy.ts, review-runner.ts), for the service home and the WebUI ops strip.
 *
 * - `blocked`: kind `bundle-native-review-budget` with data.code exactly
 *   `start-exceeds-ceiling` (no Review round was sent) or
 *   `round-exceeds-ceiling` (that round was not sent; earlier rounds of the
 *   pass may have been). Neither writes nor credits anything.
 * - `crossing`: kind `bundle-native-review-over-configured-limit`. Emitted
 *   once per pass, before the round that crosses the configured limit (but
 *   fits the Review-only ceiling) is sent; it has no clear. Its delivery is
 *   best effort and not awaited, so a post's own timestamp is when it was
 *   delivered and may come after that round was sent or the pass ended.
 * - `held`: kind `bundle-native-review-budget` with data.code exactly
 *   `ordinary-admission-held` (nativeReview.v1AutoStart): an ordinary turn
 *   was held before sending because its request estimate is over the
 *   admission cap (nativeReview.v1PressureHoldPercent of the configured context limit); its input is kept
 *   and bounded Memory Review recovery runs. Its clear is the budget kind's
 *   clear (the turn admitted, or recovery settled). With data.basis exactly
 *   `ordinary-room`, the context was over the ordinary room (the configured
 *   limit less the reply reserve) before the admission ran, and capTokens is
 *   that room.
 * - `credit-unproven`: kind `bundle-native-review-budget` with data.code
 *   exactly `credit-unproven`: a native pass withheld credit because it did
 *   not prove every eligible stored row carried whole and verbatim. Nothing
 *   was written, credited or rolled over. Its clear is the budget kind's
 *   clear, which only ends the warning: it is sent when a later native pass
 *   is credited and also when a pressure episode settles with a recorded gap
 *   (no credit), so it claims neither. Only allowlisted non-negative integers
 *   and an `exposure.stop.code` that is exactly one of the closed exposure
 *   stops (review-detail-vocabulary.ts) are read; no semantic exposure logic
 *   lives here.
 *
 * Every other code of the budget kind (e.g. `assembly-failed`, whose message
 * carries exception text) is not classified here and keeps its ordinary
 * handling. Neither the producer's message nor any non-allowlisted field is
 * read: the result holds fixed labels, a member of the closed stop set, and
 * allowlisted non-negative integers.
 */

import { knownExposureLoss, knownExposureStop, type ExposureLossCode, type ExposureStopCode } from './review-detail-vocabulary.js';

export const REVIEW_BUDGET_KIND = 'bundle-native-review-budget';
export const REVIEW_BUDGET_CLEAR_KIND = `${REVIEW_BUDGET_KIND}-clear`;
export const REVIEW_OVER_LIMIT_KIND = 'bundle-native-review-over-configured-limit';

export type ReviewBudgetCode = 'start-exceeds-ceiling' | 'round-exceeds-ceiling';
const BLOCKED_CODES: readonly ReviewBudgetCode[] = ['start-exceeds-ceiling', 'round-exceeds-ceiling'];
export const ADMISSION_HELD_CODE = 'ordinary-admission-held';
export const CREDIT_UNPROVEN_CODE = 'credit-unproven';

const FIGURE_FIELDS = [
  'round', 'requestTokens', 'prefixTokens', 'suffixReserveTokens', 'outputReserveTokens',
  'ceilingTokens', 'configuredLimitTokens', 'reviewedThroughSequence',
  'actualTokens', 'capTokens', 'boundarySequence',
] as const;
export type ReviewBudgetFigures = Partial<Record<typeof FIGURE_FIELDS[number], number>>;

export interface ReviewCreditExposure {
  provedCount?: number;
  eligibleCount?: number;
  provedThroughSequence?: number;
  stopCode?: ExposureStopCode;
  stopSequence?: number;
  /** With `assembly-loss` only: what the compile shows of the message not carried (closed set). */
  stopLoss?: ExposureLossCode;
  noContentCount?: number;
}

export interface ReviewCreditFigures {
  reviewedThroughSequence?: number;
  rounds?: number;
  readCallsUsed?: number;
}

export type ReviewBudgetNotice =
  | { decision: 'blocked'; code: ReviewBudgetCode; figures: ReviewBudgetFigures }
  | { decision: 'crossing'; figures: ReviewBudgetFigures }
  | { decision: 'held'; code: typeof ADMISSION_HELD_CODE; figures: ReviewBudgetFigures; basis?: 'ordinary-room' }
  | { decision: 'credit-unproven'; code: typeof CREDIT_UNPROVEN_CODE; figures: ReviewCreditFigures; exposure?: ReviewCreditExposure };

const safeNonNeg = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

/** Only safe non-negative integers from the allowlisted fields survive. */
export function reviewBudgetFigures(data: unknown): ReviewBudgetFigures {
  const out: ReviewBudgetFigures = {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out;
  for (const key of FIGURE_FIELDS) {
    const v = safeNonNeg((data as Record<string, unknown>)[key]);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

function reviewCreditFigures(data: Record<string, unknown>): ReviewCreditFigures {
  const out: ReviewCreditFigures = {};
  const reviewedThroughSequence = safeNonNeg(data.reviewedThroughSequence);
  const rounds = safeNonNeg(data.rounds);
  const readCallsUsed = safeNonNeg(data.readCallsUsed);
  if (reviewedThroughSequence !== undefined) out.reviewedThroughSequence = reviewedThroughSequence;
  if (rounds !== undefined) out.rounds = rounds;
  if (readCallsUsed !== undefined) out.readCallsUsed = readCallsUsed;
  return out;
}

function reviewCreditExposure(raw: unknown): ReviewCreditExposure | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: ReviewCreditExposure = {};
  const provedCount = safeNonNeg(r.provedCount);
  const eligibleCount = safeNonNeg(r.eligibleCount);
  const provedThroughSequence = safeNonNeg(r.provedThroughSequence);
  if (provedCount !== undefined) out.provedCount = provedCount;
  if (eligibleCount !== undefined) out.eligibleCount = eligibleCount;
  if (provedThroughSequence !== undefined) out.provedThroughSequence = provedThroughSequence;
  const noContentCount = safeNonNeg(r.noContentCount);
  if (noContentCount !== undefined) out.noContentCount = noContentCount;
  const stop = r.stop && typeof r.stop === 'object' && !Array.isArray(r.stop)
    ? r.stop as Record<string, unknown> : null;
  // Exact membership in the closed stop set: an unknown value (even one shaped like a code) is dropped, and the
  // known figures are kept.
  const stopCode = stop ? knownExposureStop(stop.code) : undefined;
  if (stop && stopCode !== undefined) {
    out.stopCode = stopCode;
    const stopSequence = safeNonNeg(stop.sequence);
    if (stopSequence !== undefined) out.stopSequence = stopSequence;
    const stopLoss = stopCode === 'assembly-loss' ? knownExposureLoss(stop.loss) : undefined;
    if (stopLoss !== undefined) out.stopLoss = stopLoss;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Classify an `ops:alert` trace (or its kind/data). null = not one of the decisions. */
export function reviewBudgetNotice(kind: unknown, data: unknown): ReviewBudgetNotice | null {
  if (kind === REVIEW_OVER_LIMIT_KIND) return { decision: 'crossing', figures: reviewBudgetFigures(data) };
  if (kind !== REVIEW_BUDGET_KIND || !data || typeof data !== 'object') return null;
  const code = (data as Record<string, unknown>).code;
  if (code === ADMISSION_HELD_CODE) {
    const room = (data as Record<string, unknown>).basis === 'ordinary-room';
    return { decision: 'held', code: ADMISSION_HELD_CODE, figures: reviewBudgetFigures(data), ...(room ? { basis: 'ordinary-room' as const } : {}) };
  }
  if (code === CREDIT_UNPROVEN_CODE) {
    const record = data as Record<string, unknown>;
    const exposure = reviewCreditExposure(record.exposure);
    return {
      decision: 'credit-unproven',
      code: CREDIT_UNPROVEN_CODE,
      figures: reviewCreditFigures(record),
      ...(exposure ? { exposure } : {}),
    };
  }
  const exact = BLOCKED_CODES.find((c) => c === code);
  return exact ? { decision: 'blocked', code: exact, figures: reviewBudgetFigures(data) } : null;
}

const n = (v: number | undefined): string => v === undefined ? '?' : String(v);

/** Fixed text built only from the decision and its allowlisted figures. */
export function reviewBudgetText(notice: ReviewBudgetNotice): string {
  if (notice.decision === 'credit-unproven') {
    const e = notice.exposure;
    const parts: string[] = [];
    if (e?.provedCount !== undefined && e.eligibleCount !== undefined) {
      parts.push(`${e.provedCount} of ${e.eligibleCount} eligible row(s) proven`);
    }
    if (e?.stopCode !== undefined) {
      const stop = e.stopLoss !== undefined ? `${e.stopCode} (${e.stopLoss})` : e.stopCode;
      parts.push(e.stopSequence !== undefined
        ? `first unproven: ${stop} at sequence ${e.stopSequence}`
        : `reason: ${stop}`);
    }
    const detail = parts.length > 0 ? ` (${parts.join('; ')})` : '';
    return 'Native Memory Review withheld credit: the pass did not prove every eligible stored row carried whole and ' +
      `verbatim${detail}. Nothing was written, credited or rolled over; reviewed frontier ${n(notice.figures.reviewedThroughSequence)} ` +
      'preserved. Check the host logs.';
  }
  const f = notice.figures;
  if (notice.decision === 'held' && notice.basis === 'ordinary-room') {
    return `Ordinary turn held before sending: context estimate ~${n(f.actualTokens)} tokens is over the ordinary room ` +
      `${n(f.capTokens)} (the configured context limit ${n(f.configuredLimitTokens)} less the reply reserve) and has no ` +
      'safe reviewed cut. Nothing of it was sent and its input is kept; bounded Memory Review recovery is running.';
  }
  if (notice.decision === 'held') {
    const percent = f.capTokens !== undefined && f.configuredLimitTokens ? Math.round((f.capTokens * 100) / f.configuredLimitTokens) : undefined;
    return `Ordinary turn held before sending: request estimate ~${n(f.actualTokens)} tokens is over the admission cap ` +
      `${n(f.capTokens)} (${n(percent)}% of the configured context limit ${n(f.configuredLimitTokens)}). Nothing of it was sent ` +
      'and its input is kept; bounded Memory Review recovery is running.';
  }
  if (notice.decision === 'crossing') {
    const total = f.requestTokens !== undefined && f.outputReserveTokens !== undefined
      ? f.requestTokens + f.outputReserveTokens : undefined;
    return `Native Memory Review round ${n(f.round)} crosses the configured context limit ${n(f.configuredLimitTokens)} ` +
      `(~${n(total)} tokens with output reserve) within the Review-only ceiling ${n(f.ceilingTokens)}. ` +
      'The round goes ahead; a provider may still refuse it. Ordinary turns keep the configured limit.';
  }
  const start = notice.code === 'start-exceeds-ceiling';
  const what = start
    ? `not started: request ~${n(f.prefixTokens)} tokens + suffix reserve ${n(f.suffixReserveTokens)} + output reserve ${n(f.outputReserveTokens)}`
    : `stopped before round ${n(f.round)}: request ~${n(f.requestTokens)} tokens + output reserve ${n(f.outputReserveTokens)}`;
  const sent = start ? 'No Review round was sent' : 'This round was not sent; earlier rounds of this pass may have been sent';
  return `Native Memory Review ${what} exceeds the Review ceiling ${n(f.ceilingTokens)} ` +
    `(configured limit ${n(f.configuredLimitTokens)}). ${sent}. Nothing was written or credited; ` +
    `reviewed frontier ${n(f.reviewedThroughSequence)} preserved.`;
}

/** An `ops:alert` trace of a classified budget/exposure decision with its producer message and data
 * replaced by the fixed text and allowlisted figures; any other event as given. */
export function withReviewBudgetText<E extends { type: string; [k: string]: unknown }>(event: E): E {
  if (event.type !== 'ops:alert') return event;
  const notice = reviewBudgetNotice(event.kind, event.data);
  if (!notice) return event;
  if (notice.decision === 'credit-unproven') {
    const e = notice.exposure;
    return {
      ...event,
      message: reviewBudgetText(notice),
      data: {
        code: notice.code,
        ...notice.figures,
        ...(e ? {
          exposure: {
            ...(e.provedCount !== undefined ? { provedCount: e.provedCount } : {}),
            ...(e.eligibleCount !== undefined ? { eligibleCount: e.eligibleCount } : {}),
            ...(e.provedThroughSequence !== undefined ? { provedThroughSequence: e.provedThroughSequence } : {}),
            ...(e.noContentCount !== undefined ? { noContentCount: e.noContentCount } : {}),
            ...(e.stopCode !== undefined ? { stop: { code: e.stopCode, sequence: e.stopSequence ?? null,
              ...(e.stopLoss !== undefined ? { loss: e.stopLoss } : {}) } } : {}),
          },
        } : {}),
      },
    };
  }
  return {
    ...event,
    message: reviewBudgetText(notice),
    data: { ...(notice.decision !== 'crossing' ? { code: notice.code } : {}),
      ...(notice.decision === 'held' && notice.basis ? { basis: notice.basis } : {}), ...notice.figures },
  };
}
