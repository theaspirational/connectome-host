- A channel told that the agent cannot respond is now sent its "can respond
  again" line even when a repeat of that notice failed during the outage, as
  while the chat server is down. The failure used to make the host forget the
  first notice, and the warning stood (#405).
- A channel the host may not post its "cannot respond" notice in is tried
  again in the same outage only once `renotifyMs` (30 minutes by default) has
  passed, or a server has reconnected or a module been added, not at every
  message, so `[notices] post to … failed` no longer fills the log (#405).
