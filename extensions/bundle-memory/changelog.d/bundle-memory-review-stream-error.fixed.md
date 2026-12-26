- **bundle-memory, Memory Review on Anthropic Messages:** an `error` event the
  provider sends inside a private round's stream (an overload, an API error)
  is now classified by membrane, as an ordinary turn's is, so a transient one
  is sent again under the pass's two resends instead of ending the pass
  (`reader-provider-error-event`). An `error` event after the answer's
  `message_delta` still fails the round for good, and none of its text is
  logged or printed.
- A private round's answer is read by membrane; what the host adds before it
  (completion proof, event grammar, silent SDK log, byte and time bounds) is
  one shared, smaller reader for Anthropic Messages and OpenAI Responses. Its
  separate limits on one line, one event and the number of blocks are gone:
  the 32 MiB bound on the whole response covers them.
