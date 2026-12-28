/**
 * nativeReview.v1TimelineFiles with v1IdleReview.fold: a Gap Review writes one timeline page for its gap and creates no
 * other. It adds to topic pages that exist, up to maxNoteBytes, and leaves the rest in "for_notes" for Idle Review.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { json, lookup, page, scene as open, type ReviewScene, type Scene } from './fixtures/review-pass.js';
import { buildLateTranscript } from '../extensions/bundle-memory/late-transcript.js';
import { readV1Timeline } from '../extensions/bundle-memory/timeline-read.js';
import { timelineFoldState, timelineNeedsNotes } from '../extensions/bundle-memory/timeline-file.js';

const scenes: ReviewScene[] = [];
const scene = (input?: Scene) => { const s = open(input); scenes.push(s); return s; };
afterEach(() => { for (const s of scenes.splice(0)) s.close(); });

const FACT = 'Ada, 16 December: the spare key is with Boris.';
const NOTE = 'notes/meetings';
const NOW = 'We meet on Fridays (since 20 December).';
const pages = { [NOTE]: page(NOW) };
const final = (over: Record<string, unknown>) =>
  json({ summary: 'Meeting day.', candidates: ['day'], handoff: 'Decided: Thursdays.\nFor core: ask Ada first.', idle_work: false, ...over });
const add = (addition: string) => ({ path: NOTE, mode: 'update', patch: [{ old: NOW, new: `${NOW}\n${addition}` }] });

describe('a Gap Review writes one timeline page and no other new page', () => {
  test('a new page is refused, with where its text goes; then one page for the gap, unfolded whatever idle_work says', async () => {
    const s = scene({ pages });
    const dated = final({ action: 'plan', updates: [{ path: 'notes/keys-2026-12-16', mode: 'create', content: page(FACT) }] });
    const { result, said } = await s.run('gap', [lookup(['key'], [NOTE]), dated, final({ action: 'no_change', for_notes: FACT })]);
    expect(said[2]).toContain('the plan creates notes/keys-2026-12-16, and a Gap Review creates no page');
    expect(result).toMatchObject({ ok: true, lateCorrection: 'plan-scope-refused', confirmedWrites: { notesCreated: 1, notesUpdated: 0 } });
    expect(s.git('ls-files', 'notes').split('\n')).toEqual([`${NOTE}.md`, `${s.timeline()[0]}.md`]);
    const text = s.text(s.timeline()[0]!)!;
    expect(text).toContain(`For core: ask Ada first.\n\nFor notes:\n${FACT}\n`);
    expect([timelineFoldState(text), timelineNeedsNotes(text)]).toEqual(['unfolded', true]);
    expect(result.ok && result.handoff).not.toContain('Boris');
  });

  test('an older page is added to, its newer statement kept; a patch that drops a word of it is refused', async () => {
    const s = scene({ pages });
    const drops = final({ action: 'plan', updates: [{ path: NOTE, mode: 'update', patch: [{ old: 'Fridays', new: 'Thursdays' }] }] });
    const { result, said } = await s.run('gap', [lookup(['day'], [NOTE]), drops,
      final({ action: 'plan', updates: [add('On 16 December it was still Thursdays.')], for_notes: FACT })]);
    expect(said[2]).toContain('a Gap Review only adds');
    expect(result).toMatchObject({ ok: true, confirmedWrites: { notesCreated: 1, notesUpdated: 1 } });
    expect(s.text(NOTE)).toContain(`${NOW}\nOn 16 December it was still Thursdays.`);
    expect(s.text(s.timeline()[0]!)).toContain(`For notes:\n${FACT}`);
  });

  test('it is told when each page it opens was written, and the later of two statements is added beside the older one', async () => {
    const OLD = 'Ada keeps the spare key.';
    const s = scene({ pages: { [NOTE]: page(OLD), 'notes/later': page('Boris keeps the garage key.') } });
    s.git('commit', '-q', '--amend', '--no-edit', '--date', '2026-12-10T09:00:00+02:00');
    s.put('notes/later', page('Clara keeps the garage key.'));
    s.git('commit', '-qam', 'later', '--date', '2026-12-20T09:00:00Z');
    const since = 'Since 16 December Boris has the spare key, no longer Ada.';
    const { result, said } = await s.run('gap', [lookup(['key'], [NOTE, 'notes/later', 'notes/none']), final({ action: 'plan', idle_work: true,
      updates: [{ path: NOTE, mode: 'update', patch: [{ old: OLD, new: `${OLD}\n${since}` }] }] })]);
    expect(said[0]).toContain('compare when each became so');
    expect(said[0]).not.toContain('leave the page as it is and say so in the record');
    const shows = JSON.parse(/\{.*\}/s.exec(said[1]!)![0]).shows as Array<{ id: string; last_changed?: string }>;
    expect(shows.map(({ id, last_changed }) => [id, last_changed])).toEqual([
      [NOTE, '2026-12-10T07:00:00.000Z'], ['notes/later', '2026-12-20T09:00:00.000Z'], ['notes/none', undefined]]);
    expect(result).toMatchObject({ ok: true, confirmedWrites: { notesUpdated: 1 } });
    expect(s.text(NOTE)).toContain(`${OLD}\n${since}`);
    // Idle Review then makes one statement of the two.
    expect(timelineFoldState(s.text(s.timeline()[0]!)!)).toBe('unfolded');
  });

  test('a recipe with its own text on the notes is not told the opposite beside it', async () => {
    const own = 'Leave a page that differs as it is. The rest goes into "for_notes".';
    const s = scene({ config: { prompts: { gap: { record: own } } } });
    const { said } = await s.run('gap', [final({ action: 'no_change', candidates: [] })]);
    expect(said[0]).toContain(own);
    expect(said[0]).not.toContain('compare when each became so');
  });

  test('another Review is not told it', async () => {
    const s = scene({ pages });
    const { said } = await s.run('idle', [lookup(['day'], [NOTE]), json({ action: 'no_change', summary: 'x', candidates: [], handoff: 'x' })]);
    expect(said[1]).toContain(NOW);
    expect(said[1]).not.toContain('last_changed');
  });

  test('an addition that takes a page over maxNoteBytes is refused, and its text goes into for_notes', async () => {
    const s = scene({ pages: { [NOTE]: page(`${NOW}\n${'x'.repeat(900)}`) }, nativeReview: { maxNoteBytes: 1024 } });
    const long = 'It was Thursdays then. '.repeat(10);
    const { result, said } = await s.run('gap', [lookup(['day'], [NOTE]), final({ action: 'plan', updates: [add(long)] }),
      final({ action: 'no_change', for_notes: `notes/meetings: ${long}` })]);
    expect(said[0]).toContain('A page holds at most 1024 bytes');
    expect(said[2]).toMatch(/the plan makes notes\/meetings 1\d\d\d bytes long, over 1024 \(UTF-8\): leave that page as it is and put the addition into "for_notes"/);
    expect(result).toMatchObject({ ok: true, lateCorrection: 'plan-note-too-large' });
    expect(s.text(NOTE)).not.toContain('Thursdays');
    expect(s.text(s.timeline()[0]!)).toContain(long.trim());
  });

  test('its instructions name no new page', async () => {
    const s = scene();
    const { said } = await s.run('gap', [final({ action: 'no_change', candidates: [] })]);
    expect(said[0]).toContain('"for_notes", a text field of your final decision');
    expect(said[0]).not.toMatch(/"mode":"create"|or create a page|dna-proposals|a new page might duplicate|\{[a-zA-Z]+\}/);
    expect(timelineFoldState(s.text(s.timeline()[0]!)!)).toBe('folded');
  });
});

test('without fold, and on a retry of a gap whose page stands, a Gap Review writes topic pages as before', async () => {
  const topic = [lookup(['key'], ['notes/keys']), final({ action: 'plan', idle_work: undefined, updates: [{ path: 'notes/keys', mode: 'create', content: page(FACT) }] })];
  const off = scene({ nativeReview: { v1IdleReview: { fold: false }, maxNoteBytes: 1024 } });
  const bare = await off.run('gap', [...topic]);
  expect(bare.said[0]).toContain('or create a page');
  expect(bare.said[0]).not.toMatch(/for_notes|1024/);
  expect(bare.result).toMatchObject({ ok: true, confirmedWrites: { notesCreated: 2 } });
  const s = scene();
  await s.run('gap', [final({ action: 'no_change', candidates: [], incomplete: true })]);
  const [kept] = s.timeline();
  expect((await s.run('gap', [...topic])).result).toMatchObject({ ok: true, timelinePageKept: kept, confirmedWrites: { notesCreated: 1 } });
  expect(s.text('notes/keys')).toContain('Boris');
});

test('credited from its page after a restart: the timeline tool says that it came late, and that it left the gap open', () => {
  const at = (day: string) => `2026-12-${day}T10:00:00.000Z`;
  const rows = { version: 1, fromSequence: 5, throughSequence: 9, fromAt: at('01'), throughAt: at('02'), rows: 5 };
  const gap = { ...rows, ordinal: 0, kind: 'gap', recordedAt: at('02'), reason: 'review-not-started', cause: 'x', attempts: 2 };
  for (const open of [true, false]) {
    const own = { ...rows, ordinal: 1, kind: 'credited', recordedAt: at('04'), summary: 'From its page.', handoff: 'Decided: part.', writes: [],
      late: { gap: 0, ...(open ? { incomplete: true } : {}) } };
    const read = readV1Timeline({ entries: [gap, own] as never, paused: null }, { from: '2026-12-01', to: '2026-12-05' }) as { text: string };
    expect(read.text.split('\n').find((line) => line.startsWith('[h0]'))).toContain(open ? 'NOT CLOSED' : 'It was reviewed later: see [h1].');
    expect(read.text).toContain('reviewed late, ');
    expect([read.text.match(/NOT CLOSED/g)?.length ?? 0, read.text.includes('before the window moved past it')]).toEqual([open ? 2 : 0, false]);
  }
});

test('a source whose oldest messages stand as summaries says so, and not that nothing was left out', () => {
  const row = (sequence: number) => ({ id: String(sequence), sequence, participant: 'User', content: [{ type: 'text', text: `row ${sequence}` }], timestamp: new Date(sequence * 1000) });
  const input = { fromSequence: 1, throughSequence: 4, fromAt: null, throughAt: null, rows: [1, 2, 3, 4].map(row) as never, before: [], after: [], later: [], estimateTokens: () => 1 };
  const built = buildLateTranscript({ ...input, compacted: { notes: ['Summary of 1 to 3.'], from: 4 } });
  expect(built.ok && built.text).toContain('its messages before 4 stand below as summaries.');
  expect(built.ok && built.text).not.toContain('Nothing of the stretch was left out or cut.');
  const whole = buildLateTranscript(input);
  expect(whole.ok && whole.text).toContain('Nothing of the stretch was left out or cut.');
});
