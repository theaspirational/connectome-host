- **Recipe authors and operators whose prompts have an agent fork under a
  fixed name:** `subagent--fork` now refuses the name `spawn` and any name
  beginning with `spawn-`, and says to choose another (#472). Those names are
  kept for spawned subagents: `spawn("web")` and `fork("spawn-web")` were kept
  under one key, so the second hid the first while both ran. **Migration:**
  give such a fork another name. A failed or interrupted fork that already has
  one can't be resumed after the upgrade: resume it before, or fork it again
  under another name, which doesn't continue its context. **Unchanged:** other
  fork names, every spawn name, and the format of the saved state.
