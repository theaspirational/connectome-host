- **bundle-memory:** A result of the ordinary turn's `okfy_query` has the note's `title` and an `excerpt` of its
  description and text around the match, in place of `description`, which held a piece of the raw page and was often
  nothing but frontmatter. `max_tokens` is a budget of tokens and no longer read as characters, shared equally by the `n`
  results; its default is 2000. An excerpt has whole words and `…` where the note goes on. A Memory Review's lookups
  never had this fault: OKFy counts their budget in tokens and marks what it cuts. Needs an OKFy whose `okfy_query`
  takes `excerpt_tokens`.
- **bundle-memory:** A search that finds nothing, and the tool's description, say that words are compared and nothing is
  translated, so the language of the notes is worth a try. A search of the timeline says that a stretch no Review went
  through does not show there.
