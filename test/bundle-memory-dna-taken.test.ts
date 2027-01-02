// Under gitPublication a committed change of dna/ is in the agent's next window, and until then the window keeps the DNA it began
// with. Nothing that stands in dna/ stops the agent. A real Chronicle store and Git bundle, a scripted OKFy, no provider.
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { markRequestOrigin, type RequestOrigin } from '@animalabs/agent-framework';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import goingBack from '../extensions/bundle-memory/going-back.js';
import { resolveBundleMemoryConfig, type PersistedBundleStrategyState } from '../extensions/bundle-memory/types.js';
import { create, page, provision, startHost, update, type PlanHost, type World } from './fixtures/publication-plan-host.js';

const NONE = 'd5ecaa15fdd1a1d40765bf1dcc8e5df395c22895d0ce3ab13d662bf60aa4472b';
let w: World;
const hosts: PlanHost[] = [];
const start = async (over: Parameters<typeof startHost>[1] = {}) => { const h = await startHost(w, over); hosts.push(h); return h; };
const put = (path: string, text: string | Buffer) => { mkdirSync(join(w.bundle, path, '..'), { recursive: true }); writeFileSync(join(w.bundle, path), text); };
const drop = (path: string) => rmSync(join(w.bundle, path), { recursive: true });
const commit = (subject = 'An edit', author = 'Ada <ada@example.invalid>') => {
  w.git('add', '-A');
  w.git('commit', '-qm', subject, '--author', author);
  return w.head();
};
/** What a turn does at the start of a window: take what is committed, gather the pack, then select on it. */
const newWindow = (h: PlanHost, taking = true): string => {
  if (taking) h.coordinator.takeCommitted!();
  const pending = h.coordinator.getPendingGeneration();
  const text = h.coordinator.pack(pending !== null);
  (h.coordinator as unknown as { gatheredPending: unknown }).gatheredPending = pending;
  (h.strategy as unknown as { activateRollover(at: number): void }).activateRollover(h.strategy.getState().anchor);
  expect(h.coordinator.pack()).toBe(text);
  expect(() => h.coordinator.guardRequest({ system: text })).not.toThrow();
  return text;
};
const said = (h: PlanHost, kind: string) => h.notices.filter(notice => notice.startsWith(`${kind}: `)).map(notice => notice.slice(kind.length + 2));
const forge = (h: PlanHost, change: (state: PersistedBundleStrategyState) => void) => {
  const inner = h.strategy as unknown as { state: PersistedBundleStrategyState; persistState(): void };
  inner.state = structuredClone(inner.state);
  change(inner.state);
  inner.persistState();
};

beforeEach(() => { w = provision(realpathSync(mkdtempSync(join(tmpdir(), 'bm-dna-taken-')))); });
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop();
  rmSync(w.root, { recursive: true, force: true });
});

test('a first file, a changed one, one taken away and all of them: each is in the next window, over a restart too, and told in one line', async () => {
  drop('dna');
  commit('No DNA');
  let h = await start();
  expect(h.coordinator.pack()).not.toContain('# DNA');
  const steps: Array<[() => void, string[], string[], string]> = [
    [() => put('dna/10-voice.md', 'Speak plainly.\n'), ['Speak plainly.'], [], 'dna/10-voice.md new'],
    [() => { put('dna/10-voice.md', 'Speak warmly.\n'); put('dna/20-team.md', 'Three people.\n'); }, ['Speak warmly.', 'Three people.'], ['Speak plainly.'], 'dna/10-voice.md changed, dna/20-team.md new'],
    [() => drop('dna/10-voice.md'), ['Three people.'], ['Speak warmly.'], 'dna/10-voice.md removed'],
    [() => drop('dna'), [], ['Three people.'], 'dna/20-team.md removed'],
  ];
  for (const [i, [edit, has, lacks, files]] of steps.entries()) {
    const before = h.coordinator.pack();
    edit();
    const head = commit(`Edit ${i}`, i % 2 ? 'Wren <wren@example.invalid>' : 'Ada <ada@example.invalid>');
    await h.look();
    expect(h.coordinator.pack()).toBe(before);                 // the open window keeps what it began with
    expect(h.strategy.getState().dnaSha256).toBe(readDnaManifest(w.bundle).sha256);   // what an older Host would look for
    await h.stop();
    h = await start();
    expect(h.coordinator.pack()).toBe(before);                 // and so it does over a restart
    await h.look();
    expect(said(h, 'bundle-dna-taken')).toEqual([]);
    const text = newWindow(h, false);
    for (const words of has) expect(text).toContain(words);
    for (const words of lacks) expect(text).not.toContain(words);
    expect(said(h, 'bundle-dna-taken')).toEqual([`New DNA is in use: commit ${head.slice(0, 12)} by ${i % 2 ? 'Wren' : 'Ada'} (${files})`]);
    expect(await h.review([create(`notes/after-${i}`, `After ${i}.`)])).toMatchObject({ ok: true });
    h.strategy['saveReviewWriteJournal'](null);
  }
  expect(h.coordinator.pack()).not.toContain('# DNA');
  expect(h.strategy.getState().dnaSha256).toBe(NONE);
}, 60_000);

