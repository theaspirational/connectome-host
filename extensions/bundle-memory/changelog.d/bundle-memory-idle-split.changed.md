- **bundle-memory:** with `nativeReview.maxNoteBytes` and `v1IdleReview.fold`, an idle pass whose task list names
  oversized `notes/` pages now splits at least one of them or says why not. A split is checked before anything is
  published: every non-blank body line of the old page is on it or on a page the plan moves it to (byte for byte; a
  link to a page file may be re-rooted), its frontmatter stays but for `title` and `description`, it gets smaller and
  links to each receiving page, and a draft mark goes with the lines. No listed page may be deleted. To split none,
  a final decision carries `"split_skipped": {"page", "reason"}`; the reason is written into the pass's timeline
  record. A decision with neither gets one correction (`plan-split-missing`, `plan-split-refused`), then the pass is
  refused (`plan-scope-refused` / `split-missing`, `split-unsafe`) with nothing written. A split needs whole-plan
  publication (`gitPublication`): without it, updates and deletes of the listed pages are refused
  (`split-unsupported`) and the Host records that reason itself. Prompt keys `idleSplit`, `idleSplitUnavailable`.
  The check compares text, not meaning: line order, headings, references such as "see above", added lines and
  `#section` links into the old page are not checked. Ordinary and Gap Reviews are unchanged.
