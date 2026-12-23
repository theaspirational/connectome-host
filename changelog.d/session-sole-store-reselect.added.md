- A Host that starts with no `sessions.json` beside exactly one session store
  now selects that store again, if it is whole, stopped and shows no unfinished
  work. A reply sent to a channel counts as finished once its receipt confirms
  it; one that failed, wasn't confirmed or is held as a draft doesn't. The Host
  lists the store under its own id, says on stderr, in an ops alert (which the
  TUI shows) and in `/session` that the index was missing, and doesn't claim that the
  session was the latest. Otherwise it still refuses to start, and now names
  what stops it. The check opens only a private copy, so `TMPDIR` needs room
  for the store. Stop everything else that uses the data directory first.
  The store audit still refuses a store with no index. An extension vouches for
  its own states with `registerStoreCheck`; any other extension's state still
  stops the selection.
