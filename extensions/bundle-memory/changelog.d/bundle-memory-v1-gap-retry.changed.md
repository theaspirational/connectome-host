- **bundle-memory:** a Gap Review (`nativeReview.v1GapReview`) that ended without changing a note, or with only a
  timeline page written and the gap left open, is taken again after 24 hours, again 24 hours later, then every
  7 days, at most four such retries in any 24 hours, also across a restart. A gap is no longer retried merely
  because the process restarted. A retry, and any pass over a gap recorded by an earlier Host, needs the
  bundle's git history to prove that no note was changed: a labelled ordinary Review commit before the gap,
  and no later `Okfy-Operation` commit without `Okfy-Review-Seq`. A bundle without such history gets no retry
  and no pass over old gaps. A pass that sent a note write, or was interrupted, is never repeated, by the
  recovery of `v1Handoff` either; that recovery keeps its own tries per window, outside the 24-hour schedule.
  A gap range with no timeline entry is not taken by the background Gap Review.
