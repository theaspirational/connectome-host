- When the readline console (`--no-tui` at a terminal) closes, as on `/quit`,
  Ctrl+C or Ctrl+D, the host now closes the Web UI's server after the framework
  has stopped, so that server no longer keeps the process running. Nor does
  quitting wait out a turn's two-minute limit any more, as it did when a message
  had just been sent or a second one was waiting. Lines pasted after an accepted
  `/quit` are no longer run (#393).
- A readline host's stop now has a time limit of 30 s, longer by as much as the
  recipe's `gracefulShutdownMs` plus `sigtermEscalationMs` for its fleet exceed
  15 s, up to 2,147,483,647 ms in all. When that timer fires, the host says so
  and exits with code 1, even if cleanup hasn't finished. Output that blocks,
  such as to a full pipe, can delay the timer (#393).
