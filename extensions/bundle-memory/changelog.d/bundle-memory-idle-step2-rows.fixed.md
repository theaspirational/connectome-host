- **bundle-memory:** The commits of step 2 of an Idle Review name the row it follows (`Okfy-Review-Seq`), as those of every
  other Review do. Without it one such commit made the bundle's history prove nothing of any gap around it, so a gap
  whose first Gap Review failed was held as `history-unproven` and never retried; and a gap recorded while such a commit
  was unsettled was held for good.
