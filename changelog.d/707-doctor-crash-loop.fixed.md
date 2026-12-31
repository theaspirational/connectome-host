- `connectome doctor` and `scripts/connectome-doctor` tell a service that
  systemd keeps restarting, and one that failed, from one that is starting,
  stopping or stopped (#707). For a crash loop they give the count of restarts
  and how the last run ended, and no longer say only to look again in a minute.
  For a failed service they give the reason and have it put right before the
  start, with the `reset-failed` line where systemd's limit on starts may have
  been reached. `scripts/connectome-doctor` shows the last 40 lines of the log
  for both; `connectome doctor` gives the line that shows its last 50.
