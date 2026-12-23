/**
 * Recipe extensions' recipe validators (extensions.ts registerRecipeValidator,
 * extensionRecipeFault): an extension checks its own config, and how it fits
 * the rest of the recipe, so the host's recipe checks name no extension.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { substituteEnvVars, validateRecipe, type Recipe, type RecipeOrigin } from '../src/recipe.js';
import { checkOwnSettings, startOwnSettings, type OperatorRecipe } from '../src/own-settings.js';
import { emptyExtensionRegistry, loadExtensions, type RecipeValidator, type RecipeValidatorContext } from '../src/extensions.js';
import { extensionRecipeFault as faultFor } from '../src/extension-recipe-check.js';

const MODEL = 'claude-opus-4-6';
const extensionRecipeFault = (registry: Parameters<typeof faultFor>[0], recipe: Recipe, origin: RecipeOrigin, model = MODEL) =>
  faultFor(registry, recipe, origin, model);

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

/** An operator's recipe whose extensions are `validators`, each a module that registers the validator its body builds. */
async function hostWith(document: Record<string, unknown>, validators: Record<string, string>, env: Record<string, string> = {}) {
  const dir = tempDir('ext-validator-');
  const extensions = Object.fromEntries(Object.entries(validators).map(([name, body]) => {
    const path = join(dir, `${name}.mjs`);
    writeFileSync(path, `export function register(api) { api.registerRecipeValidator(${body}); }`);
    const written = (document.extensions as Record<string, { config?: unknown }> | undefined)?.[name];
    return [name, { kind: 'module', path, ...(written?.config !== undefined ? { config: written.config } : {}) }];
  }));
  const written = {
    name: 'Validated', ...document,
    agent: { name: 'v', model: 'claude-opus-4-6', systemPrompt: 'hi', ...(document.agent as object) }, extensions,
  };
  const origin: RecipeOrigin = { kind: 'authored', document: structuredClone(written) };
  const recipe = validateRecipe(substituteEnvVars(written, 'recipe.json', env), origin);
  return { operator: { recipe, origin } as OperatorRecipe, registry: await loadExtensions(recipe) };
}

