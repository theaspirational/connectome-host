- **bundle-memory, v1AutoStart: Review reads the window whole or is not
  sent. The split into parts is removed.** When the window plus the Review
  reserves was over the Review ceiling, the Host cut the source down to fit:
  a pass over the leading complete units that fit, then passes over the
  rest, each without the rows already credited. A later part could not see
  what an earlier part said (a name given in part one, a preference stated
  in part two), did not open with the prefix the last ordinary request had
  cached, and every such pass used one of the episode's attempts, so a
  window of three parts always ended with a gap.

  Now, with `nativeReview.v1Window` and `v1AutoStart`:
  - A pass is sent the whole ordinary request (a start on a tick), or the
    ordinary context from the window's start through the boundary B (a held
    turn; rows already credited stay in it as context). Both open exactly as
    the last ordinary request did, followed by what was stored since and the
    Review suffix.
  - When that request's first round (the request, the suffix reserve and the
    output reserve) is over the ceiling, nothing is sent. The assessment says
    `start-exceeds-ceiling` with its figures, the alert says the window is
    sent whole or not at all, and for a held turn the stretch through B is
    recorded as a gap at once, as a window that could not fit already was.
    The source is never reduced and the request is assembled once.
  - A window over the usable budget with no next window start, outside a
    pressure episode, is no longer reviewed as a bounded source on a tick.
    The ordinary start the admission refuses opens the episode, and its
    Review takes the window through B whole.
  - The follow-up lane (the unreviewed rows after the credited frontier,
    the reviewed rows left out) is deleted, with its assessment figure
    `pressureFollowUp`.

  To review a large window, raise `nativeReview.reviewCeilingTokens`. It has
  no upper bound in the Host and may be set to the model's own limit (for
  example 1000000). It is a local bound: it does not make a provider accept
  a request of that size, and it does not change the ordinary budget or the
  70% start. A pass stays bounded by `readBeforeWrite.maxRounds`,
  `maxReadCalls` and its one correction, each round is still measured
  against the ceiling, and an episode by `v1PressureMaxAttempts`.

  The same holds where a unit before B cannot be reviewed (a tool call
  without its result, a held row, a write whose effect is uncertain). Before,
  the pass for a held turn was sent the units before that one and credited
  them alone. Now it is not sent: the episode counts the attempt as
  `not-eligible` and ends as it did before for the rest of such a window
  (the turn stays held, or the stretch is recorded as a gap).

  Sent whole also means credited whole, for a start on a tick and for a held
  turn alike. Before the request is assembled, how far the pass could be
  credited (the last unit that is complete, certain and that Review can
  project) is compared with how far the pass runs (the window's last row;
  B for a held turn). Where they differ, nothing is sent and the assessment
  says `not-eligible` with both sequences. Before, the whole request went
  out and only its beginning was credited: for example with a document row
  between two exchanges, which Review cannot project.

  At run time the Host does not replay a stored copy of the last ordinary
  request; it keeps none. It assembles the Review request again from the
  stored rows through the opener an ordinary turn uses. The tests show, in
  the stand, that the result is the last ordinary request's messages
  unchanged, then what that turn itself stored (its reply), then the Review
  suffix, with the same system and tools and without input stored later.
  Nothing checks that equality at run time.

  Recipes without `v1AutoStart` keep the bounded recovery lane.
