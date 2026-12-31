- `--audit-stores`, and the audit before an update's commit, now count only the
  stores that a start opens: the active session's and each fleet child's active
  one. Before, an old session whose store this release refuses or can't audit,
  as for crossed summaries, made `--audit-stores` exit 1 and made an update go
  back, though no start opens that store (#703). Such a store still gets its
  line, and one more line says how many there are and what a later `/session
  switch` to one would meet. Where `sessions.json` names no active session that
  it lists, `--audit-stores` still counts every store.