test('a commit made after the last look is in the window that opens now: of the DNA, and of the core', async () => {
  const h = await start();
  await h.look();
  put('dna/10-fixture.md', 'DNA of the last minute.\n');
  put('core/standing.md', page('Core of the last minute.'));
  commit();
  const text = newWindow(h);
  expect(text).toContain('DNA of the last minute.');
  expect(text).toContain('Core of the last minute.');
  expect(h.strategy.getState().generations).toHaveLength(2);     // one generation for both
  expect(said(h, 'bundle-dna-taken')).toHaveLength(1);
}, 60_000);

test('a Review that is credited in between keeps the DNA that waits', async () => {
  const h = await start();
  put('dna/20-more.md', 'More DNA.\n');
  commit();
  await h.look();
  const outcome = await h.review([update(w, 'core/standing', 'Of the Review.')]);
  expect(outcome).toMatchObject({ ok: true, pendingGeneration: { dna: { files: [{ path: 'dna/10-fixture.md' }, { path: 'dna/20-more.md' }] } } });
  expect(h.coordinator.pack()).not.toContain('More DNA.');
}, 60_000);

test('several commits are one line, and a change taken back before its window is none', async () => {
  const h = await start();
  put('dna/10-fixture.md', 'One.\n');
  commit('One', 'Ada <ada@example.invalid>');
  await h.look();
  put('dna/10-fixture.md', 'Synthetic DNA.\n');
  commit('Back');
  const before = h.coordinator.pack();
  expect(newWindow(h).replaceAll('gen.1', 'gen.0')).toBe(before.replaceAll('gen.1', 'gen.0'));
  expect(said(h, 'bundle-dna-taken')).toEqual([]);
  put('dna/10-fixture.md', 'Two.\n');
  commit('Two', 'Ada <ada@example.invalid>');
  put('dna/10-fixture.md', 'Three.\n');
  const head = commit('Three', 'Wren <wren@example.invalid>');
  put('notes/other.md', page('Another page.'));
  commit('No DNA in it');
  expect(newWindow(h)).toContain('Three.');
  expect(said(h, 'bundle-dna-taken')).toEqual([`New DNA is in use: 4 commits, the last ${head.slice(0, 12)} by Wren, Ada (dna/10-fixture.md changed)`]);
}, 60_000);

test('an edit that nobody committed is in no window and stops no Review; its person is told once, and again when it is settled', async () => {
  const h = await start();
  put('dna/10-fixture.md', 'A draft.\n');
  await h.look();
  await h.look();
  expect(newWindow(h)).not.toContain('A draft.');
  expect(await h.review([create('notes/first', 'First.')])).toMatchObject({ ok: true });
  h.strategy['saveReviewWriteJournal'](null);
  expect(said(h, 'bundle-dna-uncommitted')).toEqual([
    'The DNA on disk is not the committed one (dna/10-fixture.md differs). The agent does not read it until it is committed; then the next window takes it']);
  w.git('commit', '-qm', 'Now it is', 'dna');
  await h.look();
  expect(said(h, 'bundle-dna-uncommitted-clear')).toHaveLength(1);
  expect(newWindow(h)).toContain('A draft.');
}, 60_000);

