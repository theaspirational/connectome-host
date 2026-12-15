- **bundle-memory pilot:** a failed native Memory Review pass is now
  reported to operators without a debug switch: one
  `bundle-native-review-pass-failed` ops notice with only its fixed code and
  category (reply unusable, lookup failed, plan refused, write refused, state
  check refused, credit not saved, unclassified) and fixed text stating what
  is known (whether a memory write, note or core, was sent, nothing credited, frontier and raw
  history kept), that the backlog is only eligible for reassessment once
  newer history is reviewable and the other Review gates permit (or, when
  the reviewed position could not be saved, that the storage fault stops
  Review until a host restart), and where to look. Raised once per category and cleared by a
  later credited pass; withdrawals, budget blocks, unproven credit and
  uncertain writes keep their own handling. The WebUI ops strip receives the
  fixed text only; the service home posts it as a warning. The
  write stop (`bundle-review-write-uncertain`) is shown on the service home
  (as an error) and the WebUI ops strip as fixed text with no note or
  operation id on either (the producer message, with ids, still reaches the
  best-effort failures.log and any configured ops webhook). A native write
  plan's stop is typed: unknown outcome, a plan stopped at a write that did
  not land, a confirmed write that was not credited, or a plan open when an
  earlier process ended each get their own sentence, and a stop backed by a
  saved write journal says it is kept across a restart and cleared only by
  the authenticated reconciliation. An untyped stop keeps the text that
  covers every case and says it is in memory only. The stop's clear closes
  it on the service home and reaches the strip as fixed text (nothing
  repeated, nothing credited). The pass-failure notices themselves are in
  memory only.
