- **bundle-memory, v1AutoStart: held input that no window can carry no
  longer holds the turn for good.** When the input stored after the last
  complete exchange was by itself over the ordinary room
  (`held-input-exceeds-room`), or no complete exchange preceded held input
  over the admission cap (`held-input-exceeds-cap`), the pressure episode
  stopped and the agent stayed silent until the input or the configuration
  changed.

  Now the next window starts at the longest suffix of whole units of that
  input that the ordinary admission takes (its 70% cap, with the system
  pack, the tools and the note counted), and the newest unit always. No
  other limit is applied. Where the Host has not assembled an ordinary
  request in this process yet, the first suffix can be too long: the
  admission refuses it, sending nothing, and the episode shortens it by
  that measure. The older held input is moved past as a recorded gap in `v1Gaps` (reason
  `review-not-started`, cause `held-input-skipped`). No Review reads it, no
  credit is given, and every row stays stored. The turn then runs at once.
  The Review of the window through the last complete exchange is unchanged:
  it runs first when that stretch is not credited yet, and it reads neither
  the skipped nor the newest input.

  The window that follows opens with one fixed note placed after the system
  pack and before its first row: earlier messages were left out, were not
  reviewed into memory and stay in the stored history. It names
  `history--search` only when the recipe enables the history module. The
  note is not stored, is the same on every request of that window (ordinary
  and Review), and ends with the window.

  The move is the settled move every pressure episode makes, with the same
  coherent-cut guard: a tool exchange is never split, and an incomplete or
  uncertain unit is never moved past. The rows of one stored body (its
  shards) are one unit too: kept whole or skipped whole.

  The window is never moved from under a turn that may already have acted:
  that turn would run in the moved window without its own rows (a tool call
  and its result) and could act twice. So the move is made for a waiting
  turn only on AF's positive record that it is an initial ordinary start
  refused at the admission (`getBudgetHoldWitness().initialAssembledWakeRows`
  is a list, there are no own rows, and the same hold still stands when the
  gap is written), or where no turn waits and this process parked none: a
  stopped episode restored after a restart. AF 0.34.0 keeps that record
  only for a start refused at the 70% admission. A start refused at its
  compile because the window's rows are over the room, a continuation, a
  retry and a re-hold carry none, and empty own rows are not taken as one.
  In that process such a turn stays held as before, and the skip is made
  after the next restart; the agent then answers with the next incoming
  message.

  The turn also stays held, with the same two reasons and with nothing
  recorded or moved, where nothing can be skipped: the newest unit does not
  pass the admission by itself, an unanswered tool call is followed by more
  input than the room, or a Review write awaits reconciliation. A row
  stored after such a stop (a short question after one input that was too
  large) makes the stopped episode look once more; the stop is announced
  once. No new field is stored.
