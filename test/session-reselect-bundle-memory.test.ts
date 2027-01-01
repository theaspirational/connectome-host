import './bundle-memory-host.js';
import { inJson } from './fixtures/programs.js';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { loadExtensions, type StoreCheck } from '../src/extensions.js';
import type { Recipe } from '../src/recipe.js';
import { checkSoleStore } from '../src/session-reselect.js';
import { runBundleMemoryPreflight } from '../extensions/bundle-memory/scripts/preflight-bundle-memory-check.js';
import { MARKER, NOTICE, Place } from './fixtures/reselect-host.js';

// A start with no sessions.json for a Bundle Memory resident: a real mock Host
// from the sample pilot recipe and DNA, with a stand-in memory connector. The
// Host and the preflight must agree on every case.
const extension = join(import.meta.dir, '../extensions/bundle-memory');
const MEMORY = 'agents/PilotAgent/bundle-memory:okfy-state';
const TIMELINE = 'agents/PilotAgent/bundle-memory:v1-timeline';
type State = Record<string, any>;

function recipe(at: Place, config: object = {}) {
  const sample = fs.readFileSync(join(extension, 'pilots/pilot-recipe.sample.json'), 'utf8')
    .replaceAll('${MEMORY_BUNDLE_PATH}', inJson(join(at.root, 'bundle'))).replaceAll('${OKFY_MEMORY_COMMAND}', inJson(join(at.root, 'memory')));
  const value = JSON.parse(sample);
  value.extensions['bundle-memory'].path = join(extension, 'index.ts');
  Object.assign(value.extensions['bundle-memory'].config, config);
  at.write('recipe.json', value);
  at.write('memory', `#!/bin/sh\nexec '${process.execPath}' --no-install --no-env-file '${join(import.meta.dir, 'fixtures/fake-memory-server.mjs')}' "$@"\n`);
  fs.chmodSync(join(at.root, 'memory'), 0o700);
  return value as Recipe;
}

let made: Place;
let at: Place;
let checks: StoreCheck[];
beforeAll(async () => {
  made = new Place();
  recipe(made);
  fs.mkdirSync(join(made.root, 'bundle/.git'), { recursive: true });
  fs.cpSync(join(extension, 'pilots/dna'), join(made.root, 'bundle/dna'), { recursive: true });
  fs.mkdirSync(join(made.root, 'bundle/core'));
  made.write('bundle/core/pier.md', '---\ntype: Memory\ntitle: Pier\ndescription: Fictional.\n---\n\n# Pier\n\nThe pier is fictional.\n');
  const first = await made.host(MARKER);
  expect(first.code, first.err).toBe(0);
  fs.rmSync(made.index);
}, 30_000);
afterAll(() => made.remove());
beforeEach(async () => {
  at = new Place(made);
  checks = (await loadExtensions(recipe(at))).storeChecks;
});
afterEach(() => at.remove());

const host = (storeChecks = checks) => checkSoleStore(at.data, {
  trialOver: null, agentName: () => 'PilotAgent', storeChecks, say: () => {}, scratch: at.scratch,
});
const preflight = async () => (await runBundleMemoryPreflight({
  recipePath: join(at.root, 'recipe.json'), dataDir: at.data, admissionOnly: true, hostEnv: at.env, scratchDir: at.scratch,
})).checks.find(check => check.name === 'host-isolation')!;

/** The Host's check and the preflight both refuse for `why`, or both agree, with nothing written. */
async function agree(why: string | null) {
  const before = at.tree();
  const bundle = at.tree(join(at.root, 'bundle'));
  if (why === null) {
    expect((await host())!.found.id).toBe(at.id);
    expect(await preflight()).toMatchObject({ ok: true, code: 'ok', facts: { connectors: 0, reselects: true } });
  } else {
    await expect(host(), why).rejects.toThrow(why);
    const found = await preflight();
    expect(found, why).toMatchObject({ ok: false, code: 'session-not-reselectable' });
    expect(found.detail).toContain(why);
  }
  expect(at.tree()).toEqual(before);
  expect(at.tree(join(at.root, 'bundle'))).toEqual(bundle);
  expect(fs.readdirSync(at.scratch)).toEqual([]);
}

