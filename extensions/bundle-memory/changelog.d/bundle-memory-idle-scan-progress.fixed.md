- **bundle-memory:** `nativeReview.v1IdleReview.fold`: the idle task list no longer stops at the first 200
  timeline pages. Before, every idle pass read the heads of the oldest 200 pages from the start, so a bundle whose
  first 200 pages were folded never listed page 201 or any page after it. Now each pass still reads at most 200
  heads. For longer listings the scan advances by the largest step up to 200 coprime to the number of scannable
  pages. It saves the last ID of that step, not necessarily the last ID read. The next pass starts after the saved
  ID, rereading any overlap and wrapping in ID order. A Gap Review page written late, whose ID sorts before pages
  already read, is reached when the scan wraps. The cursor (`{version: 1, timeline?, sizes?}`) is saved in its own
  snapshot state, `<namespace>/bundle-memory:idle-scan`, before the pass goes on. A pass that fails or is withdrawn
  still moves the scan on, and a restart resumes it. If the store refuses the state, the cursor is kept in the
  process only.
  - Older dated pages keep places alongside rotating offers. An unreadable head is neither listed nor counted as
    folded. When the scan did not cover the whole listing, the list says how much it checked (`idleFoldTasksScan`).
    An incomplete listing (over 10,000 concepts, or unreadable rows) says so too (`idleFoldTasksIncomplete`). What
    was not checked is never claimed folded.
  - Oversized `notes/` pages (with `maxNoteBytes`): where the listing reports no size, as with pinned OKFy, the size
    now comes from the file's own metadata on disk. No byte of the file is read, and nothing is estimated. At most 500
    pages are sized per pass, with their own cursor (`idleFoldTasksSizeScan`). Before, that part of the list was always
    empty on pinned OKFy. A timeline head read now reads at most a frontmatter's worth of bytes, never the whole file.
  - A final decision may say `"idle_work": true` (prompt key `idleWork`; an override must keep `"idle_work"`). It is
    offered with fold on to native ordinary and idle passes and to Gap Reviews, on `no_change` and `plan` only. It
    keeps the pass's own timeline record open (`folded: false`) for a later idle pass, whatever language the record
    is in. A Gap record without it now also stays open when no line of it opens with the Host's part labels
    (`Decided:`, `Open:`, `Last:`, `For core:`), because the Host cannot tell that such a record holds nothing for
    core. Unchanged: a `For core:` part or `"incomplete": true` keeps a Gap record open; an English Gap record with
    no `For core:` part, and any other pass's `no_change` record, is written folded; pages with no `folded` key read
    as open; with fold off the requests are byte for byte the same.
