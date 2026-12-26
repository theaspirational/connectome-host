- **bundle-memory:** four places where a background Pressure Review, the turns
  the next window keeps and a held message cross. A window that a Review has
  credited, and that the next message will open anew, is not reviewed a second
  time when the turn beside the Review took it over the hold (the second Review held
  that message and replaced the first Timeline record). A message held beside a
  background Review waits at most `v1HoldTimeoutMs` for it, as it does for a
  Review that holds turns; its own Review then starts. On a channel, a message
  with no room beside the kept turns moves the window past all of them, the
  delivery receipt after the last reply too, so the window still opens with the
  Timeline record. After a restart in the moment between a held message's window
  opening and its admission, the window keeps that record.
