- A spawned subagent and a fork no longer share an entry in the fleet view,
  the fleet status and the saved state (#472). `spawn("web")` and
  `fork("spawn-web")` were both accepted and kept under one key, so the second
  hid the first while both ran. `subagent--fork` now refuses a name beginning
  with `spawn-` and says to choose another. `subagent--resume` refuses a fork
  that an earlier release launched under such a name, and says to fork it
  again. A resumed spawn keeps its spawn's key.
- In the TUI, a finished spawn and a later fork of the same name each have
  their own fleet row, parent, phase, context figure and peek log. They shared
  one, so the finished run's row disappeared and the live one was drawn twice
  (#472).
