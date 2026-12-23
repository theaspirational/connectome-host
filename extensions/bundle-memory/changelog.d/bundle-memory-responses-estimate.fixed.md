- Bundle Memory's request estimate no longer counts replayed provider items
  twice on `openai-codex` and `openai-responses`. A stored reply holds its text
  or encrypted reasoning both as the block's own fields and as the provider's
  item, and every part of one item holds the whole item; the wire carries each
  item once a message. Counting every copy could hold an ordinary turn
  (`v1AutoStart`), refuse a Memory Review, or stop or fold one mid-pass, well
  below the configured limits. Other providers, and content the provider's
  formatter does not send as an item, are counted as before. What is sent, the
  reserves and the ceilings are unchanged.
