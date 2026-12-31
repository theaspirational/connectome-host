- `--audit-stores`, and the audit before an update's commit, no longer fail
  because an inactive session's store is refused for crossed summaries (`store
  topology rejected`). A start opens only the active session's store, but such
  an old store made `--audit-stores` exit 1 and made an update go back (#703).
  The store still gets its line, and one more line names each such session and
  says what a later `/session switch` to it would meet. Every other failure
  still counts, in an inactive session too.
