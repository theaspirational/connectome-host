/**
 * The agent's own context budget (`context_budget_tokens` of agent-framework's agent_settings) under Bundle Memory.
 * The agent sets it itself, so no value of it may leave the agent without an answer:
 * - one that can't work is refused when it is set, by the checks of the recipe's budget and by the room it leaves a message;
 * - one that stops working later is given up for the recipe's: a lower one when the waiting messages have no room in it
 *   (after an update with longer replies, more tools or a longer core), a higher one when the provider refuses the
 *   request as too long, or when the person has set a lower hard limit since. The agent is told.
 */
import { bundleMemoryBudgetFault } from './recipe-checks.js';
import type { ContextLimits } from './context-limits.js';
import { v1OrdinaryAdmissionCap, type V1HoldInput } from './review-room.js';

/** The module's own event: it stores the notes for the agent, and gives up a budget that the provider refused. */
export const CONTEXT_BUDGET_EVENT = 'bundle-memory:context-budget';
/** `metadata.kind` of the stored note. */
export const CONTEXT_BUDGET_KIND = 'bundle-memory-context-budget';

export interface OwnBudgetFigures {
  budgetTokens: number;
  /** The longest reply (agent.maxTokens, or the Host default). */
  replyTokens: number;
  /** What each request holds beside its messages: the system text and the tools. */
  fixedTokens: number;
  reserves: Omit<V1HoldInput, 'configuredLimitTokens' | 'maxTokens'>;
  /** The extension's config as the recipe has it. */
  config: Record<string, unknown> | undefined;
  /** The recipe's soft and hard limit, where it names them. */
  limits?: ContextLimits | null;
}

function faultAt(figures: OwnBudgetFigures): string | undefined {
  const { budgetTokens, replyTokens, fixedTokens, reserves, config, limits } = figures;
  const room = v1OrdinaryAdmissionCap({ ...reserves, configuredLimitTokens: budgetTokens, maxTokens: replyTokens });
  if (room <= fixedTokens) {
    return `it leaves ${Math.max(0, room)} tokens for a request beside your longest reply (${replyTokens}) and a margin, and your memory's core ` +
      `and your tools alone take ${fixedTokens}, so no message would fit`;
  }
  return config === undefined ? undefined : bundleMemoryBudgetFault(budgetTokens, replyTokens, config, limits);
}

/** Why the agent can't work with a budget, with the least that would do, or undefined. */
export function contextBudgetFault(figures: OwnBudgetFigures): string | undefined {
  const fault = faultAt(figures);
  if (fault === undefined) return undefined;
  const works = (budgetTokens: number) => faultAt({ ...figures, budgetTokens }) === undefined;
  let low = figures.budgetTokens;
  let high = low + 1;
  // Each check has more room under a larger budget.
  while (!works(high) && high < Number.MAX_SAFE_INTEGER / 2) [low, high] = [high, high * 2];
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    if (works(middle)) high = middle;
    else low = middle;
  }
  return `A context budget of ${figures.budgetTokens} tokens can't work: ${fault.replace(/\.$/, '')}.` +
    (works(high) ? ` The least that works now is ${high}.` : '');
}

export const budgetTooSmallNote = (own: number, recipe: number): string =>
  `Your context_budget_tokens of ${own} left no room for the messages that waited for you. So the recipe's budget, ${recipe}, is in force again. ` +
  'You can set another one with agent_settings.';

export const budgetTooLargeNote = (own: number, recipe: number): string =>
  `The provider refused your last request as too long, under your context_budget_tokens of ${own}. So the recipe's budget, ${recipe}, is in force again. ` +
  'You can set another one with agent_settings.';

export const budgetOverHardNote = (own: number, hard: number): string =>
  `Your context_budget_tokens of ${own} is over the hard limit that your person set for your context. So that limit, ${hard}, is in force. ` +
  'You can set a lower one with agent_settings.';
