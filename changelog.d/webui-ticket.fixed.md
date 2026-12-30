- **Web UI:** the page asks for a ticket before each connection (`/auth/ticket`, with the password that opened it), so it also
  connects in browsers that send no password with a WebSocket upgrade, such as Safari.
