- A resumed spawn keeps its spawn's entry in the fleet view, the fleet status
  and the saved state (#472). It was kept under its bare name, where a fork of
  that name replaced it. Entries saved that way move to the spawn's key when
  they're restored, and the newest run's stays. If a fork from an earlier
  release holds that key, both entries stay where they were, so a new fork can
  still replace the spawn's.
- In the TUI's fleet view, a finished spawn and a later fork of the same name
  each have their own row, parent, phase, context figure and peek log. They
  shared one, so the finished run's row disappeared and the live one was drawn
  twice (#472). The Web UI's tree and the trees of fleet children still show
  one row for both.
- In the TUI's fleet view, a subagent no longer disappears when it launches one
  under its own launcher's name, and a subagent stopped while it waited for a
  slot no longer writes to the peek log of an earlier run of its name.
