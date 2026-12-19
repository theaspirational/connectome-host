/**
 * The text forms of the recipe, servers-file and overlay loaders: a caller
 * that has already read a file (to hash it, or to read it once) loads what it
 * read, with the same parse and path resolution as the file loaders.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRecipeDetailed, loadRecipeFileText } from '../src/recipe.js';
import { loadMcplServers, loadMcplServersText, readAgentOverlayFile, readAgentOverlayText, MCPL_SERVERS_FILE_NAME } from '../src/mcpl-config.js';

const dir = mkdtempSync(join(tmpdir(), 'loaders-text-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('a recipe loaded from its text is the one loaded from its file', async () => {
  const path = join(dir, 'recipe.json');
  writeFileSync(path, JSON.stringify({ name: 'r', agent: { systemPrompt: 'hi' }, extensions: { e: { kind: 'module', path: './e.ts' } } }));
  const fromFile = await loadRecipeDetailed(path, { fetchSystemPrompt: false });
  const fromText = await loadRecipeFileText(path, readFileSync(path, 'utf-8'), { fetchSystemPrompt: false });
  expect(fromText.recipe).toEqual(fromFile.recipe);
  expect(fromText.recipe.extensions!.e!.path).toBe(join(dir, 'e.ts'));
  await expect(loadRecipeFileText(path, '{ "name": "secret-in-text"')).rejects.toThrow(`${path} isn't valid JSON`);
});

test('a servers file and an overlay read as text load as the files do; absent text is an absent file', () => {
  const servers = join(dir, MCPL_SERVERS_FILE_NAME);
  writeFileSync(servers, JSON.stringify({ mcplServers: { one: { command: './run', args: ['./a'] } } }));
  expect(loadMcplServersText(servers, readFileSync(servers, 'utf-8'))).toEqual(loadMcplServers(servers));
  expect(loadMcplServersText(servers, undefined)).toEqual([]);
  const overlay = join(dir, 'overlay.json');
  writeFileSync(overlay, JSON.stringify({ mcpServers: {} }));
  expect(readAgentOverlayText(overlay, readFileSync(overlay, 'utf-8'))).toEqual(readAgentOverlayFile(overlay));
  expect(readAgentOverlayText(overlay, undefined)).toEqual({ servers: {}, otherKeys: [], notes: [] });
});
