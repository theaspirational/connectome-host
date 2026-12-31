- **Extension authors:** in a fleet child, `api.stopClaimed` now turns true when the parent stops for a restart or an
  update that an agent armed, or for `--exit-when-idle` (#858). Before, it stayed false there, so an extension that
  checks it could still start work that the stop then cut off. The parent says so in the `shutdown` it sends
  (`stopClaimed: true`), whether its recipe or an extension made the fleet. Both hosts need this release, and so does
  the package copy an extension takes its `FleetModule` from: an older one ignores or omits it. Unchanged: a parent's
  armed restart and `--exit-when-idle` don't first ask for the child's work, and `fleet--kill`, `fleet--restart` and a
  parent's ordinary stop don't by themselves set `api.stopClaimed`.
