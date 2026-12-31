- `connectome quarantine inspect <agent>` also lists the merges of summaries that
  the agent's strategy gave up on (context-manager's merge quarantine), under
  `mergeQuarantine`, without any summary's text. `connectome quarantine
  clear-merges <agent> <merge-key> --confirm "clear merge <merge-key>"` clears
  one of those records, and `clear-merges <agent> all --confirm "clear all
  merges"` clears all of them, so that the strategy can try those merges again.
  What `inspect` printed before is unchanged beside the new field (#857).
