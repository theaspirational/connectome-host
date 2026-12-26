- A Memory Review is no longer bounded by counts: `maxReadCalls`, `maxRounds` and `maxCompactions` are gone. Its
  ceiling bounds it, and it folds its own earlier rounds when they no longer fit (`nativeReview.compaction`, now on
  unless `enabled: false`). A recipe that still sets one of the old options loads; the option is ignored with a warning.
