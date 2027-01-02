- `bun scripts/recipe-texts.ts recipe.json` writes every text that the Host says
  to the model by itself into a recipe, in the order in which the agent meets
  them, so that a person can read and reword them there. With `--check` it
  changes nothing and fails where the recipe has others. `subconscious.voice` of
  a `reader: 'forks'` may be left out: the Host has its words.
- `modules.instructions` without a `header` names the file in its heading where
  that one is in the agent's own folder `files`.
