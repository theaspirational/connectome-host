- **Extension authors:** `api.usePrivateProviderAttempts()` gives a module
  the host's private provider attempts: provider calls made inside
  `run(label, fn)` are logged head-only (no request, response or error
  text), refused before sending by a log wrapper that can't keep them out
  of its log (Bedrock, Anthropic XML mode, openrouter, openai-compatible,
  mock), never start a credential login or refresh, and reach the host's
  error observers only in a private-safe form. `supportsView(membrane)`
  says whether the host registered a Membrane for them. A host on a Codex
  subscription whose extension asks for them reads the existing login at
  start.
