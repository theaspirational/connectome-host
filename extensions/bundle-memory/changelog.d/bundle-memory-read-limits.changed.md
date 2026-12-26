- The Review reads as much as the released template let it, without a setting: `readBeforeWrite.maxQueryHits` is 15 unless set
  (5 before) and `maxShowChars` 32000 (8000). The derived `lookupReserveTokens` grows with it, to 23024.
- `nativeReview.v1IdleReview.maxShowChars` is gone: every Review reads that much. A recipe that still sets it loads, and the
  start log names it with the other limits that are gone.
- `nativeReview.compaction.summaryMaxTokens` is 16000 unless set (2000 before). A summary cut at its limit is thrown away for
  the Host's journal, and the notes of one fold can take 8000 tokens. The room kept for it is at most a quarter of what the
  Review ceiling leaves, and the summary is asked for no longer than that, so a small ceiling reads and folds as before; a long
  window is split into no more parts for the sake of longer summaries.
