- **bundle-memory:** Idle Review now scans up to 200 timeline heads before choosing ten fold tasks. It reserves
  six places for open records marked `needs_notes: true` in frontmatter and four for other open records. Either
  group can use the other's spare places. Older records come first within a group when their dates are known.
  The task list distinguishes known open records from an unknown total on partial scans. When more than ten
  are known open, Idle is asked to fold or explain. Only confirmed folds count against the opening scan.
  - When a group has more open records than places, a third of its places (rounded down) stays with its oldest
    records and the others go round the rest. For example, with 30 open records all in one group and none folded,
    four complete scans list all 30. Mixed groups can take longer.
  - A complete listing of at most 200 timeline records is read from the beginning on every pass. The open count
    is exact only if every head is readable and verified. The cursor keeps the turns. Its stored form is unchanged.
  - For longer listings the cursor advances by a fixed step for that listing length. On an unchanged list of N
    distinct scannable IDs, every page starts a scan once in N passes and is offered if read as open. This holds
    even with no folds. An empty or failed pass still advances the cursor. A listing change can change the cycle.
