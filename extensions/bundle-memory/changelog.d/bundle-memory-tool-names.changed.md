- **bundle-memory:** The agent's memory tools are `memory--search`, `memory--read` and `memory--overview`, beside
  `memory--timeline`, and no longer `memory--okfy_query`, `memory--okfy_show` and `memory--okfy_overview`: they are the
  Host's, and OKFy is not something the agent has. A call by an old name is still answered, and a late Review still leaves
  the calls of either name out of its source. The recipe's `enabledTools` keeps OKFy's names; `agent.allowedTools` and
  `agent.denyTools` hold for a tool under both names, whichever they are written with. The tools and their order are the
  same, but their text in the request is new, so the first request after the update writes the provider's cache in full. An
  update does not change the text of an agent's own core, which may go on naming the old tools.
