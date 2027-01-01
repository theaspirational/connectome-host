- Web UI: the file viewer shows a long file in parts. It showed the first
  5,000 lines, or 256 KB of one of the host's own files, and nothing after
  them; a "next part" button now reads on from the last line shown, for the
  host's own files and a fleet child's. In the host's own files a single line
  over 256 KB is still cut, and the viewer says which. A child of
  an older release can only send a file's first part, and the viewer says so
  until the child is restarted on this release (#321).
- **Fleet protocol:** `request-workspace-file` takes an optional `offset`, the
  line to start from (docs/fleet-protocol.md §2.1).
