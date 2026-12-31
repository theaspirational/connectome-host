- **Operators and recipe authors:** a restart that a fleet parent's agent armed (`lifecycle--restart`) now asks the
  running children first, and waits while one says that it is busy: a turn, a background script, a subagent run, an
  operator's work or work that an extension reports (#855). Before, it stopped them in the middle of it. Asking holds
  nothing on the child, but it goes on about once a second from when the restart is armed (every 5 s for a busy child),
  and as an update's try does, it closes the connection of another client that took the child's socket. There is no time limit, so a child that is always busy, such as one with a script left running, holds the
  restart until the agent cancels it (`cancel: true`) or the host is stopped the ordinary way. `headless.log` and the
  agent's `lifecycle--restart` and `lifecycle--update check` name the child and what is going there. A child that
  doesn't answer holds the restart for 10 s, unless its latest answer was that it is busy: that holds it until the
  child answers that it is idle, is connected to again or ends. A child on a release before this one can't read the request, so its
  work is still cut off after those 10 s: restart such a child on this release first. So can the work of a child that
  is still starting then, and work that a child starts after its latest answer. An extension's older
  `FleetModule` can send looks, but without a connection count it can carry an answer or silence across reconnects and
  stop busy work, and an adopted child that exited while busy can hold the restart. Use this release of the module for a
  fresh wait per connection, stop claims, reconnect log suppression and keeping replies out of peek. Unchanged: `--exit-when-idle`, SIGTERM and `/quit` don't ask the children.
