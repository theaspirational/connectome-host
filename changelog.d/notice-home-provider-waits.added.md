- `modules.notices.home`: the service home tells the agent's provider waits
  from agent-framework's own listing (`providerWaitSnapshot`): one incident per
  model for a wait the framework alerts on, an update when its deadline
  changes, and a recovery when it is no longer listed (deadline passed, or
  released before it). Posts carry fixed text with the model, the deadline and
  the reason class (HTTP status included), never the provider's words. A
  framework without the listing keeps the bare `provider-wait` alert.
