/**
 * nativeReview.v1Handoff: what came before the window a Memory Review reads.
 *
 * A conversation is continuous, so a window that starts further on is never reviewed as if it stood alone. Its
 * Review is given the whole Timeline record of the stretch before it, and every recorded gap between that record
 * and the window. Three cases are told apart:
 *
 * - `first`: no stored row precedes the window. Nothing is missing.
 * - `preceded`: the row directly before the window is covered, by a Timeline record or by a recorded gap.
 *   `unrecorded`: some earlier row after that record is covered by neither, and the Review is told so.
 * - `missing`: that row was reviewed, or moved past, and no text about it is left. The window is not sent.
 *
 * Nothing here cuts a text. A record that does not fit the Review ceiling stops the start (start-exceeds-ceiling).
 */
import type { Sequence } from '@animalabs/context-manager';
import type { ReviewPrompts } from './review-prompts.js';
import type { PersistedTimelineRecord, V1TimelineEntry, V1UnreviewedGap } from './types.js';

export type PrecedingTimeline =
  | { kind: 'first' }
  | { kind: 'preceded'; record: PersistedTimelineRecord | null; gaps: V1UnreviewedGap[]; unrecorded: boolean }
  | { kind: 'missing'; beforeSequence: Sequence };

/** The bundle page of a stretch, by the pages its Review wrote. */
export function timelinePageOf(writes: ReadonlyArray<{ path: string; mode: string }> | undefined): string | undefined {
  return writes?.find((write) => write.mode === 'create' && write.path.startsWith('notes/timeline/'))?.path;
}

/**
 * The record a credited Review leaves, for the Review of the window after it. Without a usable record text the
 * Review's summary stands in, named as such; with neither, `text` is empty and the stretch has no record.
 */
export function timelineRecordAtCredit(
  outcome: {
    reviewedThroughSequence: Sequence; summary?: string; handoff?: string; timelineEntry?: string; timelinePageKept?: string;
    confirmedPaths?: ReadonlyArray<{ path: string; mode: string }>;
  },
  /** The text the next ordinary window opens with, when there is one. */
  shown: string | undefined,
): PersistedTimelineRecord {
  const page = timelinePageOf(outcome.confirmedPaths) ?? outcome.timelinePageKept;
  return {
    throughSequence: outcome.reviewedThroughSequence,
    text: shown ?? outcome.handoff ?? outcome.summary?.trim() ?? '',
    ...(outcome.handoff === undefined ? { summaryOnly: true as const } : {}),
    ...(page !== undefined ? { page } : {}),
  };
}

/** The records kept by a credit: the one that precedes the window that stands now, and the new one. */
export function keepTimelineRecords(
  prior: readonly PersistedTimelineRecord[] | undefined, anchor: Sequence, next: PersistedTimelineRecord,
): PersistedTimelineRecord[] {
  const before = newest((prior ?? []).filter((record) => record.throughSequence < anchor));
  return before ? [before, next] : [next];
}

function newest(records: readonly PersistedTimelineRecord[]): PersistedTimelineRecord | undefined {
  return records.reduce<PersistedTimelineRecord | undefined>(
    (best, record) => (best === undefined || record.throughSequence >= best.throughSequence ? record : best), undefined);
}

/** A stored timeline entry as a record. A gap, a marker, and a late Review that left its gap open are none. */
function recordOfEntry(entry: V1TimelineEntry): PersistedTimelineRecord[] {
  if (entry.kind !== 'credited') return [];
  const unread = entry.late?.unread;
  if (entry.late && (entry.late.incomplete || (unread && unread.texts + unread.inputs > 0))) return [];
  const page = timelinePageOf(entry.writes);
  return [{
    throughSequence: entry.throughSequence,
    text: entry.handoff ?? entry.summary.trim(),
    ...(entry.handoff === null ? { summaryOnly: true as const } : {}),
    ...(page !== undefined ? { page } : {}),
  }];
}

/**
 * What precedes the window at `anchor`. `rowsBefore`: the stored rows before it, in order. The state's own
 * records come first; `opening` (the record a window opened with, as an earlier Host saved it) and the stored
 * timeline are read only where they do not reach that row. Stored data is only read, never rewritten.
 */
export function precedingTimeline(input: {
  rowsBefore: readonly Sequence[];
  records: readonly PersistedTimelineRecord[];
  opening?: string;
  gaps: readonly V1UnreviewedGap[];
  entries: () => readonly V1TimelineEntry[];
}): PrecedingTimeline {
  const last = input.rowsBefore.at(-1);
  if (last === undefined) return { kind: 'first' };
  const usable = (records: readonly PersistedTimelineRecord[]) =>
    newest(records.filter((record) => record.throughSequence <= last && record.text.trim() !== ''));
  let record = usable(input.records);
  if (record?.throughSequence !== last) {
    const opening = input.opening !== undefined ? [{ throughSequence: last, text: input.opening }] : [];
    // On a tie the entry wins: it also names the page.
    record = usable([...(record ? [record] : []), ...opening, ...input.entries().flatMap(recordOfEntry)]);
  }
  const after = record?.throughSequence ?? -1;
  const gaps = input.gaps.filter((gap) => gap.throughSequence > after && gap.fromSequence <= last);
  const covered = (row: Sequence) => row <= after || gaps.some((gap) => gap.fromSequence <= row && gap.throughSequence >= row);
  if (!covered(last)) return { kind: 'missing', beforeSequence: last };
  return { kind: 'preceded', record: record ?? null, gaps, unrecorded: !input.rowsBefore.every(covered) };
}

/** The Host's statement of what precedes the window, for the Review's opening message. `inWindow`: the request already holds the record. */
export function timelineContextText(context: Exclude<PrecedingTimeline, { kind: 'missing' }>, inWindow: boolean, p: ReviewPrompts): string {
  if (context.kind === 'first') return p.text('timelineContext.first');
  const { record, gaps, unrecorded } = context;
  const page = record?.page !== undefined ? p.text('timelineContext.page', { page: record.page }) : '';
  return [
    p.text('timelineContext.continuity'),
    !record ? p.text('timelineContext.noRecord')
      : inWindow ? p.text('timelineContext.inWindow', { page })
      : p.text(record.summaryOnly ? 'timelineContext.summary' : 'timelineContext.record', { page, record: record.text }),
    ...(unrecorded ? [p.text('timelineContext.unrecorded')] : []),
    ...gaps.map((gap) => p.text('timelineContext.gap', { fromSequence: gap.fromSequence, throughSequence: gap.throughSequence })),
  ].join('\n\n');
}

/** Stored records (PersistedBundleStrategyState.v1TimelineRecords): absent, null, or exactly the persisted shape. */
export function validTimelineRecords(value: unknown, reviewedThroughSequence: number): boolean {
  if (value === undefined || value === null) return true;
  return Array.isArray(value) && value.every((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const record = raw as Record<string, unknown>;
    return Number.isSafeInteger(record.throughSequence) && (record.throughSequence as number) >= 0 &&
      (record.throughSequence as number) <= reviewedThroughSequence && typeof record.text === 'string' &&
      (record.page === undefined || typeof record.page === 'string') && (record.summaryOnly === undefined || record.summaryOnly === true);
  });
}
