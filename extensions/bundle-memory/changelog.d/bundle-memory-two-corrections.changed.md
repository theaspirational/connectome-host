- A native or late Memory Review pass may now correct two refused replies, each for another cause, inside the same
  `maxRounds` and read calls (before: one). The same cause a second time ends the pass, whatever field or index it
  names; a missing search counts as one cause for a plan and for a `no_change` with candidates. Newly corrected: a reply
  with no text (`reply-empty`), candidates with no search in an ordinary or idle pass, an ordinary plan that names
  candidates before any search, an update of a page not read (`plan-target-unread`) or cut short
  (`plan-target-truncated`). Unchanged: a write refusal is corrected only for the fixed OKFy codes, when nothing landed
  and nothing is unknown; it is now also never corrected once a Timeline page of the stretch stands from an earlier
  pass. `correction=` in the outcome line and the late status list both codes, comma-separated. Recipe texts that
  override `corrections.frame`, `corrections.late` or their siblings keep their own wording.
