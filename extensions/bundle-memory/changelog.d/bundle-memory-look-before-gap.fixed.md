- **bundle-memory:** Under `gitPublication`, a turn that waits for a Pressure Review whose write was interrupted (the Host killed,
  OKFy ended) waits for the look that says what was published, before the window moves on. A published Review is credited and the
  window opens with its record; before, the stretch was first recorded as a gap, the window opened without the record, and a
  failure was reported. A Review that published nothing is a failed attempt, and the next one may run. Where OKFy does not answer,
  the turn goes on past a gap as before.
