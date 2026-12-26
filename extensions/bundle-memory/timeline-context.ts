/**
 * nativeReview.v1Handoff: what came before the window a Memory Review reads.
 *
 * A conversation is continuous, so a window that starts further on is never reviewed as if it stood alone. Its
 * Review is given the whole Timeline record of the stretch that ends right before it. Three cases are told apart:
 *
 * - `first`: no stored row precedes the window, or only rows from before this memory. Nothing is missing.
 * - `preceded`: a complete Timeline record ends at the row directly before the window.
 * - `missing`: none does. The window is not sent. `left` says what stands there instead; none of it is a record: a
 *   Review's summary (also inside a Timeline page the Host built from it), a recorded gap, or nothing.
 *
 * Nothing here cuts a text, and no summary of a window's parts (window-compaction.ts) takes in the record before it. A
 * record that leaves no room for them under the Review ceiling stops the start (start-exceeds-ceiling).
 *
 * A missing record is recovered by the Host itself, whatever `v1GapReview` says: the stretches that stand between the
 * last complete record and the window are taken one at a time, oldest first (oldestOutstanding), each read whole with
 * the complete record before it. A stretch a Review credited gets its record and nothing else (record-recovery.ts); a
 * gap gets its Gap Review. Once the Host has no short try left, what follows goes on and is told which range has no
 * record (PrecedingContext.unreviewed).
 */
import { validGapAccounts } from './gap-retry.js';
import type { Sequence } from '@animalabs/context-manager';
import type { ReviewPrompts } from './review-prompts.js';
import type { PersistedTimelineRecord, V1TimelineCredited, V1TimelineEntry, V1UnreviewedGap } from './types.js';

/** What stands right before a window where no complete Timeline record does. */
export type MissingTimelineLeft = 'summary-only' | 'gap' | 'nothing';

export type PrecedingTimeline =
  /** `after`: the conversation is older than this memory, whose account begins after that sequence (accountStart). */
  | { kind: 'first'; after?: Sequence }
  | { kind: 'preceded'; record: PersistedTimelineRecord }
  | { kind: 'missing'; beforeSequence: Sequence; left: MissingTimelineLeft };

/** A range no complete record holds. `reviewed`: a Review credited it or a Gap Review closed it; only its record is missing. */
export interface MissingRange { fromSequence: Sequence; throughSequence: Sequence; reviewed: boolean }

/**
 * What a Review is told precedes what it reads. `unreviewed`: the ranges before it, oldest first, that no complete
 * record holds and nothing waits for any more; `record` or `first` is then what precedes those.
 */
export type PrecedingContext = Exclude<PrecedingTimeline, { kind: 'missing' }> & { unreviewed?: MissingRange[] };

/** The stretches of a chain as ranges, neighbours of one kind joined. `last`: the last row they can name. */
export function missingRanges(stretches: ReadonlyArray<Pick<OutstandingStretch, 'need' | 'fromSequence' | 'throughSequence'>>, last: Sequence): MissingRange[] {
  const ranges: MissingRange[] = [];
  for (const stretch of stretches) {
    const reviewed = stretch.need === 'record';
    const throughSequence = Math.min(stretch.throughSequence, last);
    const before = ranges.at(-1);
    if (before?.reviewed === reviewed) before.throughSequence = throughSequence;
    else ranges.push({ fromSequence: stretch.fromSequence, throughSequence, reviewed });
  }
  return ranges;
}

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

/**
 * The records kept by a credit: the newest complete one that ends before the window that stands now, what later
 * stretches before that window left instead of one (they are recovered from there), the same before each open gap
 * (`openGaps`: their first rows), and the new one.
 */
export function keepTimelineRecords(
  prior: readonly PersistedTimelineRecord[] | undefined, anchor: Sequence, next: PersistedTimelineRecord,
  openGaps: readonly Sequence[] = [],
): PersistedTimelineRecord[] {
  return [...stillNeeded((prior ?? []).filter((record) => record.throughSequence < anchor), openGaps), next];
}

