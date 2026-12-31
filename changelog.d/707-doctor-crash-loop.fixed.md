- `connectome doctor` and `scripts/connectome-doctor` distinguish a pending
  systemd restart from a normal start, and explain a failed service when systemd
  has the details (#707). The script adds a journal excerpt of the run that
  ended, and `connectome doctor` gives a journal command. While the shell daemon
  is failed or waits for a restart, `connectome doctor` says to put that right
  before it gives a start command for the host.
