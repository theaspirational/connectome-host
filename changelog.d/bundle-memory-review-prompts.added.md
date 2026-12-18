- **bundle-memory:** optional `prompts` object gives a recipe its own wording for
  any Memory Review text the Host sends: the protocol, plan rules, lookup
  results, corrections, the late-Review source, the handoff wake and the
  compaction note, each by key. `bun scripts/bundle-memory-prompts.ts
  [recipe.json]` prints every key with its text. A key left out keeps the
  Host's text, so a recipe without `prompts` gets byte-identical requests. An
  unknown key, a `{placeholder}` the text does not take, a text missing words
  the Host parses (such as `"no_change"`), a blank or oversize text, a control
  character or an environment reference refuses the recipe at load. The keys a
  recipe overrides are logged at start.