/** The records kept once the stretch that ends at `next` has its own: it takes the place of what stood there. */
export function recoverTimelineRecords(
  prior: readonly PersistedTimelineRecord[] | undefined, anchor: Sequence, next: PersistedTimelineRecord,
  openGaps: readonly Sequence[] = [],
): PersistedTimelineRecord[] {
  const all = [...(prior ?? []).filter((record) => record.throughSequence !== next.throughSequence), next]
    .sort((a, b) => a.throughSequence - b.throughSequence);
  return [...stillNeeded(all.filter((record) => record.throughSequence < anchor), openGaps),
    ...all.filter((record) => record.throughSequence >= anchor)];
}

/** `sinceComplete` of all the records, and of those before each open gap up to where it starts. */
function stillNeeded(records: readonly PersistedTimelineRecord[], openGaps: readonly Sequence[]): PersistedTimelineRecord[] {
  const needed = new Set(sinceComplete(records));
  for (const from of openGaps) {
    const before = records.filter((record) => record.throughSequence < from);
    // With no complete record before a gap there is no predecessor to keep for it.
    if (before.some(complete)) for (const record of sinceComplete(before)) needed.add(record);
  }
  return records.filter((record) => needed.has(record));
}

/** The newest complete record and everything after it; all of them where none is complete. */
function sinceComplete(records: readonly PersistedTimelineRecord[]): PersistedTimelineRecord[] {
  const base = newest(records.filter(complete));
  return records.filter((record) => base === undefined || record === base || record.throughSequence > base.throughSequence);
}

function newest(records: readonly PersistedTimelineRecord[]): PersistedTimelineRecord | undefined {
  return records.reduce<PersistedTimelineRecord | undefined>(
    (best, record) => (best === undefined || record.throughSequence >= best.throughSequence ? record : best), undefined);
}

/** Whether a kept entry holds the record text its Review gave. */
const complete = (record: PersistedTimelineRecord): boolean => record.summaryOnly !== true && record.text.trim() !== '';

/** Whether a late Review's entry says that it did not close its gap (NOT CLOSED). */
export function leftOpen(entry: V1TimelineCredited): boolean {
  const unread = entry.late?.unread;
  return entry.late !== undefined && (entry.late.incomplete === true || (unread !== undefined && unread.texts + unread.inputs > 0));
}

/** A stored timeline entry as kept at a credit. A gap, a marker, and a late Review that left its gap open are none. */
function recordOfEntry(entry: V1TimelineEntry): PersistedTimelineRecord[] {
  if (entry.kind !== 'credited') return [];
  if (leftOpen(entry)) return [];
  const page = timelinePageOf(entry.writes);
  return [{
    throughSequence: entry.throughSequence,
    text: entry.handoff ?? entry.summary.trim(),
    ...(entry.handoff === null ? { summaryOnly: true as const } : {}),
    ...(page !== undefined ? { page } : recoveredPage(entry.recovered?.page)),
  }];
}

/** The page fields of a recovered record: the page its Review wrote for the stretch, which does not hold the record. */
export function recoveredPage(page: string | undefined): Pick<PersistedTimelineRecord, 'page' | 'pageWithoutRecord'> {
  return page !== undefined ? { page, pageWithoutRecord: true } : {};
}

/**
 * What precedes the window. `rowsBefore`: the stored rows before it, in order. The state's own records come first.
 * Where none of them ends at the last of those rows (state an earlier Host saved, or a gap a late Review closed
 * since), `opening` and the stored timeline are read. Stored data is only read, never rewritten.
 */
