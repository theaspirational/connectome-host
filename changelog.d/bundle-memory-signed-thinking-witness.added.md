- **bundle-memory pilot:** a native Review pass on Anthropic Messages can
  record a default-held witness for signed thinking, behind the diagnostic
  opt-in `nativeReview.signedThinkingWitness: true` (default off: no request
  body is read, parsed or hashed for it). It reads the serialized request
  body the SDK hands to fetch (not the request intent or the SDK params
  object), bounded before parsing (body length and thinking-block count
  caps), and checks each exact empty-display signed carrier against the
  stored row it came from: in the same order among the thinking blocks and
  grouped into assistant messages as in the base (not by absolute block
  position or surrounding content), on every round of the pass, under the
  `drop_block` binding control, with nothing reported transformed.
  Duplicates, ambiguity, a retry (its evidence is discarded), an over-limit
  or unread body, a missing control or a mismatch hold it; none of these
  blocks the call or changes its answer. Visible thinking and every Codex
  round are held. The witness keeps only counts and a fixed reason code,
  locally (`getLastNativeSignedThinkingWitness`). It never logs or alerts,
  and it changes no credit or frontier: the eligible span still ends before
  a thinking row.
