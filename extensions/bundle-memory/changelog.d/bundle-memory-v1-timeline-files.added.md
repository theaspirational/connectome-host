- **bundle-memory:** optional `nativeReview.v1TimelineFiles` (with
  `v1Timeline`): every Review that ends well, a `no_change` included, also
  writes one new timeline page into the bundle,
  `notes/timeline/YYYY-MM/<start>-to-<end>-<kind>-<source key>` (kind `idle`,
  `full`, `gap`, `manual` or `review`). The Host builds the path and the frontmatter
  (`type: timeline`, title, description, day and month tags, `review-<kind>`,
  `period_start`, `period_end`, `folded: false`); the Review's summary gives
  the title and description and its handoff record the body. The page is the
  last write of the pass's own plan, under the same journal, so a pass whose
  page is not confirmed is not credited. The bundle must declare the type
  `timeline`. Omitted, nothing changes.
