- **bundle-memory:** With `nativeReview.v1TimelineFiles`, Review now reports
  `timelinePageMissing` when the source period is unavailable or the start,
  end or both times are missing or invalid. It does not substitute other
  rows or dates. A `no_change` can still be credited without a page, and a
  write plan still needs confirmation of its own writes.
  The selected agent's operator `/status` and `getV1TimelineStatus()` show
  the reason for the last successfully saved Review, including a recorded
  Gap Review. This diagnostic is local to the running strategy: the next
  saved Review replaces it, and restart clears it. So does the Host's own later
  credit of an interrupted plan (`gitPublication`), which kept no reason. It is
  not broadcast or saved in the timeline or write journal. With Timeline files off, no
  missing page is reported.
