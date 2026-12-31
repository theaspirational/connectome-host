- `agent_settings` says in the descriptions of `reasoning_enabled`,
  `reasoning_budget_tokens`, `reasoning_display`, `reasoning_effort` and
  `channel_idle_limits` that they are shared by every agent in the host,
  subagents included, and that any agent's turn restarts the channel counters.
  They already were: only the text changes (#80).
