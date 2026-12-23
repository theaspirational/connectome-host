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
    (`timelineContextTokens`). Recorded gaps after that record are named.
  - A decision without a usable record is credited as before. The Host logs it
    and the next Review is given its summary, named as a summary.
  - Where neither a record, a summary nor a recorded gap covers the row before
    the window, the window is not sent or credited
    (`timeline-context-missing`). Ordinary turns go on. When the window is full
    it becomes one recorded gap at once, and the window after it is reviewed
    with that gap named.
  - **Operators:** saved state is read as it is and not rewritten. For a window
    an earlier Host opened, the record it opened with, or the stored timeline,
    is used. Text an earlier Host already cut cannot be brought back. A recipe
    that overrides `prompts.handoff` or `prompts.handoffRecord.closing` keeps
    its own words about the limit. New prompt keys: `prompts.timelineContext.*`.
