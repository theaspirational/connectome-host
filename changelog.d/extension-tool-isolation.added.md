- **Extension authors:** `api.registerToolIsolation(isolate)` lets one
  extension decide the agent's connector set and the tools refused at
  dispatch. `isolate(recipe, servers, storePath)` gets the whole resolved
  set (recipe servers, mcpl-servers.json and the agent's overlay) before the
  framework connects anything, and returns `{ servers, denyToolsAtDispatch }`;
  the denials are added to the agent's own, and a throw stops the start. With
  `toolResultDirectory` too, the whole text of cut tool results is kept there
  as files (agent-framework's `toolResultFiles`), for a connector set that has
  a shell to read them.
  Without one nothing changes.
