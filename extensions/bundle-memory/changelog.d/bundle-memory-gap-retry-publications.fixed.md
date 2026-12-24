- **bundle-memory:** with `gitPublication`, a gap that holds rows of a Review whose publication is not settled is never
  taken by the Host itself, whatever reason the gap was recorded for, also after the publication was closed as unclear.
  After a fork of the Chronicle that lost the plan's record, every gap recorded before the unsettled attempt is held.
  The rows around such a plan, which its Review never read, still get their Gap Review, and a Gap Review whose
  publication is known to have had no effect keeps its bounded retries.
