- **bundle-memory:** in ordinary turns, `okfy_overview` takes an optional `prefix` (a `notes/` branch such as
  `notes/users`, default `notes`) and `depth` (1 to 8, default 2). With either one it answers with the tree of
  that branch: each folder with the number of pages beneath it (deeper levels folded into the count) and each page
  with its size in bytes, paged by `max_items` (at most 500) and `offset`, with `truncated` and `next_offset` when
  more remain. Without them the flat list is unchanged. The pinned OKFy `tools/list` schema does not name the two
  keys, so a model learns of them only from its instructions.
