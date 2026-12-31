- The TUI and the readline console (`--no-tui` in a terminal) follow a session
  switch made from the Web UI (part of #483). They kept listening to the
  framework the switch had stopped, so the TUI stayed on `thinking` under the
  old session's name, and neither showed the new session's answers. The TUI now
  draws the new session, and the readline console prints
  `Session switched (by another client): <name>`. During a Web UI switch, the
  TUI leaves a submitted message in the input, unsent, and the readline console
  sends one to the new session once a successful switch has finished. Batch
  mode still doesn't follow such a switch.
- A message typed in the readline console during its own `/session` switch
  waits for the new session too. It ended the host with `Queue is closed`.
- A session switch typed in the TUI no longer undoes an edit made on disk to
  the session's gate files (`workspace.configMount`) while it was closed.
- The TUI shows the agent's answers and history when the recipe gives no agent
  name and the session was imported under another name than `agent`.
