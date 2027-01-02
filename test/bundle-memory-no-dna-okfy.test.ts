// The memory of a new agent, which has no dna/ and no core/ yet, with the real Host, Chronicle, OKFy and Git: a Review writes the
// first rule, with the line that says who gave it, and the agent has it from then on and after a restart.
// Runs only with OKFY_PUBLICATION_PYTHON (fixtures/publication-world.ts). All data is fictional. No provider, network or credentials.
import './bundle-memory-host.js';
import { afterEach, expect, test } from 'bun:test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { HAS_OKFY, doc, makeWorld, reopens, type World } from './fixtures/publication-world.js';

let w: World | undefined;
afterEach(async () => { await w?.end(); w = undefined; });

const RULE = 'Push to `next`, never to `main`. Run the checks locally.\n' +
  '[said Ada 2026-12-31 · why: a release went out untested · only: project Harbor · recheck]\n\n' +
  'Name the folders before you search a disk.\n[own lesson 2026-12-31 · why: one search ran for two minutes · recheck]';

test.skipIf(!HAS_OKFY)('a memory with no dna/ and no core/: the first rule is written, signed, and is there after a restart', async () => {
  w = makeWorld();
  w.seed({ 'notes/first': 'First.' });
  rmSync(join(w.bundle, 'dna'), { recursive: true });
  rmSync(join(w.bundle, 'core'), { recursive: true, force: true });
  w.git('add', '-A');
  w.git('commit', '--no-verify', '-qm', 'As a new agent is made');
  const recipe = JSON.parse(readFileSync(w.recipe, 'utf8')), { config } = recipe.extensions['bundle-memory'];
  config.dnaSha256 = readDnaManifest(w.bundle).sha256;
  config.prompts = { corePreamble: '# How you work\nA synthetic rule of the system.\n\n# Core memory\nSynthetic.' };
  writeFileSync(w.recipe, JSON.stringify(recipe));

  const host = await w.startHost();
  const seen = await w.review(host, 'first', [{ path: 'core/releases', content: doc('releases', RULE) }]);
  expect(seen).toMatchObject({ outcomes: ['credited'], stop: null, outstanding: 0, fault: null });
  expect(w.read('core/releases.md')).toContain(RULE);
  expect([w.exists('dna'), w.git('status', '--porcelain')]).toEqual([false, '']);
  await host.stop();
  await reopens(w, seen);
}, 120_000);
