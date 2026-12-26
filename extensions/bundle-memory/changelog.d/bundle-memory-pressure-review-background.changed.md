- **bundle-memory:** the Pressure Review starts before the context is full
  and beside the conversation. With `nativeReview.v1Snapshot` it begins once a
  completed turn's request has reached 60% of the context limit, with no idle
  time awaited, and reviews the window as it is then. Turns meanwhile run on
  the old window; the next one starts when the Review is credited and the turn
  has ended, and keeps everything stored in between.
- **bundle-memory:** an ordinary turn waits for a Review at 80% of the context
  limit, no longer at 70%. A turn held there beside a background Review waits
  for that Review to end and does not interrupt it. If the Review was not
  credited, or none had begun, one starts then, as before at 70%. A background
  Pressure Review that was not credited is tried again after a pause (one
  minute, doubled each time) and another turn, at most `v1PressureMaxAttempts`
  times in one window.
- **bundle-memory recipe authors:** the start checks go by 80% too. The reply
  reserve (`maxTokens`) must be below 20% of `contextBudgetTokens` (with 16384:
  a limit from 81921 up), and a Review of a window filled to 80% must fit the
  Review ceiling with its reserves. `v1EarlyStartPercent` may be up to 79.