describe('a commit whose dna/ can not be used', () => {
  const broken: Record<string, [() => void, string]> = {
    'a bad name': [() => put('dna/voice.md', 'Speak.\n'), 'dna/voice.md: its name has to be two digits'],
    'a number twice': [() => put('dna/10-voice.md', 'Speak.\n'), 'dna/10-voice.md: another file begins with 10 too'],
    'a folder': [() => put('dna/more/20-a.md', 'Speak.\n'), 'dna/more/20-a.md: its name has to be'],
    'bytes that are no UTF-8': [() => put('dna/20-a.md', Buffer.from([0xff, 0xfe, 0x41])), 'dna/20-a.md: it is no UTF-8 text'],
    'an empty file': [() => put('dna/20-a.md', '\n'), 'dna/20-a.md: it is empty'],
    'frontmatter of another kind': [() => put('dna/20-a.md', '---\nsecret: [1]\n---\nSpeak.\n'), 'dna/20-a.md: between its --- lines it may have only type, title and description'],
    'a link': [() => symlinkSync('../core/standing.md', join(w.bundle, 'dna/20-a.md')), 'dna/20-a.md: it is a link or a submodule, not a file'],
    'dna/ itself a link': [() => { drop('dna'); symlinkSync('core', join(w.bundle, 'dna')); }, 'dna: it is a link or a submodule, not a file'],
    'dna.md': [() => put('dna.md', 'Speak.\n'), '"dna.md": DNA is read from the files in dna/ only'],
    'more than fits': [() => put('dna/20-a.md', 'Speak. '.repeat(20_000)), 'dna/: its files have 140015 bytes, and at most 100000 fit beside the conversation'],
  };
  for (const [name, [edit, why]] of Object.entries(broken)) {
    test(`${name}: the last good DNA stays, also over a restart, and its person is told what is wrong and where`, async () => {
      const over = { contextTokens: 100_000 };
      let h = await start(over);
      const before = h.coordinator.pack();
      edit();
      const head = commit();
      await h.look();
      await h.look();
      expect(newWindow(h)).toBe(before);
      const told = said(h, 'bundle-dna-unusable');
      expect(told).toHaveLength(1);
      expect(told[0]).toStartWith(`The DNA committed at ${head.slice(0, 12)} is not taken: `);
      expect(told[0]).toContain(why);
      // The scripted OKFy writes through a link; the real one is asked in bundle-memory-dna-taken-okfy.test.ts.
      if (!name.includes('link')) expect(await h.review([create('notes/first', 'First.')])).toMatchObject({ ok: true });
      h.strategy['saveReviewWriteJournal'](null);
      await h.stop();
      h = await start(over);
      expect(h.coordinator.pack()).toBe(before);
      w.git('rm', '-rqf', '--ignore-unmatch', 'dna', 'dna.md');
      put('dna/10-fixture.md', 'Put right.\n');
      commit();
      await h.look();
      expect(said(h, 'bundle-dna-unusable-clear')).toHaveLength(1);
      expect(newWindow(h)).toContain('Put right.');
    }, 60_000);
  }

  test('at a first start there is no last good one: the agent has what can be used of it', async () => {
    put('dna/20-a.md', '\n');
    commit();
    const h = await start();
    expect(h.coordinator.pack()).toContain('Synthetic DNA.');
    expect(said(h, 'bundle-dna-unusable')).toHaveLength(1);
    expect(said(h, 'bundle-dna-unusable')[0]).toContain('dna/20-a.md');
    expect(await h.review([create('notes/first', 'First.')])).toMatchObject({ ok: true });
  }, 60_000);

  test('a file with a dot in front is no part of it, as in the core', async () => {
    const h = await start();
    put('dna/.gitkeep', '');
    put('dna/20-a.md', 'Beside it.\n');
    commit();
    await h.look();
    expect(said(h, 'bundle-dna-unusable')).toEqual([]);
    expect(newWindow(h)).toContain('Beside it.');
  }, 60_000);
});

