// Every way a window opens takes what is committed by then, of the DNA and of the core: a manual Review, a Pressure Review, an
// Idle Review and /newtopic. A Gap Review opens none. A whole framework, Chronicle store and Git bundle, a scripted provider and
// OKFy child (fixtures/publication-pressure-host.ts). What is looked at is the system text of each request.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { boot, bundle, dispose, git, later, long, page, passes, provision, reviews, until, type Host } from './fixtures/publication-pressure-host.js';

const edit = (words: string) => {
  mkdirSync(join(bundle, 'dna'), { recursive: true });
  writeFileSync(join(bundle, 'dna/10-fixture.md'), `DNA ${words}.\n`);
  writeFileSync(join(bundle, 'core/standing.md'), page(`Core ${words}.`));
  git(['add', '-A']);
  git(['commit', '-qm', `Edit ${words}`]);
};
const system = (request: { system?: unknown }) => JSON.stringify(request.system);
/** Which edits the last ordinary request has in its system text. */
const has = (h: Host) => [...new Set(system(h.adapter.ordinary.at(-1)!).match(/(?:DNA|Core) (?:one|two|three)/g) ?? [])].join(', ');
const taken = (h: Host) => h.notices.filter(({ kind }) => kind === 'bundle-dna-taken').length;
const quiet = async (h: Host) => { await passes(); await until(() => h.fw.getHostModeStatus().activeTurns === 0, 'nothing runs'); };

beforeEach(() => provision(true));
afterEach(dispose);

test('a manual Review: committed before it, and after it', async () => {
  const h = await boot();
  await h.say('ONE: a question.');
  edit('one');
  await h.say('TWO: a question.');
  expect(has(h)).toBe('');
  expect(await reviews(h)).toMatchObject({ ok: true });
  // The Review reads the agent's cached prefix, with the DNA of the window.
  expect(system(h.adapter.reviewed.at(-1)!)).not.toContain('DNA one');
  edit('two');
  await h.say('THREE: a question.');
  expect(has(h)).toBe('DNA two, Core two');
  await h.say('FOUR: a question.');
  expect([has(h), taken(h), h.errors]).toEqual(['DNA two, Core two', 1, []]);
}, 60_000);

test('a Host that starts again between the commit and the window goes on with the DNA that the window began with', async () => {
  let h = await boot();
  await h.say('ONE: a question.');
  edit('one');
  await h.stop();
  h = await boot();
  await h.say('TWO: a question.');
  expect(has(h)).toBe('');
  expect(await reviews(h)).toMatchObject({ ok: true });
  await h.stop();
  h = await boot();
  await h.say('THREE: a question.');
  expect([has(h), taken(h), h.errors]).toEqual(['DNA one, Core one', 1, []]);
}, 60_000);

test('a Pressure Review', async () => {
  const h = await boot();
  await h.say(long('HISTORY'));
  edit('one');
  await h.say(long('WAKE'));
  expect([has(h), taken(h), h.errors]).toEqual(['DNA one, Core one', 1, []]);
  expect(h.credited()).toHaveLength(1);
}, 60_000);

test('an Idle Review', async () => {
  const h = await boot({ v1IdleReview: { quietAfterMs: 600_000 }, cacheTtlMs: 3_600_000, cacheTtlMarginMs: 900_000 });
  await h.say('ONE: a question.');
  edit('one');
  await until(() => h.credited().length > 0, 'an Idle Review was credited', () => later(30_000));
  await quiet(h);
  await h.say('TWO: a question.');
  expect([has(h), taken(h), h.errors]).toEqual(['DNA one, Core one', 1, []]);
}, 60_000);

for (const said of [true, false]) {
  test(`/newtopic ${said ? 'after a conversation' : 'with nothing new to review'}`, async () => {
    const h = await boot({ v1TimelineFiles: true, v1Handoff: true, v1LatestTimelineEntry: true, v1CarryTurnsPercent: 10 });
    await h.say('ONE: a question.');
    if (!said) expect((await h.coordinator.endTopic!({})).failed).toBeUndefined();
    edit('one');
    const end = await h.coordinator.endTopic!({});
    expect(end.failed).toBeUndefined();
    await h.say('THREE: a question.');
    expect([has(h), taken(h), h.errors]).toEqual(['DNA one, Core one', 1, []]);
  }, 60_000);
}

test('with the older messages in summaries: the window that moves is the memory\'s, and the agent has it from the same turn on', async () => {
  const h = await boot({}, { summaries: true });
  await h.say('ONE: a question.');
  edit('one');
  await h.say('TWO: a question.');
  expect(has(h)).toBe('');
  expect(await reviews(h)).toMatchObject({ ok: true });
  edit('two');
  await h.say('THREE: a question.');
  expect([has(h), taken(h), h.errors]).toEqual(['DNA two, Core two', 1, []]);
}, 60_000);

test('a core page that is edited and not committed is in no window either, and holds the writing of a Review; the notes do not', async () => {
  const h = await boot();
  await h.say('ONE: a question.');
  writeFileSync(join(bundle, 'notes/draft.md'), page('A note that nobody committed.'));
  expect(await reviews(h)).toMatchObject({ ok: true });
  writeFileSync(join(bundle, 'core/standing.md'), page('Core one.'));
  await h.say('TWO: a question.');
  expect([has(h), h.errors]).toEqual(['', []]);
  expect(await reviews(h)).toMatchObject({ ok: false });
  await h.say('THREE: a question.');
  expect([has(h), h.errors]).toEqual(['', []]);
  git(['commit', '-qam', 'Now it is']);
  expect(await reviews(h)).toMatchObject({ ok: true });
  await h.say('FOUR: a question.');
  expect([has(h), h.errors]).toEqual(['Core one', []]);
}, 60_000);
