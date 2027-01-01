- **Fleet:** quitting with `d` (detach) no longer leaves the host's process up
  until a waiting `fleet--await` times out, 5 minutes by default: the wait ends
  at once. So does a launch that hasn't connected to its child yet, which then
  keeps no connection to it: one made after the detach used to hold the process
  for as long as the child kept it open. The child runs on. A launch that had
  connected but not heard `ready` can still hold the process until
  `readyTimeoutMs` runs out, 10 s by default (#396).
