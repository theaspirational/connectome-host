- On Windows, the update files, the backup, an agent's own settings and the
  notices home no longer fail with `EPERM: operation not permitted, fsync`:
  Windows can't sync a directory, so there it is passed over, as
  agent-framework already does.
- On Windows, a fleet child no longer fails to launch with `EACCES: permission
  denied, lstat` on its `ipc.sock`.
