- **Tool authors:** `loadRecipeFileText` (recipe.ts), `loadMcplServersText`
  and `readAgentOverlayText` (mcpl-config.ts) load a recipe, an
  `mcpl-servers.json` or an agent overlay from text a caller has already
  read, with the same parse and path resolution as the file loaders, so a
  tool that hashes or checks a file loads exactly the bytes it checked.
