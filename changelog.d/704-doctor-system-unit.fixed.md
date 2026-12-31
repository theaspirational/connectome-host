- `scripts/connectome-doctor` finds a host that runs as a system unit. It asked
  only the user's systemd manager, so it called such a host `inactive/dead` and
  advised starting a user unit (#704). Where the user's manager doesn't run the
  unit in `INSTALL_DIR`, it now asks the system's too, and uses a system unit
  whose working directory is `INSTALL_DIR`. It names one that runs elsewhere, or
  where either directory can't be resolved, and leaves its journal and its host
  alone. The `service` line says whose unit it is. A unit that neither manager
  has is said to be missing.
- `scripts/connectome-doctor` gives a start command only for a loaded user unit
  that is inactive or failed; permission and startability aren't checked. For a
  selected system unit that is stopped, it says what to check first. A missing
  recorded data directory replaces start advice.
- `scripts/connectome-doctor` without `INSTALL_DIR`, where there's no
  `~/mythos-cm`, checks the install or checkout in the current directory, and
  otherwise prints its usage and exits 2. It reported on the missing directory
  (#704). If you passed only `--data-dir DIR` from elsewhere, pass
  `INSTALL_DIR` too.
