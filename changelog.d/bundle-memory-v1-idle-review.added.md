- **bundle-memory, v1 window: guidance and limits of their own for the
  Reviews that start while the conversation is idle
  (`nativeReview.v1IdleReview`).** Opt-in, with `v1AutoStart`. The early
  start (`v1EarlyStartFraction`) and the start before the prompt cache
  expires (`cacheTtlMs`) begin while nobody waits for an answer. A recipe
  can give such a pass more room than the pass that starts at the full
  context: `instructions` (guidance for such a pass only, sent after
  `reviewInstructions` under a header of its own; at most 2000
  characters), `maxRounds` (up to 32), `maxReadCalls` (up to 128) and
  `maxPlanUpdates` (how many updates its one plan may carry, 4 to 16). A
  field left out keeps the ordinary value, no limit may be set below the
  ordinary one, and an object with no field is refused. The pass is told
  its own budget and plan size, and a refusal that names the plan size
  names its own. The start at the full context, the recovery of a held
  turn, an explicit request and the late Review of a gap keep the
  ordinary guidance and limits. Nothing else changes: when a pass starts,
  what it may write, how a create is checked, what one show or one query
  returns. The write journal of a plan is read back with up to 16
  operations whatever the recipe says now; a Host without this change
  does not read a journal of more than four, so a build is not rolled
  back while such a plan is unsettled. Absent: every pass as before.
