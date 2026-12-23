/** What precedes the window a Memory Review reads (extensions/bundle-memory/timeline-context.ts): the choice, by itself. */
import { describe, expect, test } from 'bun:test';
import { DEFAULT_REVIEW_PROMPTS } from '../extensions/bundle-memory/review-prompts.js';
import {
  keepTimelineRecords, oldestOutstanding, precedingTimeline, recoverTimelineRecords, stretchContextText, timelineContextText, timelineRecordAtCredit,
  validRecovery, validTimelineRecords,
} from '../extensions/bundle-memory/timeline-context.js';
import { parseRecordOnly, writeMissingRecord } from '../extensions/bundle-memory/record-recovery.js';
import { LateSourceReader, type LateSourceCut } from '../extensions/bundle-memory/late-transcript.js';
import type { Membrane } from '@animalabs/membrane';
import type { PersistedTimelineRecord, V1TimelineEntry, V1UnreviewedGap } from '../extensions/bundle-memory/types.js';

const record = (throughSequence: number, text = `record-${throughSequence}`): PersistedTimelineRecord => ({ throughSequence, text });
const gap = (fromSequence: number, throughSequence: number): V1UnreviewedGap =>
  ({ fromSequence, throughSequence, reason: 'review-failed', cause: 'pass-failed', at: '2026-12-07T00:00:00.000Z', attempts: 2 });
const entry = (throughSequence: number, extra: Record<string, unknown> = {}) => ({
  version: 1, ordinal: 0, kind: 'credited', fromSequence: 1, throughSequence, fromAt: null, throughAt: null, rows: 1,
  recordedAt: '2026-12-07T00:00:00.000Z', summary: 'S', handoff: `entry-${throughSequence}`, writes: [], ...extra }) as V1TimelineEntry;
const look = (input: Partial<Parameters<typeof precedingTimeline>[0]>) =>
  precedingTimeline({ rowsBefore: [1, 2, 3, 4], records: [], gaps: [], entries: () => [], ...input });

