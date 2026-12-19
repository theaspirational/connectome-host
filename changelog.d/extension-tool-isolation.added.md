- **Extension authors:** `api.registerToolIsolation(isolate)` lets one
  extension decide the agent's connector set and the tools refused at
  dispatch. `isolate(recipe, servers, storePath)` gets the whole resolved
  set (recipe servers, mcpl-servers.json and the agent's overlay) before the
  framework connects anything, and returns `{ servers, denyToolsAtDispatch }`;
  the denials are added to the agent's own, and a throw stops the start.
  Without one nothing changes.
