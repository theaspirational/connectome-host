- **bundle-memory:** Memory Review page structure. The plan rules of ordinary and idle passes gain a paragraph
  (`prompts.planScopeStructure`): one page per nameable topic named for it, never a "part 2" page, a split page becomes
  an index of the new pages (or is deleted with `replacedBy` where the pass may delete), and a shallow tree with the
  topic in the file name. The Host refuses, with one correction round, a `notes/` create whose last segment reads as a
  continuation (`part`, `pt`, `cont`, `continued`, `more` or `extra`, with an optional number) or ends in a one- to
  three-digit suffix such as `-2` while the same ID without it exists (read, found by search, or on disk) or is written
  by the same plan (`plan-continuation-page`). An idle plan is also refused when a `notes/` page it creates links to no
  other `core/` or `notes/` page and no other page of the plan links to it (`plan-note-unlinked`; idle rules gain
  `prompts.planScopeIdleLinks`). Links are read as OKFy reads them: Markdown links to the `.md` file, root-relative or
  relative to the page. Refused again, the pass fails as `plan-scope-refused` / `continuation-page` or `note-unlinked`.
  `notes/timeline/` pages are never judged.
