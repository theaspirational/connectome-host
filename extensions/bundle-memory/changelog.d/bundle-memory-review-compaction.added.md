- Bundle Memory `nativeReview.compaction` (off by default). A native Review
  pass whose private rounds outgrow the room under the Review ceiling folds
  its older rounds into one note instead of ending at `round-exceeds-ceiling`,
  and a round the provider refuses as too long is folded and sent again once.
  The fold is agent-framework's `compactPrivateTail` with context-manager's
  `compactTranscript`, through the pass's own `complete`; the Host's pass
  journal (searches run, notes read, reads folded away) is the summary in
  `mode: "ledger"` and the fallback otherwise. A plan that updates a note read
  only in a folded round is refused (`plan-read-evicted`, one correction) until
  the note is read again. Such a pass has no read-call cap and no lookup
  reserve at its start: `maxRounds`, the plan size and the ceiling bound it.
  Each fold is reported in `nativeCompactions`. Where the installed packages
  lack either function, or the opening has no `complete`, nothing changes.
