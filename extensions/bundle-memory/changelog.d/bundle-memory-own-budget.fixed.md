- The agent's own `context_budget_tokens` (`agent_settings`) works with Bundle Memory. Before, a smaller one was refused
  unless the agent added `immediate`, was no longer in force after a restart, and a larger one could not be reset.
- No value of it leaves the agent without an answer. One that leaves no room for a message is refused with the reason and the
  least that works, by the checks of the recipe's budget. Where one that worked has no room later (longer replies, more tools,
  a longer core), or the provider refuses a request under a larger one as too long, the recipe's budget is in force again, the
  waiting message is answered, and the agent is told.
