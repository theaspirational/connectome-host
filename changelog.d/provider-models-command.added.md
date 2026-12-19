- `/models` lists the models the provider reports: the Codex subscription's
  app-server catalog, the Codex gate's `/models`, or Anthropic's `/v1/models`
  with an OAuth token. Only well-formed model IDs and recognized reasoning
  effort names are shown, never a raw response or error body; where the
  provider has no catalog, or it can't be read, the command says so.
