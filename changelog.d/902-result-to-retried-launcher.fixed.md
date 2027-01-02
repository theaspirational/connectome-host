- When a subagent's attempt fails and its run is retried, an attempt that is
  running when the result of a subagent launched by an earlier one comes is now
  given a copy of it, which its next request after a tool call normally carries
  (#902). Before, it didn't see the result. The result itself goes where it did:
  it is held for the attempt that ended, or goes to the agent above if the inner
  subagent was itself retried, or got its slot, after that end.
