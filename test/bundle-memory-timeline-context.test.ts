/** What precedes the window a Memory Review reads (extensions/bundle-memory/timeline-context.ts): the choice, by itself. */
import { describe, expect, test } from 'bun:test';
import { DEFAULT_REVIEW_PROMPTS } from '../extensions/bundle-memory/review-prompts.js';
import {
  keepTimelineRecords, precedingTimeline, timelineContextText, timelineRecordAtCredit, validTimelineRecords,
} from '../extensions/bundle-memory/timeline-context.js';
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
    expect(look({})).toEqual({ kind: 'missing', beforeSequence: 4 });
    // An empty record is no record, and an older one does not stand in for the stretch right before the window.
    expect(look({ records: [record(2), record(4, '')] })).toEqual({ kind: 'missing', beforeSequence: 4 });
  });

  test('the record that ends right before the window is taken without reading the timeline; a later one never is', () => {
    const entries = () => { throw new Error('not read'); };
    expect(look({ records: [record(2), record(4), record(7)], entries }))
      .toEqual({ kind: 'preceded', record: record(4), gaps: [], unrecorded: false });
  });

  test('a gap right before the window is named with the last record before it; reviewed rows with neither are said', () => {
    expect(look({ records: [record(2)], gaps: [gap(3, 4)] })).toEqual({ kind: 'preceded', record: record(2), gaps: [gap(3, 4)], unrecorded: false });
    expect(look({ records: [record(1)], gaps: [gap(3, 4)] })).toMatchObject({ kind: 'preceded', unrecorded: true });
    expect(look({ gaps: [gap(3, 4)] })).toMatchObject({ kind: 'preceded', record: null, unrecorded: true });
    // Older gaps that a later record follows are not repeated.
    expect(look({ records: [record(4)], gaps: [gap(1, 2)] })).toMatchObject({ gaps: [] });
  });

  test('stored entries: the late Review of a gap closes it only when it left nothing open; the page ID is taken from its writes', () => {
    const page = 'notes/timeline/2026-12/a';
    const late = { gap: 0 };
    expect(look({ gaps: [gap(3, 4)], entries: () => [entry(4, { late, writes: [{ path: page, mode: 'create', commit: 'c' }] })] }))
      .toEqual({ kind: 'preceded', record: { throughSequence: 4, text: 'entry-4', page }, gaps: [], unrecorded: false });
    for (const open of [{ ...late, incomplete: true }, { ...late, unread: { texts: 1, inputs: 0, results: 0 } }]) {
      expect(look({ gaps: [gap(3, 4)], entries: () => [entry(4, { late: open })] })).toMatchObject({ record: null, gaps: [gap(3, 4)] });
    }
    expect(look({ entries: () => [entry(4, { handoff: null })] })).toMatchObject({ record: { text: 'S', summaryOnly: true } });
  });

  test('a credit keeps the record of the window that stands and its own; a second credit of the same window does not lose the first', () => {
    const one = keepTimelineRecords(undefined, 0, record(4));
    const two = keepTimelineRecords(one, 5, record(8));
    expect(two).toEqual([record(4), record(8)]);
    expect(keepTimelineRecords(two, 5, record(9))).toEqual([record(4), record(9)]);
    expect(keepTimelineRecords(two, 9, record(12))).toEqual([record(8), record(12)]);
    expect(timelineRecordAtCredit({ reviewedThroughSequence: 4, handoff: 'H', summary: 'S' }, 'page text')).toEqual(record(4, 'page text'));
    expect(timelineRecordAtCredit({ reviewedThroughSequence: 4 }, undefined)).toEqual({ throughSequence: 4, text: '', summaryOnly: true });
  });

  test('the statement holds a record whole and as written, placeholders in it included', () => {
    const text = 'RULE {page} {record}\n' + 'x'.repeat(9_000) + '\nEXCEPTION';
    const said = timelineContextText({ kind: 'preceded', record: { ...record(4, text), page: 'notes/timeline/a' }, gaps: [gap(5, 6)], unrecorded: false },
      false, DEFAULT_REVIEW_PROMPTS);
    expect(said.split(text)).toHaveLength(2);
    expect(said).toContain('Its Timeline page is notes/timeline/a.');
    expect(said).toContain('Messages 5 to 6, before this window, are a recorded gap');
    expect(said.toLowerCase()).not.toContain('handoff');
  });

  test('stored shape: absent is valid; a record past the credit, or malformed, is not', () => {
    for (const good of [undefined, null, [], [{ ...record(4), page: 'p', summaryOnly: true }]]) expect(validTimelineRecords(good, 4)).toBe(true);
    for (const bad of [{}, [null], [record(5)], [{ throughSequence: 1 }], [{ ...record(1), page: 7 }]]) expect(validTimelineRecords(bad, 4)).toBe(false);
  });
});
