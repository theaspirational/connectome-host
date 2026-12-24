- **bundle-memory:** optional `nativeReview.maxNoteBytes` (an integer from 512
  to 262144; 4096 suits one current page per topic) caps the size of a notes/
  page that an ordinary or idle Review writes, frontmatter included (not the
  fields OKFy adds). The plan
  rules the model reads name the limit, and a plan with a longer notes/ update
  is refused before any write with one correction round
  (`plan-note-too-large`) asking for one page per topic under the limit and the
  rest moved to its own page; refused again, the pass fails as
  `plan-scope-refused` / `note-too-large`. Late (gap) Reviews, which only
  append, and core/ are not limited. Omitted, nothing changes.