describe('an agent of an earlier Host', () => {
  /** The state as builds up to 18 wrote it. */
  const old = (h: PlanHost) => forge(h, state => { delete state.activeDna; });

  test('goes on with its DNA, and a change that its Host refused to start with is in use', async () => {
    let h = await start();
    old(h);
    await h.stop();
    h = await start();
    expect(h.coordinator.pack()).toContain('Synthetic DNA.');
    expect(h.strategy.getState().activeDna).toMatchObject({ generation: 'gen.0', commit: w.head(), files: [{ path: 'dna/10-fixture.md' }] });
    expect(h.notices).toEqual([]);
    old(h);
    await h.stop();
    put('dna/10-fixture.md', 'Edited and committed.\n');
    commit();
    h = await start();
    expect(h.coordinator.pack()).toContain('Edited and committed.');
    expect(said(h, 'bundle-dna-taken')).toHaveLength(1);
    expect(newWindow(h)).toContain('Edited and committed.');
  }, 60_000);

  test('with an edit that nobody committed it has the committed one; with no DNA it has none until the next window', async () => {
    let h = await start();
    old(h);
    await h.stop();
    put('dna/10-fixture.md', 'A draft.\n');
    h = await start();
    expect(h.coordinator.pack()).toContain('Synthetic DNA.');
    forge(h, state => { delete state.activeDna; state.dnaSha256 = NONE; });
    await h.stop();
    commit();
    h = await start();
    expect(h.coordinator.pack()).not.toContain('A draft.');
    expect(newWindow(h)).toContain('A draft.');
  }, 60_000);

  test('and one that came back from it: the DNA on record is that of the generation it was noted with', async () => {
    let h = await start();
    put('dna/10-fixture.md', 'Of the older Host.\n');
    commit();
    forge(h, state => {                                       // the older Host opened a window with the new pin, and kept the field it does not know
      const next = { ...state.activeGeneration, gen: 1, tag: 'gen.1' as const, gitCommit: w.head() };
      Object.assign(state, { activeGeneration: next, generations: [...state.generations, next], dnaSha256: readDnaManifest(w.bundle).sha256 });
    });
    await h.stop();
    h = await start();
    expect(h.coordinator.pack()).toContain('Of the older Host.');
  }, 60_000);

  test('a pin in its recipe is ignored, and so is an adoption of a DNA edit', async () => {
    const config = resolveBundleMemoryConfig({ bundlePath: w.bundle, gitPublication: true, dnaSha256: 'f'.repeat(64),
      ownerAdoption: { generation: 'gen.0', dna: { from: 'a'.repeat(64), to: 'f'.repeat(64) } } });
    expect('dnaSha256' in config || 'ownerAdoption' in config).toBe(false);
    const h = await start({ config: { dnaSha256: 'f'.repeat(64) } });
    expect(h.coordinator.pack()).toContain('Synthetic DNA.');
    expect(() => resolveBundleMemoryConfig({ bundlePath: w.bundle })).toThrow('requires a 64-hex dnaSha256 manifest pin');
  }, 60_000);
});

