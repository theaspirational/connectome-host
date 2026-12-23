- A Host that starts with no `sessions.json` beside exactly one session store
  now selects that store again, if it is whole, stopped and shows no unfinished
  work. On a Host with MCPL servers, the last reply counts as finished once the
  store says that it reached its channel, had none to go to, or was only for
  the transcript (`proseRouting: "disabled"`), whether a channel or the console
  asked. A silent heartbeat's last words were never to be posted, and answer
  nobody, so the turn before them decides: input that was never answered, or a
  tool call that was cut off, still stops the selection. A reply that failed,
  wasn't confirmed, is held as a draft or has no such record doesn't count as
  finished, and is never sent again. With `proseRouting: "explicit"` the
  framework records no delivery, so after a reply such a resident needs its old
  `sessions.json` back. The Host
  lists the store under its own id, says on stderr, in an ops alert (which the
  TUI shows) and in `/session` that the index was missing, and doesn't claim that the
  session was the latest. Otherwise it still refuses to start, and now names
  what stops it. The check opens only a private copy, so `TMPDIR` needs room
  for the store. Stop everything else that uses the data directory first.
  The store audit still refuses a store with no index. An extension vouches for
  its own states with `registerStoreCheck`; any other extension's state still
  stops the selection.
