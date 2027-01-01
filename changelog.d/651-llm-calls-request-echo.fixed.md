- Successful OpenAI Responses and Codex calls no longer repeat the system prompt
  and tool definitions in their llm-calls rows (#651). The provider's reply
  repeats the request's `instructions` and `tools`, and some providers its
  `input`; an ordinary row now logs `rawResponse` without those fields and
  records each one's size in `rawResponseOmittedBytes`. Usage, status and
  output stay, and the reply the agent works with is unchanged. Refusals,
  anomalous responses and `LLM_CALLS_FULL_PAYLOADS=1` log the reply untrimmed,
  though the 16 MiB line limit still applies to it.
