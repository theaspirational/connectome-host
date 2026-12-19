- **Extension authors:** `api.registerRequestGuard(guard)` runs `guard` on each
  provider request the host's Membrane is about to send, with the formatted
  body and the normalized input; a guard that throws refuses the request
  before anything is sent. A host with a guard doesn't probe the account's
  thinking binding at start, and leaves such thinking out. Without a guard
  nothing changes.