test('the preflight admits a settled resident without its index, its Host selects it, and two more starts keep the history', async () => {
  const cli = async () => {
    const before = at.tree();
    const done = await at.run(at.command('extensions/bundle-memory/scripts/preflight-bundle-memory.ts', 'recipe.json', '--admission-only', '--json'));
    expect(done.code, done.out + done.err).toBe(0);
    expect(at.tree()).toEqual(before);
    expect(fs.readdirSync(at.scratch)).toEqual([]);
    return JSON.parse(done.out).checks[1];
  };
  const memory = () => {
    const store = JsStore.open({ path: at.store });
    try { return store.getStateJson(MEMORY); } finally { store.close(); }
  };
  const before = memory();
  expect(await cli()).toEqual({ name: 'host-isolation', ok: true, code: 'ok', facts: { connectors: 0, reselects: true } });
  for (let run = 0; run < 3; run++) {
    const { code, out, err } = await at.host();
    expect(code, err).toBe(0);
    expect(err.includes(NOTICE)).toBe(run === 0);
    expect(out).toContain('ID: ' + at.id);
    expect(out).toContain(MARKER);
    expect(memory()).toEqual(before);
  }
  expect(await cli()).toEqual({ name: 'host-isolation', ok: true, code: 'ok', facts: { connectors: 0 } });
}, 60_000);

/** Change what the store keeps, from the state a real Host left. */
function edit(change: (state: State, store: JsStore) => void) {
  const store = JsStore.open({ path: at.store });
  try {
    const state = store.getStateJson(MEMORY) as State;
    change(state, store);
    store.setStateJson(MEMORY, state);
  } finally { store.close(); }
}
const entry = { version: 1, ordinal: 0, kind: 'gap', fromSequence: 1, throughSequence: 2 };
const timeline = (store: JsStore) => {
  store.registerState({ id: TIMELINE, strategy: 'append_log' });
  store.appendToStateJson(TIMELINE, entry);
};
// gitPublication keeps its attempts as records and in no state.
const PUBLICATION = 'agents/PilotAgent/bundle-memory:publication';
const attempt = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const opened = (store: JsStore, n: number) => store.appendJson(PUBLICATION, { kind: 'open', attempt: attempt(n), operationId: attempt(n + 1) });
const pending = (state: State) => ({
  gen: 1, tag: 'gen.1', gitCommit: null, coreSha256: state.activeGeneration.coreSha256, reviewedThroughSequence: 0, createdAt: 1, provenance: [],
});

test('memory that owes nothing is settled, whatever its settled past', async () => {
  await agree(null);
  edit((state, store) => {
    state.reviewWriteJournal = null;
    state.v1Pressure = null;
    state.anchor = 3;
    state.reviewedThroughSequence = 2;
    state.v1WindowMove = { throughSequence: 2 }; // The window is past it.
    state.v1Gaps = [{ fromSequence: 1, throughSequence: 2, reason: 'review-failed', cause: 'fictional', at: '2026-01-01T00:00:00.000Z', attempts: 1 }];
    state.v1Timeline = { next: 1, owed: [entry] };
    timeline(store);
    opened(store, 1);
    store.appendJson(PUBLICATION, { kind: 'withdrawn', attempt: attempt(1), because: 'lost' });
  });
  await agree(null);
}, 30_000);

