- **bundle-memory:** with `nativeReview.maxNoteBytes` and `v1IdleReview.fold`, an idle pass whose task list names
  oversized `notes/` pages now splits at least one of them or says why not. A split is checked before anything is
  published: every non-blank body line of the old page is on it or, byte for byte, on a page of the same folder that
  the plan moves it to; a page with a reference or footnote definition, or a link into its own sections, is not split;
  the old page and an existing receiving page keep their frontmatter but for `title` and `description`; the old page
  gets smaller and links to each receiving page; and a draft mark goes with the lines. No listed page may be deleted.
  To split none, a final decision carries `"split_skipped": {"page", "reason"}` (reason of 1 to 300 characters); the
  reason is written into the pass's timeline record. A decision with neither gets one correction (`plan-split-missing`,
  `plan-split-refused`), then the pass is refused (`plan-scope-refused` / `split-missing`, `split-unsafe`) with nothing
  written. A split needs whole-plan publication (`gitPublication`): without it, updates and deletes of the listed pages
  are refused (`split-unsupported`) and the Host records that reason itself. Prompt keys `idleSplit`,
  `idleSplitUnavailable`. The check compares text, not meaning. Not checked: line order, blank lines and code fences (a
  fence can be cut across pages), headings, references such as "see above", added lines, and `#section` links into the
  old page from other pages. The draft marks known are a frontmatter line `draft: true` or `status: draft` alone on its
  line (not a trailing comment or a `draft` tag). `expires` and other frontmatter stay on the old page and do not
  follow moved lines. References are matched line by line, not parsed: one that spans lines can pass, and text that
  only looks like one is refused. Ordinary and Gap Reviews are unchanged.
