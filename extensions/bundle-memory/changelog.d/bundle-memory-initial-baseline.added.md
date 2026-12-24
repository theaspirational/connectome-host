- Bundle Memory: `acceptInitialBaseline` (`initial-baseline.ts`) checks that a
  bundle's checked-out branch, whatever its name (`main` below), is the
  confirmed prior its caller names, for a
  resident with a stored memory state or for a fresh one. It writes nothing.
  With `gitPublication` the Host calls it at a start ahead of the session's first
  publication and notes the accepted version once in the memory state
  (`confirmedMain`); until then no Review plan is sent, and what is refused
  stays stopped with `main-not-validated`. It requires `main` checked out at
  exactly the named commit and tree, the pinned DNA in the commit, on disk and
  in the state, `core/` on disk exactly as committed, a committed memory
  ledger, and every stored generation proven by `main`'s own history. The
  active and the pending generation are reported as stored; a pending one is
  not activated. A recorded write journal is refused, and older unconfirmed
  gaps are handed on as unconfirmed. `unavailable` (a read gave no answer) and
  `lost` (readable storage does not have the record) are separate results.
