- **bundle-memory:** A result of the ordinary turn's `okfy_query` has `verified_at` and `expires` where its note sets them, so
  the agent sees before it opens a note when it was last checked and when it stops holding. OKFy reported them already.
- **bundle-memory:** Under `gitPublication` the ordinary turn's `okfy_show` takes `outline` (the `## ` headings of a note) and
  `section` (the text under one of them, in any case), as it did without it. A section comes with the note's `verified_at`
  and `expires`. One that is not there is answered with those that are. An empty `section` is the whole note.
