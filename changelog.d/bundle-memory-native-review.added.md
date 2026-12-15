- **bundle-memory pilot:** opt-in `nativeReview` prototype (requires
  `readBeforeWrite.enabled: true`) runs Memory Review as a private pass on
  the agent's own main inference round. It needs an agent-framework with the
  shared private main-round seam (`openPrivateMainRound`; local companion
  patch `test/companion/agent-framework-0.30.0-private-main-round.patch`,
  not in any release): a non-committing compile of the current stored
  context is assembled once by the same assembly an ordinary start uses (not
  a guarantee of the next ordinary request: a due clock row, a pending fold
  or compression commit, or a trigger's own options, such as a silent
  heartbeat's, can make that differ), and each Review round sends it with
  one Host-owned Review message and the private lookup dialogue appended,
  through the same round opener (same settings, tools and serializer), under
  auxiliary admission. On a stock agent-framework, or where it declines (a
  busy agent, pending guard or receipt work, an injection to store, a
  beforeInference hook server), the pass does not start and says so in a
  `bundle-native-review-budget` notice; no preview stand-in is sent. After
  such a decline the same backlog is assessed again after a delay (one
  minute, doubling per consecutive decline, at most 30 minutes), so a
  temporary decline does not hold the pass back until the conversation
  changes. The
  pass's output goes only to the Host's Review logic: it stores no
  conversation row, posts no reply, types, traces or dispatches nothing, and
  a native tool call cancels the round. Its provider calls run as private
  attempts: the Host provider log records them without request, response or
  error text; the credential monitor and the framework's provider-wait and
  hold handling see only a failed attempt's error classification, HTTP
  status and stated retry delay, with fixed text in place of the provider's
  message, body, request or cause; and a Membrane the Host has not registered as such a view (any
  path but the logging provider wrapper) is declined. The pass never writes
  a note. A final `no_change` moves the reviewed frontier to the end of the
  reviewed span only when the round that gave it proves every eligible
  stored row through that end was sent whole and verbatim: the row is a
  complete body in the same compile's provenance, and that compiled
  message's content equals, whole, the stored content the Review checks
  (so a row edited after the compile does not count); the request carries
  every one of that compiled message's own content objects (a block the
  request's sanitizer drops, even a whitespace-only one beside kept text,
  leaves the row unproven); the row carries no unverified passthrough form
  (such as XML raw text replayed in place of a tool call or result); the
  request and compile have the content they had when the pass opened; and
  Membrane's report for every round of the pass says its request build and
  transport carried that message verbatim, with no request hook changing
  the request. Equal text, a copied or substituted block, a split or merged
  message, an unreported alteration in any round, a missing row or a
  changed branch stops the proof at that row; then nothing is credited and a `bundle-native-review-budget` notice
  gives the counts and the stop sequence and reason, never content. A plan
  (even an empty one) is never written or credited here. The pass is
  withdrawn, not credited, when anything was stored since its request was
  assembled, and a round is withdrawn rather than left waiting when provider
  admission is closed, so no round is sent after a wait. A withdrawn pass
  is not counted as attempted: the same backlog is assessed again after
  the same bounded delay as a decline. It starts before the configured context limit, leaving room for the
  Review message, lookups and a response reserve that is never smaller than
  the request's own response allowance. That reserve is planning headroom,
  not a guaranteed cap. Every round is checked against the ceiling: a round
  over it raises a `bundle-native-review-budget` ops alert and writes and
  credits nothing. A waiting ordinary turn withdraws the pass before its next
  round, read call or credit. `nativeReview.reviewCeilingTokens` (a
  positive integer) sets the largest budget a Review may use. If you leave
  it out, the configured context limit is the Review limit. If you set it,
  it applies to Review only, above or below the configured limit (for
  example `1000000`, which is an example and not a default). It is your own
  local limit: it is not tied to a provider, model or endpoint, and it does
  not make a provider accept a request that big. A larger Review limit does
  not delay the start; a smaller one is also the start threshold. The first round that goes over the
  configured limit while staying at or under the Review limit raises a
  `bundle-native-review-over-configured-limit` ops alert, and a round over
  the Review limit is refused before it is sent. Ordinary turns keep the
  configured limit. Without `nativeReview`, ordinary turns and the existing
  Review paths are unchanged.
