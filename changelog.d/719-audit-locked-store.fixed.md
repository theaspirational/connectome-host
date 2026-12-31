- `--audit-stores`, and the audit before an update's commit, no longer report a
  store that another process holds open, such as a running host's, as `refused`,
  the word for a store that this release can't open. The line now starts
  `Couldn't audit`, and says to stop that process and audit again. The exit
  status is still 1.
