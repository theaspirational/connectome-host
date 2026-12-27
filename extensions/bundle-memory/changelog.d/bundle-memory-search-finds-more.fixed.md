- **bundle-memory:** Searches of the agent and of Memory Reviews find a page by a part of a path in it (`acme/agent-host`,
  `bundle-memory/okfy.ts`), and `gpt-5.5` and `v0.32.0` by `5.5` and `0.32.0`. A page outside `notes/timeline/` that
  has the type `timeline` by mistake is found again. The agent's search tool says again that not every form of a word
  is found, also of a Ukrainian one. Needs an OKFy whose `okfy_query` takes `exclude_prefix`; with an earlier one the
  Host leaves the timeline records out by itself.
