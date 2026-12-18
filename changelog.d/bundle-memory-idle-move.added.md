- **bundle-memory:** An idle Memory Review may move (rename) a `notes/` page where its OKFy can: the `tools/list`
  inventory shows an `okfy_reorganize` whose actions include `move`, beside `okfy_links`. The plan entry is
  `{"path":"notes/old","mode":"move","destination":"notes/new","baseSha256":"..."}`, with no `content`; both IDs are
  `notes/` pages outside `notes/timeline/`. The pass must have read the page in full with `shows` at that base and read
  the new ID as absent (not a search hit, not on disk); a move counts toward the plan's updates and is named by no other
  entry. The Host sends `okfy_reorganize` action `move` with the page, the new ID as `absent` and every `notes/` page
  whose link it rewrites as bases, after the plan's notes writes and before its deletes and core writes. A page linked
  from outside `notes/`, or a new ID that exists, gets one correction (`plan-move-linked`); the write journal records
  the move (mode `move`, `destination`, `bases`) and recovery proves it from its commit. The finished notice counts
  "N notes moved" (`notesMoved`), and the timeline entry shows `notes/new (move from notes/old, ...)`. New prompt keys
  `idleMove` and `idleMoveUnavailable`; `idleDelete` gains the variable `{move}`, which keeps its last sentence
  "Move is not available." byte for byte where the pass cannot move and is empty where it can.
