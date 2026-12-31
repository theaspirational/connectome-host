- The TUI and the piped modes (`--no-tui` and batch) follow a session switch
  made from the Web UI (#483). They kept listening to the framework the switch
  had stopped, so the TUI stayed on `thinking` under the old session's name,
  and batch mode printed no answers. The TUI now draws the new session, and
  piped modes print `Session switched (by another client): <name>`. In batch
  and readline modes, a non-command message processed during a successful
  switch waits for the new session. Previously it could reach a closed queue
  and end the run. The TUI keeps such a message in its input, unsent.
- A batch run holds its next line, a command too, until a session switch under
  way has ended, and a message until a turn that is already running has ended,
  for up to 120 s. It took that turn's end for its own line's, and could stop
  before the line was answered.
- A session switch typed in the TUI no longer undoes an edit made on disk to
  the session's gate files (`workspace.configMount`) while it was closed.
- The TUI shows the agent's answers and history when the recipe gives no agent
  name and the session was imported under another name than `agent`.
