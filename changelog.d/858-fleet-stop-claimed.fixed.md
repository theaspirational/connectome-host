- **Extension authors:** in a fleet child, `api.stopClaimed` now turns true when the parent stops for a restart or an
  update that an agent armed, or for `--exit-when-idle` (#858). Before, it stayed false there, so an extension that
  checks it could still start work that the stop then cut off. The parent says so in the `shutdown` it sends
  (`stopClaimed: true`), whether its recipe or an extension made the fleet; both hosts need this release, since an
  older one ignores or omits it. Unchanged: only an armed update first checks the child's work; `fleet--kill`,
  `fleet--restart` and a parent's ordinary stop leave `api.stopClaimed` false.
