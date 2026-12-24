- **bundle-memory:** `nativeReview.maxNoteBytes` no longer counts the frontmatter OKFy adds to a Review write
  (`okf_id`, `generated`, and the Host's own Review `evidence`). The plan check, the shrink comparison, the split check
  and the idle task list count the same way, so a page that fit when it was planned is not listed as oversized on the
  next idle pass. Other metadata and all body text count as before; the task list reports this smaller size.
  A long description that OKFy folds over several lines no longer makes these fields count again. OKFy's formatting
  still counts (2 bytes for each fold, so a 1670-byte page folded once counts 1672), and the task list counts a page
  whose frontmatter is longer than the head it reads (16384 characters) at its size on disk.
