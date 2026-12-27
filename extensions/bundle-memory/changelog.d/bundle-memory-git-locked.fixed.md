- **bundle-memory:** A lock file of Git's own in the memory folder (`.git/index.lock` and the like) no longer costs a
  Memory Review each time. A plan that met one was thrown away after the model had written it, and the reason named no
  file. Now the Host asks OKFy before each Review. While a lock stays (longer than five seconds) no Review is asked for,
  one notice names the file (`git-locked`), and Reviews go on by themselves once it is gone. A turn
  that waits for its Review looks again as often as that Review has attempts, then goes on past an open gap. On Linux OKFy moves a killed
  git's lock aside after ten minutes, at this look too. On macOS, in a container and on a network file system it can't tell, so
  there a person removes the file. A plan that still meets a lock says which. Needs an OKFy whose
  `okfy_publication_reconcile` answers with `locks`; with an earlier one nothing changes.
