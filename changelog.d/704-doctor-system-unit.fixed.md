- `scripts/connectome-doctor` finds a host that runs as a system unit. It asked
  only the user's systemd manager, so it called such a host `inactive/dead` and
  advised starting a user unit (#704). Where the user's manager doesn't run the
  unit in `INSTALL_DIR`, it now asks the system's too, and reads a unit that
  runs there. The `service` line says whose unit it is, and the script uses that
  manager's `systemctl` and `journalctl`. A unit that neither has is said to be
  missing. A masked unit, or one that is changing state, gets no advice to
  start it, and where the other manager has a unit of the name too, the advice
  says to check that first.
- `scripts/connectome-doctor` without `INSTALL_DIR`, where there's no
  `~/mythos-cm`, checks the install or checkout in the current directory, and
  otherwise prints its usage and exits 2. It reported on the missing directory
  (#704).