export function precedingTimeline(input: {
  /** None from before this memory (`startsAfter`). */
  rowsBefore: readonly Sequence[];
  startsAfter?: Sequence;
  records: readonly PersistedTimelineRecord[];
  /** What this window opened with. `entry`: a Timeline page as shown, which can hold a summary or "No change." alone. */
  opening?: { text: string; entry?: true };
  gaps: readonly V1UnreviewedGap[];
  entries: () => readonly V1TimelineEntry[];
}): PrecedingTimeline {
  const last = input.rowsBefore.at(-1);
  if (last === undefined) return { kind: 'first', ...(input.startsAfter !== undefined ? { after: input.startsAfter } : {}) };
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
    return { kind: 'preceded', record: { throughSequence: last, text: opening.text,
      ...(entry?.page !== undefined ? { page: entry.page } : {}), ...(entry?.pageWithoutRecord ? { pageWithoutRecord: true } : {}) } };
  }
  if (entry) return { kind: 'preceded', record: entry };
  const left: MissingTimelineLeft = [...kept, ...stored].some((record) => record.text.trim() !== '') ? 'summary-only'
    : input.gaps.some((gap) => gap.fromSequence <= last && gap.throughSequence >= last) ? 'gap' : 'nothing';
  return { kind: 'missing', beforeSequence: last, left };
}

/**
 * The oldest stretch without a complete Timeline record in a window's chain: back from the window to the last complete
 * record. One that stands before that record is not in the chain, however old it is.
 */
export interface OutstandingStretch {
  /**
   * `record`: a Review credited the stretch, or a Gap Review closed it, and left no record; only the record is written.
   * `review`: it is a recorded gap that no Gap Review closed.
   */
  need: 'record' | 'review';
  /** Its first and last stored row. For a gap `throughSequence` is the gap's own. */
  fromSequence: Sequence;
  throughSequence: Sequence;
  /** The complete record right before it, or the start of the conversation. */
  preceding: Exclude<PrecedingTimeline, { kind: 'missing' }>;
  /** The number of its own timeline entry, where the timeline has one. */
  entry?: number;
  /** `record`: what its Review said of itself, and the pages it wrote. */
  done?: { summary: string; writes: string[] };
  /** `record`: the Timeline page its Review wrote, which holds no record. */
  page?: string;
  /**
   * Why the Host does not take it by itself. `not-closed`: its Gap Review wrote notes and did not close it, and a pass
   * that changed notes is never repeated. `unaccounted`: neither a credit nor a gap covers its last row.
   */
  blocked?: 'not-closed' | 'unaccounted';
  /** How many stretches stand without a complete record, this one included. */
  outstanding: number;
  /** The last row before the window: names that window, whether or not it has started. */
  beforeWindow: Sequence;
}

/**
 * Walks back from the last row before a window, stretch by stretch, to the nearest complete record or the start of the
 * conversation: every stretch in between, oldest first, each with that record as `preceding`. Empty: the window has
 * its record, or is the first.
 */
export function outstandingChain(input: Parameters<typeof precedingTimeline>[0] & {
  reviewedThroughSequence: Sequence;
}): OutstandingStretch[] {
  const { gaps, records } = input;
  let entries: readonly V1TimelineEntry[] | undefined;
  const read = () => (entries ??= input.entries());
  let rows = input.rowsBefore;
  let opening = input.opening;
  const found: StretchFound[] = [];
  for (;;) {
    const preceding = precedingTimeline({ rowsBefore: rows, records, gaps, entries: read, ...(opening ? { opening } : {}) });
    if (preceding.kind !== 'missing') {
      return found.reverse().map((stretch, i) => (
        { ...stretch, preceding, outstanding: found.length - i, beforeWindow: input.rowsBefore.at(-1)! }));
    }
    // Only the window itself opened with a record; the stretches before it have what is stored.
    opening = undefined;
    const at = preceding.beforeSequence;
    const stretch = stretchEndingAt(at, rows, { gaps, records, entries: read(), reviewedThroughSequence: input.reviewedThroughSequence });
    found.push(stretch);
    rows = rows.filter((row) => row < stretch.fromSequence);
  }
}

