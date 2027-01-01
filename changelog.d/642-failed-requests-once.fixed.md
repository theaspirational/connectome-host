- During an outage or a rate limit, every provider's llm-calls log now keeps
  the failing request in full once per kind of error, not once per retry
  (#642). The Anthropic writer already did; the generic wrapper (OpenAI, Codex,
  OpenRouter, the compatible lane, mock) and the Bedrock writer now follow the
  same rule: the first failure of each kind in a run of failures with the same
  model, system text and tools is kept whole, rate limits included, and the
  rest carry the request's `requestSha256`, and its size and the kept copy's
  hash under `rawRequestOmitted`. A success, or more than an hour without a
  failure, ends the run. Such copies take at most 64 MiB per log, refilled at
  64 MiB a day; a request at or over 16 MiB by itself is recorded by size. Both
  writers record a cancelled call's request by hash and size only.
  `LLM_CALLS_FULL_PAYLOADS=1` still keeps the full request of every call, and
  now works on Bedrock too, where it had no effect: it keeps each call's
  request and a success's raw response. A Bedrock call that fails before its
  request is handed to the log still has none.
