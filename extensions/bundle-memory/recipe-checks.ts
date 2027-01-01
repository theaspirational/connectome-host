/**
 * The extension's own checks of the recipe it runs in (its recipe validator,
 * ExtensionApi.registerRecipeValidator): the refusal of environment
 * references in its review texts, read from its config as the recipe's
 * author wrote it, and the v1 automatic-start room checks across the agent's
 * figures and its own. The host runs the validator at start, where a fault
 * refuses the start, and over each of a resident's own settings.
 */

import type { RecipeValidatorContext } from './host-api.js';
import { contextLimitsOf, type ContextLimits } from './context-limits.js';
import {
  DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS, DEFAULT_READ_BEFORE_WRITE_LIMITS, DEFAULT_V1_PRESSURE_START_PERCENT, defaultLookupReserveTokens,
  reviewCeilingPast, v1OrdinaryAdmissionCap, v1ReviewRoom, v1StartTokens, type V1HoldInput,
} from './review-room.js';

/**
 * An `extensions` entry read as this extension in a raw recipe (a tool that
 * reads a recipe file itself): keyed `bundle-memory` (the documented key), or
 * with a raw `path` whose last two segments are `bundle-memory/index.ts` or
 * `.js`.
 */
export function isBundleMemoryExtensionEntry(name: string, entry: Record<string, unknown>): boolean {
  return name === 'bundle-memory' ||
    (typeof entry.path === 'string' && /(^|[\\/])bundle-memory[\\/]index\.(ts|js)$/.test(entry.path));
}

/** A `${NAME}` or `${NAME:-default}` reference, as the host's recipe substitution reads one (recipe-document.ts). */
const ENV_REFERENCE = String.raw`\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}`;

export const BUNDLE_MEMORY_GUIDANCE_ENV_REFUSAL =
  'bundle-memory reviewInstructions must not contain ${NAME} or ${NAME:-default} environment references: ' +
  'recipe env substitution would put their values into the Memory Review model request. Write the guidance as literal text.';

export const BUNDLE_MEMORY_PROMPTS_ENV_REFUSAL =
  'bundle-memory prompts must not contain ${NAME} or ${NAME:-default} environment references: ' +
  'recipe env substitution would put their values into the Memory Review model request. Write each text as literal text.';

/** True when some string in a nested `prompts` value names an env reference. */
function promptsNameEnvReference(value: unknown): boolean {
  if (typeof value === 'string') return new RegExp(ENV_REFERENCE).test(value);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).some(promptsNameEnvReference);
}

/**
 * Refuses a recognized `${NAME}` or `${NAME:-default}` reference in the
 * written `reviewInstructions` string (or any `prompts` text) of this
 * extension's config. Read from the config as written, before substitution:
 * afterwards a substituted value can't be told apart from literal prose. The
 * error is fixed and repeats neither the guidance nor the variable. Every
 * other field keeps its usual substitution.
 */
export function refuseGuidanceEnvReferences(written: unknown): void {
  if (written === null || typeof written !== 'object' || Array.isArray(written)) return;
  const guidance = (written as Record<string, unknown>).reviewInstructions;
  if (typeof guidance === 'string' && new RegExp(ENV_REFERENCE).test(guidance)) {
    throw new Error(BUNDLE_MEMORY_GUIDANCE_ENV_REFUSAL);
  }
  if (promptsNameEnvReference((written as Record<string, unknown>).prompts)) {
    throw new Error(BUNDLE_MEMORY_PROMPTS_ENV_REFUSAL);
  }
}

/** The figures the v1 room checks read: the agent's context budget and reply allowance, and this extension's config. */
interface RoomFigures {
  budget: unknown;
  /** agent.maxTokens, else the host's default (RecipeValidatorContext.maxTokens). */
  maxTokens: number;
  config: Record<string, unknown>;
  /** The recipe's soft and hard limit, where it names them (context-limits.ts). */
  limits?: ContextLimits | null;
}

