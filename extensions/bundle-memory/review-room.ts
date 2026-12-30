/**
 * Bundle Memory native Review reserve defaults and the v1 Review-room
 * figures, shared by the recipe validator (recipe-checks.ts, which the host
 * runs at start) and the config resolution (types.ts re-exports these, and
 * resolves its config with them). One definition, so the start check and the
 * runtime assessment cannot drift.
 *
 * Pure arithmetic over local configuration. Nothing here reads a provider,
 * a route or a model, and no figure asserts provider capacity: the Review
 * ceiling is the configured limit, or the recipe's explicit Review-only
 * maximum (a local operator bound).
 */

import { pauseStart, softLimitUnder, type ContextLimits } from './context-limits.js';

/** Read-Before-Write caps when the recipe leaves them out. */
export const DEFAULT_READ_BEFORE_WRITE_LIMITS = {
  maxQueryHits: 15,
  maxQueryTokens: 2000,
  maxShowChars: 32_000,
} as const;

/** nativeReview.suffixReserveTokens when omitted. */
export const DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS = 2048;
/** Allowance per Review round for the model's own lookup JSON echoed back into the pass. */
export const NATIVE_LOOKUP_ROUND_ALLOWANCE_TOKENS = 1024;
/** Room a pass that can fold leaves free for the note a fold puts in place of its older rounds. */
export const COMPACTION_NOTE_RESERVE_TOKENS = 4000;
/** nativeReview.compaction.summaryMaxTokens when omitted, and the most it may be. */
export const MAX_COMPACTION_SUMMARY_TOKENS = 16_000;
/**
 * The room kept for the summary of a fold, or of a part of a long window: what the recipe lets it take, a quarter of
 * `roomTokens` (what is left under the ceiling beside what no summary shortens) where that is less, and
 * COMPACTION_NOTE_RESERVE_TOKENS at least. So a long summary never takes the reads' place under a small ceiling.
 */
export function summaryRoomTokens(summaryMaxTokens: number, roomTokens: number): number {
  return Math.max(COMPACTION_NOTE_RESERVE_TOKENS, Math.min(summaryMaxTokens, Math.floor(roomTokens / 4)));
}
/** nativeReview output reserve when neither it nor the request's own reply allowance is known. */
export const DEFAULT_NATIVE_OUTPUT_RESERVE_TOKENS = 4096;

/**
 * Lookup headroom a pass starts with: one search and one page read, each at its larger bound (query token budget, and
 * show chars at a dense 2 chars per token), the echoed step that asks for them, and the note of a fold. It is what the
 * pass needs to go on at all, not a limit on what it reads: a lookup is answered as far as the room under the Review
 * ceiling goes, and a fold gives back the room of earlier lookups.
 */
export function defaultLookupReserveTokens(rbw: { maxQueryTokens: number; maxShowChars: number }): number {
  return rbw.maxQueryTokens + Math.ceil(rbw.maxShowChars / 2) + NATIVE_LOOKUP_ROUND_ALLOWANCE_TOKENS + COMPACTION_NOTE_RESERVE_TOKENS;
}

/**
 * The output reserve a native pass holds, as the strategy computes it: never
 * below the request's own reply allowance (its maxTokens, sent unchanged); a
 * larger configured reserve adds headroom; without an allowance the
 * configured reserve, else DEFAULT_NATIVE_OUTPUT_RESERVE_TOKENS.
 */
export function effectiveNativeOutputReserveTokens(configured: number | undefined, requestAllowance: number | undefined): number {
  return Math.max(configured ?? 0, requestAllowance ?? configured ?? DEFAULT_NATIVE_OUTPUT_RESERVE_TOKENS);
}

/** nativeReview.v1PressureStartPercent when omitted. A first value, not yet tuned. */
export const DEFAULT_V1_PRESSURE_START_PERCENT = 60;
/**
 * What the hold leaves free beside the longest reply, in percent of the configured limit: for the estimate of the rows
 * after the provider's last reading, and for the Host's own notes that open a released turn.
 */
export const V1_HOLD_MARGIN_PERCENT = 5;

/** Where a start threshold lies: ceil(percent of the configured ordinary limit), in exact integer arithmetic. */
export function v1StartTokens(configuredLimitTokens: number, percent: number): number {
  return Math.ceil((configuredLimitTokens * percent) / 100);
}

/**
 * Where a Review starts by itself under a configured limit, in tokens of the assembled ordinary request: in the background, and
 * earlier in a pause. This is the rule of a recipe with contextBudgetTokens: by the percents of its nativeReview, or their default.
 */
export function v1Starts(of: { limitTokens: number; pressurePercent?: number; earlyPercent?: number }): { background: number; pause: number } {
  const background = v1StartTokens(of.limitTokens, of.pressurePercent ?? DEFAULT_V1_PRESSURE_START_PERCENT);
  return { background, pause: of.earlyPercent === undefined ? pauseStart(background) : v1StartTokens(of.limitTokens, of.earlyPercent) };
}

/** The figures the hold is computed from: the recipe's, or their defaults. */
export interface V1HoldInput {
  configuredLimitTokens: number;
  /** The ordinary request's reply allowance (agent.maxTokens, or the Host default). */
  maxTokens: number;
  suffixReserveTokens: number;
  lookupReserveTokens: number;
  outputReserveTokens?: number;
  /** nativeReview.reviewCeilingTokens, or, in a recipe with the two limits, reviewCeilingPast. */
  reviewCeilingTokens?: number;
}

