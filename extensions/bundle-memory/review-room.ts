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

/** Read-Before-Write caps when the recipe leaves them out. */
export const DEFAULT_READ_BEFORE_WRITE_LIMITS = {
  maxQueryHits: 5,
  maxQueryTokens: 2000,
  maxShowChars: 8000,
} as const;

/** nativeReview.suffixReserveTokens when omitted. */
export const DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS = 2048;
/** Allowance per Review round for the model's own lookup JSON echoed back into the pass. */
export const NATIVE_LOOKUP_ROUND_ALLOWANCE_TOKENS = 1024;
/** Room a pass that can fold leaves free for the note a fold puts in place of its older rounds. */
export const COMPACTION_NOTE_RESERVE_TOKENS = 4000;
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
/** nativeReview.v1PressureHoldPercent when omitted: 20% of the limit is left for the Review. */
export const DEFAULT_V1_PRESSURE_HOLD_PERCENT = 80;

/** Where a start threshold lies: ceil(percent of the configured ordinary limit), in exact integer arithmetic. */
export function v1StartTokens(configuredLimitTokens: number, percent: number): number {
  return Math.ceil((configuredLimitTokens * percent) / 100);
}

/**
 * nativeReview.v1AutoStart: the largest assembled ordinary request admitted to transport, floor(v1PressureHoldPercent of the
 * configured ordinary limit), in exact integer arithmetic (an estimate equal to it fits). The automatic start keeps its own
 * threshold, v1StartTokens of the same percent; every refused request is at or over it.
 */
export function v1OrdinaryAdmissionCap(configuredLimitTokens: number, holdPercent = DEFAULT_V1_PRESSURE_HOLD_PERCENT): number {
  return Math.floor((configuredLimitTokens * holdPercent) / 100);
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
export function v1ReviewRoom(input: {
  configuredLimitTokens: number;
  maxTokens: number;
  suffixReserveTokens: number;
  lookupReserveTokens: number;
  outputReserveTokens?: number;
  reviewCeilingTokens?: number;
  /** nativeReview.v1PressureHoldPercent as configured. */
  holdPercent?: number;
}): V1ReviewRoomFigures {
  const admissionCapTokens = v1OrdinaryAdmissionCap(input.configuredLimitTokens, input.holdPercent);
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
