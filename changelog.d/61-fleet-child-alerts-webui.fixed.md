- The Web UI's alert strip shows the ops alerts of every fleet child, as the
  TUI does, each named `child/agent` (#61). It showed only the host's own, so
  a child that was down or held a quarantine went unseen there. An observer
  needs the `ops` scope to see them, as for the host's own live alerts. The
  page shows the alerts that come while it is open: one a child raised before
  shows when it is raised again. A row stays until the child clears its alert
  or it is dismissed, also when the child was restarted. The rows have no
  buttons: a child's credential actions are in the Health panel, with that
  child selected.
