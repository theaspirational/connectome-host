- **Operators:** a host whose data directory is on a filesystem that refuses
  `chmod` on a socket, as virtiofs is reported to, no longer gives up
  `quarantine.sock` and `idle-stop.sock` for it. It logged `EINVAL` at every
  start, and `connectome quarantine` and `connectome stop-if-idle` couldn't
  reach it. The socket now keeps the mode it was made with if only its owner can
  connect, as with umask 022 or stricter, and a line in `headless.log` says so.
  Otherwise the host still runs without the socket, and the line says which
  umask it needs (docs/fleet-protocol.md §1) (#834).
