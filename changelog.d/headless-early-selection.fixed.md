- A headless host now exits with status 1 and cleans up its sockets and PID file
  if a session switch fails to save the selection immediately after IPC becomes ready.
