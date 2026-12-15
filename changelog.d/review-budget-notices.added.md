- `modules.notices.home`: a fixed Zulip service home for host notices (the
  Pilot Service Home notice delivery, without operator
  commands; `controlTopic`/`control` are refused as unknown fields). A
  Native Memory Review round or start over its budget ceiling
  (`bundle-native-review-budget` with code `start-exceeds-ceiling` or
  `round-exceeds-ceiling`) is posted as an error to the incidents topic and
  closed by the kind's clear. Its text tells a blocked start (no Review
  round was sent) from a blocked later round (that round was not sent;
  earlier rounds of the pass may have been); neither writes nor credits.
  The blocked error has its own identity, apart from every raw alert kind:
  an ordinary alert or clear of any kind, even one named like it, neither
  coalesces with it nor closes it. Nothing is migrated: a restart archives
  the earlier journal with its outcomes unchanged and not replayed, so a
  fresh observation may post as new and a later clear closes no incident
  from before the restart. A pass crossing the
  configured limit under a Review-only ceiling
  (`bundle-native-review-over-configured-limit`) is posted as a warning
  once per pass, best effort and asynchronously, without holding the round
  for the Zulip receipt; the post's timestamp is its delivery, which may
  follow the round's send or the pass's end. Both carry fixed text and whole-number
  figures only. The Web UI ops strip shows the blocked decision as an error
  row in that fixed text and shows no row for the crossing; other budget
  codes and alert kinds keep their usual handling.
