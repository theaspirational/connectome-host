- **bundle-memory:** a Gap Review (`nativeReview.v1GapReview` or the recovery of `v1Handoff`) that ended without
  changing a note, or with only a timeline page written and the gap left open, is taken again after 24 hours, again
  24 hours later, then every 7 days, at most four such retries in any 24 hours, also across a restart. A gap is no
  longer retried merely because the process restarted. No pass is taken over a gap for which the bundle's git history
  holds a note change, also after a fork of the Chronicle. A retry, and any pass over a gap recorded by an earlier
  Host, also needs that history to show that no note was changed: a labelled ordinary Review commit before the gap,
  and no later `Okfy-Operation` commit without the rows it is from (`Okfy-Span`, or `Okfy-Review-Seq` in older commits). A bundle without such history gets no retry and no
  pass over old gaps. A gap whose anchor is followed by such an unlabelled commit is also not taken for the first time
  while the history holds a Review of rows the current Chronicle branch does not have. A pass that sent a note write, or was interrupted, is never repeated. A recorded gap the
  timeline has no entry for is now reviewed too, under no gap number.
- **bundle-memory:** with `v1Handoff`, a stretch without a timeline record holds the window and later stretches only
  while a short try for it, or for a later gap, is left. After that they are reviewed with the last complete record
  before it, and are told which range is unreviewed and which was reviewed with its record missing. Before, the window
  stayed unreviewed.
