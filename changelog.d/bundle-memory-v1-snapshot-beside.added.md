bundle-memory: `nativeReview.v1SnapshotBeside` (with `v1Snapshot`; off unless set). A round of the early
Memory Review is sent beside an ordinary turn alive instead of after its end, when the agent framework
admits it (`openPrivateMainRound` with `besideOrdinaryTurn`). The pass still opens only with no turn alive
and is credited through its opening boundary only. A round the framework refuses before its transport (a
provider wait, a held turn's retry pending, a cooldown, another auxiliary call in flight) is tried again
after a wait and after the round's checks; a round that reached its transport is never sent again. With a
framework that does not admit such a round the pass waits for the turn's end, as with `v1Snapshot` alone.
