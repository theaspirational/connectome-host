- The Web UI header no longer shows "0 in 0 out" to an observer whose grant
  leaves out `health`, as if the session had used nothing: it leaves the
  counts out, for everyone also until the host's first welcome, and a usage
  panel open when a grant loses `health` is hidden (#372). The welcome says so
  with a new `usageWithheld`, and still carries the zeros for a page loaded
  before the update; the protocol version stays 4.
