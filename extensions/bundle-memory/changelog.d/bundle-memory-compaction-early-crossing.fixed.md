- `nativeReview.compaction` (off unless a recipe enables it): a pass now folds when it reaches the Review ceiling
  before it has more rounds than `keepRecentRounds`. Before, nothing was folded and the pass ended at
  `round-exceeds-ceiling`. A request over the ceiling, or one the provider refused as too long, is folded with fewer
  rounds kept, down to none, in at most three tries; a fold is used only when the request it leaves, measured with the
  output reserve, fits. When the results of the last lookup had to go before they were sent, the next request says so,
  and no update, delete or move rests on them until they are read again. Every check of the round is made again after a
  fold, used or not.
- `nativeReview.compaction`: such a pass holds room for one lookup at its start again (`readBeforeWrite.maxReadCalls`
  reads, never more than the lookup reserve the recipe check asks for), where it held none. The read-call cap counts
  each lookup instead of being dropped: a lookup over it is refused before any read and corrected once. An idle start
  waits (`idle-lookup-room`) when one lookup has no room, and `v1IdleReview.maxShowChars` is used where it has. The
  budget line names the reads per lookup. New review texts: `corrections.lookupPerRound`, `compaction.unseen`.
