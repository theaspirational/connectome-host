- The Web UI's alert strip shows the ops alerts of every fleet child, as the
  TUI does, each named `child/agent` (#61). It showed only the host's own, so
  a child that was down or held a quarantine went unseen there. An observer
  needs the `ops` scope to see them, as for the host's own live alerts. The
  page shows the alerts that come while it is open: one a child raised before
  shows when it is raised again. A row goes when the child clears its alert or
  leaves the fleet, when another session opens, or when it is dismissed. A
  restart of the child doesn't remove it, and an observer without the
  `messages` scope isn't told that a child left. The rows have no buttons: a
  child's credential actions are in the Health panel, with that child
  selected. A child named `local` can't be selected there, as the panels take
  that name for the host.
