- **bundle-memory:** The ordinary turn's `okfy_query` ranks each slice of notes with BM25 instead of counting
  shared keywords. Occurrences in frontmatter titles and descriptions count three times, ties use the page ID,
  and snippets center on a matching word. Search treats Ukrainian apostrophe variants alike, recognizes common
  noun and adjective endings and counts a spelling alternation (`рік` / `року`) at a quarter of an exact stem.
  Not every word form matches, so the tool description asks for other forms. Versions such as `rc.4` and IDs
  such as `TASK-123` can be searched as whole terms. Within the existing 1000-character limit, search uses the
  first 48 distinct terms (formerly at most 24) and reports truncation. As before, `next_offset` continues
  with a separately ranked slice, and only `type: "timeline"` searches the timeline branch, on its own.
