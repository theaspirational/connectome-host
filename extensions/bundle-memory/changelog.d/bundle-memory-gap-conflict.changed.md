- **bundle-memory:** A Gap Review whose stretch differs from a topic page no longer leaves the page stale. It compares when
  each became so and adds the later statement right after the older one, with its date; where the page is the later one it
  leaves the page alone, and where it cannot tell it says so beside the statement. It still only adds text, and Idle Review
  makes one statement of the two. The page a Gap Review opens has `last_changed`, the author's date of its last change in
  Git. New prompt key `gap.conflict`; `gap.history`, `gap.record`, `gap.appendOnly` and `gap.idleWork` are reworded.
