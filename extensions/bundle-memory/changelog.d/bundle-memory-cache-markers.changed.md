- **bundle-memory: on Claude, the conversation is cached, not only the tools
  and the system prompt.** Bundle Memory rendered its window without cache
  markers, so the first request of each turn, and each request of a Review,
  could reuse only those two; later tool rounds of a turn were cached by
  membrane's own floating marker, as they still are. Its requests now carry the markers context-manager's own
  windowed strategy places (`planCacheMarkers`): the end of the prefix shared
  with the previous turn's request, and the end of this one. A Memory Review's
  request is marked the same way at the end of the window it reads, not in its
  private suffix, and leaves the next turn's markers as they would have been.

  membrane marks the tools and the system prompt only in a request with no
  marker on its messages, so those are now cached as part of the conversation.
  The first request after the window moves therefore writes them again.
  Requests to OpenAI are unchanged. Needs a context-manager that exports
  `planCacheMarkers`.
