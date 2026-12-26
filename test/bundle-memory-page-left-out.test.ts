/**
 * One page of a plan that cannot be written does not lose the others: with no correction left for it the Host leaves it out,
 * writes the rest, and keeps what it was to say on the pass's timeline page for Idle Review (leaveOut).
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { json, lookup, page, scene as open, type ReviewScene, type Scene } from './fixtures/review-pass.js';
import { timelineFoldState, timelineNeedsNotes } from '../extensions/bundle-memory/timeline-file.js';

const scenes: ReviewScene[] = [];
const scene = (input?: Scene) => { const s = open(input); scenes.push(s); return s; };
afterEach(() => { for (const s of scenes.splice(0)) s.close(); });

const NOTE = 'notes/meetings';
const plan = (updates: unknown[], over: Record<string, unknown> = {}) =>
  json({ action: 'plan', summary: 'Day.', candidates: ['day'], handoff: 'Decided: Thursdays.', updates, ...over });
const create = (path: string, body: string, head?: string) => ({ path, mode: 'create', content: page(body, head) });
const KEYS = create('notes/keys', 'Boris has the spare key.');
const undated = create('notes/lease', 'The lease ends soon.', 'type: Memory\ntitle: Lease\ndescription: Lease.\nexpires: soon');

describe('one unusable page of a plan', () => {
  test('refused twice: the other page is written, its text is on the open timeline page, and the log says so', async () => {
    const s = scene();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { result } = await s.run('manual', [lookup(['day']), plan([undated, KEYS]), plan([undated, KEYS], { for_notes: 'ignored' })]);
      expect(result).toMatchObject({ ok: true, handoff: 'Decided: Thursdays.', nativeCorrection: 'plan-frontmatter-date', confirmedWrites: { notesCreated: 2 } });
      expect(warn.mock.calls.flat().join('\n')).toContain('left one page out of its plan (plan-frontmatter-date)');
    } finally { warn.mockRestore(); }
    expect([s.text('notes/lease'), s.text('notes/keys') !== null]).toEqual([null, true]);
    const record = s.text(s.timeline()[0]!)!;
    expect(record).toContain('For notes:\nNot written: notes/lease (the host left it out of the plan: plan-frontmatter-date). What it was to say:\nThe lease ends soon.\n');
    expect([timelineFoldState(record), timelineNeedsNotes(record)]).toEqual(['unfolded', true]);
  });

  test('the only page of the plan, and two of them: the record alone is written and the stretch is credited', async () => {
    const s = scene();
    const other = create('notes/part-2', 'More of it.');
    const { result } = await s.run('manual', [lookup(['day']), plan([undated]), plan([undated, other])]);
    expect(result).toMatchObject({ ok: true, reviewedThroughSequence: 2, confirmedWrites: { notesCreated: 1 } });
    expect(s.text(s.timeline()[0]!)).toMatch(/Not written: notes\/(?:lease|part-2)[^]*Not written: notes\/(?:lease|part-2)/);
  });

  test('refused by the store: left out by its name alone; the plan is published once, whole', async () => {
    const s = scene({ refuse: (id) => (id === 'notes/keys' ? 'E_PROPOSAL_SECRET' : null) });
    const { result } = await s.run('quiet', [lookup(['day']), plan([create(NOTE, 'Thursdays. [Keys](/notes/standing.md)'), KEYS]), plan([create(NOTE, 'Thursdays. [Keys](/notes/standing.md)'), KEYS])]);
    expect(result).toMatchObject({ ok: true, confirmedWrites: { notesCreated: 2 } });
    const record = s.text(s.timeline()[0]!)!;
    expect(record).toContain('Not written: notes/keys');
    expect(record).not.toContain('Boris');
    expect(s.git('rev-list', '--count', 'main')).toBe('2');
  });

  test('a page the plan did not read: a Pressure and a Gap Review put a page they may not write there too', async () => {
    const s = scene({ pages: { [NOTE]: page('Tuesdays.') } });
    const topic = plan([{ path: NOTE, mode: 'update', content: page('Tuesdays.\nThursdays from May.') }, { path: 'core/standing', mode: 'update', patch: [{ old: 'team', new: 'crew' }] }]);
    expect((await s.run('context-full', [topic, topic])).result).toMatchObject({ ok: true, confirmedWrites: { coreUpdated: 1, notesUpdated: 0 } });
    expect(s.text(s.timeline()[0]!)).toContain('What it was to say:\nTuesdays.\nThursdays from May.');
    const gap = scene();
    const dated = json({ action: 'plan', summary: 'Keys.', candidates: ['key'], handoff: 'Decided.', idle_work: false, updates: [KEYS] });
    expect((await gap.run('gap', [lookup(['key']), dated, dated])).result).toMatchObject({ ok: true, confirmedWrites: { notesCreated: 1 } });
    expect(gap.text(gap.timeline()[0]!)).toContain('Boris has the spare key.');
    expect(timelineFoldState(gap.text(gap.timeline()[0]!)!)).toBe('unfolded');
  });
});

describe('the whole plan is refused, as before', () => {
  const twice = async (s: ReviewScene, updates: unknown[], over: Record<string, unknown> = {}, shows: string[] = []) =>
    (await s.run('manual', [lookup(['day'], shows), plan(updates, over), plan(updates, over)])).result;

  test('another page links to it, or gave lines to it', async () => {
    const linked = scene();
    expect(await twice(linked, [undated, create('notes/index', 'See [lease](/notes/lease.md).')])).toMatchObject({ ok: false, nativeFailureCode: 'plan-scope-refused' });
    const moved = scene({ pages: { [NOTE]: page('Tuesdays.\nThe lease ends soon.') } });
    expect(await twice(moved, [undated, { path: NOTE, mode: 'update', content: page('Tuesdays.') }], {}, [NOTE])).toMatchObject({ ok: false });
    expect(moved.text(NOTE)).toContain('The lease ends soon.');
    for (const s of [linked, moved]) expect([s.timeline(), s.plans]).toEqual([[], []]);
  });

  test('a page that changed on disk; no fold; a stretch whose timeline page stands', async () => {
    const base = scene({ refuse: (id) => (id === 'notes/keys' ? 'E_WRITE_BASE_MOVED' : null) });
    expect(await twice(base, [KEYS])).toMatchObject({ ok: false, nativeFailureCode: 'write-refused' });
    const off = scene({ nativeReview: { v1IdleReview: { fold: false } } });
    expect(await twice(off, [undated, KEYS])).toMatchObject({ ok: false });
    const kept = scene();
    await kept.run('manual', [json({ action: 'no_change', summary: 's', candidates: [] })]);
    expect(await twice(kept, [undated, KEYS])).toMatchObject({ ok: false });
    expect(kept.text('notes/keys')).toBeNull();
  });

  test('a plan that deletes: nothing of it is written', async () => {
    const s = scene({ pages: { [NOTE]: page('Tuesdays.') } });
    Object.assign(s.coordinator.reviewMemory!, { takesDelete: async () => true, remove: async () => {}, deleteBases: async () => ({}) });
    const p = plan([undated, KEYS, { path: NOTE, mode: 'delete', baseSha256: s.sha(NOTE), replacedBy: 'notes/keys' }]);
    const { result } = await s.run('quiet', [lookup(['day'], [NOTE]), p, p], {}, { idleReview: { maxPlanUpdates: 8 } as never });
    expect(result).toMatchObject({ ok: false, nativeFailureCode: 'plan-scope-refused' });
    expect([s.text(NOTE) !== null, s.text('notes/keys'), s.timeline()]).toEqual([true, null, []]);
  });
});
