- `nativeReview.v1PressureStartPercent` (60 unless set) and `nativeReview.v1PressureHoldPercent` (80 unless set): from where on
  the Pressure Review runs in the background, and from where on a message waits for it, in whole percents of
  `agent.contextBudgetTokens`. They were fixed. A recipe is refused at load where they do not stand in order with
  `v1EarlyStartPercent` (early below start below hold), or where the hold leaves no room for the reply (`agent.maxTokens`) or for
  the Review under its ceiling. A recipe that sets neither behaves as before, and refusals and notices name the percent in effect.
