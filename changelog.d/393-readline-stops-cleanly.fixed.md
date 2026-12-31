- In readline mode (`--no-tui` at a terminal), `/quit`, Ctrl+C or the end of
  input now ends the process also with the Web UI loaded, whose server used to
  keep it running, and during a turn, whose two-minute limit used to hold it
  up. A line pasted after `/quit` is no longer run (#393).
- On Linux, SIGTERM, SIGINT, SIGHUP or a closed terminal now stops a readline
  host cleanly: the framework stops, and its fleet children with it, within
  30 s unless the terminal has stopped reading, and then the host ends by the
  signal. Before, it ended at once and left
  fleet children running. A further signal joins the stop. An ignored SIGHUP,
  as under `nohup`, stays ignored (#393).
