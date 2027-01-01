// gitPublication over a bundle that was published to (refs/okfy/epoch) while the conversation that did it is not there: no
// empty one is begun in its place. A real mock Host from the sample pilot recipe, with a stand-in memory connector, over a
// fictional bundle in a real Git repository. No provider, OKFy, network or credentials.
import { PROGRAMS } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { BundleMemoryStrategy } from '../extensions/bundle-memory/strategy.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/types.js';
import { startSession } from '../src/session-start.js';
import { Place } from './fixtures/reselect-host.js';

const extension = join(import.meta.dir, '../extensions/bundle-memory');
const LOST = 'an earlier conversation published to this memory bundle (refs/okfy/epoch), and its Chronicle is not here';
let at: Place;
let bundle: string;
const git = (...args: string[]) => execFileSync('git', ['-C', bundle, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
  encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...PROGRAMS, HOME: at.root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
/** What a first publication leaves, as far as the Host reads it. */
function published() {
  at.write('epoch', { attempt: crypto.randomUUID(), epoch: '0'.repeat(40), outcome: 'published', commit: git('rev-parse', 'HEAD') });
  git('update-ref', 'refs/okfy/epoch', git('hash-object', '-w', join(at.root, 'epoch')));
}
function recipe(config: object) {
  const value = JSON.parse(fs.readFileSync(join(extension, 'pilots/pilot-recipe.sample.json'), 'utf8')
    .replaceAll('${MEMORY_BUNDLE_PATH}', bundle).replaceAll('${OKFY_MEMORY_COMMAND}', join(at.root, 'memory')));
  value.extensions['bundle-memory'].path = join(extension, 'index.ts');
  Object.assign(value.extensions['bundle-memory'].config, config);
  at.write('recipe.json', value);
}

beforeEach(() => {
  at = new Place();
  bundle = join(at.root, 'bundle');
  at.write('memory', `#!/bin/sh\nexec '${process.execPath}' --no-install --no-env-file '${join(import.meta.dir, 'fixtures/fake-memory-server.mjs')}' "$@"\n`);
  fs.chmodSync(join(at.root, 'memory'), 0o700);
  fs.cpSync(join(extension, 'pilots/dna'), join(bundle, 'dna'), { recursive: true });
  for (const dir of ['core', 'meta']) fs.mkdirSync(join(bundle, dir));
  at.write('bundle/core/pier.md', '---\ntype: Memory\ntitle: Pier\ndescription: Fictional.\n---\n\nThe pier is fictional.\n');
  at.write('bundle/meta/memory.jsonl', '');
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'Synthetic seed');
  recipe({ gitPublication: true });
});
afterEach(() => at.remove());

describe('a Host that starts with no conversation', () => {
  test('a fresh install, whose bundle was never published to, begins one; with it the same bundle starts again once it is published to', async () => {
    const first = await at.host('A fictional hello');
    expect(first.code, first.err).toBe(0);
    const { id } = at;
    published();
    const second = await at.host('/session');
    expect(second.code, second.err).toBe(0);
    expect(second.err).not.toContain(LOST);
    expect([at.id, fs.readdirSync(join(at.data, 'sessions'))]).toEqual([id, [id]]);
  }, 60_000);

  test('over a published bundle it is refused each time, with what to restore, and nothing is made or changed', async () => {
    published();
    const before = at.tree(bundle);
    for (let i = 0; i < 2; i++) {
      const { code, err } = await at.host('A fictional hello');
      expect(code).not.toBe(0);
      expect(err).toContain(LOST);
      expect(err).toContain('restore the data directory (sessions.json and sessions/) of the same resident from a backup that goes with this bundle');
      expect(err).toContain(`Leave the bundle, ${bundle}, and refs/okfy/epoch as they are.`);
      expect([fs.existsSync(at.index), fs.existsSync(join(at.data, 'sessions'))]).toEqual([false, false]);
    }
    expect(at.tree(bundle)).toEqual(before);
  }, 60_000);

  test('a bundle whose repository gives no answer is not taken for a fresh one', async () => {
    fs.renameSync(join(bundle, '.git'), join(at.root, 'elsewhere'));
    const { code, err } = await at.host();
    expect(code).not.toBe(0);
    expect(err).toContain('the memory bundle\'s Git repository could not be read');
    expect(fs.existsSync(at.index)).toBe(false);
  }, 60_000);

  test('without gitPublication nothing is asked', async () => {
    recipe({});
    published();
    const { code, err } = await at.host();
    expect(code, err).toBe(0);
    expect(fs.existsSync(at.index)).toBe(true);
  }, 60_000);
});

test('a first session that an interrupted start left is not finished either, and goes on once it may', () => {
  const data = join(at.root, 'data');
  fs.mkdirSync(data);
  const refuse = () => { throw new Error('may not begin'); };
  expect(() => startSession(data, () => {}, refuse)).toThrow('may not begin');
  expect(fs.readdirSync(data)).toEqual([]);
  // Selected, and lost before its store was installed.
  expect(() => startSession(data, (path) => { if (fs.existsSync(at.index) && !path.includes('.new-')) throw new Error('lost here'); })).toThrow('lost here');
  const before = at.tree();
  expect(() => startSession(data, () => {}, refuse)).toThrow('may not begin');
  expect(at.tree()).toEqual(before);
  let asked = 0;
  const { session } = startSession(data, () => {}, () => { asked++; });
  expect([asked, session.pendingCreation, at.id]).toEqual([1, undefined, session.id]);
  startSession(data, () => {}, refuse);
});

test('an empty Chronicle that is selected already: refused before anything is stored in it; one with the memory state is not', async () => {
  const path = join(at.root, 'store');
  const open = async (store: JsStore) => {
    const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({ bundlePath: bundle, dnaSha256: readDnaManifest(bundle).sha256, gitPublication: true }));
    coordinator.bindRuntime('Synthetic', () => {});
    const strategy = new BundleMemoryStrategy(coordinator, 'synthetic-model');
    try { await strategy.initialize({ store, namespace: 'lost', messageStore: { getAll: () => [] } } as never); } finally { strategy.detach(); }
  };
  published();
  const store = JsStore.create({ path });
  try {
    const before = [store.listStates(), store.currentSequence()];
    await expect(open(store)).rejects.toThrow(LOST);
    expect([store.listStates(), store.currentSequence()]).toEqual(before);
    const epoch = git('rev-parse', 'refs/okfy/epoch');
    git('update-ref', '-d', 'refs/okfy/epoch');
    await open(store);
    git('update-ref', 'refs/okfy/epoch', epoch);
    await open(store);
  } finally { store.close(); }
});
