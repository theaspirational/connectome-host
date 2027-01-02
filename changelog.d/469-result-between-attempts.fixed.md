- When a subagent's attempt fails and its run is retried, each later attempt
  now starts with the results held for the earlier ones: those that came, after
  an attempt had ended, from subagents it launched (#469). Before, the run
  didn't see them. They stay held too, so they can be adopted as before, and
  `subagent--list` still counts them once the run has read them.
