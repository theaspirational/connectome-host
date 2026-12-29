- A host whose Web UI can't listen (its port is taken, the computer has no such address now, the name leads nowhere, or the
  account may not use the port) runs without its Web UI, logs why and tries again every 15 seconds. Before, it did not start.
- `modules.webui.host` with a port, a scheme or a space in it is refused when the host starts.
