- **`preflight-bundle-memory-check.ts --admission-only` admits an agent that
  keeps no bundle.** With `agent.strategy.type: "autobiographical"` and no
  `extensions` in the recipe it checks the recipe, the data directory and the
  server files, and says that there is no memory bundle. Without the flag such
  a recipe is refused as before.
