- A channel told that the agent cannot respond is now sent its "can respond
  again" line even when a repeat of that notice failed during the outage, as
  while the chat server is down. The failure used to make the host forget the
  first notice, and the warning stood (#405).
- Where the host itself refuses to send its "cannot respond" notice, as when a
  server's grant lacks `channels.publish`, it is tried again in the same outage
  only once `renotifyMs` (30 minutes by default) has passed, or a server has
  reconnected, a module been added or the session switched, instead of failing
  and logging at every message. A post the chat server rejects is still tried
  at every message (#405).
