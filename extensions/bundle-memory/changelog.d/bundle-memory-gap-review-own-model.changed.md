- `nativeReview.v1GapReview`: a Gap Review always has a model. With no `v1GapReviewProvider` or `v1GapReviewModel` it goes
  by the agent's own provider and model, as before and with no notice. Where a configured route cannot be used, the agent's
  own model now does the Review instead of leaving the gaps unread until a restart: the route is not there (no credential,
  a provider the Host does not open), its context window is not known and no ceiling is set, or its requests failed as
  often as one gap is tried (three times, a long retry once). After such failures the configured route is asked again a
  day later. One notice and log line for each reason (`bundle-late-review-route-unavailable`, with the reason's code).
  The same holds for the recovery of a missing Timeline record. `v1GapReview: false` still turns Gap Reviews off.
- A Gap Review by the agent's own model is held to the window known for that model, or, where none is known, to the agent's
  context limit, also under a larger `reviewCeilingTokens`: a longer stretch is read in parts, not sent and refused.