describe('preceding Timeline record', () => {
  test('a first window has no row before it; a row before it with nothing kept is missing, not first', () => {
    expect(look({ rowsBefore: [], records: [record(9)] })).toEqual({ kind: 'first' });
    expect(look({})).toEqual({ kind: 'missing', beforeSequence: 4, left: 'nothing' });
    // An empty record is no record, and an older one does not stand in for the stretch right before the window.
    expect(look({ records: [record(2), record(4, '')] })).toEqual({ kind: 'missing', beforeSequence: 4, left: 'nothing' });
  });

  test('the record that ends right before the window is taken without reading the timeline; a later one never is', () => {
    const entries = () => { throw new Error('not read'); };
    expect(look({ records: [record(2), record(4), record(7)], entries }))
      .toEqual({ kind: 'preceded', record: record(4) });
  });

  test('a summary or a gap right before the window is no record, whatever complete record is older', () => {
    const summary = { ...record(4, 'S'), summaryOnly: true as const };
    expect(look({ records: [record(2), summary] })).toEqual({ kind: 'missing', beforeSequence: 4, left: 'summary-only' });
    expect(look({ entries: () => [entry(4, { handoff: null })] })).toMatchObject({ kind: 'missing', left: 'summary-only' });
    expect(look({ records: [record(2)], gaps: [gap(3, 4)] })).toEqual({ kind: 'missing', beforeSequence: 4, left: 'gap' });
    expect(look({ gaps: [gap(1, 4)] })).toMatchObject({ kind: 'missing', left: 'gap' });
    // A record that ends right before the window stands on its own: the older gap keeps its own entry.
    expect(look({ records: [record(4)], gaps: [gap(1, 2)] })).toEqual({ kind: 'preceded', record: record(4) });
  });

  test('stored entries: only a late Review that closed the gap right before the window leaves its record; the page ID is taken from its writes', () => {
    const page = 'notes/timeline/2026-12/a';
    const late = { gap: 0 };
    expect(look({ gaps: [gap(3, 4)], entries: () => [entry(4, { late, writes: [{ path: page, mode: 'create', commit: 'c' }] })] }))
      .toEqual({ kind: 'preceded', record: { throughSequence: 4, text: 'entry-4', page } });
    for (const open of [{ ...late, incomplete: true }, { ...late, unread: { texts: 1, inputs: 0, results: 0 } }]) {
      expect(look({ gaps: [gap(3, 4)], entries: () => [entry(4, { late: open })] })).toMatchObject({ kind: 'missing', left: 'gap' });
    }
    // The late record of an older gap says nothing of the stretch right before the window.
    expect(look({ gaps: [gap(1, 2)], entries: () => [entry(2, { late })] })).toMatchObject({ kind: 'missing' });
  });

  test('what the window opened with: a page as shown is a record only where the entry holds the text in it; it then keeps its own text and takes the page ID', () => {
    const path = 'notes/timeline/2026-12/a';
    const writes = [{ path, mode: 'create', commit: 'c' }];
    const shown = { text: 'Review: S\n2026\n\nentry-4', entry: true as const };
    expect(look({ opening: shown, entries: () => [entry(4, { writes })] })).toEqual({ kind: 'preceded', record: { throughSequence: 4, text: shown.text, page: path } });
    expect(look({ opening: { ...shown, text: 'Review\n2026\n\nNo change.' }, entries: () => [entry(4, { handoff: null, summary: '', writes })] }))
      .toMatchObject({ kind: 'missing', left: 'nothing' });
    expect(look({ opening: shown })).toMatchObject({ kind: 'missing' });
    // The record text itself, as a window without a page opened with it.
    expect(look({ opening: { text: 'R' } })).toEqual({ kind: 'preceded', record: { throughSequence: 4, text: 'R' } });
  });

  test('a credit keeps the record of the window that stands and its own; a second credit of the same window does not lose the first', () => {
    const one = keepTimelineRecords(undefined, 0, record(4));
    const two = keepTimelineRecords(one, 5, record(8));
    expect(two).toEqual([record(4), record(8)]);
    expect(keepTimelineRecords(two, 5, record(9))).toEqual([record(4), record(9)]);
    expect(keepTimelineRecords(two, 9, record(12))).toEqual([record(8), record(12)]);
    expect(timelineRecordAtCredit({ reviewedThroughSequence: 4, handoff: 'H', summary: 'S' }, 'page text')).toEqual(record(4, 'page text'));
    expect(timelineRecordAtCredit({ reviewedThroughSequence: 4, summary: ' S ' }, 'Review: S\n2026\n\nS')).toEqual({ throughSequence: 4, text: 'S', summaryOnly: true });
    expect(timelineRecordAtCredit({ reviewedThroughSequence: 4 }, 'Review\n2026\n\nNo change.')).toEqual({ throughSequence: 4, text: '', summaryOnly: true });
  });

  test('the statement holds a record whole and as written, placeholders in it included', () => {
    const text = 'RULE {page} {record}\n' + 'x'.repeat(9_000) + '\nEXCEPTION';
    const said = timelineContextText({ kind: 'preceded', record: { ...record(4, text), page: 'notes/timeline/a' } }, false, DEFAULT_REVIEW_PROMPTS);
    expect(said.split(text)).toHaveLength(2);
    expect(said).toContain('Its Timeline page is notes/timeline/a.');
    expect(said.toLowerCase()).not.toContain('handoff');
  });

  test('stored shape: absent is valid; a record past the credit, or malformed, is not', () => {
    for (const good of [undefined, null, [], [{ ...record(4), page: 'p', summaryOnly: true }]]) expect(validTimelineRecords(good, 4)).toBe(true);
    for (const bad of [{}, [null], [record(5)], [{ throughSequence: 1 }], [{ ...record(1), page: 7 }]]) expect(validTimelineRecords(bad, 4)).toBe(false);
  });
});

