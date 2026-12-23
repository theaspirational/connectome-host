- `nativeReview.v1GapReview`: a late Review measures every request it assembles, with its output reserve, against the
  ceiling of its own route before it sends it, and never sends one over it. The ceiling is the smallest of the new
  `nativeReview.v1GapReviewCeilingTokens` (off unless set), the Review ceiling (`nativeReview.reviewCeilingTokens`, else
  `contextBudgetTokens`) and the window known for the route's model.
  Before, nothing was measured. A source that does not fit is not shortened for it: the pass ends with
  `late-source-over-ceiling`, a later round with `late-round-exceeds-ceiling`, and the gap stays open.
  The same ceiling holds for the recovery of a missing Timeline record (`nativeReview.v1Handoff`), whether `v1GapReview`
  is on or off.
- **Compatibility**: with `v1GapReviewProvider` or `v1GapReviewModel` naming a route whose window the Host does not know
  (any provider but Anthropic's own API, or a model outside membrane's table), a recipe must now set
  `nativeReview.v1GapReviewCeilingTokens` or `nativeReview.reviewCeilingTokens`. Without either no late Review runs: the
  agent's own limit does not stand in for the route's. One notice says so (`route-budget-unknown`), ordinary replies go
  on, no attempt is counted, and the gaps are taken once a figure is set. `v1GapReviewCeilingTokens` bounds the late
  Review and the recovery of missing Timeline records only; `reviewCeilingTokens` also bounds the ordinary Reviews, and a recipe that gives those too little room is
  refused at load. Each is a local bound and no proof that the provider takes a request of that size.
- Output floor of `v1GapReviewCeilingTokens`: each late request reserves 16,384 tokens for its reply, or
  `nativeReview.outputReserveTokens` where that is more. A ceiling must hold that, the instructions, the gap's source and
  its lookups. A smaller one is accepted at load, but no late request fits under it: the gaps stay open with
  `late-source-over-ceiling`.
- `nativeReview.compaction` (off unless a recipe enables it) now covers the late Review: it folds its own later rounds by
  its own route and goes on in the same pass, and sends a round the provider refused as too long again once. Its opening
  message stays whole. A held turn ends a fold, and nothing of it is used. Parts of the source it read stay read when
  they are folded later; a part or a search folded away before it was sent counts as not read, so no write rests on it
  and the gap is not closed on it. Its read-call cap then counts each lookup.
- A late Review's page of cut source text is no longer than the ceiling has room for; its `next` names the rest.
  Without `nativeReview.compaction` a page that can end its cut text under the ceiling does so: no write may cite that
  message, and no gap closes, on less. A page that cannot end it leaves room for one more lookup (a search and a note at
  their `readBeforeWrite` caps), or three quarters of a smaller room, so that a note can still be read and written after
  it. Once a note was shown, or no read call is left, it leaves 1,024 tokens (or three quarters of a smaller room): enough
  to follow its `next` and be told that no room is left, so that the pass still ends in its record. Only the page of the
  last lookup leaves nothing.
  The cost: a Review that reads its source first and opens a note later may find that the source took the note's room;
  so may one that opens a second note after a page, for which those 1,024 tokens are not enough, or one that asks for
  another cut text after a page that ended its own and left less than such a request takes.
  It then ends unwritten (`late-round-exceeds-ceiling`) and the gap stays open. A lookup that asks for all its notes
  together with the source does not meet this, nor does a ceiling that holds everything it reads.
  With no room for any of it the Review is told so, not that its reading allowance is used up. New review texts:
  `compaction.unseenSource`, `corrections.sourceRefused.noRoom`.