/** The stretch right after the last complete record before a window (outstandingChain), or null. */
export function oldestOutstanding(input: Parameters<typeof outstandingChain>[0]): OutstandingStretch | null {
  return outstandingChain(input)[0] ?? null;
}

type StretchFound = Omit<OutstandingStretch, 'preceding' | 'outstanding' | 'beforeWindow'>;

function stretchEndingAt(at: Sequence, rows: readonly Sequence[], stored: {
  gaps: readonly V1UnreviewedGap[]; records: readonly PersistedTimelineRecord[]; entries: readonly V1TimelineEntry[];
  reviewedThroughSequence: Sequence;
}): StretchFound {
  const { gaps, records, entries } = stored;
  const credited = entries.filter((entry): entry is V1TimelineCredited => entry.kind === 'credited' && entry.throughSequence === at);
  const said = newest(records.filter((record) => record.throughSequence === at));
  const doneBy = (entry: V1TimelineCredited | undefined) => {
    const summary = (entry?.summary ?? said?.text ?? '').trim();
    const writes = (entry?.writes ?? []).map((write) => write.path);
    return summary !== '' || writes.length > 0 ? { done: { summary, writes } } : {};
  };
  const pageAt = (through: Sequence) => {
    const page = [...entries.flatMap(recordOfEntry), ...records]
      .filter((record) => record.throughSequence === through && record.page !== undefined).at(-1)?.page;
    return page !== undefined ? { page } : {};
  };
  const gap = gaps.filter((one) => one.fromSequence <= at && at <= one.throughSequence).at(-1);
  if (gap) {
    const own = entries.find((entry) => entry.kind === 'gap' && entry.fromSequence === gap.fromSequence && entry.throughSequence === gap.throughSequence);
    const late = own ? entries.filter((entry): entry is V1TimelineCredited => entry.kind === 'credited' && entry.late?.gap === own.ordinal) : [];
    const closed = late.find((entry) => !leftOpen(entry));
    const base = { fromSequence: gap.fromSequence, throughSequence: gap.throughSequence, ...(own ? { entry: own.ordinal } : {}) };
    // Something kept at a gap's end is what the Gap Review that closed it left.
    if (closed || records.some((record) => record.throughSequence === gap.throughSequence)) {
      return { need: 'record', ...base, ...doneBy(closed), ...pageAt(gap.throughSequence) };
    }
    const wrote = late.some((entry) => entry.writes.some((write) => !write.path.startsWith('notes/timeline/')));
    return { need: 'review', ...base, ...(wrote ? { blocked: 'not-closed' as const } : {}) };
  }
  const own = credited.find((entry) => !entry.late && !entry.recovered);
  // Where no entry names the stretch, it starts after the nearest boundary known.
  const boundary = Math.max(-1, ...[...gaps, ...entries, ...records].map((one) => one.throughSequence).filter((through) => through < at));
  const fromSequence = own?.fromSequence ?? rows.find((row) => row > boundary) ?? at;
  return {
    need: 'record', fromSequence, throughSequence: at, ...(own ? { entry: own.ordinal } : {}), ...doneBy(own), ...pageAt(at),
    ...(at > stored.reviewedThroughSequence ? { blocked: 'unaccounted' as const } : {}),
  };
}

function pageText(record: PersistedTimelineRecord, p: ReviewPrompts): string {
  if (record.page === undefined) return '';
  return p.text(record.pageWithoutRecord ? 'timelineContext.pageWithoutRecord' : 'timelineContext.page', { page: record.page });
}

