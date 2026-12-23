- Bundle Memory: `PublicationJournal` (`publication-journal.ts`) keeps what a
  Host must keep for a write that OKFy publishes by Git refs: the attempt ID
  before OKFy is asked, OKFy's intent (IDs, the old and new commit and epoch,
  the plan digest, and the length and digest of `meta/memory.jsonl` and
  `log.md`; no content) on disk before a ref may move, and the outcome, an
  unpublished one included. They are plain records in the resident's Chronicle
  store, found again on every branch after a reopen. What is not settled stays
  held, and an unreadable record stops further writes. Dormant: nothing in the
  Host calls it.
