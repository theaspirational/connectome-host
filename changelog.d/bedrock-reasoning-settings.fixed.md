- **Bedrock:** `agent_settings`' `reasoning_enabled`, `reasoning_display` and
  `reasoning_effort`, and the recipe's `agent.thinking.effort`, now reach the
  requests of an agent on `provider: "bedrock"`, as they do on `anthropic`.
  Before, none of them changed anything, and the agent wasn't told. A model that
  doesn't take a setting is sent none of it, and stderr says so once.
  - An agent whose saved settings have reasoning on or an effort set, or whose
    recipe sets `agent.thinking.effort`, gets them from its first request after
    upgrading. That request may write its prompt cache again, and the thinking is
    billed as output.
  - On Bedrock, `reasoning_display: "omitted"` is sent as it is: the `"updates"`
    display that keeps the notes between tool calls as text, and the control that
    has the provider drop outdated thinking, still go through Anthropic's API only.
  - A Bedrock row in the `llm-calls` log names the `effort` its request carried.
