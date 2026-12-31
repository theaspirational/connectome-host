- `scripts/connectome-doctor` finds a host that runs as a system unit. It asked
  only the user's systemd manager, so it called such a host `inactive/dead` and
  advised starting a user unit (#704). It now looks in both managers, says on the
  `service` line which has the unit, and uses that one's `systemctl` and
  `journalctl` for all it reads and advises. If both have it, it reads the running
  one and mentions the other. A unit that neither has is said to be missing, and a
  system journal that the user may not read is said to be so.
- `scripts/connectome-doctor` without `INSTALL_DIR`, where there's no
  `~/mythos-cm`, checks the current directory if that holds an install or a
  checkout, and otherwise prints its usage and exits 2. It reported on the missing
  directory (#704).
