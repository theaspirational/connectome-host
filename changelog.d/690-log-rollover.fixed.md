- `tui-error.log`, `readline-error.log` and a fleet child's `startup.log` no
  longer grow without bound (#690). Past 64 MiB a log's lines are moved to
  `<name>.1`, replacing the one before, and the log says so. It stays the same
  file, with its owner, permissions and links; the `.1` is readable by the
  host's user alone. The first two roll over at a start and while the host
  runs, and `/bug` reads the `.1` too after a rollover during the run.
  `startup.log` rolls over when the parent launches the child, not while the
  child runs.
