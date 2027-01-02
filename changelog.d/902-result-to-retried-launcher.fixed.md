- When a subagent's attempt fails and its run is retried, the results of
  subagents that an earlier attempt launched now reach the run in two more
  cases (#902). One that comes while a later attempt is running is given to that
  attempt, which wakes for it; before, it was only held. One whose own run was
  retried, or first got a slot, after the launching attempt had ended goes to
  the run that launched it while that run goes on; before, it went to the agent
  above. Both stay held too, like those that come between two attempts (#469).
  Such a retried subagent also stays in its launcher's tree, so cancelling the
  launcher stops it, as it stops one that wasn't retried.
