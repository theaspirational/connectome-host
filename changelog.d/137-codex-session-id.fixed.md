- An `openai-codex` agent keeps its prompt-cache ids across restarts (#137).
  Their base was random at every start, so after a restart each conversation
  head (the instructions and first input item) could be read uncached once. It
  is now a digest of the data directory's path and the recipe's agent name. The
  first start after this update, and a change of either one, still changes the
  ids once.
