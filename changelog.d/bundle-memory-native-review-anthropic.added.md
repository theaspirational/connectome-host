- **bundle-memory pilot:** the opt-in `nativeReview` pass now also runs on
  the ordinary Anthropic Messages route (provider `anthropic`, native
  formatter), through the same shared main round and the same Host
  `LoggingAnthropicAdapter` settings, headers and serializer an ordinary
  turn uses. Its private rounds are recorded head-only in `llm-calls`; they
  reach no call-ledger row, off-path refusal alert or anomaly line, and are
  never kept as a cache-keepalive lineage, so no keepalive poke replays one.
  The credential monitor sees only a failed round's classification, with
  fixed text. The `anthropic-xml` formatter, Bedrock and a private
  `complete()` call stay unsupported and are declined before anything is
  sent. On every route a private round the provider refused is a failed
  round, whatever its text, and a signed-thinking block the provider
  reports dropped or let through after a failed binding check counts as an
  alteration of the message that carried it. A stored reply holding
  `thinking` is not reviewable, so the reviewed frontier does not advance
  past it on a thinking model.
  A private round's reply is used (as a decision, a lookup or for credit)
  only when the stream was read whole to its genuine end and the provider
  itself ended the turn, in its own protocol's terms: on Anthropic Messages
  `stop_reason: end_turn` followed by `message_stop` and the end of the
  stream; on OpenAI Responses (Codex) exactly one terminal event, and that
  event is `response.completed` (the event itself, not only the response
  object it carries) with status `completed`, nothing after it and then
  the end of the stream; an SSE `event:` name, where one is supplied, must
  be that event's own decoded `type` (data-only framing is read as
  before), and every decoded event must be one of an explicit set of
  Responses events (lifecycle `response.created`/`in_progress`, output
  item, content part, output text, function call arguments, reasoning
  summary, and the terminal events) with the fields membrane reads, each
  accounted for by the answer membrane builds (the terminal output, or the
  gathered items when that is empty: the event's index is an array index
  below 1024 and an element of that answer, of the event's kind and with
  the same id where both supply one; a gathered answer has no holes; only
  message, function call and reasoning items, every message part
  `output_text` with string text). Any other event, however consistently
  named or `response.` prefixed (an Anthropic `message_stop`, a vendor
  extension, refusal, annotation or `reasoning_text` events), a refusal
  indication in an item or part event or the terminal output,
  and any reported input transformation metadata (this route cannot place
  one, so even an empty list) proves nothing: no lookup, no credit. A stream cut off after `message_delta`, a late SSE
  `error`, an event after `message_stop`, the other protocol's token,
  `pause_turn`, `max_tokens`, `stop_sequence`, or an absent or unknown stop
  make it a failed round, as does a reply holding a block other than text,
  its own reasoning or a client tool call (an Anthropic server-tool block,
  an unknown block type, a block out of order, a carrier foreign to the
  protocol); on the Anthropic route a client tool call fails the round
  too. A round whose provider reports an input transformation of a kind
  the round report does not place, or of a known kind the round report
  cannot place on a message occurrence, is a failed round: it buys no
  lookup, no decision and no credit. The provider's reported
  transformations for the call that stands must also be reconciled, entry
  for entry (kind and path), with the one round report that places them:
  a missing round report, a report placing fewer or other entries, or an
  Anthropic `message_start` entry that a `message_delta` replacement
  discarded, is a failed round. Codex fast (priority) mode is not
  offered the pass: membrane reports a served-tier fallback through the
  adapter's once-per-instance warning before the reply is read, so a
  private round is declined before anything is sent while fast mode is on.
  This is checked at each private call; the Host registers its resident
  view on the route's fixed structure, so switching fast mode off makes the
  pass available again without a restart.
  A private round never starts or waits on a credential refresh: it uses
  the credential as it stands, and a 401 fails the round (fixed text)
  without refreshing or resending; refresh is left to ordinary calls, which
  are unchanged. Anthropic API keys and OAuth tokens are supported on these
  terms. Codex supports a fixed gate token or an existing ChatGPT login
  confirmed by the built-in app-server.
  On the Anthropic route the private request is read through a strict
  Messages event reader on its own per-request SDK client, with a silent SDK
  logger: the first event outside the stream grammar fails the round before
  the SDK or membrane sees, or prints anything about, it. Nothing is
  installed on the console or changed in the environment, so ordinary
  diagnostics, including a warning whose key a private round saw first, are
  unchanged. Provider metadata (message id, served model) is not quoted by
  any diagnostic of a private round: a client tool call is refused at its
  block start, before membrane could warn about it, and the Host's Membrane
  registry prices every model inside a private round only, so membrane's
  once-per-process unpriced-model warning neither prints the served model
  nor is used up for the next ordinary call with that key. Each private
  read, on both routes, is bounded: response body bytes, line and event
  size, an overall deadline from the request (waiting for headers
  included) to the end of the body, and a short drain deadline after the
  terminal event; on Anthropic Messages also the content block count
  (Responses has no block-count bound). A failed HTTP status's error body
  is read within the same size and time bounds before the SDK or membrane
  classifies it. The request runs under the private read's own signal
  (the caller's abort kept): past the overall deadline the request itself
  is aborted (whether its timer or a body read notices it first); past a size, line, event, block or drain bound the body is
  cancelled; either way the round fails with fixed text. The byte bounds
  limit what is read, not peak memory (an error body is held as its chunks
  and one contiguous copy before it is parsed).
  `ANTHROPIC_LOG` no longer blocks a private round. A
  `LoggingProviderAdapter` route that proves no finished response
  (openrouter, openai-compatible, mock) is no longer offered the pass: it is
  declined before anything is sent.
