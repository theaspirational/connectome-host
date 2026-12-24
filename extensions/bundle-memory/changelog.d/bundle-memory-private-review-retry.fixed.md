- A transient provider failure in a private Memory Review round no longer ends
  the pass at once. The failed round alone is sent again on membrane's retry
  schedule (from `agent.retry`), at most two resends in a whole pass, rate
  limits included; membrane's policy may allow fewer. A refusal, a
  non-retryable error, a timeout or a stated retry-after wait is not retried,
  and with `nativeReview.v1SnapshotBeside` (on a framework that admits a round
  beside a turn) no round that reached its transport is sent again. The bound
  covers these resends only. Separate, and unchanged: a Gap Review request's
  own membrane retry, the framework's provider waits and holds, and the
  Host's later passes and Gap Review tries.
