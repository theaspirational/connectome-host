- **An agent can change its own code** (`modules.ownCode`, off by default): it edits a copy of the host, agent-framework and
  context-manager, submits it with `own-code--change`, and the host restarts into the sealed build once a person has looked at the
  change and said yes. The released program is never changed, and it starts again by itself when a build doesn't start, ends by
  itself, isn't confirmed by the agent within 15 minutes, or was made for an older release. Needs an installer that starts the host
  through `src/own-code/start.ts`, as connectome-kitchen does. See docs/own-code.md.
