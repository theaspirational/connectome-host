- Bundle Memory: with `gitPublication`, each ordinary notes read (`okfy_show`,
  `okfy_query`, `okfy_overview`) is answered from the one commit the bundle's
  checked-out branch names when it is asked, and says which (`commit`). The
  branch is the one the symbolic HEAD names, as for OKFy (`main`, `master` or any
  other); with a detached HEAD the notes are unavailable, and the answer says why.
  Drafts and other branches are not shown, nor is any older version. A next page
  must give that `commit` beside `offset`; if the branch has moved since, or
  `commit` is left out, the answer has `status: "restart"`, a `reason` and the
  request to start again from the first page, without contents or a list. When the
  branch cannot be read, notes are unavailable, never absent and never read from
  disk. `epoch` in an answer says whether OKFy's publication record agrees with
  that branch (`on-main` whatever its name); it never stops a read. Under this
  option the offered `okfy_show` has only `concept_id` and `max_chars`. Off by default, and then nothing changes.
