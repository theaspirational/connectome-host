- **Web UI:** the page opened with the password brings its session along as a cookie, so it also connects in browsers that send no
  password with a WebSocket upgrade, such as Safari, and connects again by itself after the host started anew. The cookie is named
  after the port, so two agents on one computer keep their sign-ins apart.
