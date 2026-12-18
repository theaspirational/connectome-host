- **bundle-memory:** An idle plan with `v1IdleReview.fold` now marks its timeline pages `folded: true` last, after
  every other write of the plan: notes writes, moves, deletes, core writes, then the folds, then the pass's own
  timeline page. Before, the folds came right after the notes writes, so a pass that stopped before its core write
  left a record marked folded whose "For core:" candidate was never written. Where a move or delete of the same plan
  rewrote links in a page it folds, the Host reads that page again just before the fold and writes it as it is now
  with `folded: true`, at the base read then (journaled with that base and request). The moves' and deletes'
  pre-plan link reads no longer leave the folded pages out. The `idleFold` paragraph says the record is marked once
  the plan's other writes are confirmed.
