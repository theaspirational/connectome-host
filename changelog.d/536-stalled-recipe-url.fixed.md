- **WebUI:** a fleet child whose recipe URL doesn't answer no longer holds
  up every page's first data (the welcome). The children's recipes load side
  by side, in loads that all pages share, and a welcome waits for each at
  most 2 seconds from its start, then goes out without the missing ones. A
  recipe that arrives later is in the next welcome, for example after a
  reload. The Web UI gives up on a recipe URL after 30 seconds and asks
  again for the next welcome.