/** The Host's notice of the ranges without a record, and what precedes them. */
function unreviewedText(context: PrecedingContext & Required<Pick<PrecedingContext, 'unreviewed'>>, p: ReviewPrompts): string {
  const notice = context.unreviewed.map(({ reviewed, fromSequence, throughSequence }) =>
    p.text(reviewed ? 'timelineContext.recordMissing' : 'timelineContext.unreviewed', { fromSequence, throughSequence })).join('\n\n');
  if (context.kind === 'first') return `${notice}\n\n${p.text('timelineContext.noneBeforeUnreviewed')}`;
  return `${notice}\n\n${p.text('timelineContext.beforeUnreviewed', { page: pageText(context.record, p), record: context.record.text })}`;
}

/** Nothing of this memory precedes: the start of the conversation, or what is older than this memory. */
function firstText({ after }: { after?: Sequence }, start: 'timelineContext.first' | 'gap.precedingFirst', p: ReviewPrompts): string {
  return after === undefined ? p.text(start) : p.text('timelineContext.beforeThisMemory', { throughSequence: after });
}

/** The Host's statement of what precedes the window, for the Review's opening message. `inWindow`: the request already holds the record. */
export function timelineContextText(context: PrecedingContext, inWindow: boolean, p: ReviewPrompts): string {
  if (context.unreviewed) return unreviewedText({ ...context, unreviewed: context.unreviewed }, p);
  if (context.kind === 'first') return firstText(context, 'timelineContext.first', p);
  const { record } = context;
  const page = pageText(record, p);
  return [
    p.text('timelineContext.continuity'),
    inWindow ? p.text('timelineContext.inWindow', { page }) : p.text('timelineContext.record', { page, record: record.text }),
  ].join('\n\n');
}

/** The same for a stretch that is recovered: the complete record before it, or the start of the conversation. */
export function stretchContextText(context: PrecedingContext, p: ReviewPrompts): string {
  if (context.unreviewed) return unreviewedText({ ...context, unreviewed: context.unreviewed }, p);
  if (context.kind === 'first') return firstText(context, 'gap.precedingFirst', p);
  return p.text('gap.precedingRecord', { page: pageText(context.record, p), record: context.record.text });
}

/**
 * Stored records (PersistedBundleStrategyState.v1TimelineRecords): absent, null, or exactly the persisted shape, each
 * ending where a credit or a recorded gap does or before it (`handledThroughSequence`).
 */
export function validTimelineRecords(value: unknown, handledThroughSequence: number): boolean {
  if (value === undefined || value === null) return true;
  return Array.isArray(value) && value.every((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const record = raw as Record<string, unknown>;
    return Number.isSafeInteger(record.throughSequence) && (record.throughSequence as number) >= 0 &&
      (record.throughSequence as number) <= handledThroughSequence && typeof record.text === 'string' &&
      (record.page === undefined || typeof record.page === 'string') && (record.summaryOnly === undefined || record.summaryOnly === true) &&
      (record.pageWithoutRecord === undefined || (record.pageWithoutRecord === true && record.page !== undefined));
  });
}

/** Stored recovery accounts (PersistedBundleStrategyState.v1Recovery): absent, null, or exactly the persisted shape. */
export function validRecovery(value: unknown, currentSequence: number): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const seq = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= currentSequence;
  const { tries, wrote, gaps } = value as { tries?: unknown; wrote?: unknown; gaps?: unknown };
  if (!validGapAccounts(gaps, seq)) return false;
  if (wrote !== undefined && (!Array.isArray(wrote) || !wrote.every(seq))) return false;
  if (tries === undefined) return true;
  // One account for each stretch: with two, which one bounds it would be open.
  return Array.isArray(tries) && new Set(tries.map((one: { throughSequence?: unknown } | null) => one?.throughSequence)).size === tries.length &&
    tries.every((raw: unknown) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
      const a = raw as Record<string, unknown>;
      return seq(a.fromSequence) && seq(a.throughSequence) && a.fromSequence <= a.throughSequence && seq(a.beforeWindow) &&
        Number.isSafeInteger(a.attempts) && (a.attempts as number) >= 0 && Number.isFinite(a.notBefore);
    });
}
