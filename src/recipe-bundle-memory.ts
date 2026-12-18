/**
 * Recipe-load checks of the Bundle Memory extension's config: the refusal of
 * environment references in its review guidance (run on the unresolved
 * recipe, in recipe.ts) and the v1 automatic-start room checks (run after the
 * schema's own checks, in recipe-schema.ts).
 */

import { ENV_REFERENCE } from './recipe-document.js';
import { effectiveMaxTokens } from './recipe-fit.js';
import type { Recipe } from './recipe-schema.js';
import { DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS, DEFAULT_READ_BEFORE_WRITE_LIMITS, defaultLookupReserveTokens, v1ReviewRoom } from './bundle-memory-review-room.js';

/**
 * An `extensions` entry this loader treats as the bundle-memory extension:
 * keyed `bundle-memory` (the documented key), or with a raw `path` whose last
 * two segments are `bundle-memory/index.ts` or `.js`. Matching is on the raw
 * recipe, before substitution and path resolution.
 */
export function isBundleMemoryExtensionEntry(name: string, entry: Record<string, unknown>): boolean {
  return name === 'bundle-memory' ||
    (typeof entry.path === 'string' && /(^|[\\/])bundle-memory[\\/]index\.(ts|js)$/.test(entry.path));
}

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
 * Refuses a recognized `${NAME}` or `${NAME:-default}` reference in the raw
 * `config.reviewInstructions` string (or any `config.prompts` text) of a bundle-memory extension entry.
 * Runs on the unresolved recipe, before substituteEnvVars: afterwards a
 * substituted value can't be told apart from literal prose. The error is
 * fixed and repeats neither the guidance nor the variable. Every other
 * field, and other extensions' config, keeps its usual substitution.
 */
export function refuseBundleMemoryGuidanceEnvReferences(raw: unknown): void {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return;
  const extensions = (raw as Record<string, unknown>).extensions;
  if (extensions === null || typeof extensions !== 'object' || Array.isArray(extensions)) return;
  for (const [name, entry] of Object.entries(extensions as Record<string, unknown>)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const ext = entry as Record<string, unknown>;
    if (!isBundleMemoryExtensionEntry(name, ext)) continue;
    const config = ext.config;
    if (config === null || typeof config !== 'object' || Array.isArray(config)) continue;
    const guidance = (config as Record<string, unknown>).reviewInstructions;
    if (typeof guidance === 'string' && new RegExp(ENV_REFERENCE).test(guidance)) {
      throw new Error(BUNDLE_MEMORY_GUIDANCE_ENV_REFUSAL);
    }
    if (promptsNameEnvReference((config as Record<string, unknown>).prompts)) {
      throw new Error(BUNDLE_MEMORY_PROMPTS_ENV_REFUSAL);
    }
  }
}

/**
 * The reply allowance the request carries: agent.maxTokens, else the Host's
 * default. Both checks below run only where the recipe sets its own
 * contextBudgetTokens, so the default is the one for a recipe with a budget
 * of its own, whatever the model.
 */
function replyAllowance(raw: Record<string, unknown>): number {
  const agent = raw.agent as Record<string, unknown> | undefined;
  const model = typeof agent?.model === 'string' ? agent.model : '';
  return effectiveMaxTokens(raw as unknown as Recipe, model);
}

/**
 * Bundle Memory v1 automatic start (nativeReview enabled, v1Window and
 * v1AutoStart all true) holds an ordinary turn once its assembled request is
 * over floor(70% x agent.contextBudgetTokens) (v1OrdinaryAdmissionCap). That
 * hold is only reached if the request still fits the ordinary room left
 * beside the reply, contextBudgetTokens - maxTokens; where the cap is not
 * below that room, an ordinary over-budget select is refused before the
 * admission ever runs. Such a recipe is refused at load, naming both
 * figures. Checked only where the recipe sets contextBudgetTokens
 * (maxTokens: its own, else the Host's default); every other recipe,
 * legacy Bundle Memory included, is unaffected.
 */
export function refuseV1AdmissionCapOverOrdinaryRoom(raw: Record<string, unknown>): void {
  const agent = raw.agent as Record<string, unknown> | undefined;
  const budget = agent?.contextBudgetTokens;
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) return;
  const extensions = raw.extensions;
  if (!extensions || typeof extensions !== 'object' || Array.isArray(extensions)) return;
  const v1Auto = Object.entries(extensions as Record<string, unknown>).some(([name, entry]) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    if (!isBundleMemoryExtensionEntry(name, entry as Record<string, unknown>)) return false;
    const native = ((entry as Record<string, unknown>).config as Record<string, unknown> | undefined)?.nativeReview as
      Record<string, unknown> | undefined;
    return native?.enabled === true && native.v1Window === true && native.v1AutoStart === true;
  });
  if (!v1Auto) return;
  const maxTokens = replyAllowance(raw);
  const cap = Math.floor((budget * 7) / 10);
  const room = budget - maxTokens;
  if (cap >= room) {
    throw new Error(
      `Recipe bundle-memory nativeReview.v1AutoStart: the v1 admission cap ${cap} (70% of agent.contextBudgetTokens ${budget}) ` +
      `is not below the ordinary room ${room} (agent.contextBudgetTokens ${budget} - agent.maxTokens ${maxTokens}), ` +
      'so an over-budget ordinary turn would be refused before the v1 admission could hold it. ' +
      'Raise contextBudgetTokens or lower maxTokens until the cap is below the room.',
    );
  }
}

