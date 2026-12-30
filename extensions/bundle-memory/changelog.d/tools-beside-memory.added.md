- **bundle-memory: the agent may have every tool of the Host beside this
  memory.** Subagents, readers of tuned-out channels, code execution, lessons
  and their retrieval, fetch, fleet, identity and the rest are no longer
  refused. The request guard tells the agent it belongs to from the others: a
  fork goes on under the same pack, a worker under its own prompt, both may read
  the notes and the timeline and neither writes or is reviewed. What is still
  refused says why: `conversations`, `modules.setup`, `modules.selfUpdate`,
  `agent.toolPresentation`, another place for the reminders, and
  `modules.instructions` in the system text.
  `modules.fleet` gives what a shell gives: see the pilot's README.
- **bundle-memory: subagents and forks compact by context-manager's
  `CompactingStrategy`** instead of the default fold hierarchy, so that a long
  task does not end at the context limit. The task stays word for word. It
  begins at 80% of the agent's own room for messages, and for a fork born with
  nearly that much just under the whole room. No setting is added.
  `subagent--fork` now begins
  with exactly the agent's request (tools, system text, messages, reasoning
  settings), so that it reads the agent's cache. A subagent that an earlier
  version started resumes with the strategy it had.
- **Existing agents with `modules.wake.judge`:** the judge's request was refused
  by the request guard, which made every message wake the agent. It now goes
  out, so the judge decides as the recipe says.
