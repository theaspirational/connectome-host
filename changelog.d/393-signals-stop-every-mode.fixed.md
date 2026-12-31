- SIGTERM, SIGINT and SIGHUP now stop a readline or batch host cleanly, and
  SIGHUP a headless one, as they do a TUI host: the framework stops, and the
  fleet children with it, before the host exits. Before, the signal ended the
  process at once and fleet children were left running. A further signal joins
  the stop. A readline host also stops cleanly when its terminal goes away.
  Readline and headless hosts exit 0. A batch still ends by the signal, once it
  has stopped, and one signalled during its last stop doesn't stay up for the
  Web UI. On Linux, a host started with `nohup` goes on ignoring SIGHUP. On
  macOS the host can't tell, so SIGHUP now stops a batch or headless host
  there even under `nohup`: run one that should outlive its terminal under
  launchd (#393).
- `/quit`, Ctrl+C or the end of input in a readline host with the Web UI loaded
  now ends the process. Before, the web server kept it running (#393).
