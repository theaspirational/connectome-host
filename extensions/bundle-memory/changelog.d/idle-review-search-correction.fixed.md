- **bundle-memory, Idle Review: a plan sent before any search is corrected
  once, before any write.** An Idle pass (early, cache-TTL or quiet start
  with `nativeReview.v1IdleReview`) whose lookup only shows pages and then
  sends a plan was refused with `plan-search-required`, with no chance to
  search. It now gets the pass's one correction instead, with the fixed text
  that asks for a `"lookup"` with `"queries"` and then a new decision. The
  refused plan is not written, and the next reply is checked again in full.
  The correction applies only when the pass has not used its correction yet,
  has at least two rounds left (one to search, one to decide), and has a read
  call left. Otherwise the plan is refused with `plan-search-required` as
  before, with nothing written or credited. A plan repeated without a search
  after the correction is refused too. Ordinary, pressure, late and itinerary
  passes are unchanged, and a `no_change` still needs no search.
