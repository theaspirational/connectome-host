- **Operators with an `mcpl-servers.json`, and recipe authors whose recipe names
  a server from it:** settings of such a server that the host dropped without a
  word now apply, from the file and from the recipe's entry, which wins:
  `disabledCapabilities`, `requestTimeoutMs`, `protocol`, `credentialRequired`,
  `tokenTransport` and `autofetch`. `url`, `transport`, `token` and
  `access` now work in the file too; before, only the recipe's entry could set
  them. **Who needs to act:** whoever has one of these on such a server. Before
  the upgrade, look at each entry of the file that a recipe names, and at the
  recipe's entry for it (#901):
  - `disabledCapabilities` takes away what it lists, such as hooks, channels or
    push events that the server has used until now. Remove what the server
    should keep.
  - `requestTimeoutMs` replaces the 60 s limit. A short one abandons tool calls
    that used to finish, and `0` turns the limit off, except on a modern server
    (an http(s) `url`, or `"protocol": "modern"`), which is refused with a `0`.
  - An entry with both `command` and `url` needs a `transport`. Before, it ran
    its command; without a `transport`, agent-framework now refuses the server.
    It also refuses settings that don't fit together, such as `protocol` on a
    `url` server, or `credentialRequired` without `"tokenTransport": "header"`
    or beside a `token`. The start goes on without a refused server and says why.
  - The file's `token` or `access` is now used for the server's `url`, also for
    one that only the recipe's entry gives. It isn't used where the recipe's
    entry gives a credential of its own, or a `url` other than the file's. An
    `access` that names a home this host doesn't have stops the start.
  - Each entry that the recipe names gets the checks of a recipe's own server.
    A setting of the wrong kind, a `null` included, stops the start with a line
    that names it. Correct it, or leave the key out.
  - `scopes` is passed on too, but agent-framework doesn't enforce it: it says
    so in the log, and it refuses a modern server that has a `whitelist` there.
  - Code that imports `ServerFileEntry` or `LoadedServerConfig` from
    `src/mcpl-config.ts`: `command` is now optional, since an entry can have a
    `url` instead.

  One line at start now names each setting still ignored on such a server:
  `allowHostCommands` and `enabledCapabilities`, which only a server the recipe
  defines itself takes, `tokenCommand` in the file, `command`, `args` and `env`
  in the recipe's entry, and keys the host doesn't know. `/mcp add` with a
  command over a `url` entry removes its url settings and names them.
  File entries that no recipe names are no longer checked, so a malformed
  setting in one no longer stops the start.
  **Unchanged:** servers that the recipe defines itself, and the agent's own
  overlay.