const unsettled: Array<[string, (state: State, store: JsStore) => void]> = [
  ['write is on record whose effect was never settled', state => { state.reviewWriteJournal = { version: 2, state: 'writing' }; }],
  ['write is on record whose effect was never settled', state => { state.reviewWriteJournal = 'unreadable'; }],
  ['the memory generation gen.1 waits to become active', state => { state.pendingGeneration = pending(state); }],
  ['holds a turn back until a Memory Review ends', state => {
    state.v1Pressure = { boundary: null, attempts: 0, actualTokens: 1, capTokens: 1, limitTokens: 1, startedAt: '2026-01-01T00:00:00.000Z' };
  }],
  ['owes a window move', state => { state.reviewedThroughSequence = 2; state.v1WindowMove = { throughSequence: 2 }; }],
  ['owes a wake', state => { state.v1HandoffWake = { through: 1, tail: 2, asked: 0 }; }],
  ['the memory timeline lacks entries', state => { state.v1Timeline = { next: 1, owed: [entry] }; }],
  ['the memory timeline lacks entries', (state, store) => { state.v1Timeline = { next: 1, owed: [{ ...entry, throughSequence: 3 }] }; timeline(store); }],
  ['a publication of a Memory Review write is on record that was never settled', (_, store) => { opened(store, 1); }],
  ["the record of the memory's publications isn't sound", (_, store) => { store.appendJson(PUBLICATION, { kind: 'later' }); }],
  ["the memory state isn't sound (Stored active core digest mismatch)", state => { state.activeFiles[0].content += 'altered'; }],
  ["the memory state isn't sound (Invalid stored memory frontier)", state => { state.anchor = 1e9; }],
  ['the memory state is of another version', state => { state.version = 4; }],
  ["belongs to another bundle's DNA", state => { state.dnaSha256 = '0'.repeat(64); }],
  ["agents/PilotAgent/bundle-memory:later isn't one this check can read", (_, store) => {
    store.registerState({ id: 'agents/PilotAgent/bundle-memory:later', strategy: 'snapshot' });
    store.setStateJson('agents/PilotAgent/bundle-memory:later', { owed: 1 });
  }],
  ["agents/other/bundle-memory:okfy-state isn't one this check can read", (state, store) => {
    store.registerState({ id: 'agents/other/bundle-memory:okfy-state', strategy: 'snapshot' });
    store.setStateJson('agents/other/bundle-memory:okfy-state', state);
  }],
];
for (const [index, [why, change]] of unsettled.entries()) {
  test(`unsettled or unknown memory is refused by the Host and the preflight alike (${index + 1}: ${why})`, async () => {
    edit(change);
    await agree(why);
  }, 20_000);
}

test('another bundle, an owner edit to adopt, or no loaded extension is refused', async () => {
  const core = 'bundle/core/pier.md';
  const text = at.read(core);
  at.write(core, text + 'Edited.\n');
  await agree("the bundle's core/ isn't what the memory state last confirmed");
  at.write(core, text);
  const dna = 'bundle/dna/' + fs.readdirSync(join(at.root, 'bundle/dna'))[0];
  const rules = at.read(dna);
  at.write(dna, rules + 'Edited.\n');
  await agree("the bundle's DNA isn't what the recipe names (hash_mismatch)");
  at.write(dna, rules);
  await agree(null);
  // As a recipe without the extension: nobody can say what its state means.
  await expect(host([])).rejects.toThrow(`the state ${MEMORY} isn't one this check can read`);
  // An extension that fails to look vouches for nothing.
  await expect(host([() => { throw new Error('fictional fault'); }])).rejects.toThrow('fictional fault');

  const { dnaSha256 } = (recipe(at).extensions!['bundle-memory']!.config as { dnaSha256: string });
  checks = (await loadExtensions(recipe(at, { ownerAdoption: { generation: 'gen.0', dna: { from: '0'.repeat(64), to: dnaSha256 } } }))).storeChecks;
  await agree('ownerAdoption');
}, 40_000);

test('a Host is refused as the preflight says, and publishes nothing', async () => {
  edit(state => { state.pendingGeneration = pending(state); });
  await agree('gen.1 waits to become active');
  const start = await at.host();
  expect(start.code).toBe(1);
  expect(start.err).toContain('gen.1 waits to become active');
  expect(fs.existsSync(at.index)).toBe(false);
}, 30_000);
