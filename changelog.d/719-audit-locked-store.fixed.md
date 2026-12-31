- `--audit-stores`, and the audit before an update's commit, no longer report a
  store that another process holds open, such as a running host's, as `refused`,
  the word for a store that this release can't open. The line is now
  `Couldn't audit <store>: another process holds it open. Stop a running host
  cleanly or let the other job finish, then retry the audit.` The exit status
  is still 1.
