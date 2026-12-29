/**
 * The notes reads of an ordinary turn: the OKFy tool that the recipe's `enabledTools` allows each by, and its name for the agent, in
 * the order they are offered. The agent has the Host's tools and not OKFy's, so its names say what they do to its memory.
 */
export const AGENT_TOOL_NAMES = { okfy_query: 'search', okfy_show: 'read', okfy_overview: 'overview' } as const;

/** The read a call of the agent asks for: by its name, or by OKFy's, which the tools had before and older conversations show. */
export function calledTool(name: string): string {
  return Object.entries(AGENT_TOOL_NAMES).find(([, own]) => own === name)?.[0] ?? name;
}

/**
 * What the operator's lists say of these tools holds under both names: `agent.allowedTools` that names one either way also gets its
 * other name, in the list itself, and what `agent.denyTools` names either way is refused by both. Returns the names to refuse beside
 * the list.
 */
export function carryRenamedTools(agent: { allowedTools?: unknown; denyTools?: readonly string[] }): string[] {
  const { allowedTools: allowed, denyTools: denied } = agent;
  const refused: string[] = [];
  for (const [okfy, own] of Object.entries(AGENT_TOOL_NAMES)) {
    const [before, now] = [`memory--${okfy}`, `memory--${own}`];
    if (Array.isArray(allowed) && allowed.includes(before) !== allowed.includes(now)) allowed.push(allowed.includes(before) ? now : before);
    if (denied?.includes(before) || denied?.includes(now)) refused.push(before, now);
  }
  return refused;
}
