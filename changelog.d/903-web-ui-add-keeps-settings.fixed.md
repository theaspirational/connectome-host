- **Web UI:** "+ add" with the id of a server that `mcpl-servers.json` already
  has no longer throws the entry's other settings away, such as `env`,
  `toolPrefix`, `disabledTools` or `reconnect` (#903). As with `/mcp add`, it
  replaces the command and args, and removes a `url` server's url settings.
  `env` and `toolPrefix` change only when the form has them: a filled-in `env`
  replaces the whole block, and the names it drops are listed. The chat now
  says that an existing server was updated.
