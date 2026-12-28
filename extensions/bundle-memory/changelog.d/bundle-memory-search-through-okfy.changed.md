- **bundle-memory:** The ordinary turn's `okfy_query` is now OKFy's own search and the Host's scoring code is gone, so the
  agent and a Memory Review find the same pages in the same order. OKFy has the same rules for Ukrainian word forms,
  apostrophes and whole IDs such as `rc.4`, and searches `notes/` alone; under `gitPublication` it searches the confirmed
  commit and never the working tree. The answer keeps its format, without `next_offset`: one search reads all notes,
  however many, and takes no `offset` or `commit`. A text over 1000 characters is shortened with a note and no longer
  refused, and the limit of 48 words is gone. An oversized page no longer refuses the whole search. When OKFy gives no
  answer or is too old for these arguments, the call says that the search did not run and never that nothing matches;
  `okfy_overview`, and `okfy_show` under `gitPublication`, do not need OKFy's search. Review searches no longer apply
  the bundle's lexicon, which the agent's never did. Needs an OKFy whose `okfy_query` takes `prefix`, `commit`,
  `whole_words` and `excerpt_tokens`.
