- Bundle Memory's request estimate on `openai-codex` and `openai-responses`
  counts each part of a request at the rate context-manager measured for its
  kind, over what the wire carries. Encrypted reasoning is counted at 5.4
  characters a token, the densest measured, where it was counted as text at
  2.3 or 2.9; a tool result, call or message no longer counts the escaping
  that only carries it in the request's JSON; and descriptions in tool
  declarations count as the prose they are. Counting them all as JSON text
  could hold an ordinary turn (`v1AutoStart`), or refuse, stop or fold a
  Memory Review, well below the configured limits. Images, unknown blocks,
  other encrypted items and every other provider are counted as before. What
  is sent, the reserves and the ceilings are unchanged.
