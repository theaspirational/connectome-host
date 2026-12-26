- **bundle-memory:** Under `gitPublication` an uncommitted edit in `core/`, or a file that another Host is replacing, no
  longer stops the agent at the start of its next window or of the Host: both take the confirmed core, from the commit
  it was confirmed at. The notice about the files stays, and Reviews that write wait until the files are as committed.
