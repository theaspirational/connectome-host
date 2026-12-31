- **Bundle Memory beside summaries of the older conversation.** With
  `agent.strategy.type: "bundle-memory-autobiographical"` the agent's context
  is its memory pack (DNA, then core), the summaries that context-manager's
  autobiographical strategy writes of the older conversation, in their levels,
  and the newest messages word for word. No timeline is written, and the
  options that are for one (`v1TimelineFiles`, `v1TimelineTool`,
  `v1LatestTimelineEntry`, `v1Handoff`, `v1HandoffWake`,
  `v1TimelineHandoffInstructions`, `v1IdleReview.fold`, `facts`) are refused
  beside it, each by its name.
  - Memory Reviews go on as before, over the messages that none has settled
    yet. One starts before the first of them is folded into a summary, so it
    is sent over what the agent's last request already cached; where the
    context holds one of them only as a summary, the Review is sent the
    messages themselves.
  - `agent.contextSoftLimit` is where older messages begin to be folded, and
    `agent.contextHardLimit` is what no request passes, the system text and
    the tools counted.
