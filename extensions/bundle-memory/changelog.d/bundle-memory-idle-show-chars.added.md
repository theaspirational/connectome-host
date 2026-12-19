- **bundle-memory:** optional `nativeReview.v1IdleReview.maxShowChars` (from
  `readBeforeWrite.maxShowChars` up to 32000) lets the idle starts read a long
  notes/ page whole, so they can split or rewrite it; a truncated read refuses
  a full replacement. The start holds room for the wider read as it does for
  the idle rounds and read calls, and falls back to the ordinary read when the
  room under the ceiling cannot hold it (the assessment records
  `lookupShowChars` / `lookupShowCharsNarrowedFrom`). Omitted, nothing changes.
