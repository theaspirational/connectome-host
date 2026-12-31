- `tui-error.log`, `readline-error.log` and a fleet child's `startup.log` no
  longer grow without bound (#690). Past 64 MiB each is moved to `<name>.1`,
  as `headless.log` is, replacing the one before, and the new file says so.
  The first two roll over at a start and while the host runs, and `/bug`
  reads the `.1` too after a rollover during the run. `startup.log` rolls
  over when the parent launches the child, not while the child runs.
  A new file keeps the old one's mode and group, and a log that is a link
  stays one: its target is what moves.
