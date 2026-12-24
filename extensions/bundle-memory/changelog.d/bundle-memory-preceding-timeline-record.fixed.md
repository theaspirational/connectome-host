- **bundle-memory:** with `nativeReview.v1Handoff`, a Memory Review is given
  the whole Timeline record of the stretch before its window, and no record is
  cut any more. A record over 2400 characters used to lose its end at a line
  end, or all of it when it was one line, without a word; one that was missing
  or not text vanished, and the next window was reviewed as if it stood alone.
  - A record is kept whole at any length, in the state, the timeline, the
    Timeline page and the next window. 2400 characters is only the length a
    Review is asked for.
  - The Review's opening message says what precedes the window: the first
    window of the conversation; the record that opens the window, with its
    Timeline page ID; or, where the ordinary window had no room for it, the
    whole record itself, measured against the Review ceiling
    (`timelineContextTokens`).
  - Only a complete Timeline record that ends right before the window counts.
    A Review's summary, a Timeline page the Host built from a summary or from
    nothing, a recorded gap, and a Gap Review that did not close its gap do
    not. Such a window is not sent or credited (`timeline-context-missing`;
    the alert says what stands there instead). Ordinary turns go on, and a
    full window becomes one recorded gap. The Review that left no record is
    still credited, and the Host logs it.
  - The Host recovers a missing record by itself, with or without
    `v1GapReview`, while ordinary turns go on. It takes the window's chain:
    the stretches without a record between the last complete record and the
    window, one at a time, the oldest of them first, each read from its
    stored messages with the complete record before it. A stretch without a
    record before that last complete one is not in the chain, and the window
    does not wait for it. A stretch a Review credited gets its record and
    nothing else: that pass has no notes, core memory, searches or tools, and
    moves no credit. A gap gets its Gap Review. The window that waited is then
    reviewed with no new message, and the timeline adds an entry and changes
    none.
  - A stretch gets 5 tries for each window, with pauses from 2 minutes to
    1 hour. Each stretch has its own tries. They are saved before each request,
    so a restart does not reset them; one that a held turn ended does not
    count. While the oldest stretch of the window's chain waits or has spent
    its tries, no other record is recovered, also with `v1GapReview`. When
    recovery stops, the alert `timeline-recovery-stopped` says why.
  - The recovery goes by the late Review's route and under its ceiling, by the
    Host's own estimate of each request with its output counted, also where
    `v1GapReview` is off (then the agent's route, and `reviewCeilingTokens`).
    A pass that writes only a record keeps within the configured context limit
    as well. On a route nothing bounds (`route-budget-unknown`) nothing is
    sent and no try is spent, until a figure is set.
  - For a pass that writes only a record, what was said is sent uncut wherever that request fits.
    Only otherwise is it cut, and the cut parts read on. Where even the
    shortest such reading does not fit, counted as it would be sent, nothing
    is sent and the stretch is not tried again in that window (`record-over-ceiling`; or
    `record-source-unread` where the cut parts are more than one pass may read).
    A Gap Review whose first request does not fit is not sent or tried again
    in that window either (`late-source-over-ceiling`). Tool results are not
    shortened further to make a stretch fit, and a ceiling raised afterwards
    counts from the next window on.
  - A gap that does not fit the ceiling uncut has to be read on in parts. With
    `nativeReview.compaction` one pass can fold what it has read and close the
    gap. Without it no pass under that ceiling can: each of the 5 tries of a
    window sends its requests, adds a timeline entry marked NOT CLOSED, and
    credits nothing. Set the ceiling above the largest gap with its output and
    about 8,000 tokens for notes, or turn compaction on.
  - A recovered record keeps the ID of the Timeline page its Review wrote. The
    next Review is told that this page does not hold the record.
  - **Known limit:** a gap whose Gap Review sent a note write and did not close
    the gap is never reviewed again by the Host, so no note is written twice.
    Its record stays missing, later stretches are not taken in its place, and
    windows after it stay unreviewed. The same holds while a stretch is too
    large to be read whole within the limit, or while a configured `v1GapReviewProvider` or
    `v1GapReviewModel` route is not available.
  - **Cost:** turning `v1Handoff` on over a history without records recovers
    every stretch since the last complete one, at most one a minute.
  - **Operators:** saved state is read as it is and not rewritten. For a window
    an earlier Host opened, the record it opened with, or the stored timeline,
    is used, and is not sent a second time beside the window that holds it.
    Text an earlier Host already cut cannot be brought back. A recipe that
    overrides `prompts.handoff` or `prompts.handoffRecord.closing` keeps its
    own words about the limit. New prompt keys: `prompts.timelineContext.*`,
    `prompts.recordOnly.*`, `prompts.gap.precedingFirst`,
    `prompts.gap.precedingRecord`.
