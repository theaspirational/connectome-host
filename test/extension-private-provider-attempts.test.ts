/**
 * ExtensionApi.usePrivateProviderAttempts: an extension gets the host's own
 * private provider attempts (private-provider-attempt.ts), the scope the
 * host's log wrappers read, and declares that it runs them.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Membrane, MockAdapter } from '@animalabs/membrane';
import { validateRecipe } from '../src/recipe.js';
import { loadExtensions, type PrivateProviderAttempts } from '../src/extensions.js';
import {
  currentPrivateProviderAttempt, hostMembraneRegistry, privateSafeProviderError, registerPrivateAttemptView,
} from '../src/private-provider-attempt.js';

const dir = mkdtempSync(join(tmpdir(), 'ext-private-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function load(body: string) {
  const path = join(dir, `ext-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(path, `export function register(api) { ${body} }`);
  return loadExtensions(validateRecipe({ name: 'r', agent: { systemPrompt: 'x' }, extensions: { e: { kind: 'module', path } } }));
}

test('an extension that never asks runs no private attempts', async () => {
  expect((await load('')).privateProviderAttempts).toBe(false);
});

test("the attempts an extension gets are the host's own: its scope, its views and its private-safe errors", async () => {
  const seen = globalThis as { attempts?: PrivateProviderAttempts };
  const registry = await load('globalThis.attempts = api.usePrivateProviderAttempts();');
  expect(registry.privateProviderAttempts).toBe(true);
  const attempts = seen.attempts!;

  expect(attempts.current()).toBeUndefined();
  const label = await attempts.run('fixture', async (attempt) => {
    expect(currentPrivateProviderAttempt()).toBe(attempt);
    expect(attempts.current()).toBe(attempt);
    return attempt.label;
  });
  expect(label).toBe('fixture');

  const registered = new Membrane(new MockAdapter(), { registry: hostMembraneRegistry() });
  const other = new Membrane(new MockAdapter());
  expect(registerPrivateAttemptView(registered)).toBe(true);
  expect(attempts.supportsView(registered)).toBe(true);
  expect(attempts.supportsView(other)).toBe(false);

  const marked = attempts.markSafe(new Error('fixed text'));
  expect(privateSafeProviderError(marked)).toBe(marked);
  const safe = attempts.safeError(new Error('provider said something private'));
  expect(safe.message).not.toContain('said something');
  expect(privateSafeProviderError(safe)).toBe(safe);
});
