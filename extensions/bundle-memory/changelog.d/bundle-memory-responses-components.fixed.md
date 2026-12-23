- Bundle Memory's request estimate on `openai-codex` and `openai-responses`
  counts each part of a request at the rate context-manager measured for its
  kind, over what the wire carries. Encrypted reasoning is counted at 5.4
  characters a token, the densest measured, where it was counted as text at
  2.3 or 2.9, and a tool result, call or message no longer counts the escaping
  that only carries it in the request's JSON. Counting them all as JSON text
  could hold an ordinary turn (`v1AutoStart`), or refuse, stop or fold a
  Memory Review, well below the configured limits. Tool results, calls and
  tool declarations are counted at the JSON rate throughout: prose beside
  them, or at their start, no longer lowers it, so a long prose tool result
  counts up to about a quarter more than before. Images, unknown blocks and
  other encrypted items are counted no lower than before, and every other
  provider as before. What is sent, the reserves and the ceilings are
  unchanged.
