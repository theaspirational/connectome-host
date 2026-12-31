- SIGTERM, SIGINT and SIGHUP now stop a readline or batch host cleanly, and
  SIGHUP a headless one: the framework stops, and the fleet children with it,
  before the host exits. Before, the signal ended the process at once and fleet
  children were left running. A further signal joins the stop. A readline or
  batch host also stops cleanly when its terminal goes away. Readline and
  headless hosts exit 0, or 1 if the stop failed. A batch still ends by the
  signal, once it has stopped, and one signalled during its last stop doesn't
  stay up for the Web UI. A signal the host was started with ignored, as
  `nohup` does with SIGHUP, stays ignored. A batch or headless host can't tell
  that outside Linux, so there SIGHUP does what it did before (#393).
- `/quit`, Ctrl+C or the end of input in a readline host now ends the process
  where the Web UI is loaded or a turn is running. Before, the web server kept
  it running, or the turn's two-minute limit held it up (#393).
- A batch whose input ends during a session switch no longer leaves a store
  directory that the next start refuses (#393).
