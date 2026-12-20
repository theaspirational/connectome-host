- `bun src/attach.ts <pid>` now waits up to 60 s for a Host that is still
  starting, instead of 10 s: while the Host process is alive, a missing
  `ipc.sock`, or one that refuses connections because the Host has not yet
  replaced a stale socket or started accepting, is retried. The wait ends at
  once if the process is gone or belongs to another user, or if the path is
  not a socket owned by this user. The existing checks still apply: a private
  data directory, and a handshake from that PID and data directory. Only
  connecting is retried. Once connected, attach sends nothing twice and never
  reconnects, whether the Host turns the terminal away or closes the
  connection later.
