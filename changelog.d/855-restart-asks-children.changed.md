- **Operators and recipe authors:** a restart that a fleet parent's agent armed (`lifecycle--restart`) now asks the
  running children first, and waits while one says that it is busy: a turn, a background script, a subagent run, an
  operator's work or work that an extension reports (#855). Before, it stopped them in the middle of it. Asking holds
  nothing on the child, but as an update's try does, it closes the connection of another client that took the child's
  socket. There is no time limit, so a child that is always busy, such as one with a script left running, holds the
  restart until the agent cancels it (`cancel: true`) or the host is stopped the ordinary way. `headless.log` and the
  agent's `lifecycle--restart` and `lifecycle--update check` name the child and what is going there. A child that
  doesn't answer is waited for up to 10 s, and after that for at most 250 ms at a look, until it is silent that long
  too. It is still asked then, and holds the restart only if it answers in time that it is busy. A child on a release
  before this one can't read the request, and doesn't hold it: restart such a child on this release first. A child
  that is still starting can be stopped without being asked. Work that a child starts after the last check can still
  be cut off. An extension's own copy of `FleetModule` needs this release too, or the answers fill what `fleet--peek`
  shows. Unchanged: `--exit-when-idle`, SIGTERM and `/quit` don't ask the children.
