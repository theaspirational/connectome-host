- **bundle-memory, v1AutoStart: the idle + approaching cache TTL start, on
  the operator's estimate.** Under `v1AutoStart` a Review started by itself
  for one reason only, the window reaching 70% of the context limit. The
  second agreed reason was named in the code and withheld
  (`idleStart: 'cache-expiry-unknown'`): the Host cannot prove which prefix
  a provider cached or when its TTL began. So an agent that went quiet with
  a half-full window was reviewed later, uncached, or not until the window
  filled.

  Two new options, set together, turn that start on:
  `nativeReview.cacheTtlMs` (the provider's cache TTL as the operator
  estimates it) and `nativeReview.cacheTtlMarginMs` (how long before that
  to start; below the TTL). Without them nothing changes.

  With them, below the 70% start, one whole-window pass begins when all of
  these hold:
  - the window has unreviewed rows;
  - an ordinary turn of this window ended naturally in this process, and
    the time since its last request began is at least TTL minus margin and
    less than TTL;
  - every row of the window is known to have been read or written by that
    turn or to be the agent's own output;
  - no pass was started yet for that turn.

  What counts as such a turn: the agent framework's answered-request
  receipt (`noteAnsweredRequest`), which it gives a strategy only when a
  turn's stream ended with `end_turn` or `stop_sequence`. A call that was
  refused, cut at the output limit, failed or aborted reports its usage
  like any other, and does not start or renew the count. Nor does a stored
  message, a wake, a keepalive or a Review round. The request's start is
  the moment it passed the Host's pack guard, just before transport, so a
  long reply does not move the estimated expiry.

  Known: a row the receipt names as carried whole by the turn's opening
  request, still stored as that compile read it; the agent's own output
  (its participant, and the framework's stamp `metadata.ownRowOf` saying
  the agent's own turn stored it); or a row of the turn's own tool exchange
  (the same stamp, stored after that compile and before the receipt came,
  tool results only, each answering a call the agent made in that span). A
  row holding only blank text is never sent and is ignored. Any other row
  makes the start wait (`cache-ttl-input-waiting`): input stored after the
  turn or while it ran, a row that request left out and that is visible
  now, a row changed since, a row mixing a tool result with text, a tool
  result stored by anything but that turn, or the input of a later turn
  that did not end naturally. A row's place in the sequence and its form
  are not taken as evidence. So the Review request is the last ordinary
  request, that turn's own rows and the Review instruction, nothing else.
  The next ordinary turn reads the waiting input and starts a new count.
  The 70% start does not wait for this.

  After a restart there is no turn to count from, so nothing starts until
  one has ended naturally. Once the estimated TTL has passed nothing starts
  either: no cache is left to save, and the 70% start still stands. A pass
  that fails is not started again for the same turn.

  The pass is the ordinary whole-window pass (the same request, hold,
  ceiling and credit) and is announced as `idle-cache-ttl`, a reason the
  notices and the WebUI already knew. `getV1IdleStartFact()` and the
  assessment's `idleStart` say where the start stands:
  `cache-expiry-unknown` (not configured), `cache-ttl-no-request`,
  `cache-ttl-pending`, `cache-ttl-due`, `cache-ttl-input-waiting`,
  `cache-ttl-passed`, `cache-ttl-used`.

  It is an estimate, not a measurement. A wrong figure starts a paid Review,
  and moves the window, earlier than the context limit would have, or reads
  the window uncached; it does not change what is credited. A cache hit is
  not checked. The framework's maintenance interval is 5 s by default, so a
  margin of a minute leaves room for the pass to send its first round.

  `nativeReview.idleDelayMs` is unchanged: under `v1AutoStart` it still
  starts nothing.
