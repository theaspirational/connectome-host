/**
 * The extension's own checks of the recipe it runs in (its recipe validator,
 * ExtensionApi.registerRecipeValidator): the refusal of environment
 * references in its review texts, read from its config as the recipe's
 * author wrote it, and the v1 automatic-start room checks across the agent's
 * figures and its own. The host runs the validator at start, where a fault
 * refuses the start, and over each of a resident's own settings.
 */

import type { RecipeValidatorContext } from './host-api.js';
import {
  DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS, DEFAULT_READ_BEFORE_WRITE_LIMITS, DEFAULT_V1_PRESSURE_HOLD_PERCENT, defaultLookupReserveTokens, v1OrdinaryAdmissionCap, v1ReviewRoom,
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
}

/** nativeReview.v1PressureHoldPercent in effect; one that is no such percent is the extension's own refusal, and null here. */
const holdPercentOf = (native: Record<string, unknown>): number | null => {
  const percent = native.v1PressureHoldPercent ?? DEFAULT_V1_PRESSURE_HOLD_PERCENT;
  return typeof percent === 'number' && Number.isSafeInteger(percent) && percent >= 1 && percent <= 99 ? percent : null;
};

/**
 * Bundle Memory v1 automatic start (nativeReview enabled, v1Window and
 * v1AutoStart all true) holds an ordinary turn once its assembled request is
 * over floor(v1PressureHoldPercent of agent.contextBudgetTokens) (v1OrdinaryAdmissionCap). That
 * hold is only reached if the request still fits the ordinary room left
 * beside the reply, contextBudgetTokens - maxTokens; where the cap is not
 * below that room, an ordinary over-budget select is refused before the
 * admission ever runs. Such a recipe is refused at load, naming both
 * figures. Checked only where the recipe sets contextBudgetTokens
 * (maxTokens: its own, else the Host's default); every other recipe,
 * legacy Bundle Memory included, is unaffected.
 */
export function refuseV1AdmissionCapOverOrdinaryRoom({ budget, maxTokens, config }: RoomFigures): void {
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) return;
  const native = config.nativeReview as Record<string, unknown> | undefined;
  const v1Auto = native?.enabled === true && native.v1Window === true && native.v1AutoStart === true;
  if (!v1Auto) return;
  const hold = holdPercentOf(native);
  if (hold === null) return;
  const cap = v1OrdinaryAdmissionCap(budget, hold);
  const room = budget - maxTokens;
  if (cap >= room) {
    throw new Error(
      `Recipe bundle-memory nativeReview.v1AutoStart: the v1 admission cap ${cap} (${hold}% of agent.contextBudgetTokens ${budget}) ` +
      `is not below the ordinary room ${room} (agent.contextBudgetTokens ${budget} - agent.maxTokens ${maxTokens}), ` +
      'so an over-budget ordinary turn would be refused before the v1 admission could hold it. ' +
      'Raise contextBudgetTokens, or lower maxTokens or nativeReview.v1PressureHoldPercent, until the cap is below the room.',
    );
  }
}

/** A raw token figure the preflight may use: a positive safe integer (else the extension's own validation refuses it). */
const plainTokenFigure = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/**
 * Bundle Memory v1 automatic start: the Review of a window at the ordinary
 * admission cap (v1OrdinaryAdmissionCap) must fit the
 * effective local Review ceiling with every reserve the pass holds:
 *
 *   cap + suffix reserve + output reserve + lookup reserve <= Review ceiling
 *
 * - suffix: nativeReview.suffixReserveTokens (default 2048);
 * - output: the larger of nativeReview.outputReserveTokens and the request's
 *   own reply allowance, agent.maxTokens (else the Host default), as the
 *   strategy computes it;
 * - lookup: nativeReview.lookupReserveTokens, else one search and one page read at the
 *   Read-Before-Write caps (defaultLookupReserveTokens);
 * - ceiling: nativeReview.reviewCeilingTokens, else contextBudgetTokens.
 *
 * Equal fits. A recipe over it is refused at load, naming every figure.
 * Checked only where v1AutoStart is on, the recipe sets contextBudgetTokens
 * and every figure used is readable (an unreadable one is the extension's
 * own refusal); legacy and other recipes are unaffected. Local arithmetic
 * over estimated tokens: it asserts no provider capacity.
 */
