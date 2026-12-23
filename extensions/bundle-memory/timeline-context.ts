/**
 * nativeReview.v1Handoff: what came before the window a Memory Review reads.
 *
 * A conversation is continuous, so a window that starts further on is never reviewed as if it stood alone. Its
 * Review is given the whole Timeline record of the stretch that ends right before it. Three cases are told apart:
 *
 * - `first`: no stored row precedes the window. Nothing is missing.
 * - `preceded`: a complete Timeline record ends at the row directly before the window.
 * - `missing`: none does. The window is not sent. `left` says what stands there instead; none of it is a record: a
 *   Review's summary (also inside a Timeline page the Host built from it), a recorded gap, or nothing.
 *
 * Nothing here cuts a text. A record that does not fit the Review ceiling stops the start (start-exceeds-ceiling).
 */
import type { Sequence } from '@animalabs/context-manager';
import type { ReviewPrompts } from './review-prompts.js';
import type { PersistedTimelineRecord, V1TimelineEntry, V1UnreviewedGap } from './types.js';

/** What stands right before a window where no complete Timeline record does. */
export type MissingTimelineLeft = 'summary-only' | 'gap' | 'nothing';

export type PrecedingTimeline =
  | { kind: 'first' }
  | { kind: 'preceded'; record: PersistedTimelineRecord }
  | { kind: 'missing'; beforeSequence: Sequence; left: MissingTimelineLeft };

/** The bundle page of a stretch, by the pages its Review wrote. */
export function timelinePageOf(writes: ReadonlyArray<{ path: string; mode: string }> | undefined): string | undefined {
  return writes?.find((write) => write.mode === 'create' && write.path.startsWith('notes/timeline/'))?.path;
}

/**
 * What a credited Review leaves for the Review of the window after it. Only the record text the Review itself gave
 * makes a record; `shown`, the text the next ordinary window opens with, is then kept as it is shown (the Timeline
 * page holds the record under its title and period). Without that text the entry is marked `summaryOnly` and is no
 * record, whatever page the Host built from the summary or from nothing.
 */
export function timelineRecordAtCredit(
  outcome: {
    reviewedThroughSequence: Sequence; summary?: string; handoff?: string; timelineEntry?: string; timelinePageKept?: string;
    confirmedPaths?: ReadonlyArray<{ path: string; mode: string }>;
  },
  shown: string | undefined,
): PersistedTimelineRecord {
  const page = timelinePageOf(outcome.confirmedPaths) ?? outcome.timelinePageKept;
  return {
    throughSequence: outcome.reviewedThroughSequence,
    ...(outcome.handoff !== undefined ? { text: shown ?? outcome.handoff }
      : { text: outcome.summary?.trim() ?? '', summaryOnly: true as const }),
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

/** Whether a kept entry holds the record text its Review gave. */
const complete = (record: PersistedTimelineRecord): boolean => record.summaryOnly !== true && record.text.trim() !== '';

/** A stored timeline entry as kept at a credit. A gap, a marker, and a late Review that left its gap open are none. */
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
 * What precedes the window. `rowsBefore`: the stored rows before it, in order. The state's own records come first.
 * Where none of them ends at the last of those rows (state an earlier Host saved, or a gap a late Review closed
 * since), `opening` and the stored timeline are read. Stored data is only read, never rewritten.
 */
export function precedingTimeline(input: {
  rowsBefore: readonly Sequence[];
  records: readonly PersistedTimelineRecord[];
  /** What this window opened with. `entry`: a Timeline page as shown, which can hold a summary or "No change." alone. */
  opening?: { text: string; entry?: true };
  gaps: readonly V1UnreviewedGap[];
  entries: () => readonly V1TimelineEntry[];
}): PrecedingTimeline {
  const last = input.rowsBefore.at(-1);
  if (last === undefined) return { kind: 'first' };
  const endsHere = (record: PersistedTimelineRecord) => record.throughSequence === last;
  const kept = input.records.filter(endsHere);
  const own = newest(kept.filter(complete));
  if (own) return { kind: 'preceded', record: own };

  const stored = input.entries().flatMap(recordOfEntry).filter(endsHere);
  const entry = newest(stored.filter(complete));
  const { opening } = input;
  // A window that opened with this record already holds it: its text is kept as shown, so that it is not sent a second
  // time, and the entry adds the page ID. A page as shown is a record only where the entry proves the text in it.
  if (opening && opening.text.trim() !== '' && (opening.entry ? entry !== undefined && opening.text.includes(entry.text) : true)) {
    return { kind: 'preceded', record: { throughSequence: last, text: opening.text, ...(entry?.page !== undefined ? { page: entry.page } : {}) } };
  }
  if (entry) return { kind: 'preceded', record: entry };
  const left: MissingTimelineLeft = [...kept, ...stored].some((record) => record.text.trim() !== '') ? 'summary-only'
    : input.gaps.some((gap) => gap.fromSequence <= last && gap.throughSequence >= last) ? 'gap' : 'nothing';
  return { kind: 'missing', beforeSequence: last, left };
}

/** The Host's statement of what precedes the window, for the Review's opening message. `inWindow`: the request already holds the record. */
export function timelineContextText(context: Exclude<PrecedingTimeline, { kind: 'missing' }>, inWindow: boolean, p: ReviewPrompts): string {
  if (context.kind === 'first') return p.text('timelineContext.first');
  const { record } = context;
  const page = record.page !== undefined ? p.text('timelineContext.page', { page: record.page }) : '';
  return [
    p.text('timelineContext.continuity'),
    inWindow ? p.text('timelineContext.inWindow', { page }) : p.text('timelineContext.record', { page, record: record.text }),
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
