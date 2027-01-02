// Whatever stands in dna/, committed or not, a Memory Review is written by the real OKFy, and a committed DNA is in the next
// window. The real Host, Chronicle, OKFy and Git; only the model is scripted. Runs only with OKFY_PUBLICATION_PYTHON
// (fixtures/publication-world.ts). All data is fictional. No provider, network or credentials.
import './bundle-memory-host.js';
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PersistedBundleStrategyState } from '../extensions/bundle-memory/types.js';
import { HAS_OKFY, doc, makeWorld, type Host, type World } from './fixtures/publication-world.js';

const worlds: World[] = [];
afterEach(async () => { for (const w of worlds.splice(0)) await w.end(); });
const open = () => {
  const w = makeWorld();
  worlds.push(w);
  w.seed({ 'notes/first': 'First.' });
  const put = (path: string, text: string | Buffer) => { mkdirSync(join(w.bundle, path, '..'), { recursive: true }); writeFileSync(join(w.bundle, path), text); };
  const commit = () => { w.git('add', '-A'); w.git('commit', '--no-verify', '-qm', 'An edit of the DNA'); return w.tip(); };
  return { w, put, commit };
};
const body = (state: PersistedBundleStrategyState) => state.activeDna!.files.map(file => file.body).join('');
let pages = 0;
/** One turn and the Review after it, which writes a new page. */
const reviews = async (w: World, host: Host) => {
  const name = `page-${++pages}`;
  const before = (await host.send('observe')).outcomes.length;
  const seen = await w.review(host, name, [{ path: `notes/${name}`, content: doc(name, `Fictional ${name}.`) }]);
  expect(seen).toMatchObject({ stop: null, outstanding: 0, fault: null });
  expect(seen.outcomes.slice(before)).toEqual(['credited']);
  expect(w.exists(`notes/${name}.md`)).toBe(true);
  return seen;
};
const run = (name: string, test_: () => Promise<void>) => test.skipIf(!HAS_OKFY)(name, test_, 120_000);

run('a committed change, and then no DNA at all, is used from the next window, over a restart too', async () => {
  const { w, put, commit } = open();
  let host = await w.startHost();
  await reviews(w, host);
  const told = async () => (await host.send('observe')).ops.filter(line => line.startsWith('bundle-dna-taken'));
  // The turn of the next Review opens the window after the last one.
  put('dna/50-more.md', 'DNA that somebody added.\n');
  const first = commit();
  await reviews(w, host);
  expect(body(await host.send<PersistedBundleStrategyState>('state'))).toContain('DNA that somebody added.');
  expect(await told()).toEqual([expect.stringContaining(`New DNA is in use: commit ${first.slice(0, 12)} by `)]);
  rmSync(join(w.bundle, 'dna'), { recursive: true });
  const second = commit();
  await host.stop();
  host = await w.startHost();
  expect(body(await host.send<PersistedBundleStrategyState>('state'))).toContain('DNA that somebody added.');
  await host.say('the next window');
  expect(body(await host.send<PersistedBundleStrategyState>('state'))).toBe('');
  expect(await told()).toEqual([expect.stringContaining(`New DNA is in use: commit ${second.slice(0, 12)} by `)]);
  await host.stop();
});

run('a draft, staged or not, and a file that nobody added stop no Review', async () => {
  const { w, put } = open();
  const host = await w.startHost();
  put('dna/50-draft.md', 'Nobody added it.\n');
  await reviews(w, host);
  put('dna/60-staged.md', 'Staged.\n');
  w.git('add', 'dna/60-staged.md');
  await reviews(w, host);
  const [first] = w.git('ls-files', 'dna').split('\n') as [string];
  w.append(first, '\nA draft.\n');
  await reviews(w, host);
  rmSync(join(w.bundle, first));
  await reviews(w, host);
  expect(w.git('status', '--porcelain', 'dna').split('\n')).toHaveLength(3);
  await host.stop();
});

for (const [name, edit] of Object.entries({
  'a link': ({ w }) => symlinkSync('../notes/first.md', join(w.bundle, 'dna/70-link.md')),
  'a bad name, no UTF-8 and nothing in it': ({ put }) => { put('dna/voice.md', 'Speak.\n'); put('dna/80-bytes.md', Buffer.from([0xff, 0xfe])); put('dna/90-empty.md', ''); },
  'a dna.md': ({ put }) => put('dna.md', 'Speak.\n'),
} as Record<string, (world: ReturnType<typeof open>) => void>)) {
  run(`a commit with ${name} stops neither a Review nor a start`, async () => {
    const world = open();
    let host = await world.w.startHost();
    edit(world);
    world.commit();
    await reviews(world.w, host);
    await host.stop();
    host = await world.w.startHost();
    await reviews(world.w, host);
    await host.stop();
  });
}
