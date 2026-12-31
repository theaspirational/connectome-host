- The TUI and the piped modes (`--no-tui` and batch) follow a session switch
  made from the Web UI (#483). They kept listening to the framework the switch
  had stopped, so the TUI stayed on `thinking` under the old session's name,
  and batch mode printed no answers. The TUI now draws the new session, and
  piped modes print `Session switched (by another client): <name>`. A line
  piped mode takes while a switch is under way waits for the new session; it
  went to the stopped one and could end the run.
