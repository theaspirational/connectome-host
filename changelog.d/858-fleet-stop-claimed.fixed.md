- **Extension authors:** in a child of the recipe's fleet (`modules.fleet`), `api.stopClaimed` now turns true when the
  parent stops for a restart or an update that an agent armed, or for `--exit-when-idle` (#858). Before, it stayed false
  there, so an extension that checks it could still start work that the stop then cut off. The parent says so in the
  `shutdown` it sends (`stopClaimed: true`), so both hosts need this release; an older one ignores or omits it.
  Unchanged: as it stops a child, the parent waits for work under way there no longer than `gracefulShutdownMs` and
  then `sigtermEscalationMs`; `fleet--kill`, `fleet--restart` and a parent's ordinary stop leave `api.stopClaimed`
  false, and so does the stop of a fleet that an extension makes itself.
