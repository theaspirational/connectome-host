- **Recipe authors and operators whose prompts have an agent fork under a
  fixed name:** `subagent--fork` now refuses the name `spawn` and any name
  beginning with `spawn-`, and says to choose another (#472). Those names are
  kept for spawned subagents: `spawn("web")` and `fork("spawn-web")` were kept
  under one key, so the second hid the first while both ran. **Migration:**
  give such a fork another name. Before upgrading, let those that run finish,
  and resume any that failed: after it, one that failed or that the restart cut
  off can't be resumed, only forked again under another name, without its
  context. **Unchanged:** other fork names, every spawn name, and the format of
  the saved state.
