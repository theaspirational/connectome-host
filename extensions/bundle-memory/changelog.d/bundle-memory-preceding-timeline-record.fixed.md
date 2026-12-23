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
  - **Known limit:** after a gap, or a Review that left no record, ordinary
    Reviews start again only when a Gap Review (`v1GapReview`) leaves a
    complete record for the gap right before the window, and then with the next
    message. Without `v1GapReview` they do not start again, and each full
    window adds a gap. A record too large for the Review ceiling has the same
    effect.
  - **Operators:** saved state is read as it is and not rewritten. For a window
    an earlier Host opened, the record it opened with, or the stored timeline,
    is used, and is not sent a second time beside the window that holds it.
    Text an earlier Host already cut cannot be brought back. A recipe that
    overrides `prompts.handoff` or `prompts.handoffRecord.closing` keeps its
    own words about the limit. New prompt keys: `prompts.timelineContext.*`.
