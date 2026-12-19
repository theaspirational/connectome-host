- **bundle-memory, v1 window: Review's handoff opens the next window, and a
  failed pressure Review keeps the last whole turns
  (`nativeReview.v1Handoff`, `v1CarryTurnsPercent`).** Both opt-in, each on
  its own, with `v1AutoStart`. Without the options nothing changes.

  `v1Handoff: true`: the Review instruction asks the final decision
  (`no_change` or `plan`) for an optional `handoff`, a short text of at most
  2400 characters: what was done and is not to be repeated, what is open,
  where the conversation stopped. A credited whole-window pass saves it in
  the same state write as its credit and owed move. The select that moves the
  window makes it that window's handoff (`v1Handoff` in the stored state,
  bound to the window's start), and every request of that window begins with
  it, as one note after the memory pack and before the window's rows, marked
  as a record and not an instruction. It is the same text for the whole
  window and after a restart, is dropped when the window moves again, and is
  never written to the bundle or stored as a row. The field never refuses a
  reply: a missing one, or one that is not text, leaves the pass credited
  and the window without a note; one over the limit is cut at a line end. A
  pass that is not credited (a withdrawal, a write with an unknown result)
  saves no handoff.

  A handoff never takes the room of new input and never holds a turn. It
  opens only the window that follows the credited stretch directly (not one
  that starts further on, past skipped input), not while a write awaits
  reconciliation, and only when the window's rows are still admitted with
  the note beside them; otherwise it is dropped. And when a window that
  shows a handoff holds nothing to review or move past and its request is
  refused by the admission, the handoff is given up and the turn is
  assembled once more without it.

  `v1CarryTurnsPercent` (an integer from 1 to 25, a percent of the context
  limit): when a pressure episode's
  Review failed and the stretch through B is moved past as a gap, the next
  window starts at the oldest of the last one to five whole turns before the
  held input, and the gap ends before them. The move boundary is chosen
  before the gap is recorded, so the gap covers only rows the window moves
  past; the kept turns stay unreviewed rows, and the next Review reads them.
  A turn is every row from the first incoming message after a final reply
  through the resident's next final reply (a row of its own without a tool
  call), with its tool calls and results; it is kept whole or not at all. A
  stored context injection starts no turn and ends none. The
  newest turn is kept even over the soft target (the fraction of the
  configured limit) when the ordinary admission still takes it with the held
  input and the note that opens the moved window; older turns only within
  the target. Nothing is kept, and the window starts right after B as before,
  when the row that ends at B is not a final reply (no reply, or one followed
  by the resident's own tool call or by injections alone), when a unit of the
  newest turn is incomplete or uncertain, when the newest turn does not fit,
  or when no ordinary request was measured in this process. With the option,
  a window that starts right after any
  recorded gap opens with the existing note that earlier messages were left
  out and not reviewed.

  Not changed: what Review reads, how it is credited and proven, the write
  rules, the ordinary admission and the pressure episode's attempts, the
  overflow rule for held input no window can carry.
