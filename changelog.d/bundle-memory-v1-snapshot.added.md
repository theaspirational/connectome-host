bundle-memory: `nativeReview.v1Snapshot`, an early Memory Review that goes on beside ordinary turns.

- With the option (it needs the early start), an early pass is no longer ended by an ordinary turn that
  runs beside it. The pass reviews the window as it was when it opened: every round is that same request
  plus the pass's private tail, and its credit goes through the last row of that request only. Rows stored
  later are neither sent nor credited and open the next window.
- An ordinary turn starts at once, on the unchanged window. A round of the pass is never sent beside a turn
  alive: the pass waits for the turn's end. This is not two model requests of one agent at once by design;
  the framework's provider admission is unchanged.
- A credit that lands while a turn is alive moves the window only after that turn has ended; a stream
  restart of the same turn keeps its window. A note that moved after the pass read it is not overwritten,
  and a write whose result is unknown is never sent again. A pressure episode ends the pass as before.
- Off unless set. Without the option nothing changes.
