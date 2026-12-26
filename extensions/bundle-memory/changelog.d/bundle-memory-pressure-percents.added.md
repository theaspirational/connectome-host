- `nativeReview.v1PressureStartPercent` (60 unless set): from where on the Pressure Review runs in the background, in whole
  percents of `agent.contextBudgetTokens`. It was fixed. Where both are set, `v1EarlyStartPercent` has to be below it.
- Where a message begins to wait for that Review is computed and is no setting: `agent.contextBudgetTokens` less
  `agent.maxTokens` and 5% of the budget (135616 of 160000 with a reply of 16384; it was 80%, 128000). Where the Review has no
  higher ceiling of its own, what it needs beside the window is left free too. So a longer reply lowers that point and no
  longer refuses the recipe (32000 of 160000 loads now); a recipe is refused only where one of the two starts is not below it,
  and the refusal names the figures. Notices name the figure in effect.
- A `reviewCeilingTokens` too small for the whole window refuses a recipe only where a long window cannot be read in parts
  (`compaction` off, or `mode: "ledger"`).
