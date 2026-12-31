- In readline mode (`--no-tui` at a terminal), `/quit`, Ctrl+D or Ctrl+C at the
  prompt now ends the process also with the Web UI loaded, whose server used to
  keep it running, and during a turn, whose two-minute limit used to hold it
  up. A stop that hangs is cut off after 30 s, with exit code 1, or later where
  the recipe gives its fleet's children longer than 15 s to stop. A line pasted
  after `/quit` is no longer run (#393).
