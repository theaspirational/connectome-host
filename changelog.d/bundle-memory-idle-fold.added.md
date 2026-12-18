- **bundle-memory:** An idle Memory Review may fold the timeline into topic pages, opt-in with
  `nativeReview.v1IdleReview.fold: true` (a boolean; it requires `v1TimelineFiles: true`). Such a pass opens with the
  prompt paragraph `idleFold` and a Host task list (`idleFoldTasks`, `idleFoldTasksTimeline`, `idleFoldTasksOversized`):
  up to 10 of the oldest timeline pages whose frontmatter is not `folded: true` (read from the head of each file in the
  local bundle, at most 200 heads; the OKFy listing carries no frontmatter), and, where the listing reports page sizes,
  up to 10 `notes/` pages over `maxNoteBytes` (the pinned OKFy listing reports none, so that part is empty there). A
  listing that fails gives no list and the pass goes on. A plan may carry `"folded": ["notes/timeline/..."]`, at most
  20 pages, each read in full with `shows` in this pass, not yet folded, and linked from a `notes/` page outside the
  timeline that the same plan creates or updates; otherwise one correction (`plan-fold-refused`, prompt key
  `corrections.why.plan-fold-refused`). After the plan's notes writes and before its moves, deletes and core writes, the
  Host writes each page back at the base read with only its `folded` frontmatter line set to `true` (or added); the body
  is byte for byte the same. The write journal records it (mode `fold`) and recovery proves it like an update. The
  finished notice counts "N timeline entries folded" (`timelineFolded`), and the timeline entry shows `(fold, ...)`.
  With the option off the requests are unchanged and a `"folded"` key is ignored. The write journal now takes up to
  the largest plan's updates, its timeline page and its folds (`MAX_REVIEW_WRITE_JOURNAL_OPS`): before, a 16-update
  idle plan with its timeline page was one operation over the journal's limit.
