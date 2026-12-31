- **Extension authors:** in a fleet child, `api.stopClaimed` now turns true when the parent stops for a restart or an
  update that an agent armed, or for `--exit-when-idle` (#858). Before, it stayed false there, so an extension that
  checks it could still start work that the stop then cut off. The parent says so in the `shutdown` it sends
  (`stopClaimed: true`), so both hosts need this release; an older one ignores or omits it. Unchanged: the parent
  doesn't wait for work that is under way in a child as it stops it, beyond `gracefulShutdownMs` and
  `sigtermEscalationMs`, and `fleet--kill`, `fleet--restart` and a parent's ordinary stop leave `api.stopClaimed` false.
