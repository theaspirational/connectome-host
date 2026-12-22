- **bundle-memory:** Idle Review now scans up to 200 timeline heads before choosing ten fold tasks. It reserves
  six places for open records marked `needs_notes: true` in frontmatter and four for other open records. Either
  group can use the other's spare places. Older records come first within a group when their dates are known.
  The task list distinguishes known open records from an unknown total on partial or rotated scans. When more
  than ten are known open, Idle is asked to fold or explain. Only confirmed folds count against the opening scan.
