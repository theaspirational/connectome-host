- **bundle-memory:** `nativeReview.v1TimelineFiles` pages now land in pinned
  OKFy. Their ID was `<start>--<end>-<kind>`, and OKFy refuses a `--` (and any
  `_`) in an ID segment, so every page was refused, a plan's notes and their
  ledger rows having landed first, and no pass was credited. A page is now
  `notes/timeline/YYYY-MM/<start>-to-<end>-<kind>-<source key>`, where the
  source key is 12 hex digits of sha256 over the session's state, the branch
  and the first and last stored rows of the stretch: the same stretch gets the
  same ID on a retry and after a restart, and two stretches never share one,
  even when their stamps are equal to the second.
  - **Operators:** with `v1TimelineFiles` the bundle must declare the type
    `timeline` (`types` in `meta/extraction-plan.md`). The Host no longer starts
    without it (`TimelineTypeUndeclaredError`), and the preflight reports
    `plan-types-without-timeline`. Declare it and commit the plan, then start;
    nothing else needs to change. Without `v1TimelineFiles` nothing changes.
  - Every plan admits its page before its first write: an ID OKFy takes, the type
    declared, and nothing else at any ID of its stretch. Otherwise the plan is
    refused with nothing written (`plan-write-preflight-failed`, detail
    `timeline-id-invalid`, `timeline-type-undeclared` or
    `timeline-target-exists`) and nothing is credited.
  - A committed timeline page already at an ID of the stretch (an earlier
    attempt wrote it, and its credit did not finish) is kept as it stands: it is
    not written again, renamed or replaced. A `no_change` is credited on it with
    no write; a plan writes its own pages and keeps it. The outcome names it
    (`timelinePageKept`); the window that follows opens with the handoff, as for
    a pass whose page was not built.
  - Unchanged: a page refused after the plan's notes landed still keeps the
    notes, credits nothing and leaves the next pass to review the stretch again;
    the Host never replays a write. Notes an earlier release left this way are
    ordinary pages the next pass reads. A saved write hold whose operation names
    an ID of the old form is read as it was recorded, never moved to the new ID
    or replayed: reconciliation settles that operation on its own evidence, as
    before, and credits nothing; where it cannot prove the outcome (a writer of
    another Host process, any trace it cannot read) the hold stays. A pass after
    it writes its page at the new ID; an old-form page found in a bundle is left
    where it is.
