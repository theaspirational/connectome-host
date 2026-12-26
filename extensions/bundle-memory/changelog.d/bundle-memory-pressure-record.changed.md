- **bundle-memory:** With `nativeReview.v1TimelineFiles` and `v1IdleReview.fold`, a Pressure Review writes its timeline
  page and core only. It may read topic pages, and a plan that writes one is refused with one correction. What a topic
  page should say goes into the new decision field `"for_notes"` (text, never cut), which the Host keeps on the timeline
  page under "For notes:" and marks with `needs_notes: true`, so Idle Review takes that page first. It is not in the
  record that opens the next window. A page with it always stays unfolded. Such a pass needs no search before a plan or
  a `no_change`; a new core page still needs its own read. Where the timeline page cannot be written (no date, or an
  earlier attempt's page stands), or either option is off, it writes topic pages as before. Manual and Idle Reviews are
  unchanged. New prompt keys: `pressureRecord`, `protocolStep2Pressure`, `protocolCreate`; `protocol` also takes
  `{examplePath}`, `{create}` and `{dnaProposals}`.
- An idle pass that folds reads a timeline page up to 32000 characters, whatever its own page limit is.