/** A raw token figure the preflight may use: a positive safe integer (else the extension's own validation refuses it). */
const plainTokenFigure = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/**
 * The figures the hold of Bundle Memory v1's automatic start is computed from (v1OrdinaryAdmissionCap), with their defaults:
 *
 * - suffix: nativeReview.suffixReserveTokens (default 2048);
 * - output: the larger of nativeReview.outputReserveTokens and the request's own reply allowance, agent.maxTokens (else the
 *   Host default), as the strategy computes it;
 * - lookup: nativeReview.lookupReserveTokens, else one search and one page read at the Read-Before-Write caps
 *   (defaultLookupReserveTokens);
 * - ceiling: nativeReview.reviewCeilingTokens, or, in a recipe with the two limits, reviewCeilingPast; else contextBudgetTokens.
 *
 * Null where v1AutoStart is off, the recipe sets no contextBudgetTokens, or a figure is unreadable (the extension's own
 * refusal): legacy and other recipes are unaffected.
 */
function holdFigures({ budget, maxTokens, config, limits }: RoomFigures):
    { native: Record<string, unknown>; input: V1HoldInput; lookupDerived: boolean } | null {
  if (!plainTokenFigure(budget) || !plainTokenFigure(maxTokens)) return null;
  const native = config?.nativeReview as Record<string, unknown> | undefined;
  if (native?.enabled !== true || native.v1Window !== true || native.v1AutoStart !== true) return null;
  const optional = (value: unknown): number | undefined | null =>
    value === undefined ? undefined : plainTokenFigure(value) ? value : null;
  const suffix = optional(native.suffixReserveTokens);
  const output = optional(native.outputReserveTokens);
  const ceiling = optional(native.reviewCeilingTokens);
  // lookupReserveTokens may be 0.
  const lookupRaw = native.lookupReserveTokens;
  const lookupSet = typeof lookupRaw === 'number' && Number.isSafeInteger(lookupRaw) && lookupRaw >= 0;
  if (suffix === null || output === null || ceiling === null || (lookupRaw !== undefined && !lookupSet)) return null;
  let lookup: number;
  if (lookupSet) {
    lookup = lookupRaw as number;
  } else {
    const rbw = (config.readBeforeWrite ?? {}) as Record<string, unknown>;
    const caps = { ...DEFAULT_READ_BEFORE_WRITE_LIMITS } as Record<string, number>;
    for (const key of ['maxQueryTokens', 'maxShowChars'] as const) {
      const value = optional(rbw[key]);
      if (value === null) return null;
      if (value !== undefined) caps[key] = value;
    }
    lookup = defaultLookupReserveTokens(caps as { maxQueryTokens: number; maxShowChars: number });
  }
  const input = {
    configuredLimitTokens: budget,
    maxTokens,
    suffixReserveTokens: suffix ?? DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS,
    lookupReserveTokens: lookup,
    ...(output !== undefined ? { outputReserveTokens: output } : {}),
  };
  const reviewCeilingTokens = ceiling ?? reviewCeilingPast(limits ?? null, input);
  return { native, lookupDerived: !lookupSet, input: { ...input, ...(reviewCeilingTokens !== undefined ? { reviewCeilingTokens } : {}) } };
}

/**
 * The starts below the hold: the Pressure Review's in the background (v1PressureStartPercent, with v1Snapshot) and the
 * early one (v1EarlyStartPercent). A recipe where one of them is not below it is refused at load, naming the figures: no
 * message may wait for a Review that had no chance to begin before it.
 */
