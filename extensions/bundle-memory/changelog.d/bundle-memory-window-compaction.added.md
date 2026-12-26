- **bundle-memory, `nativeReview.compaction`: a conversation too long for one Review request is reviewed instead of
  becoming a gap.** Under `v1AutoStart`, where the first request over the whole window is over the Review ceiling (or the
  provider refuses it as too long), the pass's own model first reads the oldest part of the window, as it is stored, and
  writes a summary of it. The Review then gets that summary, everything after it word for word, and the Timeline record
  before the window as always. Where that is still too long, the next part is summarized too, with the first summary before
  it. Parts end between exchanges, never between a tool call and its result, and are sized by the room each measured
  request leaves. It works for Pressure, Idle (step 1), manual and Gap Reviews, for each also after the provider refused
  its first request; a Gap Review shows its stretch uncut then.

  A window is credited only when each part is proven to have been offered to the model whole and its summary stood in the
  Review; no summary made without a model stands in for one. Parts are kept only in the pass: after a failure or a restart
  the next pass begins with the first part again. A transient provider failure of a summary request is sent again as a
  round of the Review is. A failure has a code of its own, `window-compaction-failed`. A window that fits is sent exactly as before. One that would not fit even so (more than about three requests long, or one message larger
  than a request), and any window with `enabled: false` or `mode: "ledger"`, ends as before (`start-exceeds-ceiling`).
