- An agent with bundle-memory can have `modules.mcplAdmin` and `modules.selfRestart`: it adds, changes and restarts its own connectors
  and restarts its Host. Its connectors need no `ordinaryConnectors` entry. Kept from them are the names that begin with `memory`, the
  paths of the memory folders and session stores, and the capabilities `contextHooks` and `inferenceRequest`. A connector is a
  program of the Host's user, so this gives the agent what a shell gives it. They are kept in `own-connectors.json` in the working
  directory, since a release before this one refuses to start over an entry in `mcpl-servers.agent.json`.
- The check before a start (`preflight-bundle-memory`) no longer reads the agent's overlay: a start leaves out what it can't use of
  it. `overlay-not-regular` is gone.
