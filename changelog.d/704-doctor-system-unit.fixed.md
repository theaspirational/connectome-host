- `scripts/connectome-doctor` finds a host that runs as a system unit. It asked
  only the user's systemd manager, so it called such a host `inactive/dead` and
  advised starting a user unit (#704). Where the user's manager doesn't run the
  unit in `INSTALL_DIR`, it now asks the system's too, and uses a system unit
  whose working directory is `INSTALL_DIR`. It names one that runs elsewhere,
  and leaves its journal and its host alone. The `service` line says whose unit
  it is. A unit that neither manager has is said to be missing.
- `scripts/connectome-doctor` gives a start command only for a stopped user unit
  that can be started. For a system unit it says what to check first. While the
  data directory that setup recorded is missing, it says that instead.
- `scripts/connectome-doctor` without `INSTALL_DIR`, where there's no
  `~/mythos-cm`, checks the install or checkout in the current directory, and
  otherwise prints its usage and exits 2. It reported on the missing directory
  (#704). If you passed only `--data-dir DIR` from elsewhere, pass
  `INSTALL_DIR` too.
