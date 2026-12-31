- A fleet child whose data directory is deep enough to put its `ipc.sock` path
  past the system's limit for a socket path (108 bytes on Linux, 104 on macOS)
  can be started again after it crashed or was killed (#661). The check that
  the socket it left is a dead one runs in Node, which can't reliably connect to
  such a path, so the host could leave the file there and refuse every later
  launch and restart.
