- **bundle-memory:** An Idle Review with `nativeReview.v1IdleReview.fold` is two passes. Step 1 reviews the stretch and
  writes its timeline page and, if needed, `core/` pages; a plan that names a `notes/` page gets a correction. It is
  credited by itself, and it always answers `idle_work`: `false` writes its page `folded: true`. Step 2 follows at once
  with the Host's task list and the guidance and limits of `v1IdleReview`: it folds timeline pages, splits, moves and
  deletes notes in a plan and a commit of its own, on the state and core that step 1 left. It reviews no message, so it
  credits nothing and writes no second timeline page. With nothing to do it sends no request.
- **bundle-memory:** Step 2 is told the ID of the page that step 1 has just written, so a record it carries into notes is
  folded in the same Idle Review and the queue does not grow by one with each pass.
- **bundle-memory:** Ordinary turns run beside step 2, and the next window opens after it. Only a turn held for room ends
  it, before its first write. A step 2 that failed is tried again after a growing pause, at most `v1PressureMaxAttempts`
  times; its work then waits for the next Idle Review. A process that ended between the steps does step 2 at its next
  start, found from the open page of the last Idle Review. A step 2 that ended and left that page open, or used up
  its tries, is not done again after a restart (new optional state field `v1Tidied`: the page's ID).
- **bundle-memory:** Why step 2 splits no listed oversized page is said in the Host's log; a pass that splits writes no
  timeline page to hold it.