export function refuseV1StartsOverHold(figures: RoomFigures): void {
  const read = holdFigures(figures);
  if (read === null) return;
  const { native, input } = read;
  const hold = v1OrdinaryAdmissionCap(input);
  const named = figures.limits != null;
  const budget = named ? 'agent.contextHardLimit' : 'agent.contextBudgetTokens';
  const of = `a message waits for the Review from ${hold} tokens (computed: ${budget} ${input.configuredLimitTokens} ` +
    `less agent.maxTokens ${input.maxTokens} and what is kept free beside them)`;
  if (hold <= 0) {
    throw new Error(`Recipe bundle-memory nativeReview.v1AutoStart: there is no room for a conversation: ${of}. Raise ${named ? 'contextHardLimit' : 'contextBudgetTokens'} or lower maxTokens.`);
  }
  if (named) return; // A soft limit too close to that is lowered (v1StartsOfSoft).
  const starts: Array<[string, unknown]> = [
    ['v1EarlyStartPercent', native.v1EarlyStartPercent],
    ...(native.v1Snapshot === true ? [['v1PressureStartPercent', native.v1PressureStartPercent ?? DEFAULT_V1_PRESSURE_START_PERCENT] as [string, unknown]] : []),
  ];
  for (const [key, percent] of starts) {
    if (!plainTokenFigure(percent) || percent > 99) continue;
    const start = v1StartTokens(input.configuredLimitTokens, percent);
    if (start < hold) continue;
    throw new Error(`Recipe bundle-memory nativeReview.${key}: ${percent}%${native[key] === undefined ? ' (the default)' : ''} of the conversation, ` +
      `${start} tokens, is not below the hold: ${of}. Lower ${key} or maxTokens, or raise contextBudgetTokens.`);
  }
}

/** The figures that follow from the two limits have no second place in a recipe that names them. */
export function refuseFiguresBesideLimits(limits: ContextLimits | null, config: Record<string, unknown>): void {
  const native = (limits === null ? undefined : config?.nativeReview) as Record<string, unknown> | undefined;
  for (const [key, limit] of [['v1PressureStartPercent', 'contextSoftLimit'], ['v1EarlyStartPercent', 'contextSoftLimit'], ['reviewCeilingTokens', 'contextHardLimit']] as const) {
    if (native?.[key] !== undefined) throw new Error(`Recipe bundle-memory nativeReview.${key} belongs to agent.contextBudgetTokens. Beside agent.${limit} leave it out: it follows from that.`);
  }
}

/**
 * The Review of a window at the hold must fit a Review ceiling below the configured limit (nativeReview.reviewCeilingTokens)
 * with every reserve the pass holds:
 *
 *   hold + suffix reserve + output reserve + lookup reserve <= Review ceiling
 *
 * Equal fits. A recipe over it is refused at load, naming every figure, where a longer window cannot be read in parts
 * either (nativeReview.compaction off, or without the model). Without such a ceiling it always fits: the hold is computed
 * for it. Local arithmetic over estimated tokens: it asserts no provider capacity.
 */
export function refuseV1ReviewRoomOverCeiling(figures: RoomFigures): void {
  // nativeReview requires Read-Before-Write: without it the extension refuses the recipe itself.
  if ((figures.config?.readBeforeWrite as Record<string, unknown> | undefined)?.enabled !== true) return;
  const read = holdFigures(figures);
  if (read === null) return;
  const { native, input, lookupDerived } = read;
  const compaction = (native.compaction ?? {}) as Record<string, unknown>;
  if (compaction.enabled !== false && compaction.mode !== 'ledger') return;
  const room = v1ReviewRoom(input);
  if (room.fits) return;
  throw new Error(
    `Recipe bundle-memory nativeReview.v1AutoStart: a message waits for the Review from ${room.admissionCapTokens} tokens ` +
    `(computed from agent.contextBudgetTokens ${input.configuredLimitTokens} and agent.maxTokens ${input.maxTokens}) + suffix reserve ${room.suffixReserveTokens} ` +
    `(nativeReview.suffixReserveTokens${native.suffixReserveTokens === undefined ? ' default' : ''}) + output reserve ${room.outputReserveTokens} ` +
    `(the larger of nativeReview.outputReserveTokens ${input.outputReserveTokens ?? 'unset'} and the request's reply allowance ` +
    `agent.maxTokens ${input.maxTokens}) + lookup reserve ${room.lookupReserveTokens} ` +
    `(nativeReview.lookupReserveTokens${lookupDerived ? ', derived from the readBeforeWrite caps' : ''}) = ${room.requiredTokens} ` +
    `exceeds the Review ceiling ${room.ceilingTokens} (${room.ceilingSource}) by ${room.requiredTokens - room.ceilingTokens}, ` +
    'so a Review of such a window could not hold every reserve. ' +
    'Raise nativeReview.reviewCeilingTokens or lower a reserve or contextBudgetTokens until the sum is at most the ceiling. ' +
    'A local check over estimated tokens; it asserts no provider capacity.',
  );
}

