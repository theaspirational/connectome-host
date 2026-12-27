- **bundle-memory:** A message that waited for its Memory Review when the Host ended is answered after the restart, in its own
  channel, also one that came while the agent wrote its last answer. Before, it was answered only when the next message came. A
  switch to a branch that was left in such a wait answers nothing by itself. Needs an Agent Framework with `wakeForStoredMessage`.
