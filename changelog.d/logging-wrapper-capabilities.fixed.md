- On `openrouter`, a tool round's floating cache marker now goes only on a
  text block, the one kind OpenRouter's adapter sends a marker on. The host's
  logging wrapper hid that from membrane.
  - With a marker slot free, membrane could spend it on a tool result, where
    the marker was never sent. Now the message before the tool calls gets it,
    when it ends in text and isn't marked already. Floats are on by default for
    subagents and for residents that aren't on kv-unified.
  - For a kv-unified resident with `agent.floatingCacheMarker: true` whose own
    markers fill all four slots, a round that ends in text, such as a message
    that arrived mid-turn, now gets the float in place of the earliest message
    marker. A round that ends in a tool result keeps its markers. Neither logs
    "floating cache marker withheld" any more.
- The logging wrapper around the `openai-responses`, `openai-codex`,
  `openrouter`, `openai-compatible` and `mock` adapters forwards every optional
  capability membrane's `ProviderAdapter` declares, adding
  `replaysAnthropicServerBlocks`, `sendsSystemChanges`, `sendsCacheMarkersOn`,
  `reportsContentAlterations` and `cacheReceiptBasis` (#250, #881).
