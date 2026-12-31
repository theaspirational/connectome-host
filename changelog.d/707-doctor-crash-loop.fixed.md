- `connectome doctor` and `scripts/connectome-doctor` tell a service that waits
  for systemd's own restart after its run ended, and one that failed, from one
  that is starting, stopping or stopped (#707). For both they give systemd's
  reason and its count of restarts. They no longer say only to look again in a
  minute for the first, and for the second they have the cause put right and
  `reset-failed` run before the start. `scripts/connectome-doctor` shows up to
  40 journal lines of the run that ended, and `connectome doctor` gives the
  command that shows its last 50. A service that is up or starting gets the
  count of restarts too.
