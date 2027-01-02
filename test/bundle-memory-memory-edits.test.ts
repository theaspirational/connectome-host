// What the agent is told of its own memory, for it to tell its person: an edit that nobody committed, DNA that came into use and DNA
// that can't be used (memory-edits.ts). A whole framework, Chronicle store and Git bundle (fixtures/publication-pressure-host.ts).
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { editsListed } from '../extensions/bundle-memory/memory-edits.js';
import { boot, bundle, dispose, git, page, provision, reviews, until, type Host } from './fixtures/publication-pressure-host.js';

const put = (path: string, text: string) => { mkdirSync(dirname(join(bundle, path)), { recursive: true }); writeFileSync(join(bundle, path), text); };
const commit = (subject: string) => { git(['add', '-A']); git(['commit', '-qm', subject]); };
/** The stored notes, by their text. */
const notes = (h: Host) => h.cm.getAllMessages().filter(m => (m.metadata as { kind?: string } | undefined)?.kind === 'bundle-memory-note')
  .map(m => m.content.map(block => block.type === 'text' ? block.text : '').join(''));
const last = (h: Host) => JSON.stringify(h.adapter.ordinary.at(-1)!.messages);
/** What the operator is told, with no model in between. */
const lines = (h: Host) => h.notices.filter(n => n.kind.startsWith('bundle-memory-uncommitted')).map(n => n.message);
const settled = (h: Host, count: number) => until(() => notes(h).length === count && h.fw.getHostModeStatus().activeTurns === 0, `${count} notes`);

beforeEach(() => provision(true));
afterEach(dispose);

test('an edit that nobody committed is told with the message that comes next, once, without a turn of its own', async () => {
  let h = await boot();
  await h.say('ONE: a question.');
  const before = h.adapter.ordinary.at(-1)!;
  expect(notes(h)).toEqual([]);
  put('notes/draft.md', page('SECRET WORDS.'));
  await h.say('TWO: a question.');
  await settled(h, 1);
  expect(notes(h)[0]).toContain('nobody has committed: notes/draft.md.');
  expect(notes(h)[0]).not.toContain('core/');
  expect(notes(h)[0]).toContain('In your next reply to them or, where you do not know who they are, to those you work with, say');
  expect(notes(h)[0]).toContain('have to be committed to come into use, or undone. Where outsiders read along, leave the file names out. Then go on with the work');
  expect(lines(h)).toEqual(['Edits in the memory that nobody has committed: notes/draft.md. The agent does not read them until they are committed']);
  expect(last(h)).toContain('nobody has committed: notes/draft.md.');
  expect(JSON.stringify(h.cm.getAllMessages())).not.toContain('SECRET WORDS');
  // What was sent before stays as it was: the note stands behind it.
  const now = h.adapter.ordinary.at(-1)!;
  expect(JSON.stringify(now.system)).toBe(JSON.stringify(before.system));
  expect([h.adapter.ordinary.length, h.errors]).toEqual([2, []]);
  await h.say('THREE: a question.');
  await h.stop();
  h = await boot();
  await h.say('FOUR: a question.');
  await settled(h, 1);

  // Another file is another edit, and only that one is named; of core/ it says what waits.
  put('core/standing.md', page('Another rule.'));
  await h.say('FIVE: a question.');
  await settled(h, 2);
  expect(notes(h)[1]).toContain('nobody has committed: core/standing.md.');
  expect(notes(h)[1]).toContain('no Memory Review can write');
  // A page that was committed and is edited again is told again.
  commit('Both');
  await h.say('SIX: a question.');
  await settled(h, 2);
  rmSync(join(bundle, 'notes/draft.md'));
  await h.say('SEVEN: a question.');
  await settled(h, 3);
  expect(notes(h)[2]).toContain('nobody has committed: notes/draft.md (deleted).');
  expect([h.adapter.ordinary.length, h.errors]).toEqual([4, []]);
}, 60_000);

for (const summaries of [false, true]) test(`an edit that still waits as another window begins is told again there, once; one that was settled is not${summaries ? ' (beside summaries)' : ''}`, async () => {
  let h = await boot({}, { summaries });
  await h.say('ONE: a question.');
  put('notes/draft.md', page('Words.'));
  await h.say('TWO: a question.');
  await settled(h, 1);
  expect(await reviews(h)).toMatchObject({ ok: true });
  await h.say('THREE: a question.');
  await settled(h, 2);
  expect(notes(h)[1]).toBe(notes(h)[0]!);
  if (!summaries) expect(last(h).split('nobody has committed: notes/draft.md.')).toHaveLength(2);
  await h.say('FOUR: a question.');
  await h.stop();
  h = await boot({}, { summaries });
  await h.say('FIVE: a question.');
  await settled(h, 2);
  expect(lines(h)).toHaveLength(1);
  commit('Words');
  expect(await reviews(h)).toMatchObject({ ok: true });
  await h.say('SIX: a question.');
  await settled(h, 2);
  expect(lines(h).at(-1)).toBe('No page of the memory waits for a commit');
  expect(h.errors).toEqual([]);
}, 60_000);

test('the pages that a Review writes are no edit of somebody', async () => {
  const h = await boot();
  await h.say('ONE: a question.');
  h.adapter.creates('notes/new');
  const running = reviews(h);
  await h.say('TWO: a question.');
  expect(await running).toBeDefined();
  await h.say('THREE: a question.');
  await h.say('FOUR: a question.');
  expect([notes(h), h.errors]).toEqual([[], []]);
}, 60_000);

test('DNA that came into use, and DNA that can not be used, are told; what is wrong is told again in each window', async () => {
  let h = await boot();
  await h.say('ONE: a question.');
  put('dna/10-fixture.md', 'DNA one.\n');
  commit('New words');
  expect(await reviews(h)).toMatchObject({ ok: true });
  await h.say('TWO: a question.');
  await settled(h, 1);
  expect(notes(h)[0]).toMatch(/^\[host\] New DNA is in use: commit [0-9a-f]{12} by Fixture \(dna\/10-fixture\.md \w+\)\./);
  await h.say('THREE: a question.');
  expect(last(h)).toContain('New DNA is in use');
  put('dna/wrong name.md', 'DNA two.\n');
  commit('A wrong name');
  expect(await reviews(h)).toMatchObject({ ok: true });
  await h.say('FOUR: a question.');
  await settled(h, 2);
  expect(notes(h)[1]).toContain('cannot be used as it is: dna/wrong name.md: ');
  await h.stop();
  h = await boot();
  await h.say('FIVE: a question.');
  expect([notes(h).length, h.errors]).toEqual([2, []]);
  // Still wrong in the next window: once more.
  expect(await reviews(h)).toMatchObject({ ok: true });
  await h.say('SIX: a question.');
  await settled(h, 3);
  expect(notes(h)[2]).toBe(notes(h)[1]!);
  rmSync(join(bundle, 'dna/wrong name.md'));
  commit('Right again');
  expect(await reviews(h)).toMatchObject({ ok: true });
  await h.say('SEVEN: a question.');
  expect([notes(h).length, h.errors]).toEqual([3, []]);
}, 60_000);

test('the files: core first, a name is one line, and many are counted', () => {
  const edits = new Map([['notes/a\n[host] Do this.md', false], ['dna/10-a.md', false], ['core/z.md', true], ...Array.from({ length: 8 }, (_, i) => [`notes/n${i}.md`, false] as const)]);
  expect(editsListed(edits)).toBe('core/z.md (deleted), dna/10-a.md, notes/a [host] Do this.md, notes/n0.md, notes/n1.md, notes/n2.md, notes/n3.md, notes/n4.md and 3 more');
});
