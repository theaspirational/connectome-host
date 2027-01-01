import { describe, test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateRecipe } from '../src/recipe.js';

function recipeWith(cacheKeepalive?: unknown, cacheTtl?: unknown) {
  return {
    name: 'keepalive-test',
    agent: {
      systemPrompt: 'sys',
      ...(cacheTtl !== undefined && { cacheTtl }),
      ...(cacheKeepalive !== undefined && { cacheKeepalive }),
    },
  };
}

/** The adapter the host builds for an Anthropic agent with these keepalive settings. */
function hostAdapterFor(cacheKeepalive?: unknown): { adapter: string; on: boolean } {
  const dir = mkdtempSync(join(tmpdir(), 'keepalive-default-'));
  try {
    const { name, agent } = recipeWith(cacheKeepalive);
    const path = join(dir, 'recipe.json');
    writeFileSync(path, JSON.stringify({
      name, agent: { ...agent, name: 'main', provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' }, modules: {}, mcpServers: {},
    }));
    const result = Bun.spawnSync([
      process.execPath, '--preload', resolve(import.meta.dir, 'capture-keepalive-create.preload.ts'),
      resolve(import.meta.dir, '../src/index.ts'), path,
    ], {
      cwd: dir,
      env: {
        PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, DATA_DIR: join(dir, 'data'), CONNECTOME_UPDATE_CHECK: '0',
        ANTHROPIC_API_KEY: 'sk-test-keepalive', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
      },
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 15_000,
    });
    const line = result.stdout.toString().split('\n').find((l) => l.startsWith('KEEPALIVE_CAPTURE='));
    if (!line) throw new Error(`create() not reached (exit ${result.exitCode}): ${result.stderr}`);
    return JSON.parse(line.slice('KEEPALIVE_CAPTURE='.length));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the keepalive of the adapter the host builds', () => {
  test('is on when the recipe omits cacheKeepalive, or tunes it without enabled', () => {
    expect(hostAdapterFor()).toEqual({ adapter: 'LoggingAnthropicAdapter', on: true });
    expect(hostAdapterFor({ maxIdleHours: 12 })).toEqual({ adapter: 'LoggingAnthropicAdapter', on: true });
  }, 40_000);

  test('is off when the recipe turns it off', () => {
    expect(hostAdapterFor({ enabled: false })).toEqual({ adapter: 'LoggingAnthropicAdapter', on: false });
  }, 20_000);
});

describe('recipe agent.cacheKeepalive validation', () => {
  test('omitting it is valid, and leaves it unset', () => {
    expect(validateRecipe(recipeWith()).agent.cacheKeepalive).toBeUndefined();
  });

  test('accepts an explicit opt-out', () => {
    const r = validateRecipe(recipeWith({ enabled: false }));
    expect(r.agent.cacheKeepalive?.enabled).toBe(false);
  });

  test('accepts sane tuning', () => {
    const r = validateRecipe(recipeWith({ maxIdleHours: 12, refreshAfterMinutes: 50 }));
    expect(r.agent.cacheKeepalive?.maxIdleHours).toBe(12);
    expect(r.agent.cacheKeepalive?.refreshAfterMinutes).toBe(50);
  });

  test('rejects a refresh interval at or past the 1h TTL (every poke would be a cache WRITE)', () => {
    expect(() => validateRecipe(recipeWith({ refreshAfterMinutes: 60 }, '1h'))).toThrow(/less than the "1h" cache TTL/);
    expect(() => validateRecipe(recipeWith({ refreshAfterMinutes: 90 }, '1h'))).toThrow(/less than the "1h" cache TTL/);
  });

  test('rejects a refresh interval at or past the 5m TTL', () => {
    expect(() => validateRecipe(recipeWith({ refreshAfterMinutes: 45 }, '5m'))).toThrow(/less than the "5m" cache TTL/);
    expect(validateRecipe(recipeWith({ refreshAfterMinutes: 4 }, '5m')).agent.cacheKeepalive?.refreshAfterMinutes).toBe(4);
  });

  test('rejects non-positive and non-numeric values', () => {
    expect(() => validateRecipe(recipeWith({ refreshAfterMinutes: 0 }))).toThrow(/positive number/);
    expect(() => validateRecipe(recipeWith({ refreshAfterMinutes: '45' }))).toThrow(/positive number/);
    expect(() => validateRecipe(recipeWith({ refreshAfterMinutes: JSON.parse('-1e309') }))).toThrow('Recipe agent.cacheKeepalive.refreshAfterMinutes must be a positive number, got -Infinity.');
    expect(() => validateRecipe(recipeWith({ maxIdleHours: -1 }))).toThrow(/positive number/);
    expect(() => validateRecipe(recipeWith({ maxIdleHours: 'lots' }))).toThrow(/positive number/);
  });

  test('rejects a non-object', () => {
    expect(() => validateRecipe(recipeWith('yes'))).toThrow(/must be an object/);
  });
});
