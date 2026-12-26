- **bundle-memory:** A Memory Review plan is no longer refused for fields that are not the Review's to decide. The Host
  writes against the version of the page it read, so a missing or wrong `baseSha256` of a create or an update refuses
  nothing (it still does where the pass read several versions of the page and the plan names an older one, and for a
  delete or a move). On an update the Host keeps the page's `type`, `okf_id`, `verified`, `generated`, `stale`,
  `supersedes`, `superseded_by` and `path_scope`, and a `title` or `description` the new text leaves out; a text with no
  frontmatter gets the page's own. A new page loses the owner's fields. In Reviews other than the Gap Review a
  `verified_at` that is no date becomes today's date. `expires` without a date, and an unknown type of a new page, are
  still refused.
