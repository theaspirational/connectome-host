- **bundle-memory:** A stored memory state with a fault in a side field (a gap row, a Timeline record, a retry account, the owed
  window move, the pressure episode, the timeline's count, the first confirmed version, with `gitPublication` the pending
  generation) no longer refuses the start. What of the field is of its form stays, the rest is left out and named in
  `bundle-state-rebuilt`. The active core, its generations and the window's start still have to be
  sound. A reviewed frontier that is no sequence of the store is taken from the last credit on record.