describe('recovery of a missing Timeline record', () => {
  const summary = (throughSequence: number, text = 'S'): PersistedTimelineRecord => ({ throughSequence, text, summaryOnly: true });
  const walk = (input: Partial<Parameters<typeof oldestOutstanding>[0]>) =>
    oldestOutstanding({ rowsBefore: [1, 2, 3, 4, 5, 6, 7, 8], records: [], gaps: [], entries: () => [], reviewedThroughSequence: 8, ...input });
  const gapEntry = (ordinal: number, one: V1UnreviewedGap) => ({ version: 1, ordinal, kind: 'gap', fromSequence: one.fromSequence,
    throughSequence: one.throughSequence, fromAt: null, throughAt: null, rows: 1, recordedAt: one.at, reason: one.reason, cause: one.cause, attempts: 2 }) as V1TimelineEntry;

  test('nothing is outstanding before a first window or behind a complete record; without one the oldest stretch after the last complete record is taken, never the nearest', () => {
    expect(walk({ rowsBefore: [] })).toBeNull();
    expect(walk({ records: [record(8)], gaps: [gap(1, 4)] })).toBeNull();
    // Kept in the state alone: credited to 2 with a record, to 4 without, then two gaps.
    const input = { records: [record(2), summary(4)], gaps: [gap(5, 6), gap(7, 8)], reviewedThroughSequence: 4 };
    expect(walk(input)).toEqual({ need: 'record', fromSequence: 3, throughSequence: 4, preceding: { kind: 'preceded', record: record(2) },
      done: { summary: 'S', writes: [] }, outstanding: 3, beforeWindow: 8 });
    const records = recoverTimelineRecords(input.records, 9, record(4, 'R'));
    expect(records).toEqual([record(4, 'R')]);
    expect(walk({ ...input, records })).toMatchObject({ need: 'review', fromSequence: 5, throughSequence: 6, outstanding: 2,
      preceding: { record: record(4, 'R') } });
    // The first window of a conversation: nothing precedes it, and that is said.
    expect(walk({ records: [summary(8)] })).toMatchObject({ need: 'record', fromSequence: 1, throughSequence: 8, preceding: { kind: 'first' } });
  });

  test('a gap is closed only by an entry that says so; one left open after notes were written is not taken again, and nothing later is; a gap closed without a record lacks only that', () => {
    const gaps = [gap(1, 4), gap(5, 8)];
    const own = gaps.map((one, i) => gapEntry(i, one));
    const late = (extra: Record<string, unknown>, writes: unknown[] = []) => entry(4, { ordinal: 2, late: { gap: 0, ...extra }, writes });
    const page = { path: 'notes/timeline/2026-12/a', mode: 'create', commit: 'c' };
    const note = { path: 'notes/plan', mode: 'update', commit: 'c' };
    const at = (one: V1TimelineEntry) => walk({ gaps, entries: () => [...own, one], reviewedThroughSequence: 0 });
    expect(at(late({ incomplete: true }, [page]))).toMatchObject({ need: 'review', throughSequence: 4, entry: 0, outstanding: 2 });
    expect(at(late({ incomplete: true }, [page]))!.blocked).toBeUndefined();
    expect(at(late({ unread: { texts: 1, inputs: 0, results: 0 } }, [note, page]))).toMatchObject({ need: 'review', throughSequence: 4, blocked: 'not-closed', outstanding: 2 });
    expect(at(late({}))).toMatchObject({ need: 'review', throughSequence: 8, entry: 1, outstanding: 1 });
    expect(at({ ...late({}, [note]), handoff: null } as V1TimelineEntry)).toMatchObject({ need: 'record', fromSequence: 1, throughSequence: 4, done: { summary: 'S', writes: ['notes/plan'] } });
    // Rows that neither a credit nor a gap covers are not taken for reviewed ones.
    expect(walk({ reviewedThroughSequence: 3 })).toMatchObject({ blocked: 'unaccounted' });
  });

  test('a credit keeps what stands outstanding, and the last complete record before it', () => {
    const kept = keepTimelineRecords([record(2), summary(4)], 5, summary(8));
    expect(kept).toEqual([record(2), summary(4), summary(8)]);
    expect(recoverTimelineRecords(kept, 9, record(4, 'R'))).toEqual([record(4, 'R'), summary(8)]);
    // The window that stands keeps its own record beside it.
    expect(recoverTimelineRecords([record(2), summary(4), record(8)], 5, record(4, 'R'))).toEqual([record(4, 'R'), record(8)]);
  });

  test('a reply is a record, a request to read on, or refused whole: no field of a decision is accepted beside it', () => {
    expect(parseRecordOnly('{"handoff":"R"}')).toEqual({ kind: 'record', record: 'R', incomplete: false });
    expect(parseRecordOnly('{"handoff":"R","incomplete":true}')).toEqual({ kind: 'record', record: 'R', incomplete: true });
    expect(parseRecordOnly('{"source":["s1.0@5"]}')).toEqual({ kind: 'source', refs: ['s1.0@5'] });
    for (const bad of ['', 'R', '{}', '{"handoff":""}', '{"handoff":4}', '{"source":[]}', '{"handoff":"R","source":["s1.0@5"]}',
      '{"action":"no_change","handoff":"R"}', '{"handoff":"R","updates":[]}', '{"handoff":"R","incomplete":"no"}']) {
      expect([bad, parseRecordOnly(bad)]).toEqual([bad, { kind: 'refused' }]);
    }
  });

  test('a record over a source with a cut text is taken only once that text was read to its end; a stop before or after a request ends the pass', async () => {
    const cut = { ref: 's3.0', kind: 'text' as const, stretch: true, rows: [3], text: 'x'.repeat(40) + 'EXCEPTION' + 'x'.repeat(40), from: 10, to: 80 };
    const run = async (replies: string[], options: { total?: number; stopAt?: number; most?: number; cuts?: LateSourceCut[] } = {}) => {
      const requests: string[] = [];
      let asked = 0;
      const total = options.total ?? 1_000;
      const outcome = await writeMissingRecord({
        membrane: { complete: async (request: unknown) => {
          requests.push(JSON.stringify(request));
          return { content: [{ type: 'text', text: replies.shift() ?? '' }] };
        } } as unknown as Membrane,
        model: 'm', system: 'pack', prompt: 'P', reader: new LateSourceReader(options.cuts ?? [cut], { pageChars: total, totalChars: total }), rows: [3], maxTokens: 10,
        signal: new AbortController().signal, prompts: DEFAULT_REVIEW_PROMPTS,
        fits: (request) => JSON.stringify(request.messages).length <= (options.most ?? Number.MAX_SAFE_INTEGER),
        gate: () => (++asked === options.stopAt ? { code: 'ordinary-priority', withdrawn: true } : null),
      });
      return { outcome, requests };
    };
    const read = await run(['{"handoff":"EARLY"}', '{"source":["s3.0@10"]}', '{"handoff":"R"}']);
    expect(read.outcome).toEqual({ ok: true, record: 'R', pages: 1 });
    expect(read.requests[1]).toContain('s3.0@10');
    expect(read.requests[1]).not.toContain('EXCEPTION');
    expect(read.requests[2]).toContain('EXCEPTION');
    // More than the pass may read on: no request, whatever the replies would be.
    const short = await run(['{"source":["s3.0@10"]}', '{"handoff":"R"}'], { total: 69 });
    expect([short.outcome, short.requests.length]).toEqual([{ ok: false, code: 'record-source-unread' }, 0]);
    expect((await run(['{"source":["s3.0@10"]}', '{"handoff":"R"}'], { total: 70 })).outcome).toEqual({ ok: true, record: 'R', pages: 1 });
    expect((await run(['no', 'no'])).outcome).toEqual({ ok: false, code: 'record-reply-invalid' });
    const before = await run(['{"handoff":"R"}'], { stopAt: 1 });
    expect([before.outcome, before.requests.length]).toEqual([{ ok: false, code: 'ordinary-priority', withdrawn: true }, 0]);
    expect((await run(['{"source":["s3.0@10"]}', '{"handoff":"R"}'], { stopAt: 4 })).outcome).toEqual({ ok: false, code: 'ordinary-priority', withdrawn: true });

    // The ceiling, by characters here. The first request alone would fit; with what must be read of the cut it does not: nothing is sent.
    const size = (request: string) => JSON.stringify((JSON.parse(request) as { messages: unknown }).messages).length;
    const first = size(read.requests[0]!);
    const doomed = await run(['{"source":["s3.0@10"]}', '{"handoff":"R"}'], { most: first + 60 });
    expect([doomed.outcome, doomed.requests.length]).toEqual([{ ok: false, code: 'record-over-ceiling' }, 0]);
    // What must be read fits, and the round that reads it is at the ceiling exactly: taken. One less: nothing is sent.
    const exact = await run(['{"source":["s3.0@10"]}', '{"handoff":"R"}']);
    const reading = size(exact.requests[1]!);
    expect((await run(['{"source":["s3.0@10"]}', '{"handoff":"R"}'], { most: reading })).outcome).toEqual({ ok: true, record: 'R', pages: 1 });
    const over = await run(['{"source":["s3.0@10"]}', '{"handoff":"R"}'], { most: reading - 1 });
    expect([over.outcome, over.requests.length]).toEqual([{ ok: false, code: 'record-over-ceiling' }, 0]);
    // Any later round as well: a long refused reply, before the correction.
    const long = await run(['no ' + 'x'.repeat(5_000), '{"handoff":"R"}'], { most: reading });
    expect([long.outcome, long.requests.length]).toEqual([{ ok: false, code: 'record-reading-over-ceiling' }, 1]);

    // The least reading is counted as its rounds are sent: quotes and backslashes escaped twice, one envelope for each page, 8 refs a round.
    const many = (count: number, unit: string): LateSourceCut[] => Array.from({ length: count }, (_, i) =>
      ({ ref: `s3.${i}`, kind: i % 2 ? 'input' as const : 'text' as const, stretch: true, rows: [3], text: unit.repeat(20), from: 4, to: unit.length * 20 - 4 }));
    const asks = (count: number) => [...Array.from({ length: Math.ceil(count / 8) }, (_, round) =>
      JSON.stringify({ source: Array.from({ length: Math.min(8, count - round * 8) }, (_, i) => `s3.${round * 8 + i}@4`) })), '{"handoff":"R"}'];
    for (const [count, unit] of [[1, '{"a":"\\\\b"}\n'], [8, '\\"'], [9, '{"a":"\\\\b"}\n'], [72, 'plain words ']] as const) {
      const cuts = many(count, unit);
      const free = await run(asks(count), { total: 100_000, cuts });
      expect([count, free.outcome, free.requests.length]).toEqual([count, { ok: true, record: 'R', pages: count }, Math.ceil(count / 8) + 1]);
      const last = size(free.requests.at(-1)!);
      expect((await run(asks(count), { total: 100_000, cuts, most: last })).outcome).toEqual(free.outcome);
      const under = await run(asks(count), { total: 100_000, cuts, most: last - 1 });
      expect([count, under.outcome, under.requests.length]).toEqual([count, { ok: false, code: 'record-over-ceiling' }, 0]);
    }
    // One part more than the rounds of a pass can ask for.
    const rounds = await run(asks(73), { total: 100_000, cuts: many(73, 'plain words ') });
    expect([rounds.outcome, rounds.requests.length]).toEqual([{ ok: false, code: 'record-source-unread' }, 0]);
  });

  test('a recovered record keeps the ID of the page its Review wrote, and says that the page does not hold it; from the state or from the stored timeline alone', () => {
    const page = 'notes/timeline/2026-12/a';
    const own = entry(8, { handoff: null, writes: [{ path: 'notes/plan', mode: 'update', commit: 'c' }, { path: page, mode: 'create', commit: 'c' }] });
    expect(walk({ entries: () => [own] })).toMatchObject({ need: 'record', page });
    expect(walk({ records: [{ ...summary(8), page }] })).toMatchObject({ need: 'record', page });
    // No page of its own: none is named, whatever page an older stretch has.
    expect(walk({ records: [{ ...record(2), page }, summary(8)] })!.page).toBeUndefined();
    // A Gap Review that closed its gap without a record left the page too; one that left it open did not.
    const at = (late: Record<string, unknown>) => walk({ gaps: [gap(1, 8)], reviewedThroughSequence: 0,
      entries: () => [gapEntry(0, gap(1, 8)), { ...own, ordinal: 1, late: { gap: 0, model: 'm', ...late } } as V1TimelineEntry] });
    expect(at({})).toMatchObject({ need: 'record', page });
    expect(at({ incomplete: true })!.page).toBeUndefined();

    const kept = { throughSequence: 8, text: 'R', page, pageWithoutRecord: true as const };
    const recovered = entry(8, { ordinal: 1, handoff: 'R', recovered: { entry: 0, model: 'm', page } });
    const stored = precedingTimeline({ rowsBefore: [1, 8], records: [], gaps: [], entries: () => [own, recovered] });
    expect(stored).toEqual({ kind: 'preceded', record: kept });
    const said = timelineContextText({ kind: 'preceded', record: kept }, false, DEFAULT_REVIEW_PROMPTS);
    expect(said).toContain(`Its Timeline page is ${page}; that page was written before this record and does not hold it.`);
    expect(stretchContextText({ kind: 'preceded', record: kept }, DEFAULT_REVIEW_PROMPTS)).toContain(`${page}; that page was written before this record`);
    expect(validTimelineRecords([kept], 8)).toBe(true);
    for (const bad of [{ ...kept, page: undefined }, { ...kept, pageWithoutRecord: false }]) expect(validTimelineRecords([bad], 8)).toBe(false);
  });

  test('stored account: absent is valid; a malformed one is not', () => {
    const attempt = { fromSequence: 1, throughSequence: 4, beforeWindow: 4, attempts: 1, notBefore: 5.5 };
    for (const good of [undefined, null, {}, { tries: [], wrote: [] }, { tries: [attempt, { ...attempt, throughSequence: 7 }], wrote: [4] }]) expect(validRecovery(good, 8)).toBe(true);
    for (const bad of [[], 4, { wrote: 4 }, { wrote: [9] }, { tries: attempt }, { tries: [null] }, { tries: [attempt, attempt] },
      { tries: [{ ...attempt, attempts: -1 }] }, { tries: [{ ...attempt, fromSequence: 5 }] }, { tries: [{ ...attempt, notBefore: null }] }]) expect(validRecovery(bad, 8)).toBe(false);
  });
});
