- **bundle-memory:** With `nativeReview.v1TimelineFiles` and `v1IdleReview.fold`, a Gap Review writes one timeline page for
  its gap and creates no other page. It may still add to an older topic page (its text kept word for word, `"patch"`
  allowed). A fact that has no page yet goes into `"for_notes"`, as in a Pressure Review, and leaves the timeline page
  unfolded. `maxNoteBytes` now holds for such a Gap Review too: an addition that would take a page over it is refused
  with one correction that points to `"for_notes"`. A retry of a gap whose timeline page stands already, and any Gap
  Review with either option off, works as before. New prompt keys: `gap.record` (in place of `gap.appendOnly`),
  `gap.noteSize`, `protocolStep2Gap`, `protocolCreateNone`.
