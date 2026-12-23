- A Host that starts with no `sessions.json` beside exactly one session store
  now selects that store again, if it is whole, stopped and shows no unfinished
  work. It lists the store under its own id, says on stderr, in an ops alert
  and in `/session` that the index was missing, and doesn't claim that the
  session was the latest. Otherwise it still refuses to start, and now names
  what stops it. The check opens only a private copy, so `TMPDIR` needs room
  for the store. Stop everything else that uses the data directory first.
  The store audit and bundle preflight still refuse a store with no index.
