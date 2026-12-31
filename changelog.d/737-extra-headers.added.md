- `agent.extraHeaders`, a map of header names to values, adds HTTP headers to
  every model request, for gateways that require one, such as OpenCode Go's
  `x-opencode-session` (#737). It works with provider `anthropic`,
  `openai-responses` and `openai-compatible`, and is refused with any other.
  Values take `${VAR}` references. `Authorization` and `Content-Type` are refused, and with
  `anthropic` also `x-api-key` and `anthropic-beta`.
