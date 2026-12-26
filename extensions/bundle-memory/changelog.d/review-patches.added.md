- A Review plan can change part of a page: `"patch": [{"old": "...", "new": "..."}]` in place of `"content"`. Each `old`
  text must stand in the page exactly once; every check and OKFy see the whole page the patch makes. It also changes a
  page whose read was cut short or folded away, and a core page without opening it first.
