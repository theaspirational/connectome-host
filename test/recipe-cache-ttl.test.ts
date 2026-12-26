import { describe, test, expect } from 'bun:test';
import { DEFAULT_RECIPE, validateRecipe } from '../src/recipe.js';

function recipeWithCacheTtl(cacheTtl?: unknown) {
  return {
    name: 'ttl-test',
    agent: {
      systemPrompt: 'sys',
      ...(cacheTtl !== undefined && { cacheTtl }),
    },
  };
}

describe('recipe agent.cacheTtl validation', () => {
  test('the shipped default recipe explicitly uses "1h"', () => {
    expect(DEFAULT_RECIPE.agent.cacheTtl).toBe('1h');
  });

  test('accepts "5m"', () => {
    expect(validateRecipe(recipeWithCacheTtl('5m')).agent.cacheTtl).toBe('5m');
  });

  test('accepts "1h"', () => {
    expect(validateRecipe(recipeWithCacheTtl('1h')).agent.cacheTtl).toBe('1h');
  });

  test('defaults unset cacheTtl to "1h"', () => {
    expect(validateRecipe(recipeWithCacheTtl()).agent.cacheTtl).toBe('1h');
  });

  test('rejects a typo\'d TTL at load time', () => {
    expect(() => validateRecipe(recipeWithCacheTtl('1hr'))).toThrow('Recipe agent.cacheTtl must be "5m", "30m" or "1h", got "1hr".');
    expect(() => validateRecipe(recipeWithCacheTtl('60m'))).toThrow(/cacheTtl/);
    expect(() => validateRecipe(recipeWithCacheTtl(3600))).toThrow(/cacheTtl/);
  });

  test('takes "30m" for the OpenAI providers alone', () => {
    const base = recipeWithCacheTtl('30m') as { agent: Record<string, unknown> };
    for (const provider of ['openai-responses', 'openai-codex'])
      expect(validateRecipe({ ...base, agent: { ...base.agent, provider, model: 'gpt-6-sol' } }).agent.cacheTtl).toBe('30m');
    expect(() => validateRecipe(base)).toThrow('for agent.provider "openai-responses" or "openai-codex" (got provider "anthropic", the default); use "5m" or "1h".');
    expect(() => validateRecipe({ ...base, agent: { ...base.agent, provider: 'bedrock' } })).toThrow('got provider "bedrock"');
  });
});
