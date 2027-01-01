- `mcpl-admin--mcpl_list` shows `policy=n/a (modern MCP)` for a modern MCP
  server, which has no MCPL policy. It showed `policy=not-established`, which
  reads as a fault and can prompt pointless restarts (#320).
