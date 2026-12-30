/**
 * The agent's context in two numbers, as the recipe names them (agent.contextSoftLimit, agent.contextHardLimit), with the model's own
 * limit above them. The Host has checked them and written the hard one as contextBudgetTokens (its src/context-limits.ts). What
 * Bundle Memory takes from them:
 *
 * - soft: a Review starts in the background once a request has come to it, and a little earlier in a pause;
 * - hard: what no request goes past, its reply included, a Review's neither;
 * - the model's limit: how far one may go past the hard limit where the agent would otherwise stop, or a Review could not be
 *   finished, and only where the person allowed it (agent.mayPassHardLimit).
 *
 * A recipe from before them has contextBudgetTokens, and nativeReview names the starts in percents of it and the Review's own ceiling.
 */
export interface ContextLimits {
  soft: number;
  hard: number;
  model?: number;
  mayPassHard: boolean;
}

/** The start in a pause as a share of the one in the background, where the recipe names no percent of its own: 80,000 for 96,000. */
const PAUSE_SHARE = 5 / 6;

export function contextLimitsOf(agent: Record<string, unknown>): ContextLimits | null {
  const { contextSoftLimit: soft, contextBudgetTokens: hard, contextHardLimit, providerModelLimit: model } = agent;
  if (contextHardLimit === undefined || typeof soft !== 'number' || typeof hard !== 'number') return null;
  return { soft, hard, ...(typeof model === 'number' ? { model } : {}), mayPassHard: agent.mayPassHardLimit === true };
}

/** The soft limit where the agent's context is `live` now: in proportion where it is lower than the recipe's hard limit. */
export function softLimitUnder({ soft, hard }: Pick<ContextLimits, 'soft' | 'hard'>, live: number): number {
  return live >= hard ? soft : Math.floor((soft * live) / hard);
}

/** How far a request may go past a hard limit of `live`, or null where it may not. */
export function pastHardLimit(limits: ContextLimits | null, live: number): number | null {
  return limits !== null && limits.mayPassHard && limits.model !== undefined && limits.model > live ? limits.model : null;
}

/** Where a Review starts early in a pause, for one that starts at `background`. */
export const pauseStart = (background: number): number => Math.ceil(background * PAUSE_SHARE);
