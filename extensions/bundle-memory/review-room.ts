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
  maxReadCalls: 8,
  maxRounds: 6,
  maxQueryHits: 5,
  maxQueryTokens: 2000,
  maxShowChars: 8000,
} as const;

/** nativeReview.suffixReserveTokens when omitted. */
export const DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS = 2048;
/** Allowance per Review round for the model's own lookup JSON echoed back into the pass. */
export const NATIVE_LOOKUP_ROUND_ALLOWANCE_TOKENS = 1024;
/** nativeReview output reserve when neither it nor the request's own reply allowance is known. */
export const DEFAULT_NATIVE_OUTPUT_RESERVE_TOKENS = 4096;

/**
 * Lookup headroom from the configured caps: every read call at its larger
 * per-call bound (query token budget, or show chars at a dense 2 chars per
 * token), plus one allowance per lookup round for the echoed step.
 */
export function defaultLookupReserveTokens(rbw: {
  maxReadCalls: number; maxRounds: number; maxQueryTokens: number; maxShowChars: number;
}): number {
  const perCall = Math.max(rbw.maxQueryTokens, Math.ceil(rbw.maxShowChars / 2));
  return rbw.maxReadCalls * perCall + (rbw.maxRounds - 1) * NATIVE_LOOKUP_ROUND_ALLOWANCE_TOKENS;
}

/**
 * nativeReview.compaction: the lookup reserve of a pass that can fold its private rounds. Folding gives back
 * the room of earlier lookups, so the pass holds room for one lookup at a time: `maxReadCalls` reads (such a
 * pass's cap per lookup) and one echoed step. Never more than the reserve the pass would hold without folding
 * (`lookupReserveTokens`, as configured or derived), which is the figure the recipe validator checks: a recipe
 * it admits always holds this one too.
 */
export function oneRoundLookupReserveTokens(
  rbw: { maxReadCalls: number; maxQueryTokens: number; maxShowChars: number },
  lookupReserveTokens: number,
): number {
  return Math.min(lookupReserveTokens, defaultLookupReserveTokens({ ...rbw, maxRounds: 2 }));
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

/**
 * nativeReview.v1AutoStart: the largest assembled ordinary request admitted to transport,
 * floor(80% x the configured ordinary limit), in exact integer arithmetic (an estimate equal to it fits). The
 * automatic start keeps its own threshold, ceil(limit x V1_CONTEXT_START_FRACTION); every refused request is at or over it.
 */
export function v1OrdinaryAdmissionCap(configuredLimitTokens: number): number {
  return Math.floor((configuredLimitTokens * 8) / 10);
}

export interface V1ReviewRoomFigures {
  configuredLimitTokens: number;
  /** floor(80% x the configured limit): the largest ordinary request v1 admission lets through. */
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
 * over it cannot review its own 80% window whole.
 */
export function v1ReviewRoom(input: {
  configuredLimitTokens: number;
  maxTokens: number;
  suffixReserveTokens: number;
  lookupReserveTokens: number;
  outputReserveTokens?: number;
  reviewCeilingTokens?: number;
}): V1ReviewRoomFigures {
  const admissionCapTokens = v1OrdinaryAdmissionCap(input.configuredLimitTokens);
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
