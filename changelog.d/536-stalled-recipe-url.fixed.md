- **WebUI:** a fleet child whose recipe URL doesn't answer no longer holds
  up every page's first data (the welcome). The children's recipes load side
  by side, in loads that all pages share, and a welcome waits for each at
  most 2 seconds from its start, then goes out without the missing ones. A
  load can go on for up to 30 seconds; once it is done, the recipe is in
  every later welcome, for example after a reload. After a failure or the 30
  seconds, the next welcome asks the URL again.
