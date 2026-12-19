- **bundle-memory:** `nativeReview.maxNoteBytes` now also limits `core/` pages that an ordinary or idle Review writes (the
  option keeps its name). A plan with a `core/` update over the limit gets the same `plan-note-too-large` correction
  round, and the plan rules and the correction now say "notes/ or core/ page". Omitted, there is still no limit.
