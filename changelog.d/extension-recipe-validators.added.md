- **Extension authors:** `api.registerRecipeValidator(validate)` lets an
  extension check its own `config`, and how it fits the rest of the recipe,
  with no check of it in the host's recipe code. `validate` gets the recipe,
  the entry's name and `config` (as loaded and as written, before `${NAME}`
  substitution), the agent's model and its requests' `max_tokens`, and
  returns a fault or nothing. A fault in the operator's recipe refuses the
  start; one in the recipe with a resident's own setting leaves that setting
  unused. Extensions now load right after the recipe is read, before a
  resident's own settings are applied.
