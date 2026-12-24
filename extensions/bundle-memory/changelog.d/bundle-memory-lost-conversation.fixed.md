- **bundle-memory:** with `gitPublication`, a Host that has no session, or an empty Chronicle, no longer begins an empty
  conversation over a bundle that was already published to (`refs/okfy/epoch`). It refuses to start before it makes or
  stores anything, and says to check the mount or restore the resident's Chronicle. It never touches the epoch. A new
  install, whose bundle has none, starts as before.
- **bundle-memory:** an uncommitted `core/.DS_Store`, or another dot-named ordinary file there that is no Markdown and
  not Git's own, no longer keeps Review writes stopped (`main-not-validated`). It is named on stderr and left in place.
  Markdown, links and every file that the core reads are held to the commit as before.