describe('registerRecipeValidator', () => {
  test('a host without validators finds no fault', () => {
    expect(extensionRecipeFault(emptyExtensionRegistry(), validateRecipe({ name: 'r', agent: { systemPrompt: 'x' } }), { kind: 'literal' }))
      .toBeUndefined();
  });

  test('refuses a validator that is not a function, naming the extension', async () => {
    await expect(hostWith({}, { odd: '"no"' })).rejects.toThrow('extension "odd": registerRecipeValidator requires a function');
  });

  test('refuses a store check that is not a function, naming the extension', async () => {
    await expect(hostWith({}, { odd: '() => undefined); api.registerStoreCheck("no"' }))
      .rejects.toThrow('extension "odd": registerStoreCheck requires a function');
  });

  test("a validator gets the recipe, its entry's name, its config as loaded and as written", async () => {
    const seen: RecipeValidatorContext[] = [];
    (globalThis as { seenByValidator?: RecipeValidatorContext[] }).seenByValidator = seen;
    const { operator, registry } = await hostWith(
      { agent: { maxTokens: 2048 }, extensions: { budget: { config: { limit: '${LIMIT}', note: 'plain' } } } },
      { budget: '(ctx) => { globalThis.seenByValidator.push(ctx); return undefined; }' },
      { LIMIT: '1000' },
    );
    expect(extensionRecipeFault(registry, operator.recipe, operator.origin)).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.recipe).toBe(operator.recipe);
    expect(seen[0]!.name).toBe('budget');
    expect(seen[0]!.config).toEqual({ limit: '1000', note: 'plain' });
    expect([seen[0]!.model, seen[0]!.maxTokens]).toEqual([MODEL, 2048]);
    expect(seen[0]!.writtenConfig).toEqual({ limit: '${LIMIT}', note: 'plain' });
    // A recipe with no written document (the built-in one) gives none; the host passes the model it runs.
    extensionRecipeFault(registry, operator.recipe, { kind: 'literal' }, 'claude-sonnet-4-5');
    expect(seen[1]!.writtenConfig).toBeUndefined();
    expect(seen[1]!.model).toBe('claude-sonnet-4-5');
    delete (globalThis as { seenByValidator?: unknown }).seenByValidator;
  });

  test('the first fault refuses the recipe, naming the extension; a throw is a fault; a fit recipe passes', async () => {
    const budget = `(ctx) => ctx.config.limit < ctx.maxTokens
      ? 'its config.limit ' + ctx.config.limit + ' is below agent.maxTokens ' + ctx.maxTokens + '; raise the limit.'
      : undefined`;
    const strict = '() => { throw new Error("it takes no recipe at all."); }';
    const fit = await hostWith({ agent: { maxTokens: 2048 }, extensions: { budget: { config: { limit: 4096 } } } }, { budget });
    expect(extensionRecipeFault(fit.registry, fit.operator.recipe, fit.operator.origin)).toBeUndefined();
    const unfit = await hostWith({ agent: { maxTokens: 2048 }, extensions: { budget: { config: { limit: 1024 } } } }, { budget, strict });
    expect(extensionRecipeFault(unfit.registry, unfit.operator.recipe, unfit.operator.origin))
      .toBe('Recipe extension "budget" refuses the recipe: its config.limit 1024 is below agent.maxTokens 2048; raise the limit.');
    const thrown = await hostWith({}, { strict });
    expect(extensionRecipeFault(thrown.registry, thrown.operator.recipe, thrown.operator.origin))
      .toBe('Recipe extension "strict" refuses the recipe: it takes no recipe at all.');
    const odd = await hostWith({}, { odd: '() => 42' });
    expect(extensionRecipeFault(odd.registry, odd.operator.recipe, odd.operator.origin))
      .toBe('Recipe extension "odd" refuses the recipe: its validator returned a number');
  });

  test("a resident's own setting that a validator refuses is not used; the others are", async () => {
    const validator: RecipeValidator = ({ recipe }) =>
      recipe.agent.timezone === 'Antarctica/Troll' ? 'it keeps no clock in Antarctica/Troll.' : undefined;
    (globalThis as { timezoneValidator?: RecipeValidator }).timezoneValidator = validator;
    const { operator, registry } = await hostWith({ ownSettings: ['agent.timezone', 'agent.clock'] },
      { clocks: '(ctx) => globalThis.timezoneValidator(ctx)' });
    const dataDir = tempDir('ext-validator-own-');
    mkdirSync(join(dataDir, 'own-settings'));
    writeFileSync(join(dataDir, 'own-settings', 'own.json'), JSON.stringify({ 'agent.timezone': 'Antarctica/Troll', 'agent.clock': false }));
    const more = (recipe: Recipe, origin: RecipeOrigin) => extensionRecipeFault(registry, recipe, origin);

    const checked = checkOwnSettings(operator, dataDir, undefined, more);
    expect(checked.entries.map((entry) => [entry.name, entry.notUsed])).toEqual([
      ['agent.timezone', { kind: 'check', fault: 'Recipe extension "clocks" refuses the recipe: it keeps no clock in Antarctica/Troll.' }],
      ['agent.clock', null],
    ]);
    expect(checked.recipe.agent.timezone).toBeUndefined();
    expect(checked.recipe.agent.clock).toBe(false);
    expect(startOwnSettings(operator, dataDir, more).check.recipe.agent.timezone).toBeUndefined();
    // Without the extension's check, the schema alone takes both.
    expect(checkOwnSettings(operator, dataDir).recipe.agent.timezone).toBe('Antarctica/Troll');
    delete (globalThis as { timezoneValidator?: unknown }).timezoneValidator;
  });
});

describe('a host whose extension validates its recipe', () => {
  const start = async (limit: number) => {
    const root = tempDir('ext-validator-host-');
    writeFileSync(join(root, 'budget.mjs'), `export function register(api) {
      api.registerRecipeValidator(({ config, recipe }) => config.limit < recipe.agent.maxTokens
        ? 'its config.limit ' + config.limit + ' is below agent.maxTokens ' + recipe.agent.maxTokens + '.' : undefined);
    }`);
    writeFileSync(join(root, 'recipe.json'), JSON.stringify({
      name: 'Validator Test',
      agent: { name: 'agent', provider: 'mock', systemPrompt: 'validator test', maxTokens: 2048 },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
      extensions: { budget: { kind: 'module', path: join(root, 'budget.mjs'), config: { limit } } },
    }));
    const child = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'index.ts'), join(root, 'recipe.json')], {
      cwd: root, env: { ...process.env, DATA_DIR: join(root, 'data') }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });
    child.stdin.write('hello\n');
    await child.stdin.end();
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, output: stdout + stderr };
  };

  test('a recipe it refuses stops the start with its fault; one it takes starts', async () => {
    const refused = await start(1024);
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain('Recipe extension "budget" refuses the recipe: its config.limit 1024 is below agent.maxTokens 2048.');
    const taken = await start(4096);
    if (taken.code !== 0) throw new Error(`the host exited ${taken.code}:\n${taken.output}`);
    expect(taken.output).not.toContain('refuses the recipe');
  }, 60_000);
});
