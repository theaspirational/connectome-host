- `nativeReview.compaction` (off unless a recipe enables it): a pass now folds when it reaches the Review ceiling
  before it has more rounds than `keepRecentRounds`. Before, nothing was folded and the pass ended at
  `round-exceeds-ceiling`. A request over the ceiling is folded with fewer rounds kept, down to none, in at most three
  tries; a fold is used only when the request it leaves, measured with the output reserve, fits. Every check of the
  round is made again after a fold, used or not.
- `nativeReview.compaction`: a request the provider refuses as too long may be folded with fewer rounds kept too, but it
  is still sent again only once a pass. The Host does not know the provider's limit, so the first of at most three folds
  that leaves a smaller request under the Review ceiling is the one sent. That may save little: when the provider refuses
  it again, the pass ends at `round-failed`, even where fewer rounds could have been kept.
- `nativeReview.compaction`: when the results of the last lookup were removed before they were sent, the next request says
  so. No update, delete or move rests on them until they are read again, nor does a core create or a move's new ID on a
  read that found no page there (`plan-read-evicted`, one correction). The evidence of a write lists only page versions
  the model was shown; one it saw stays listed after a later fold.
- `nativeReview.compaction`: such a pass holds room for one lookup at its start again (`readBeforeWrite.maxReadCalls`
  reads, never more than the lookup reserve the recipe check asks for), where it held none. The read-call cap counts
  each lookup instead of being dropped: a lookup over it is refused before any read and corrected once. An idle start
  waits (`idle-lookup-room`) when one lookup has no room, and `v1IdleReview.maxShowChars` is used where it has. The
  budget line names the reads per lookup, and a pass refused for it reports its counts in the outcome line
  (`limit=max-reads-per-lookup`). New review texts: `corrections.lookupPerRound`, `compaction.unseen`.
