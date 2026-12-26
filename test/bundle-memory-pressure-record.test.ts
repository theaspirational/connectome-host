/**
 * nativeReview.v1TimelineFiles with v1IdleReview.fold: a Pressure Review writes its timeline page and core only. What the
 * topic pages should say goes into "for_notes", which the Host keeps on that page for Idle Review.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { json, lookup, page, rows, scene as open, type ReviewScene, type Scene } from './fixtures/review-pass.js';
import { buildTimelineFile, timelineFoldState, timelineNeedsNotes } from '../extensions/bundle-memory/timeline-file.js';

const scenes: ReviewScene[] = [];
const scene = (input?: Scene) => { const s = open(input); scenes.push(s); return s; };
afterEach(() => { for (const s of scenes.splice(0)) s.close(); });

const FACT = 'Ada, 16 December: we meet on Thursdays, not Tuesdays (notes/meetings).';
const done = (over: Record<string, unknown> = {}) => json({ action: 'no_change', summary: 'Meeting day.', candidates: ['day'], handoff: 'Decided: Thursdays.', ...over });
const plan = (updates: unknown[], over: Record<string, unknown> = {}) =>
  json({ action: 'plan', summary: 'Meeting day.', candidates: ['day'], handoff: 'Decided: Thursdays.', updates, ...over });
const create = (path: string, body = 'Ask Ada first.') => ({ path, mode: 'create', baseSha256: 'absent', content: page(body) });

describe('a Pressure Review leaves the topic pages to its record', () => {
  test('for_notes: on the timeline page under "For notes:", not in the record that opens the next window; no search needed', async () => {
    const s = scene();
    const { result } = await s.run('context-full', [done({ for_notes: `${FACT}\r\nSecond line.` })]);
    expect(result).toMatchObject({ ok: true, handoff: 'Decided: Thursdays.', confirmedWrites: { notesCreated: 1, coreCreated: 0 } });
    const [id] = s.timeline();
    const text = s.text(id!)!;
    expect(id).toContain('-pressure-');
    expect(text).toContain(`Decided: Thursdays.\n\nFor notes:\n${FACT}\nSecond line.\n\n## Summary\n\nMeeting day.\n`);
    expect([timelineFoldState(text), timelineNeedsNotes(text)]).toEqual(['unfolded', true]);
    expect(result.ok && result.timelineEntry).toContain('Decided: Thursdays.');
    expect(result.ok && result.timelineEntry).not.toContain('For notes');
    expect(JSON.stringify(result)).not.toContain('Tuesdays');
  });

  test('nothing for the topic pages: the same page as before, folded at once; "idle_work" alone still leaves it open', async () => {
    for (const [over, state] of [[{}, 'folded'], [{ for_notes: ' ' }, 'folded'], [{ for_notes: null }, 'folded'], [{ idle_work: true }, 'unfolded']] as const) {
      const s = scene();
      expect((await s.run('context-full', [done(over)])).result).toMatchObject({ ok: true });
      const text = s.text(s.timeline()[0]!)!;
      expect(timelineFoldState(text)).toBe(state);
      expect(text).not.toMatch(/For notes:|needs_notes/);
    }
  });

  test('a core page is written with no search first; a new one still needs its own read as absent', async () => {
    const s = scene();
    const first = plan([create('core/first-rule')], { for_notes: FACT });
    const { result, said } = await s.run('context-full', [first, lookup([], ['core/first-rule']), first]);
    expect(result).toMatchObject({ ok: true, nativeCorrection: 'plan-target-unread', confirmedWrites: { coreCreated: 1, notesCreated: 1 } });
    expect(said[1]).toContain('the plan needs core/first-rule read in this pass');
    expect(s.text(s.timeline()[0]!)).toContain(`For notes:\n${FACT}`);
    // A change of a page whose text is in the request already needs neither.
    const t = scene();
    const patch = plan([{ path: 'core/standing', mode: 'update', patch: [{ old: 'A fictional team.', new: 'A fictional team of two.' }] }]);
    expect((await t.run('context-full', [patch])).result).toMatchObject({ ok: true, confirmedWrites: { coreUpdated: 1 } });
    expect(t.text('core/standing')).toContain('of two');
  });

  test('a plan with a topic page is refused before anything is read or written, and says where its text goes', async () => {
    const s = scene({ pages: { 'notes/meetings': page('We meet on Tuesdays.') } });
    const topic = plan([{ path: 'notes/meetings', mode: 'update', patch: [{ old: 'no such text', new: 'x' }] }]);
    const { result, said } = await s.run('context-full', [topic, done({ for_notes: FACT })]);
    expect(said[1]).toContain('the plan writes notes/meetings, and a Pressure Review changes core pages only: put what that page should say into "for_notes"');
    expect(result).toMatchObject({ ok: true, nativeCorrection: 'plan-scope-refused' });
    expect(s.text('notes/meetings')).toContain('Tuesdays');
    expect(s.plans).toEqual([[s.timeline()[0]!]]);
  });

  test('a plan of nothing but for_notes is a no_change; for_notes that is no text is refused, not lost', async () => {
    const s = scene();
    const { result, said } = await s.run('context-full', [done({ for_notes: [FACT] }), plan([], { for_notes: FACT })]);
    expect(said[1]).toContain('"for_notes" must be one text');
    expect(result).toMatchObject({ ok: true, confirmedWrites: { notesCreated: 1 } });
    expect(s.text(s.timeline()[0]!)).toContain(FACT);
  });

  test('its instructions: one meaning, before the operator guidance, and no word of topic pages it would write', async () => {
    const s = scene({ config: { reviewInstructions: 'Put facts on topic pages.' } });
    const { said } = await s.run('context-full', [done()]);
    expect(said[0]).toContain('never writes one. What a topic page should say goes into "for_notes"');
    expect(said[0]!.indexOf('"for_notes", a text field')).toBeLessThan(said[0]!.indexOf('Put facts on topic pages.'));
    expect(said[0]).toContain('"path":"core/example"');
    expect(said[0]).not.toMatch(/notes\/dna-proposals|notes\/example|Page structure:|\{[a-zA-Z]+\}/);
    const manual = scene();
    const { said: other } = await manual.run('manual', [done({ candidates: [] })]);
    expect(other[0]).toContain('put suggestions in notes/dna-proposals/');
    expect(other[0]).toContain('"path":"notes/example"');
    expect(other[0]).not.toContain('for_notes');
  });
});

test('Idle Review reads a long record whole, also where its page limit is lower, and folds it', async () => {
  const s = scene();
  await s.run('context-full', [done({ for_notes: FACT.repeat(200) })]);
  const [id] = s.timeline();
  expect(s.text(id!)!.length).toBeGreaterThan(8_000);
  const carry = json({ action: 'plan', summary: 'Carried.', candidates: [], folded: [id], updates: [
    { path: 'notes/meetings', mode: 'create', baseSha256: 'absent', content: page(`Thursdays.\n\nSource: [record](/${id}.md)`) },
    { path: 'notes/index', mode: 'create', baseSha256: 'absent', content: page('[Meetings](/notes/meetings.md)') }] });
  const { result, said } = await s.run('quiet', [lookup(['meeting day'], [id!]), carry], { timelineFile: undefined },
    { idleReview: { maxPlanUpdates: 8, fold: true } as never, tidy: { tasks: { listed: [], text: '' } as never } });
  expect(said[1]).toContain(FACT.repeat(200));
  expect(result).toMatchObject({ ok: true, confirmedWrites: { timelineFolded: 1 } });
  expect(timelineFoldState(s.text(id!)!)).toBe('folded');
});

describe('every other pass writes topic pages as before', () => {
  const topic = plan([create('notes/meetings', 'Thursdays.')], { for_notes: FACT });
  test('manual and idle Reviews; no fold; no timeline files; a stretch without a date; a page that stands already', async () => {
    const undated = rows();
    (undated[0] as { timestamp: unknown }).timestamp = new Date(NaN);
    for (const [trigger, input, over] of [
      ['manual', {}, {}], ['quiet', {}, {}],
      ['context-full', { nativeReview: { v1IdleReview: { fold: false } } }, {}],
      ['context-full', {}, { timelineFile: undefined }],
      ['context-full', { rows: undated }, {}],
    ] as const) {
      const s = scene(input as Scene);
      const { result, said } = await s.run(trigger, [topic, lookup(['meeting day']), topic], over);
      expect(said[0]).not.toContain('for_notes');
      expect(said[1]).toContain('this pass has searched no notes yet');
      expect(result).toMatchObject({ ok: true, nativeCorrection: 'plan-search-required' });
      expect(s.text('notes/meetings')).toContain('Thursdays.');
    }
    const again = scene();
    await again.run('context-full', [done()]);
    const [kept] = again.timeline();
    const { result, said } = await again.run('context-full', [lookup(['meeting day']), topic]);
    expect(said[0]).not.toContain('for_notes');
    expect(result).toMatchObject({ ok: true, timelinePageKept: kept });
    expect(again.text('notes/meetings')).toContain('Thursdays.');
  });
});

test('a record with nothing but for_notes', () => {
  const at = (sequence: number) => ({ sequence, id: `m${sequence}`, at: new Date(sequence * 60_000) });
  const built = buildTimelineFile({ kind: 'pressure', source: { session: 's', branch: 'b', first: at(1), last: at(2) }, summary: '', forNotes: FACT })!;
  expect(built.content).toEndWith(`---\n\nFor notes:\n${FACT}\n`);
  expect(built.entry).toEndWith('No change.');
});
