bundle-memory: `nativeReview.v1HandoffWake` (with `v1Handoff`), one wake by the Host after a handoff.

- A window is opened by the first ordinary turn after a credited Review. When that Review left a handoff
  and the resident is idle, the window, and whatever step the handoff says is unfinished, waited for
  somebody else's message. With the option the Host stores one fixed message of its own
  (`metadata.kind: bundle-memory-handoff-wake`, a `system` marker, not a user's message) and asks for one
  turn. That turn opens the window: the resident reads the handoff, then the message, which says to
  continue only a step a user already asked for and to end the turn silently otherwise.
- One wake for one window move. The wake is owed in the same state write as the move, its count is saved
  before each ask, and the record ends in the state write that moves the window. A Review without credit
  or without a handoff, a late Review of a gap and a restart ask for none.
- A message that came first is the wake: with any row stored after the credit, a turn alive, a wake
  parked or a request waiting, the Host adds nothing.
- After a restart between the saved count and the ask, the Host asks once more (at most two asks for one
  move). When the wake's row is stored, it is never asked again, whether or not its turn ran.
- The state is checked again when the wake's event is handled: a Host quiesced meanwhile, a turn alive, a
  request waiting, a Review in flight or a pressure episode store nothing. The ask stays counted and one
  more may follow after the pause.
- Two values. `v1HandoffWake: "always"`: every credited handoff at a quiet moment is followed by the wake.
  `v1HandoffWake: "hint"`: the Review is also asked for `"need_wake": true` in its final decision, to be
  set only when a step a person already asked for is unfinished and can go on without a new decision from
  anyone; the Host wakes only on that explicit `true`. A missing field or any other value means no wake
  and is never a reason to refuse the reply. The field is an assessment, not a permission.
- Off unless set. Without it nothing changes, and a Host without the option ignores a stored record.
