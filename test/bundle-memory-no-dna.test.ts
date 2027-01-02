// A bundle without DNA, as a new agent has it: what belongs to the system is in the recipe's text over the core, and the owner may add dna/ later.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { markRequestOrigin, type RequestOrigin } from '@animalabs/agent-framework';
import { BundleMemoryCoordinator, resolveBundleMemoryConfig } from '../extensions/bundle-memory/index.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { clockedHost, closeHosts, noChange, prose } from './fixtures/v1-host.js';

const dirs: string[] = [];
afterEach(async () => { await closeHosts(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** The digest of a manifest with no file. It is the pin of every agent without DNA, so it never changes. */
const NONE = 'd5ecaa15fdd1a1d40765bf1dcc8e5df395c22895d0ce3ab13d662bf60aa4472b';
const SYSTEM = '# How you work\nA synthetic rule of the system.\n\n# Core memory\nSynthetic words over the core.';
const page = (body: string) => `---\ntype: Memory\ntitle: Page\ndescription: Synthetic.\n---\n${body}\n`;

function bundle(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'no-dna-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
function memory(bundlePath: string, dnaSha256 = readDnaManifest(bundlePath).sha256, corePreamble = SYSTEM) {
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({ bundlePath, dnaSha256, prompts: { corePreamble } }));
  const dna = coordinator.refreshAndVerifyDna();
  if (dna.ok) {
    const core = coordinator.loadDiskCore(dna.text);
    coordinator.installActiveCore(core, dna.sha256);
    coordinator.setActiveGeneration({ ...coordinator.getActiveGeneration(), tag: 'gen.3', coreSha256: core.sha256 });
  }
  return { coordinator, dna };
}

describe('the DNA of a bundle', () => {
  test('no dna/ and an empty one are the same: no file, no text, one digest', () => {
    const without = bundle({ 'core/a.md': page('A.') }), empty = bundle({ 'core/a.md': page('A.') });
    mkdirSync(join(empty, 'dna'));
    for (const root of [without, empty]) expect(readDnaManifest(root)).toEqual({ files: [], text: '', sha256: NONE });
  });

  test('one that the recipe pins and that is gone is still refused, and so is one that the recipe does not pin', () => {
    const with_ = bundle({ 'dna/10-a.md': 'Synthetic.\n' }), pin = readDnaManifest(with_).sha256;
    const gone = bundle({ 'core/a.md': page('A.') }), emptied = bundle({ 'core/a.md': page('A.') });
    mkdirSync(join(emptied, 'dna'));
    expect(memory(gone, pin).dna).toMatchObject({ ok: false, code: 'missing' });
    expect(memory(emptied, pin).dna).toMatchObject({ ok: false, code: 'empty' });
    expect(memory(with_, NONE).dna).toMatchObject({ ok: false, code: 'hash_mismatch' });
    // A file with nothing in it is a slip, not a choice.
    expect(memory(bundle({ 'dna/10-a.md': '\n' }), NONE).dna).toMatchObject({ ok: false, code: 'empty' });
  });
});

describe('the pack without DNA', () => {
  test('opens with the text over the core, has no heading of the DNA, and leaves no core page out as a copy of it', () => {
    const { coordinator } = memory(bundle({ 'core/a.md': page('First.'), 'core/b.md': page('Second.') }));
    expect(coordinator.pack()).toBe(`${SYSTEM}\n\n## core/a.md\nFirst.\n\n## core/b.md\nSecond.`);
  });

  test('with no core page either it is that text alone, and a request that carries it goes', () => {
    const { coordinator } = memory(bundle({ 'notes/a.md': page('A note.') }));
    expect(coordinator.pack().trim()).toBe(SYSTEM);
    expect(() => coordinator.guardRequest({ system: coordinator.pack() })).not.toThrow();
  });

  test('the owner, a fork and a summary are held to it; what is not there or not whole does not go', () => {
    for (const text of [SYSTEM, '# Core memory ({tag})\nSynthetic words over the core.']) {
      const { coordinator } = memory(bundle({ 'core/a.md': page('First.') }), undefined, text);
      coordinator.packKindOf = name => name === 'fork' ? 'fork' : 'own';
      const pack = coordinator.pack();
      const send = (system: string, agent?: string) => () => coordinator.guardRequest({ system },
        agent ? markRequestOrigin({ messages: [] }, { kind: 'agent', agent } satisfies RequestOrigin) as never : undefined);
      expect(send(pack)).not.toThrow();
      expect(send('You are a helper.')).toThrow('Verified memory pack missing');
      expect(send(`${pack}\nmore`)).toThrow('Incorrect memory generation');
      expect(send(`Of its own.\n${pack}`, 'fork')).not.toThrow();
      // A fork goes on with the core that it began with.
      expect(send(pack.replace('First.', 'Older.').replace('gen.3', 'gen.2'), 'fork')).not.toThrow();
      expect(send('You are a helper.', 'fork')).toThrow('formatted request of a fork');
    }
  });
});

test('an agent without DNA answers, is reviewed and starts again, always with the text of the recipe first', async () => {
  const { h, reopen } = await clockedHost({ noDna: true, prompts: { corePreamble: SYSTEM } });
  const opens = (kind: 'stream' | 'review', from = h) => JSON.stringify((from.requests(kind).at(-1) as { system?: unknown }).system);
  await h.turn('OLD: ' + prose(53_000));
  expect(opens('stream')).toContain('A synthetic rule of the system.');
  expect(opens('stream')).not.toContain('# DNA');
  h.scripted.reviews.push(noChange('Decided: a.'));
  await h.tick();
  expect(h.strategy.getV1Timeline()).toHaveLength(1);
  expect(opens('review')).toContain('A synthetic rule of the system.');
  const again = await reopen(h);
  await again.turn('NEXT: hello');
  expect(opens('stream', again)).toContain('## core/standing.md');
  expect(again.inferenceErrors).toEqual([]);
}, 60_000);
