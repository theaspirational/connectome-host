- **bundle-memory:** Idle Review now scans up to 200 timeline heads before choosing ten fold tasks. It reserves
  six places for open records marked `needs_notes: true` in frontmatter and four for other open records. Either
  group can use the other's spare places. Older records come first within a group when their dates are known.
  The task list distinguishes known open records from an unknown total on partial or rotated scans. When more
  than ten are known open, Idle is asked to fold or explain. Only confirmed folds count against the opening scan.
  - Records that cannot be folded no longer keep later ones off the list. When a group has more open records than
    places, a third of its places (rounded down) stays with its oldest records and the others go round the rest, even
    if nothing was folded in between. With 30 open and none folded, four passes list all 30.
  - A complete listing of at most 200 timeline records is read whole from its first record on every pass, so its open
    count is exact wherever the saved cursor is. The cursor then keeps the turns. Its stored form is unchanged.
  - With more than 200 records the cursor still moves the scan on, and the place the scan starts at picks the turn.
    Each record is still read every round, but how many passes an open one waits for a place is not bounded by a
    promise, and it grows with the listing. A pass that fails still uses up its turn.
