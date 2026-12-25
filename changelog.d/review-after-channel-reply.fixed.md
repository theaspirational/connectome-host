- **Bundle Memory:** the automatic Memory Review now starts before the prompt
  cache expires, or once the window fills, after a reply that went to a
  channel such as Telegram. The framework's own `[delivered]` receipt after
  such a reply was taken for a message the agent hadn't read, so the Review
  waited and its time passed. A reply that failed, was held as a draft or is
  unconfirmed still waits for the turn that reads about it. When a due Review
  waits, the log says once which kind of row it waits for.