/** `agent.strategy.type` for Bundle Memory beside summaries of the older conversation (with-summaries.ts). */
export const WITH_SUMMARIES = 'bundle-memory-autobiographical';

/** Beside summaries nothing of the timeline is written, read or handed over: they hold what it would. Facts, and the rules over them, are written by the Reviews of a timeline. */
export function refuseTimelineBesideSummaries(strategy: string | null | undefined, config: Record<string, unknown>): void {
  if (strategy !== WITH_SUMMARIES) return;
  const native = (config.nativeReview ?? {}) as Record<string, unknown>;
  const fold = (native.v1IdleReview as { fold?: unknown } | undefined)?.fold === true;
  const on = ['v1TimelineFiles', 'v1TimelineTool', 'v1LatestTimelineEntry', 'v1TimelineHandoffInstructions', 'v1Handoff', 'v1HandoffWake']
    .filter(key => native[key] !== undefined && native[key] !== false).map(key => `nativeReview.${key}`);
  if (fold) on.push('nativeReview.v1IdleReview.fold');
  if (config.facts === true) on.push('facts');
  if (config.rules === true) on.push('rules');
  if (on.length > 0) {
    throw new Error(`Recipe bundle-memory: ${on.join(', ')} ${on.length > 1 ? 'are' : 'is'} for a timeline, and the strategy "${WITH_SUMMARIES}" writes none: ` +
      'the summaries hold the older conversation. Leave them out, or use the strategy "bundle-memory".');
  }
}

/**
 * This extension's recipe validator: the fault the recipe has with its config, or undefined.
 */
export function bundleMemoryRecipeFault(ctx: RecipeValidatorContext): string | undefined {
  try {
    refuseGuidanceEnvReferences(ctx.writtenConfig);
    const room = { budget: ctx.recipe.agent.contextBudgetTokens, maxTokens: ctx.maxTokens, config: ctx.config, limits: contextLimitsOf(ctx.recipe.agent) };
    refuseFiguresBesideLimits(room.limits, ctx.config);
    refuseV1StartsOverHold(room);
    refuseV1ReviewRoomOverCeiling(room);
    refusePilotItinerary(ctx.config);
    refuseTimelineBesideSummaries(ctx.recipe.agent.strategy?.type, ctx.config);
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  return undefined;
}

/** The fault that the recipe's budget would have with `budget` in its place (bundleMemoryRecipeFault), or undefined. */
export function bundleMemoryBudgetFault(budget: number, maxTokens: number, config: Record<string, unknown>, limits: ContextLimits | null = null): string | undefined {
  try {
    refuseV1StartsOverHold({ budget, maxTokens, config, limits });
    refuseV1ReviewRoomOverCeiling({ budget, maxTokens, config, limits });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return undefined;
}

export const PILOT_ITINERARY_REFUSAL =
  'bundle-memory nativeReview.pilotItinerary needs the Pilot Review itinerary\'s own host transport ' +
  '(its local Gate base, single-use Messages wire and preview), which this host does not have. ' +
  'Run the Pilot itinerary on a host built from the bundle-memory branch, or remove pilotItinerary.';

/** The headless Pilot Review itinerary ran on host code this host doesn't carry: refused rather than run without its guards. */
function refusePilotItinerary(config: Record<string, unknown>): void {
  const native = config.nativeReview as Record<string, unknown> | undefined;
  if (native?.pilotItinerary === true) throw new Error(PILOT_ITINERARY_REFUSAL);
}
