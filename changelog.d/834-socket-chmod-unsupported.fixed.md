- **Operators:** a headless host no longer gives up `quarantine.sock` and
  `idle-stop.sock` because its data directory's filesystem doesn't support
  `chmod` on a socket, as virtiofs is reported not to. It logged `EINVAL` at
  every start and ran without them. A socket now keeps the mode it was made
  with if that lets only the host's user connect, as it normally does under
  umask 022, and a line in `headless.log` says so. Otherwise the host still
  runs without the socket, and the line says why (docs/fleet-protocol.md §1)
  (#834).
