- **Extension authors:** a context strategy may declare
  `ownsSystemPrompt: true` when it assembles the agent's whole system prompt
  from its own sources. The agent then gets an empty `systemPrompt`, and a
  recipe that sets a non-empty `agent.systemPrompt` beside it is refused
  instead of having the recipe's text sent alongside the strategy's.
