- **bundle-memory:** an ordinary or idle Memory Review lookup may carry `"tree": [{"path":"notes/users","depth":2}]`
  (at most 4 entries; `path` is `notes`, `core` or a deeper branch of either; `depth` 1 to 8, default 2) beside or
  instead of `queries` and `shows`. The Host answers under `trees` from one live OKFy listing
  (`okfy_overview listing=true`, paged, at most 10000 concepts): each folder with the pages beneath it and each page
  with its title, at most 300 entries per tree (`truncated` beyond), `incomplete` when the listing was partial and
  `unavailable` when no listing could be read. Each tree counts as one read call. The protocol of both passes gains
  one paragraph (`prompts.lookupTree`). Late and pilot passes do not take `tree`.
