- **Host operators:** use plain directories for `sessions/` and the selected
  store, not symlinks. Provision `DATA_DIR` before an installed or supervised
  start. Standalone runs can create a private tree under their working
  directory; elsewhere provision the parent first. Check mounts before
  starting. An absent selected store (even one an older Host may never have
  opened), conflicting session data or an index key that disagrees with its
  entry's id now stops startup and audit. Restore lost stores; don't remove
  the index to start over.
- The Host installs a closed Chronicle before running its first session.
  Restart the **same bundle** to finish an interrupted first selection before
  auditing, importing or updating. Bundle-memory preflight can run before
  that restart: it verifies the pending selection without installing it.
  A provisioned data directory needs only traversal of its parent. Settings
  and an unusable readline log alone don't prevent first start. Ordinary
  `/session new` installs the closed store before listing it; the switch
  still selects it. Session commands and shared reminders are unchanged.
