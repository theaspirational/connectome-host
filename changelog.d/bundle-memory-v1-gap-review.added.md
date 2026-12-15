- **bundle-memory, v1 window: a late Review of the timeline's gaps
  (`nativeReview.v1GapReview`).** Opt-in, with `v1Timeline`. While the
  resident is idle, the oldest gap of the timeline that has no late Review
  gets one, one gap at a time. The request is the Host's own, built for
  that one pass: the memory pack, the gap's stored rows, a little of the
  conversation before and after it and the handoffs of later Reviews. It
  carries no tool definitions and no part of an ordinary request. The Host
  shortens the rows for that request only, and says so in it: a read of
  memory (`okfy_query`, `okfy_show`, the timeline tool) and an exact repeat
  of an earlier call are left out as whole pairs of call and result, long
  results, inputs and texts are cut in the middle with a mark. The stored
  rows are never changed. Notes are read and written through the Review
  protocol (lookup, plan, receipts); a plan may touch `notes/` only, and an
  update must keep the note's present body word for word, so an old
  stretch cannot be put over a later correction. After a confirmed outcome
  one timeline entry is added with the gap's stretch, the number of the
  gap's entry, the model and the counts of what was shortened; a decision
  that says its answer depends on material left out is recorded as not
  closing the gap: the timeline tool says NOT CLOSED on the gap's own line
  and on the late entry, never leaves that entry out for a text filter,
  and the entry's stored summary says so too, for a build that does not
  know the field. The gap's own entry, the reviewed frontier, the window
  and the next window's handoff do not change. The pass yields to the
  resident: an ordinary turn ends its model round at once and nothing is
  recorded; it is tried again at a later idle time. With
  `nativeReview.v1GapReviewModel` and `v1GapReviewProvider` the late
  Review goes by its own model and provider, which the Host opens with its
  own adapter classes and the credentials of its environment
  (`src/provider-route.ts`; another model of the agent's provider uses the
  agent's adapter; no endpoint can be named, and `openai-codex` and
  `openai-compatible` are not opened as a second route). A route whose
  request fails is tried again after ten minutes, at most three times by
  one process. A configured route that is not there leaves the gaps
  open, with the reason as a fixed code in the status, one log line and
  one notice: the agent's own route is never used in its place. Ordinary
  requests and ordinary Reviews never use that route. No ordinary request
  changes.
