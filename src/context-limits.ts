import { getDefaultModelLimits } from './model-limits.js';

/**
 * The two limits of an agent's context that a person sets, in tokens, and what stands above them. Every other figure of its context
 * follows from these:
 *
 * - soft: from here on older conversation is tidied away while the agent goes on: a Memory Review for the agent, a summary for its
 *   subagents and forks;
 * - hard: what no request goes past, its reply included: not the agent's, a subagent's, a fork's or a Review's;
 * - model: the most the model takes. The hard limit is never above it;
 * - mayPassHard: whether a request may go past the hard limit, up to the model's, where the agent would otherwise stop or a Review
 *   could not be finished.
 */
export interface ContextLimits {
  soft: number;
  hard: number;
  model?: number;
  mayPassHard: boolean;
}

/** The soft limit where only the size of the context is known, as a share of it: where a Review has always begun by default. */
export const SOFT_SHARE = 0.6;
/**
 * The fresh input after which agent-framework ends a running stream and compiles again (agent.maxStreamTokens), as a share of the hard
 * limit: 150,000 of 160,000, as it was before it followed from the limit.
 */
const STREAM_SHARE = 15 / 16;

interface LimitFields {
  provider?: string | null;
  model?: string | null;
  maxTokens?: number;
  maxStreamTokens?: number;
  contextBudgetTokens?: number | null;
  contextSoftLimit?: number;
  contextHardLimit?: number;
  providerModelLimit?: number | null;
  mayPassHardLimit?: boolean;
}

/** The soft limit under a hard limit of `live`: the recipe's, in proportion where `live` is lower than the recipe's hard limit. */
export function softLimitUnder({ soft, hard }: Pick<ContextLimits, 'soft' | 'hard'>, live: number): number {
  return live >= hard ? soft : Math.floor((soft * live) / hard);
}

/** What the provider takes for the recipe's own model: what the recipe says, and less where the Host's own table says less. */
function modelLimit(agent: LimitFields): number | undefined {
  const known = (agent.provider ?? 'anthropic') === 'anthropic' && agent.model ? getDefaultModelLimits(agent.model)?.maxContextTokens : undefined;
  const least = Math.min(agent.providerModelLimit ?? Infinity, known ?? Infinity);
  return Number.isFinite(least) ? least : undefined;
}

/** The limits in force for a recipe that names them, or what is wrong with them. Undefined for one that has contextBudgetTokens alone, or nothing. */
export function readContextLimits(agent: LimitFields): { limits: ContextLimits; lowered?: string } | { fault: string } | undefined {
  const { contextSoftLimit: soft, contextHardLimit: hard } = agent;
  if (hard === undefined) {
    const alone = soft !== undefined ? 'contextSoftLimit' : agent.mayPassHardLimit !== undefined ? 'mayPassHardLimit' : undefined;
    return alone === undefined ? undefined : { fault: `Recipe agent.${alone} needs agent.contextHardLimit beside it.` };
  }
  const asked = soft ?? Math.floor(hard * SOFT_SHARE);
  if (asked >= hard) return { fault: `Recipe agent.contextSoftLimit (${asked}) must be below agent.contextHardLimit (${hard}).` };
  const model = modelLimit(agent);
  const inForce = Math.min(hard, model ?? Infinity);
  // The recipe as this gives it is read again when the agent's own settings are laid over it.
  if (agent.contextBudgetTokens != null && agent.contextBudgetTokens !== inForce) {
    return { fault: 'Recipe agent.contextBudgetTokens is the older name of agent.contextHardLimit. Set one of the two.' };
  }
  return {
    limits: { soft: softLimitUnder({ soft: asked, hard }, inForce), hard: inForce, ...(model !== undefined ? { model } : {}), mayPassHard: agent.mayPassHardLimit === true },
    ...(inForce < hard ? { lowered: `agent.contextHardLimit is ${hard}, and ${agent.model ?? 'the model'} takes ${inForce} at most, so ${inForce} is the hard limit.` } : {}),
  };
}

/** The recipe's agent with its limits written where the Host reads them: the size of the context, and the stream's. */
export function withContextLimits<T extends LimitFields>(agent: T): { agent: T; lowered?: string } | { fault: string } {
  const read = readContextLimits(agent);
  if (read === undefined) return { agent };
  if ('fault' in read) return read;
  const { limits: { soft, hard, model }, lowered } = read;
  return {
    agent: { ...agent, contextSoftLimit: soft, contextHardLimit: hard, ...(model !== undefined ? { providerModelLimit: model } : {}), contextBudgetTokens: hard, maxStreamTokens: agent.maxStreamTokens ?? Math.floor(hard * STREAM_SHARE) },
    ...(lowered !== undefined ? { lowered } : {}),
  };
}

/** The limits a stream beside the agent goes by, where the agent's own context is `live` now. */
export function limitsAt(agent: LimitFields, live: number): { soft: number; hard: number } {
  const read = readContextLimits(agent);
  const soft = read && 'limits' in read ? softLimitUnder(read.limits, live) : Math.floor(live * SOFT_SHARE);
  return { soft, hard: live };
}
