- `mcpl_deploy` with `merge: true` changes only the given fields of a server, the recipe's included: its token and everything else
  that the agent doesn't name stay, and follow the recipe when an update changes it. With only `id` it loads the server as it is
  defined, such as a recipe's that was unloaded. `reset` takes single changes of the agent's out again.
- A running server that doesn't connect with changed settings goes back to its last working ones by itself, and the answer says why.
  At a start, a server of the recipe's that doesn't connect with the agent's changes runs as the recipe defines it.
- `mcpl_deploy` answers with the new tools and how to call them in the same turn. `mcpl_list` shows what a deploy can change: the
  names of the environment variables, with folders' paths, and the feature-set and tool lists.
- **Extensions:** a tool isolation can return `admitServer`, which takes or refuses each connector of the agent's own. It sees the
  operator's servers alone; without `admitServer` the agent's are left out. `overlayFile` names another file for them.
- An agent that may change its settings and connectors reads so in the description of `lifecycle--restart`, which its tool list
  always shows. That tool now says too that a restart starts no turn.
