- The call ledger reads the Bedrock calls in earlier logs with their tokens, stop
  reason and message count. A data directory that ran on `bedrock` and now runs on
  `anthropic` showed each of them as 0 tokens, 0 messages and no stop reason, and
  priced a successful one at $0 if its bare model id is on the Anthropic rate card.
  AWS bills those calls, so they now count as unpriced, and their cache activity is
  timed apart from the Anthropic API's (#366). The message count of calls logged on
  the other non-Anthropic providers is read back too, where it showed 0.
