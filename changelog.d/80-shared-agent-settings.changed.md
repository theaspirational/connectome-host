- `agent_settings` says which settings every agent in the host shares, subagents
  included: `reasoning_enabled`, `reasoning_budget_tokens`, `reasoning_display`,
  `reasoning_effort` and `channel_idle_limits`. Their descriptions say it. What
  get, update and reset return marks it with a read-only `"reasoning_scope":
  "host"` and, where subscription GC is on, `"channel_idle_scope": "host"`. The
  settings were already shared (#80). The two fields add 53 characters, so under
  a small `toolResultInlineMaxChars` an answer that just fitted can be cut.
- The description of the channel idle counters, and the notice of an auto-closed
  channel, say that any agent in the host clears the counters when it starts or
  restarts inference, as it does. They said "your last activation" (#80).
- `agent_settings` says that the host stores `reasoning_budget_tokens` but
  doesn't use it, and that `reasoning_display` is used only while
  `reasoning_enabled` is on, for Anthropic models that take adaptive thinking.
  Both were already so.
