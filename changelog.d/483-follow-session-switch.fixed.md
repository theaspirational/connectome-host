- The TUI and the readline console (`--no-tui` in a terminal) follow a session
  switch made from the Web UI. (Part of #483) They kept listening to the
  framework the switch had stopped, so the TUI stayed on `thinking` under the
  old session's name, and neither showed the new session's answers. The TUI now
  draws the new session, and the readline console prints
  `Session switched (by another client): <name>`. During a Web UI switch, the
  TUI leaves a submitted message in the input, unsent. Batch mode is unchanged.
- The readline console doesn't send or queue a message it reads during any
  session switch, its own `/session` included, and a line asks to type it again.
  During its own, such a message could end the host with `Queue is closed`.
- A session switch typed in the TUI no longer undoes an edit made on disk to
  the session's gate files (`workspace.configMount`) while it was closed.
- The TUI now follows the agent name resolved at startup, including one taken
  from an import when the recipe omits it.
