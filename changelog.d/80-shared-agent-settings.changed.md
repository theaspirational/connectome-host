- `agent_settings` says which settings every agent in the host shares, subagents
  included: `reasoning_enabled`, `reasoning_budget_tokens`, `reasoning_display`,
  `reasoning_effort` and `channel_idle_limits`. Their descriptions say it, and so
  do two new read-only fields in what get, update and reset return,
  `reasoning_scope` and `channel_idle_scope`. The settings were already shared
  (#80).
- The channel idle counters, and the notice of an auto-closed channel, say that
  they count since any agent in the host last started an inference, as they do.
  They said "your last activation" (#80).
- `agent_settings` says that `reasoning_budget_tokens` is stored but not sent to
  the model, and that `reasoning_display` is used only while `reasoning_enabled`
  is on. Both were already so.
