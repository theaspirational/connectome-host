/**
 * A context strategy that owns the effective system prompt
 * (`ownsSystemPrompt: true`, framework-agent-config.ts): the agent gets an
 * empty system prompt, and a recipe's own systemPrompt is refused rather than
 * sent beside the strategy's prompt sources.
 */
import { expect, test } from 'bun:test';
import type { ContextStrategy } from '@animalabs/agent-framework';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import { validateRecipe } from '../src/recipe.js';

const owning = { name: 'owning', ownsSystemPrompt: true } as unknown as ContextStrategy;
const other = { name: 'other' } as unknown as ContextStrategy;

test('a strategy that owns the system prompt gets an empty one', () => {
  const recipe = validateRecipe({ name: 'r', agent: { systemPrompt: '' } });
  expect(buildFrameworkAgentConfig(recipe, 'a', 'claude-opus-4-6', owning).systemPrompt).toBe('');
});

test("a recipe's own systemPrompt is refused under such a strategy, and kept under another", () => {
  const recipe = validateRecipe({ name: 'r', agent: { systemPrompt: 'Recipe rules' } });
  expect(() => buildFrameworkAgentConfig(recipe, 'a', 'claude-opus-4-6', owning)).toThrow(/owns the effective system prompt/);
  expect(buildFrameworkAgentConfig(recipe, 'a', 'claude-opus-4-6', other).systemPrompt).toBe('Recipe rules');
});
