- An agent changes its own settings with `settings--own` itself, without the
  workspace and without a shell. `set` gives settings new values, `reset` puts
  them back to the recipe's. The host judges the values by the checks of a
  start before it writes the file: one bad value refuses the call with its
  reason, and nothing changes. A call without arguments reads, as before.
  `agent.allowedTools` needs only `settings--own` for this, and no warning asks
  for `workspace--write` any more.
- `ownSettings` covers nine more settings, so `"all"` does too:
  - `agent.responses.reasoningEffort`, with an OpenAI provider. If the provider
    refuses a request with the agent's effort and takes it with the recipe's,
    the recipe's is in force again, and the agent is told.
  - `agent.cacheTtl`, with `anthropic`. The figures by which Bundle Memory
    counts the cache change with it.
  - The times of Bundle Memory's Reviews: `v1PressureStartPercent`,
    `v1EarlyStartPercent`, `v1EarlyIdleMs`, `carryReasoning`, and of
    `v1IdleReview` `quietAfterMs`, `quietMinIntervalMs` and `quietHours`. The
    extension loads again with them.
  - `agent.strategy.maxMessageTokens` is there with `bundle-memory` too.
