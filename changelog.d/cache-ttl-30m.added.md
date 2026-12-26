- `agent.cacheTtl` takes `"30m"` with the providers `openai-responses` and `openai-codex`: how long OpenAI keeps a cached prefix
  by itself. The recipe, a bug report and a subagent's settings then name the real lifetime; no request changes, since `30m` is the
  API's default. Other providers refuse it, and `"5m"` and `"1h"` load as before.
