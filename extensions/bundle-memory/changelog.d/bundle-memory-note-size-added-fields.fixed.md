- **bundle-memory:** `nativeReview.maxNoteBytes` no longer counts the frontmatter OKFy adds to a Review write
  (`okf_id`, `generated`, and the Host's own Review `evidence`). The plan check, the shrink comparison, the split check
  and the idle task list count the same way, so a page that fit when it was planned is not listed as oversized on the
  next idle pass. Other metadata and all body text count as before; the task list reports this smaller size.
