- **bundle-memory, v1 window: an early Review start that does not hold the
  agent (`nativeReview.v1EarlyStartFraction`, `v1EarlyIdleMs`).** Opt-in, with
  `v1AutoStart` and the cache TTL estimate. Without the options nothing
  changes.

  The start: below the 70% context start, one whole-window pass begins once
  the measured ordinary request has reached the fraction of the configured
  limit and the last confirmed ordinary turn's answer ended at least
  `v1EarlyIdleMs` ago (the idle time counts from the end of the answer; the
  cache TTL still counts from the start of that turn's last request, which
  must be younger than `cacheTtlMs`). The rest is the cache TTL start's rule: the same
  confirmed turn, no start while the window holds a row that turn is not
  known to have read or written, one start per turn. The start notice
  carries the new reason `idle-window-fill`.

  No hold: with the options, every automatic whole-window pass outside a
  pressure episode (this start, the cache TTL start, a context-limit start
  found while idle) is opened without the hold on ordinary starts. A message
  that arrives while the pass runs is answered at once, on the unchanged
  window. The pass is withdrawn before its next round, read, write or credit:
  an ordinary turn alive, or anything stored since its request was assembled,
  ends it. A withdrawn pass credits nothing and moves no window. A write
  already dispatched keeps its receipt (credited for the span it reviewed) or
  its recorded uncertainty, and is never sent again. The next pass may begin
  after the next confirmed turn.

  Not changed: the ordinary admission at floor(70%) and its pressure episode,
  whose pass keeps the hold; a manual pass; what a credited pass covers; how
  the window moves. A pressure episode that begins beside a yielding pass
  waits for that pass to settle (its round in flight is not cancelled) and
  then recovers at once: the withdrawal leaves no reassessment delay.
