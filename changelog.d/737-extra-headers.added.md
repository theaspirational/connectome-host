- `agent.extraHeaders`, a map of header names to values, adds HTTP headers to
  every model request on `agent.provider: "openai-compatible"`, for gateways
  that require one, such as OpenCode Go's `x-opencode-session` (#737). Values
  take `${VAR}` references. `Authorization` and `Content-Type` are refused, and
  so is the setting with any other provider.
