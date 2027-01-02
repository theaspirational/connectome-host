#!/usr/bin/env bun
/**
 * Prints every Memory Review text that a recipe can set under the bundle-memory
 * extension's `config.prompts`, as the JSON object a recipe would hold, so an
 * operator can copy one key and reword it. Placeholders such as {maxChars}
 * are filled by the Host; a recipe text may use only the placeholders its
 * default uses, and some texts must keep certain words (the Host refuses the
 * recipe otherwise).
 *
 *   bun extensions/bundle-memory/scripts/bundle-memory-prompts.ts                 the Host's texts
 *   bun extensions/bundle-memory/scripts/bundle-memory-prompts.ts recipe.json     the texts that recipe's
 *                                                        bundle-memory entry gets
 *
 * With a recipe it reads the file only: it starts nothing, substitutes no
 * environment variables and checks the recipe's texts as the Host would. The
 * keys the recipe overrides are listed on stderr. To write the Host's texts into a
 * recipe, or to check those of one: scripts/recipe-texts.ts of the Host.
 *
 * Exit status: 0 printed; 2 usage; 3 the recipe's prompts are refused.
 */
import { readFileSync } from 'node:fs';
import { isBundleMemoryExtensionEntry, WITH_SUMMARIES } from '../recipe-checks.js';
import {
  hostTexts,
  nestedReviewPrompts,
  resolveReviewPrompts,
} from '../review-prompts.js';

function recipePrompts(path: string): unknown {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const extensions = raw?.extensions;
  if (!extensions || typeof extensions !== 'object' || Array.isArray(extensions)) return undefined;
  for (const [name, entry] of Object.entries(extensions as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (!isBundleMemoryExtensionEntry(name, entry as Record<string, unknown>)) continue;
    const config = (entry as Record<string, unknown>).config;
    if (config && typeof config === 'object' && !Array.isArray(config)) return (config as Record<string, unknown>).prompts;
  }
  return undefined;
}

const args = process.argv.slice(2);
if (args.length > 1 || args[0] === '--help' || args[0] === '-h') {
  console.error('usage: bun extensions/bundle-memory/scripts/bundle-memory-prompts.ts [recipe.json]');
  process.exit(2);
}

let overrides: Readonly<Record<string, string>> = {}, summaries = false;
if (args[0]) {
  try {
    summaries = JSON.parse(readFileSync(args[0], 'utf8'))?.agent?.strategy?.type === WITH_SUMMARIES;
    overrides = resolveReviewPrompts(recipePrompts(args[0])) ?? {};
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(3);
  }
  const host = hostTexts(summaries), keys = Object.keys(overrides).filter(key => overrides[key] !== host[key]).sort();
  console.error(keys.length > 0 ? `recipe overrides: ${keys.join(', ')}` : 'recipe overrides no Review text');
}

console.log(JSON.stringify({ prompts: nestedReviewPrompts({ ...hostTexts(summaries), ...overrides }) }, null, 2));
