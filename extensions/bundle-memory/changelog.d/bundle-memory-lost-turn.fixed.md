- **bundle-memory:** A message that waited for its Memory Review when the Host ended is answered after the restart, in its own
  channel. Before, it was answered only when the next message came. Needs an Agent Framework with `wakeForStoredMessage`.
