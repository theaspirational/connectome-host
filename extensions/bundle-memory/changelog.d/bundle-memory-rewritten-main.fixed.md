- **bundle-memory:** A `main` rewritten below the last publication (an amend, a reset, a rebase) stops Review writes only
  until the Host's next look: it tells OKFy so (`okfy_publication_rebase`) and goes on from `main` as it is. Before, writes
  stayed stopped until somebody brought the old commit back. An OKFy without that call works as before.
