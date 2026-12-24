- A transient provider failure in a private Memory Review round no longer ends
  the pass at once. The failed round alone is sent again on membrane's retry
  schedule (from `agent.retry`; by default three sends, or five for a rate
  limit). A refusal, a non-retryable error, a timeout or a stated retry-after
  wait is not retried. Gap Review requests already had membrane's own retry.
