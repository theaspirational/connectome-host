- With a connector of kind `shell`, the whole text of a cut tool result is kept in `tool-results/` of the Host's data directory
  (`DATA_DIR`), and the notice in the result gives the shell command that reads the elided part. It was lost without a workspace
  mount. The folder is the account's alone and ignored by Git, and past 200 MB its oldest files are removed. The Host refuses to
  start where that folder reaches the memory. Without a shell nothing is kept, as before.
