- **bundle-memory:** Idle Review reads a timeline record whole whatever its length, as far as the pass has room.
  A record over 32000 characters (`"for_notes"` is never cut) could not be folded, and each Idle Review was asked for it
  again. Where there is no room, the refusal says to leave the record out of `"folded"`; before, it asked for another read.
  New prompt key: `corrections.why.plan-fold-truncated`. A long `"for_notes"` no longer keeps the Host from leaving one
  bad page out of a plan.
