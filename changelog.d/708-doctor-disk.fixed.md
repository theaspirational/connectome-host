- `scripts/connectome-doctor` measures the disk that holds the data directory,
  `--data-dir`'s included, and names the directory and its mount point. It
  measured `/`, so a full data volume read as fine (#708). An install directory
  on another device gets a line of its own. Where the data directory isn't
  there, its nearest existing parent is measured, and the line says so. A disk
  that can't be measured is now a finding.