/** A raw token figure the preflight may use: a positive safe integer (else the extension's own validation refuses it). */
const plainTokenFigure = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/**
 * Bundle Memory v1 automatic start: the Review of a window at the ordinary
 * admission cap, floor(70% x agent.contextBudgetTokens), must fit the
 * effective local Review ceiling with every reserve the pass holds:
 *
 *   cap + suffix reserve + output reserve + lookup reserve <= Review ceiling
 *
 * - suffix: nativeReview.suffixReserveTokens (default 2048);
 * - output: the larger of nativeReview.outputReserveTokens and the request's
 *   own reply allowance, agent.maxTokens (else the Host default), as the
 *   strategy computes it;
 * - lookup: nativeReview.lookupReserveTokens, else derived from the
 *   Read-Before-Write caps;
 * - ceiling: nativeReview.reviewCeilingTokens, else contextBudgetTokens.
 *
 * Equal fits. A recipe over it is refused at load, naming every figure.
 * Checked only where v1AutoStart is on, the recipe sets contextBudgetTokens
 * and every figure used is readable (an unreadable one is the extension's
 * own refusal); legacy and other recipes are unaffected. Local arithmetic
 * over estimated tokens: it asserts no provider capacity.
 */
export function refuseV1ReviewRoomOverCeiling(raw: Record<string, unknown>): void {
  const agent = raw.agent as Record<string, unknown> | undefined;
  const budget = agent?.contextBudgetTokens;
  if (!plainTokenFigure(budget)) return;
  const extensions = raw.extensions;
  if (!extensions || typeof extensions !== 'object' || Array.isArray(extensions)) return;
  const maxTokens = replyAllowance(raw);
  if (!plainTokenFigure(maxTokens)) return;
  for (const [name, entry] of Object.entries(extensions as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (!isBundleMemoryExtensionEntry(name, entry as Record<string, unknown>)) continue;
    const config = (entry as Record<string, unknown>).config as Record<string, unknown> | undefined;
    const native = config?.nativeReview as Record<string, unknown> | undefined;
    if (native?.enabled !== true || native.v1Window !== true || native.v1AutoStart !== true) continue;
    const rbw = config?.readBeforeWrite as Record<string, unknown> | undefined;
    // nativeReview requires Read-Before-Write: without it the extension refuses the recipe itself.
    if (rbw?.enabled !== true) continue;
    const optional = (value: unknown): number | undefined | null =>
      value === undefined ? undefined : plainTokenFigure(value) ? value : null;
    const suffix = optional(native.suffixReserveTokens);
    const output = optional(native.outputReserveTokens);
    const ceiling = optional(native.reviewCeilingTokens);
    // lookupReserveTokens may be 0.
    const lookupRaw = native.lookupReserveTokens;
    const lookupSet = typeof lookupRaw === 'number' && Number.isSafeInteger(lookupRaw) && lookupRaw >= 0;
    if (suffix === null || output === null || ceiling === null || (lookupRaw !== undefined && !lookupSet)) continue;
    let lookup: number;
    if (lookupSet) {
      lookup = lookupRaw as number;
    } else {
      const caps = { ...DEFAULT_READ_BEFORE_WRITE_LIMITS } as Record<string, number>;
      let readable = true;
      for (const key of ['maxReadCalls', 'maxRounds', 'maxQueryTokens', 'maxShowChars'] as const) {
        const value = optional(rbw[key]);
        if (value === null) readable = false;
        else if (value !== undefined) caps[key] = value;
      }
      if (!readable) continue;
      lookup = defaultLookupReserveTokens(caps as { maxReadCalls: number; maxRounds: number; maxQueryTokens: number; maxShowChars: number });
    }
    const room = v1ReviewRoom({
      configuredLimitTokens: budget,
      maxTokens,
      suffixReserveTokens: suffix ?? DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS,
      lookupReserveTokens: lookup,
      ...(output !== undefined ? { outputReserveTokens: output } : {}),
      ...(ceiling !== undefined ? { reviewCeilingTokens: ceiling } : {}),
    });
    if (room.fits) continue;
    throw new Error(
      `Recipe bundle-memory nativeReview.v1AutoStart: the v1 admission cap ${room.admissionCapTokens} ` +
      `(70% of agent.contextBudgetTokens ${budget}) + suffix reserve ${room.suffixReserveTokens} ` +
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
}

/**
 * The Bundle Memory v1 automatic-start checks, run once the schema has taken
 * a recipe: undefined where it passes them, else the refusal's message.
 */
export function bundleMemoryRecipeFault(recipe: Record<string, unknown>): string | undefined {
  try {
    refuseV1AdmissionCapOverOrdinaryRoom(recipe);
    refuseV1ReviewRoomOverCeiling(recipe);
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  return undefined;
}