export function refuseV1ReviewRoomOverCeiling({ budget, maxTokens, config }: RoomFigures): void {
  if (!plainTokenFigure(budget)) return;
  if (!plainTokenFigure(maxTokens)) return;
  const native = config?.nativeReview as Record<string, unknown> | undefined;
  if (native?.enabled !== true || native.v1Window !== true || native.v1AutoStart !== true) return;
  const rbw = config?.readBeforeWrite as Record<string, unknown> | undefined;
  // nativeReview requires Read-Before-Write: without it the extension refuses the recipe itself.
  if (rbw?.enabled !== true) return;
  const optional = (value: unknown): number | undefined | null =>
    value === undefined ? undefined : plainTokenFigure(value) ? value : null;
  const hold = holdPercentOf(native);
  if (hold === null) return;
  const suffix = optional(native.suffixReserveTokens);
  const output = optional(native.outputReserveTokens);
  const ceiling = optional(native.reviewCeilingTokens);
  // lookupReserveTokens may be 0.
  const lookupRaw = native.lookupReserveTokens;
  const lookupSet = typeof lookupRaw === 'number' && Number.isSafeInteger(lookupRaw) && lookupRaw >= 0;
  if (suffix === null || output === null || ceiling === null || (lookupRaw !== undefined && !lookupSet)) return;
  let lookup: number;
  if (lookupSet) {
    lookup = lookupRaw as number;
  } else {
    const caps = { ...DEFAULT_READ_BEFORE_WRITE_LIMITS } as Record<string, number>;
    let readable = true;
    for (const key of ['maxQueryTokens', 'maxShowChars'] as const) {
      const value = optional(rbw[key]);
      if (value === null) readable = false;
      else if (value !== undefined) caps[key] = value;
    }
    if (!readable) return;
    lookup = defaultLookupReserveTokens(caps as { maxQueryTokens: number; maxShowChars: number });
  }
  const room = v1ReviewRoom({
    configuredLimitTokens: budget,
    maxTokens,
    suffixReserveTokens: suffix ?? DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS,
    lookupReserveTokens: lookup,
    holdPercent: hold,
    ...(output !== undefined ? { outputReserveTokens: output } : {}),
    ...(ceiling !== undefined ? { reviewCeilingTokens: ceiling } : {}),
  });
  if (room.fits) return;
  throw new Error(
    `Recipe bundle-memory nativeReview.v1AutoStart: the v1 admission cap ${room.admissionCapTokens} ` +
    `(${hold}% of agent.contextBudgetTokens ${budget}) + suffix reserve ${room.suffixReserveTokens} ` +
    `(nativeReview.suffixReserveTokens${suffix === undefined ? ' default' : ''}) + output reserve ${room.outputReserveTokens} ` +
    `(the larger of nativeReview.outputReserveTokens ${output ?? 'unset'} and the request's reply allowance ` +
    `agent.maxTokens ${maxTokens}) + lookup reserve ${room.lookupReserveTokens} ` +
    `(nativeReview.lookupReserveTokens${lookupSet ? '' : ', derived from the readBeforeWrite caps'}) = ${room.requiredTokens} ` +
    `exceeds the Review ceiling ${room.ceilingTokens} (${room.ceilingSource}) by ${room.requiredTokens - room.ceilingTokens}, ` +
    'so a Review of the window at the cap could not hold every reserve. ' +
    'Raise nativeReview.reviewCeilingTokens or lower a reserve or contextBudgetTokens until the sum is at most the ceiling. ' +
    'A local check over estimated tokens; it asserts no provider capacity.',
  );
}

/**
 * This extension's recipe validator: the fault the recipe has with its config, or undefined.
 */
export function bundleMemoryRecipeFault(ctx: RecipeValidatorContext): string | undefined {
  try {
    refuseGuidanceEnvReferences(ctx.writtenConfig);
    const room = { budget: ctx.recipe.agent.contextBudgetTokens, maxTokens: ctx.maxTokens, config: ctx.config };
    refuseV1AdmissionCapOverOrdinaryRoom(room);
    refuseV1ReviewRoomOverCeiling(room);
    refusePilotItinerary(ctx.config);
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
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
