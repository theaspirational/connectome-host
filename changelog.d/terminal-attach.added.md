- A terminal TUI can attach to a running headless host: `bun src/attach.ts <pid>`
  with `DATA_DIR` set, as the host's user. It checks that the data directory
  is private and that the socket answers for that host process, then shows the
  agent's recent visible lines and follows its turns; typed text reaches the
  agent as the TUI's, slash commands run in the host, Escape interrupts the
  turn, and `/detach`, `/quit` or Ctrl+C leaves the host running
  (`tui-attach`, `tui-interrupt` in docs/fleet-protocol.md).
