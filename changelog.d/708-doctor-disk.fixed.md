- `scripts/connectome-doctor` measures the disk that holds the data directory
  (`--data-dir`, or `INSTALL_DIR/data`) and names its mount point, an estimate
  that can miss a bind mount. It always measured `/`, so a full data volume read
  as fine (#708). An install directory on another device gets a line of its own;
  `/` is no longer measured when it holds neither. A disk whose usage can't be
  told is now a finding.
