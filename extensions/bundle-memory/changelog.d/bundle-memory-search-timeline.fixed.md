- **bundle-memory:** A notes search no longer mixes the Host's timeline records (`notes/timeline/`) with topic
  pages. The ordinary turn's `okfy_query` leaves the `notes/timeline/` branch out unread, and says so in its notice
  when there is one; `"type": "timeline"` searches that branch alone, and any other `type` is refused. A Review
  lookup query may carry `"type": "timeline"` (`{"text": "...", "type": "timeline"}`) for the same; without it the
  Host asks OKFy with `exclude_type: ["timeline"]` (an OKFy without that argument ignores it) and drops every hit
  and omitted ID under `notes/timeline/` or of type `timeline` itself, with it OKFy's `type` filter and only those
  records are kept, and none of them becomes a hit a create must open first. The `idleFold` prompt paragraph names
  the field. A bundle with no timeline gets the same answers as before.
- **bundle-memory:** The ordinary turn's notes search, list and tree no longer refuse a `notes/` folder of more
  than 2000 entries. A walk looks at up to 20000 directory entries and, past that, answers with what it read and
  `incomplete: true`. A search reads at most 2000 pages and 8 MiB per call; past that it answers with
  `next_offset` and a notice, and the same call with `offset` searches the rest (each call ranks its own pages).