/**
 * nativeReview.v1AutoStart: the hold, the largest assembled ordinary request admitted to transport (an estimate equal to it
 * fits); a message over it waits for the Pressure Review. It is computed, not configured: the configured limit less the
 * longest reply and V1_HOLD_MARGIN_PERCENT of the limit, so it is always below the ordinary room. A Review works in the same
 * limit, or in more where the recipe gives it a higher ceiling (reviewCeilingTokens): what it needs beside the window is
 * left free there too. A lower ceiling does not move the hold. Not above zero where a reply leaves no room (recipe-checks.ts
 * refuses that).
 */
export function v1OrdinaryAdmissionCap(input: V1HoldInput): number {
  const { configuredLimitTokens, maxTokens } = input;
  const margin = Math.ceil((configuredLimitTokens * V1_HOLD_MARGIN_PERCENT) / 100);
  const reviewRoom = Math.max(input.reviewCeilingTokens ?? 0, configuredLimitTokens) - input.suffixReserveTokens -
    input.lookupReserveTokens - effectiveNativeOutputReserveTokens(input.outputReserveTokens, maxTokens);
  return Math.min(configuredLimitTokens - maxTokens - margin, reviewRoom);
}

/** The same for a recipe with the two limits: at the soft one. One that leaves no room below `hold`, where a message waits for a Review, is taken as five sixths of that. */
export function v1StartsOfSoft(soft: number, hold: number): { background: number; pause: number } {
  const background = soft < hold ? soft : Math.max(1, Math.floor((hold * 5) / 6));
  return { background, pause: pauseStart(background) };
}

/**
 * In a recipe with the two limits a Review works under the hard one. Under a small hard limit that leaves it no room at the size at
 * which it starts, so it could never be finished: where the person allowed it and the model's limit is known, its ceiling is then the
 * limit and the reserves it holds, as far as the model takes that. Undefined where the hard limit is the ceiling.
 */
export function reviewCeilingPast(limits: ContextLimits | null, of: Omit<V1HoldInput, 'reviewCeilingTokens'>): number | undefined {
  if (!limits?.mayPassHard || limits.model === undefined || softLimitUnder(limits, of.configuredLimitTokens) < v1OrdinaryAdmissionCap(of)) return undefined;
  const ceiling = Math.min(limits.model, of.configuredLimitTokens + of.suffixReserveTokens + of.lookupReserveTokens +
    effectiveNativeOutputReserveTokens(of.outputReserveTokens, of.maxTokens));
  return ceiling > of.configuredLimitTokens ? ceiling : undefined;
}

export interface V1ReviewRoomFigures {
  configuredLimitTokens: number;
  /** v1OrdinaryAdmissionCap: the largest ordinary request v1 admission lets through. */
  admissionCapTokens: number;
  suffixReserveTokens: number;
  /** Effective: the larger of the configured reserve and the reply allowance. */
  outputReserveTokens: number;
  /** The ordinary request's reply allowance (agent.maxTokens, or the Host default). */
  responseAllowanceTokens: number;
  /** nativeReview.outputReserveTokens as configured; absent when unset. */
  configuredOutputReserveTokens?: number;
  lookupReserveTokens: number;
  /** cap + suffix + output + lookup. */
  requiredTokens: number;
  ceilingTokens: number;
  ceilingSource: 'nativeReview.reviewCeilingTokens' | 'agent.contextBudgetTokens';
  /** requiredTokens <= ceilingTokens (equal fits, as at runtime). */
  fits: boolean;
}

/**
 * v1AutoStart: does a Review of the window at the ordinary admission cap,
 * with every reserve the pass holds (suffix, output including the request's
 * reply allowance, lookup), fit the effective local Review ceiling? The
 * runtime refuses a first round over the ceiling and drops trailing units
 * (or records a gap) where the lookup reserve does not fit, so a recipe
 * over it cannot review its own window at the cap whole.
 */
export function v1ReviewRoom(input: V1HoldInput): V1ReviewRoomFigures {
  const admissionCapTokens = v1OrdinaryAdmissionCap(input);
  const outputReserveTokens = effectiveNativeOutputReserveTokens(input.outputReserveTokens, input.maxTokens);
  const requiredTokens = admissionCapTokens + input.suffixReserveTokens + outputReserveTokens + input.lookupReserveTokens;
  const ceilingTokens = input.reviewCeilingTokens ?? input.configuredLimitTokens;
  return {
    configuredLimitTokens: input.configuredLimitTokens,
    admissionCapTokens,
    suffixReserveTokens: input.suffixReserveTokens,
    outputReserveTokens,
    responseAllowanceTokens: input.maxTokens,
    ...(input.outputReserveTokens !== undefined ? { configuredOutputReserveTokens: input.outputReserveTokens } : {}),
    lookupReserveTokens: input.lookupReserveTokens,
    requiredTokens,
    ceilingTokens,
    ceilingSource: input.reviewCeilingTokens !== undefined ? 'nativeReview.reviewCeilingTokens' : 'agent.contextBudgetTokens',
    fits: requiredTokens <= ceilingTokens,
  };
}
