- When a subagent's attempt fails and its run is retried, the run now gets the
  results that come after that attempt from the subagents it launched (#469).
  One that comes while no attempt is running, in a rate-limit cooldown or
  before a retry, waits in memory and is in the next attempt's first request.
  If that attempt fails too, the one after it is given the result again.
  Before, such a result was held as mail for the attempt that had ended, or,
  from a subagent that was itself retried or never started, went to the agent
  above the run. If the run ends without completing, if it completes before
  reading the result, or if the host is stopped, the result goes where it went
  before.
