- **bundle-memory, v1 window: a timeline of credited stretches and gaps
  (`nativeReview.v1Timeline`).** Opt-in, with `v1AutoStart`. Every stretch
  of the stored history that a Review credits gets one entry in an
  append-only state in the agent's own store: the first and last stored
  row and their times, the row count, the final decision's summary, its
  handoff (null when it carried none) and the bundle writes that Review
  confirmed, each with its own commit. Every recorded gap gets one entry
  with its stretch and reason. The entry is made in the same state write
  as the credit or the gap and appended once, at its own number only: a
  restart between the two neither loses nor repeats it, and a pass that is
  not credited leaves none. An entry numbered below the timeline's length
  counts as recorded only when the item at that number is that entry; one
  numbered above the length is not appended. In both other cases the
  entry stays owed and the reason is kept as a fixed code. While the
  timeline cannot be written, at most 128 entries or 1 MiB of them wait in
  the state; further ones are counted in one marker (the first and last
  stretch left out and how many), which is written as an entry of kind
  `skipped` after the waiting ones. That is a hole in the timeline, not a
  Review gap: credit, handoff and window move are unchanged. Nothing reads the timeline yet: it is not searched and not shown
  to the resident or to Review. An entry is one more record in the store,
  as a state write is, so rows stored after it take later sequence
  numbers (the Review instruction names its span by them). With
  `v1Handoff`, the Review instruction asks for the handoff as the record
  of its stretch as well: this stretch only and in order, names instead
  of "this" and "that", the reason of a decision when the conversation
  states one, and a handoff also when nothing is left open (left out only
  for routine). A recipe can put its own guidance on what to note in
  place of that part with `nativeReview.v1TimelineHandoffInstructions`
  (used only with `v1Handoff` and `v1Timeline`; the field, the limit and
  the rules stay the Host's). Nothing else in any request changes, and no
  ordinary request changes at all. A store that refuses
  the state leaves the timeline off for that process; a failed append
  leaves the entry owed.
