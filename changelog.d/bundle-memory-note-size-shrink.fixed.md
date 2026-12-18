- **bundle-memory:** With `nativeReview.maxNoteBytes`, an update to a `notes/` or `core/` page that is already over
  the limit is accepted when it makes the page smaller than it is now (its size as the pass read it whole with
  `shows`), so a 20 KB page can be cut to 12 KB in one pass and further in the next. An update that keeps the size or
  grows it, an update of a page the pass did not read whole, and every create keep the limit; a page under the limit
  keeps the rule as before. The texts `planScopeNoteSize` and `corrections.why.plan-note-too-large` say that a page
  already over the size must shrink.