test('the way back to a Host that pins the DNA: its recipe gets the digest that the files and the state have, or the way back says what to do first', async () => {
  const data = join(w.root, 'data');
  mkdirSync(data);
  const recipe = (config: object = {}) => ({ extensions: { 'bundle-memory': { config: { bundlePath: w.bundle, gitPublication: true, dnaSha256: NONE, ...config } } } });
  const pin = (of: ReturnType<typeof recipe>) => of.extensions['bundle-memory'].config.dnaSha256;
  put('dna/20-more.md', 'More.\n');
  const h = await start();
  const draft = recipe();
  expect(() => goingBack(draft, data)).toThrow('dna/20-more.md is not committed');
  expect(pin(draft)).toBe(NONE);
  const inUse = h.strategy.getState().activeDna;
  commit();
  h.coordinator.noteCommittedDna!();                         // as the module's stop does: no look was made since the commit
  expect(h.strategy.getState()).toMatchObject({ dnaSha256: readDnaManifest(w.bundle).sha256, activeDna: inUse, pendingGeneration: null });
  await h.stop();
  const ready = recipe();
  expect(goingBack(ready, data)).toBe(true);
  expect(pin(ready)).toBe(readDnaManifest(w.bundle).sha256);
  expect((h.strategy as unknown as { state: PersistedBundleStrategyState }).state.dnaSha256).toBe(pin(ready));
  expect(goingBack(ready, data)).toBe(false);
  // Of no use to it: a release that pins nothing, or that keeps its memory in another way.
  for (const other of [{ extensions: {} }, null, recipe({ dnaSha256: undefined }), recipe({ gitPublication: false })]) expect(goingBack(other, data)).toBe(false);
  put('dna/30-empty.md', ' \n');
  commit();
  expect(() => goingBack(recipe(), data)).toThrow('dna/30-empty.md');
});

test('a fork and a summary that began before the change go out with the DNA that they began with; one with neither does not', async () => {
  const h = await start();
  h.coordinator.packKindOf = name => name === 'fork' ? 'fork' : 'own';
  const from = (agent: string) => markRequestOrigin({ messages: [] }, { kind: 'agent', agent } satisfies RequestOrigin) as never;
  const before = h.coordinator.pack();
  put('dna/10-fixture.md', 'Another DNA.\n');
  commit();
  const after = newWindow(h);
  expect(h.coordinator.packForFork()).toBe(after);
  for (const system of [before, after]) expect(() => h.coordinator.guardRequest({ system }, from('fork'))).not.toThrow();
  expect(() => h.coordinator.guardRequest({ system: after.replace('Another DNA.', 'Made up.') }, from('fork'))).toThrow('of a fork');
  expect(() => h.coordinator.guardRequest({ system: before }, from('owner'))).toThrow();
}, 60_000);

test('a core page that has the words of the DNA stays in the core', async () => {
  const h = await start();
  put('dna/10-fixture.md', 'team\n');
  commit();
  const text = newWindow(h);
  expect(text).toContain('A fictional team.');
  expect(text).toStartWith('# DNA\n\nteam\n');
}, 60_000);

test('the service home tells each of them from its own values; what is not of the form goes into no post', async () => {
  const { dnaHomeClasses } = await import('../extensions/bundle-memory/notices/dna-notice.js');
  const classes = dnaHomeClasses();
  const told = (kind: string, data: Record<string, unknown>) => {
    const homeClass = classes.get(kind)!, found = homeClass.classify({ kind, agentName: 'Synthetic', message: 'of the producer', data });
    return found && [found.mode, homeClass.text({ phase: 'incident', name: found.name, identity: found.identity ?? found.name, detail: found.detail })];
  };
  const commit = 'a'.repeat(40);
  expect(told('bundle-dna-taken', { commit, commits: 1, authors: ['Ada', 'x`@all`'], files: [{ path: 'dna/10-a.md', change: 'new' }, { path: 'b`', change: 'new' }] }))
    .toEqual(['announcement', '**The agent\'s DNA changed**\n\n`New DNA is in use: commit aaaaaaaaaaaa by Ada (dna/10-a.md new)`']);
  expect(told('bundle-dna-taken', { commit: 'main' })).toBeNull();
  expect(told('bundle-dna-unusable', { faults: ['dna/10-a.md: it is empty'] })![1]).toEndWith('\n\n`dna/10-a.md: it is empty`');
  expect(told('bundle-dna-uncommitted', { file: 'dna/10-a.md differs' })![1]).toEndWith('\n\n`dna/10-a.md differs`');
  expect(classes.get('bundle-dna-unusable')!.clear!({ kind: 'bundle-dna-unusable-clear', agentName: null, message: '' })).toEqual({ closes: '*' });
});
