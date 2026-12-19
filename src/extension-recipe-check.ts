/**
 * Recipe extensions' recipe validators (extensions.ts registerRecipeValidator)
 * run over a recipe: at start over the operator's recipe, and over the recipe
 * with each of a resident's own settings (own-settings.ts).
 */

import type { ExtensionRegistry } from './extensions.js';
import type { Recipe, RecipeOrigin } from './recipe.js';
import { effectiveMaxTokens } from './recipe-fit.js';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The first fault the registry's recipe validators find in `recipe`, as one
 * message that names the extension, or undefined when each passes it.
 * `origin` gives each validator its entry's `config` as written, and `model`
 * is the model the agent runs (index.ts resolveModel).
 */
export function extensionRecipeFault(
  registry: ExtensionRegistry,
  recipe: Recipe,
  origin: RecipeOrigin,
  model: string,
): string | undefined {
  for (const { extensionName, validate } of registry.recipeValidators) {
    const entry = recipe.extensions?.[extensionName];
    const written = origin.kind === 'authored' && isPlainObject(origin.document) && isPlainObject(origin.document.extensions)
      ? origin.document.extensions[extensionName] : undefined;
    let fault: unknown;
    try {
      fault = validate({
        recipe,
        name: extensionName,
        config: entry?.config ?? {},
        model,
        maxTokens: effectiveMaxTokens(recipe, model),
        writtenConfig: isPlainObject(written) ? written.config : undefined,
      });
    } catch (err) {
      fault = err instanceof Error ? err.message : String(err);
    }
    if (fault === undefined) continue;
    const text = typeof fault === 'string' && fault.trim() ? fault.trim() : `its validator returned ${typeof fault === 'string' ? 'an empty fault' : `a ${typeof fault}`}`;
    return `Recipe extension "${extensionName}" refuses the recipe: ${text}`;
  }
  return undefined;
}
