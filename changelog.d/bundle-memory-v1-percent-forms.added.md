- **bundle-memory, v1 window: the two size options are whole percents
  (`nativeReview.v1EarlyStartPercent`, `v1CarryTurnsPercent`).**
  `v1EarlyStartPercent` is an integer from 1 to 69 and `v1CarryTurnsPercent`
  an integer from 1 to 25, each a percent of the configured context limit
  (50 is half of it), so recipe tools whose parser takes only integers can
  write them.
