- In readline mode (`--no-tui` at a terminal), `/quit`, Ctrl+C or Ctrl+D now
  ends the process also with the Web UI loaded, whose server used to keep it
  running. Nor does quitting wait out a turn's two-minute limit any more, as it
  did when a message had just been sent or a second one was waiting. A line
  pasted after `/quit` is no longer run (#393).
- A readline host's stop that takes longer than 30 s is now cut off, and the
  host exits with code 1. Where the recipe gives its fleet's children more than
  the default 15 s to stop, the limit is longer by as much (#393).
