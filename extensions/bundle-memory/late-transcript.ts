/**
 * nativeReview.v1GapReview: the source a late Review reads. One stretch of stored history that got no Review
 * when it happened, with some of the conversation before and after it, as text the Host builds for that
 * one request. The stored rows are only read; nothing here changes them.
 *
 * The request is the Host's own (no shared prefix, no prompt cache to keep), so the stretch is shortened:
 *
 * - a tool call is left out together with its result, as a pair, when it is a read of memory (the Review
 *   reads the notes itself) or an exact repeat (same tool, same input, same result as an earlier call of
 *   the stretch);
 * - a long result, call input or message text is cut in the middle;
 * - a block with no text form (an image) is named, not shown; private reasoning is not included.
 *
 * What is said in the conversation is kept before what a tool printed. A call's input is the agent's own
 * text (an agent that answers through a tool has its replies there), so it has the room of a message text,
 * under one rule for every tool. A stretch that does not fit is shortened in stages: results first, message
 * texts and call inputs last (LATE_TRANSCRIPT_STAGES).
 *
 * A stretch that is too long even so, or whose cut texts could not all be read on, is not cut: its oldest parts stand in it
 * as summaries the same pass wrote from them (window-compaction.ts, LATE_TRANSCRIPT_UNCUT).
 *
 * Every removal and every cut leaves a record at its place, and the heading counts them. A cut names its
 * omitted part with a "ref", and that part can be read on within the same pass (LateSourceReader): only
 * the omitted part of a block this source shows cut, never another stored row or a block left out.
 * Each row is one JSON line: message text is always a JSON string and a Host record always an object, so no
 * stored text can pass for a Host record.
 */
import { DEFAULT_REVIEW_PROMPTS, type ReviewPrompts } from './review-prompts.js';
import type { Sequence, StoredMessage } from '@animalabs/context-manager';
import { buildAtomicUnits } from './cut-planner.js';
import type { V1LateRead, V1TimelineLate } from './types.js';

/** The most characters of one message text, one call input (as JSON) and one result that are shown. */
export interface LateTranscriptLimits {
  textChars: number;
  inputChars: number;
  resultChars: number;
}

/**
 * The limits of the stretch, tried in order until the whole source fits: as it is read best; results
 * tighter; texts and inputs tighter; and the tightest form, in which a call input keeps only its start and end.
 */
export const LATE_TRANSCRIPT_STAGES: readonly LateTranscriptLimits[] = [
  { textChars: 12_000, inputChars: 12_000, resultChars: 2_000 },
  { textChars: 12_000, inputChars: 12_000, resultChars: 500 },
  { textChars: 4_000, inputChars: 4_000, resultChars: 500 },
  { textChars: 4_000, inputChars: 300, resultChars: 500 },
];
export const LATE_TRANSCRIPT_LIMITS: LateTranscriptLimits = LATE_TRANSCRIPT_STAGES[0]!;
/** A stretch whose Timeline record is recovered, where it has the room: nothing that was said is cut (`whole`). */
export const LATE_TRANSCRIPT_WHOLE: LateTranscriptLimits = {
  textChars: Number.MAX_SAFE_INTEGER, inputChars: Number.MAX_SAFE_INTEGER, resultChars: LATE_TRANSCRIPT_LIMITS.resultChars,
};
/** A stretch too long for one request, whose oldest parts stand in it as notes (window-compaction.ts): nothing of it is cut. */
export const LATE_TRANSCRIPT_UNCUT: LateTranscriptLimits = {
  textChars: Number.MAX_SAFE_INTEGER, inputChars: Number.MAX_SAFE_INTEGER, resultChars: Number.MAX_SAFE_INTEGER,
};
/** The rows before and after the stretch. */
export const LATE_CONTEXT_LIMITS: LateTranscriptLimits = { textChars: 6_000, inputChars: 6_000, resultChars: 300 };
/** The most characters of context on each side; whole exchanges only, nearest first. */
export const LATE_CONTEXT_MAX_CHARS = 16_000;
/** The most characters of the whole source; a stretch that does not fit even shortened is not reviewed. */
export const LATE_TRANSCRIPT_MAX_CHARS = 400_000;
/**
 * Later Timeline records shown as context: how many, and how much of each. A record within the length a Review is
 * asked for (MAX_RBW_HANDOFF_CHARS) is shown whole; a longer one is shortened here, with the omission marked.
 */
export const LATE_LATER_HANDOFFS = 5;
export const LATE_LATER_HANDOFF_CHARS = 2_400;
/**
 * Reading a cut on: the most characters of all pages of one pass. A pass reads on no more than this, and
 * no more than its source left free under the source's own bound (lateSourceAllowance): the source and
 * what is read on of it together never exceed what a source may hold.
 */
export const LATE_SOURCE_TOTAL_CHARS = 200_000;

/** How many characters a pass may read on of a source of `sourceChars` characters. */
export function lateSourceAllowance(sourceChars: number, maxChars = LATE_TRANSCRIPT_MAX_CHARS, totalChars = LATE_SOURCE_TOTAL_CHARS): number {
  return Math.max(0, Math.min(totalChars, maxChars - sourceChars));
}

/** What was shortened in the stretch itself (the context rows are not counted). Counts only. */
export interface LateTranscriptStats {
  rows: number;
  /** Calls left out with their results: reads of memory, and exact repeats. */
  memoryReadsLeftOut: number;
  repeatsLeftOut: number;
  resultsCut: number;
  inputsCut: number;
  textsCut: number;
  /** Blocks with no text form (images and unknown kinds). */
  blocksNotShown: number;
}

/** Whether anything was left out of the stretch or cut in it. */
export function lateTranscriptShortened(stats: LateTranscriptStats): boolean {
  return stats.memoryReadsLeftOut + stats.repeatsLeftOut + stats.resultsCut + stats.inputsCut + stats.textsCut +
    stats.blocksNotShown > 0;
}

/** What a late Review's entry says of its shortened source (V1TimelineLate.shortened); undefined: it was given whole. */
export function lateShortened(stats: LateTranscriptStats): V1TimelineLate['shortened'] {
  return lateTranscriptShortened(stats) ? {
    callsLeftOut: stats.memoryReadsLeftOut + stats.repeatsLeftOut,
    resultsCut: stats.resultsCut,
    inputsCut: stats.inputsCut,
    textsCut: stats.textsCut,
    blocksNotShown: stats.blocksNotShown,
  } : undefined;
}

/**
 * One block the source shows cut. `text` is the whole text the cut was made in (for a call input, its JSON
 * with sorted keys), and [from, to) the part that is not shown.
 */
export interface LateSourceCut {
  /** "s<sequence>.<index of the block in its row>". */
  ref: string;
  kind: 'text' | 'input' | 'result';
  /** In the stretch (true), or in the rows shown before or after it. */
  stretch: boolean;
  /**
   * The stored rows this block is evidence of: its own row, and the other half of its exchange (for a
   * result the row of its call, for a call input the row of its result).
   */
  rows: Sequence[];
  text: string;
  from: number;
  to: number;
}

/**
 * A resident's tool that only reads the bundle or the timeline: the search and the read of its notes and the timeline
 * read, each under the names that older conversations have it by too (the first two then under any connector prefix). A write is never one.
 */
export function isMemoryReadTool(name: string): boolean {
  return /^memory--(?:search|read|timeline)$/.test(name) || /(?:^|--)okfy_(?:query|show)$/.test(name) || name === 'bundle-memory--timeline';
}

type Block = Record<string, unknown>;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const isLowSurrogate = (text: string, index: number): boolean => {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
};

/**
 * A text over `max` characters with its middle left out: what is shown (the form of the host's logged error
 * text, logging-error-fields.ts boundText, which a test holds it to) and the bounds of what is not.
 */
export function cutMiddle(text: string, max: number): { shown: string; from: number; to: number } {
  const marker = ` …[${text.length} of ${text.length} characters omitted]… `.length;
  const budget = Math.max(0, max - marker);
  const tail = Math.floor(budget / 4);
  let from = budget - tail;
  if (from > 0 && isLowSurrogate(text, from)) from--;
  let to = text.length - tail;
  if (to < text.length && isLowSurrogate(text, to)) to++;
  return { shown: `${text.slice(0, from)} …[${to - from} of ${text.length} characters omitted]… ${text.slice(to)}`, from, to };
}

/** A result's text, and how many of its parts have no text form. */
function resultText(content: unknown): { text: string; notShown: number } {
  if (typeof content === 'string') return { text: content, notShown: 0 };
  if (!Array.isArray(content)) return { text: '', notShown: content === undefined || content === null ? 0 : 1 };
  const parts: string[] = [];
  let notShown = 0;
  for (const part of content as unknown[]) {
    const block = part as Block | null;
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else notShown++;
  }
  return { text: parts.join('\n'), notShown };
}

/**
 * The stored summary of a late Review's entry. It says what the entry is in its own words, ahead of the
 * Review's summary, so that a reader that does not know the entry's `late` field (an older build after a
 * rollback) still shows a late Review as one, and an open gap as open.
 */
export function lateEntrySummary(gap: number, summary: string, incomplete: boolean | 'unread'): string {
  // 'unread': the Host's own fact (the Review did not read to its end a cut text of what was said).
  const head = incomplete === 'unread'
    ? `NOT CLOSED. Late Review of [h${gap}] over a shortened source; it did not read all the cut text of the conversation`
    : incomplete
    ? `NOT CLOSED. Late Review of [h${gap}] over a shortened source; its answer depends on material that was left out`
    : `Late Review of [h${gap}], which got no Review when it happened`;
  const own = summary.trim();
  return own === '' ? `${head}.` : `${head}: ${own}`;
}

const flat = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max) : one;
};

function isoTime(at: unknown): string | null {
  const date = at instanceof Date ? at : typeof at === 'string' || typeof at === 'number' ? new Date(at) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * The rows as JSON lines, shortened. A row all of whose blocks were left out silently (the result of a call
 * that was left out, private reasoning) gives no line. `cuts` lists every block shown cut, in order.
 */
export function renderLateRows(
  rows: readonly StoredMessage[],
  limits: LateTranscriptLimits,
  stretch = true,
): { lines: string[]; stats: LateTranscriptStats; cuts: LateSourceCut[] } {
  const stats: LateTranscriptStats = {
    rows: rows.length, memoryReadsLeftOut: 0, repeatsLeftOut: 0, resultsCut: 0, inputsCut: 0, textsCut: 0, blocksNotShown: 0,
  };
  // The first result of each call, wherever in the rows it is, and the row of each call.
  const results = new Map<string, { text: string; failed: boolean; notShown: number; sequence: Sequence }>();
  const callRows = new Map<string, Sequence>();
  for (const row of rows) {
    for (const raw of Array.isArray(row.content) ? row.content : []) {
      const block = raw as unknown as Block;
      if (block?.type === 'tool_use' && typeof block.id === 'string' && !callRows.has(block.id)) callRows.set(block.id, row.sequence);
      if (block?.type !== 'tool_result' || typeof block.toolUseId !== 'string' || results.has(block.toolUseId)) continue;
      results.set(block.toolUseId, { ...resultText(block.content), failed: block.isError === true, sequence: row.sequence });
    }
  }
  // Each call, in order: kept under a label, or left out with its result.
  const calls = new Map<string, { label: string } | { leftOut: 'memory-read' | 'repeat'; same?: string }>();
  const seen = new Map<string, string>();
  let labels = 0;
  for (const row of rows) {
    for (const raw of Array.isArray(row.content) ? row.content : []) {
      const block = raw as unknown as Block;
      if (block?.type !== 'tool_use' || typeof block.id !== 'string' || calls.has(block.id)) continue;
      const name = typeof block.name === 'string' ? block.name : '';
      const result = results.get(block.id);
      if (result && isMemoryReadTool(name)) {
        calls.set(block.id, { leftOut: 'memory-read' });
        stats.memoryReadsLeftOut++;
        continue;
      }
      const label = `c${++labels}`;
      // An exact repeat is told by the result's whole text. A result with a part that has no text form (an
      // image) cannot be compared here, so it is never taken for a repeat.
      if (result && result.notShown === 0) {
        const key = `${name}\u0000${stableJson(block.input)}\u0000${result.failed ? 'failed' : 'ok'}\u0000${result.notShown}\u0000${result.text}`;
        const same = seen.get(key);
        if (same !== undefined) {
          labels--;
          calls.set(block.id, { leftOut: 'repeat', same });
          stats.repeatsLeftOut++;
          continue;
        }
        seen.set(key, label);
      }
      calls.set(block.id, { label });
    }
  }

  const rendered = new Set<string>();
  const lines: string[] = [];
  const cuts: LateSourceCut[] = [];
  /** Records a cut and gives what its place shows: the shortened text and the ref of the omitted part. */
  const cutAt = (
    row: StoredMessage, index: number, kind: LateSourceCut['kind'], text: string, max: number, other?: Sequence,
  ): { shown: string; ref: string } => {
    const { shown, from, to } = cutMiddle(text, max);
    const ref = `s${row.sequence}.${index}`;
    cuts.push({ ref, kind, stretch, rows: other === undefined || other === row.sequence ? [row.sequence] : [row.sequence, other], text, from, to });
    return { shown, ref: `${ref}@${from}` };
  };
  for (const row of rows) {
    const content: unknown[] = [];
    const blocks: unknown[] = Array.isArray(row.content) ? row.content : [];
    for (const [index, raw] of blocks.entries()) {
      const block = raw as unknown as Block;
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text') {
        const text = typeof block.text === 'string' ? block.text : '';
        if (text.trim() === '') continue;
        if (text.length > limits.textChars) {
          stats.textsCut++;
          const cut = cutAt(row, index, 'text', text, limits.textChars);
          content.push({ text: cut.shown, cut: true, characters: text.length, ref: cut.ref });
        } else {
          content.push(text);
        }
        continue;
      }
      if (block.type === 'tool_use') {
        const id = typeof block.id === 'string' ? block.id : '';
        const name = typeof block.name === 'string' ? flat(block.name, 120) : 'unknown';
        const call = calls.get(id);
        // A second block with an id already rendered is not a call of its own.
        if (!call || rendered.has(id)) {
          stats.blocksNotShown++;
          content.push({ not_shown: 'tool call with no usable id' });
          continue;
        }
        rendered.add(id);
        const result = results.get(id);
        if ('leftOut' in call) {
          content.push({
            left_out: 'call and its result',
            tool: name,
            characters: stableJson(block.input).length + (result?.text.length ?? 0),
            why: call.leftOut === 'memory-read' ? 'a read of memory; read the notes yourself' : `the same call with the same result as ${call.same}`,
          });
          continue;
        }
        const input = stableJson(block.input);
        let shown: Record<string, unknown> = { input: block.input ?? null };
        if (input.length > limits.inputChars) {
          stats.inputsCut++;
          const cut = cutAt(row, index, 'input', input, limits.inputChars, result?.sequence);
          shown = { input_cut: cut.shown, cut: true, characters: input.length, ref: cut.ref };
        }
        content.push({ call: call.label, tool: name, ...shown, ...(result ? {} : { result: 'none stored in this stretch' }) });
        continue;
      }
      if (block.type === 'tool_result') {
        const id = typeof block.toolUseId === 'string' ? block.toolUseId : '';
        const call = calls.get(id);
        if (call && 'leftOut' in call) continue;
        const own = resultText(block.content);
        const cut = own.text.length > limits.resultChars
          ? cutAt(row, index, 'result', own.text, limits.resultChars, callRows.get(id))
          : null;
        if (cut) stats.resultsCut++;
        stats.blocksNotShown += own.notShown;
        content.push({
          result: call ? call.label : 'of a call outside this stretch',
          ...(block.isError === true ? { failed: true } : {}),
          text: cut ? cut.shown : own.text,
          ...(cut ? { cut: true, characters: own.text.length, ref: cut.ref } : {}),
          ...(own.notShown > 0 ? { not_shown: `${own.notShown} parts with no text form` } : {}),
        });
        continue;
      }
      if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
      stats.blocksNotShown++;
      content.push({ not_shown: block.type === 'image' ? 'image' : 'block with no text form' });
    }
    if (content.length === 0) continue;
    const external = row.metadata?.external as { channelId?: unknown } | undefined;
    const channel = external?.channelId ?? row.metadata?.channelId;
    lines.push(JSON.stringify({
      sequence: row.sequence,
      time: isoTime(row.timestamp),
      participant: flat(String(row.participant ?? ''), 120),
      ...(typeof channel === 'string' ? { channel: flat(channel, 120) } : {}),
      content,
    }));
  }
  return { lines, stats, cuts };
}

/**
 * The rows of `candidates` nearest the stretch that fit `maxChars` as rendered: whole exchanges only (a tool
 * call is never parted from its result), contiguous, nearest first. `side` says which end is the near one.
 */
export function lateContextRows(
  candidates: readonly StoredMessage[],
  side: 'before' | 'after',
  estimateTokens: (row: StoredMessage) => number,
  maxChars = LATE_CONTEXT_MAX_CHARS,
): StoredMessage[] {
  if (candidates.length === 0) return [];
  const units = buildAtomicUnits([...candidates], estimateTokens);
  const ordered = side === 'before' ? [...units].reverse() : units;
  const taken: StoredMessage[] = [];
  let chars = 0;
  for (const unit of ordered) {
    const rows = candidates.slice(unit.startIdx, unit.endIdx + 1);
    const size = renderLateRows(rows, LATE_CONTEXT_LIMITS, false).lines.reduce((sum, line) => sum + line.length + 1, 0);
    if (chars + size > maxChars) break;
    chars += size;
    if (side === 'before') taken.unshift(...rows);
    else taken.push(...rows);
  }
  return taken;
}

export interface LateTranscriptInput {
  /** The gap's own timeline entry, where it has one. */
  ordinal?: number;
  fromSequence: Sequence;
  throughSequence: Sequence;
  fromAt: string | null;
  throughAt: string | null;
  /** The stored rows of the stretch, oldest first. */
  rows: readonly StoredMessage[];
  /** Stored rows before and after it to choose the context from (oldest first). */
  before: readonly StoredMessage[];
  after: readonly StoredMessage[];
  /** nativeReview.v1Handoff: the Host's statement of what precedes the stretch, the whole record in it (stretchContextText). */
  preceding?: string;
  /** Only with every message text and call input in full (LATE_TRANSCRIPT_WHOLE), or not at all. */
  whole?: true;
  /**
   * The notes of the stretch's oldest parts (window-compaction.ts), which stand in it before its rows from `from` on. The
   * rows are then shown uncut (LATE_TRANSCRIPT_UNCUT), or not at all.
   */
  compacted?: { notes: readonly string[]; from: Sequence };
  /** Only the stretch is read (record-recovery.ts): no part for rows around it or for later records. */
  alone?: true;
  /** Handoffs of Reviews credited after the stretch, oldest first. */
  later: ReadonlyArray<{ ordinal: number; fromAt: string | null; throughAt: string | null; handoff: string }>;
  estimateTokens: (row: StoredMessage) => number;
  maxChars?: number;
  /** The recipe's texts over the Host's (prompts.lateTranscript.*). */
  prompts?: ReviewPrompts;
}

export type LateTranscript =
  | {
      ok: true;
      text: string;
      stats: LateTranscriptStats;
      /** Which of LATE_TRANSCRIPT_STAGES the stretch was built with (0: the first). */
      stage: number;
      /** Every block this source shows cut: the stretch's, and the context's. */
      cuts: LateSourceCut[];
    }
  | { ok: false; chars: number };

function shortenedLine(stats: LateTranscriptStats, p: ReviewPrompts): string {
  if (!lateTranscriptShortened(stats)) return p.text('lateTranscript.notShortened');
  return p.text('lateTranscript.shortened', {
    leftOut: stats.memoryReadsLeftOut + stats.repeatsLeftOut,
    memoryReads: stats.memoryReadsLeftOut,
    repeats: stats.repeatsLeftOut,
    resultsCut: stats.resultsCut,
    inputsCut: stats.inputsCut,
    textsCut: stats.textsCut,
    notShown: stats.blocksNotShown,
  });
}

/** The whole source of one late Review, by the first stage of limits it fits with; refused when it fits with none. */
export function buildLateTranscript(input: LateTranscriptInput): LateTranscript {
  const maxChars = input.maxChars ?? LATE_TRANSCRIPT_MAX_CHARS;
  const p = input.prompts ?? DEFAULT_REVIEW_PROMPTS;
  const before = renderLateRows(lateContextRows(input.before, 'before', input.estimateTokens), LATE_CONTEXT_LIMITS, false);
  const after = renderLateRows(lateContextRows(input.after, 'after', input.estimateTokens), LATE_CONTEXT_LIMITS, false);
  const later = input.later.slice(0, LATE_LATER_HANDOFFS).map((entry) =>
    JSON.stringify({ entry: `h${entry.ordinal}`, from: entry.fromAt, to: entry.throughAt, handoff: entry.handoff.length > LATE_LATER_HANDOFF_CHARS ? cutMiddle(entry.handoff, LATE_LATER_HANDOFF_CHARS).shown : entry.handoff }));
  let last = 0;
  const { compacted } = input;
  for (const [stage, limits] of (compacted ? [LATE_TRANSCRIPT_UNCUT] : input.whole ? [LATE_TRANSCRIPT_WHOLE] : LATE_TRANSCRIPT_STAGES).entries()) {
    const { lines, stats, cuts } = renderLateRows(compacted ? input.rows.filter((row) => row.sequence >= compacted.from) : input.rows, limits);
    const text = [
      p.text('lateTranscript.heading', {
        ordinal: input.ordinal ?? '-', fromSequence: input.fromSequence, throughSequence: input.throughSequence,
        fromAt: input.fromAt ?? p.text('lateTranscript.timeUnknown'),
        throughAt: input.throughAt ?? p.text('lateTranscript.timeUnknown'),
        rows: input.rows.length,
      }),
      p.text('lateTranscript.howToRead'),
      ...(compacted && compacted.notes.length > 0 ? [p.text('lateTranscript.summarized', { fromSequence: compacted.from })] : []),
      ...(compacted && compacted.notes.length > 0 && !lateTranscriptShortened(stats) ? [] : [shortenedLine(stats, p)]),
      ...(input.preceding !== undefined ? [input.preceding] : []),
      ...(input.alone ? [] : [
        p.text('lateTranscript.before'),
        before.lines.length > 0 ? before.lines.join('\n') : p.text('lateTranscript.nothing'),
      ]),
      p.text('lateTranscript.stretch'),
      ...(compacted?.notes ?? []),
      lines.length > 0 ? lines.join('\n') : p.text('lateTranscript.noTextRows'),
      ...(input.alone ? [] : [
        p.text('lateTranscript.after'),
        after.lines.length > 0 ? after.lines.join('\n') : p.text('lateTranscript.nothing'),
        p.text('lateTranscript.later'),
        later.length > 0 ? later.join('\n') : p.text('lateTranscript.none'),
      ]),
    ].join('\n\n');
    if (text.length <= maxChars) return { ok: true, text, stats, stage, cuts: [...before.cuts, ...cuts, ...after.cuts] };
    last = text.length;
  }
  return { ok: false, chars: last };
}

/** One page of the omitted part of a cut block. */
export interface LateSourcePage {
  /** The ref that was asked, as sent. */
  ref: string;
  kind: LateSourceCut['kind'];
  /** The characters this page holds, [from, through), of `characters` in the whole block. */
  from: number;
  through: number;
  characters: number;
  text: string;
  /** The ref of the rest of the omitted part, when this page does not end it. */
  next?: string;
}

/**
 * Why a ref is not read: fixed words, never the ref's own text. `limit`: the pass has read all it may of its
 * source. `noRoom`: it may read more, but the caller has no room for a page now.
 */
export type LateSourceRefusal = 'malformed' | 'unknown' | 'outside' | 'limit' | 'noRoom';

/**
 * Reading on what one late pass's source shows cut. It serves only the omitted part of a block of that
 * source's own list of cuts, under a total of its own for the pass, and remembers what was served: a cut
 * is read once every character of its omitted part was served. A page holds the omitted part from the ref
 * to its end, or as much of it as the pass may still read (and then names the ref of the rest).
 */
export class LateSourceReader {
  private readonly byRef = new Map<string, LateSourceCut>();
  private readonly served = new Map<string, Array<[number, number]>>();
  private servedChars = 0;
  private pagesServed = 0;

  constructor(
    cuts: readonly LateSourceCut[],
    private readonly limits: { pageChars: number; totalChars: number } =
      { pageChars: LATE_SOURCE_TOTAL_CHARS, totalChars: LATE_SOURCE_TOTAL_CHARS },
  ) {
    for (const cut of cuts) if (!this.byRef.has(cut.ref)) this.byRef.set(cut.ref, cut);
  }

  /** Pages served in this pass, the characters they held, and how many more the pass may read. */
  get pages(): number { return this.pagesServed; }
  get chars(): number { return this.servedChars; }
  get remainingChars(): number { return Math.max(0, this.limits.totalChars - this.servedChars); }

  /** `maxChars`: the room the caller has for this page, when less than the reader's own limits leave. */
  page(ref: unknown, maxChars = Number.POSITIVE_INFINITY): { ok: true; page: LateSourcePage } | { ok: false; why: LateSourceRefusal } {
    const match = typeof ref === 'string' ? /^(s\d{1,15}\.\d{1,6})@(\d{1,9})$/.exec(ref) : null;
    if (!match) return { ok: false, why: 'malformed' };
    const cut = this.byRef.get(match[1]!);
    if (!cut) return { ok: false, why: 'unknown' };
    let from = Number(match[2]);
    // Only the omitted part: what is before and after it is in the source already.
    if (from < cut.from || from >= cut.to) return { ok: false, why: 'outside' };
    const allowed = Math.min(this.limits.pageChars, this.limits.totalChars - this.servedChars);
    if (allowed <= 0) return { ok: false, why: 'limit' };
    const room = Math.min(allowed, Math.floor(maxChars));
    if (room <= 0) return { ok: false, why: 'noRoom' };
    if (from > cut.from && isLowSurrogate(cut.text, from)) from--;
    let through = Math.min(cut.to, from + room);
    if (through < cut.to && through - from > 1 && isLowSurrogate(cut.text, through)) through--;
    const spans = this.served.get(cut.ref) ?? [];
    spans.push([from, through]);
    this.served.set(cut.ref, spans);
    this.servedChars += through - from;
    this.pagesServed++;
    return {
      ok: true,
      page: {
        ref: ref as string, kind: cut.kind, from, through, characters: cut.text.length, text: cut.text.slice(from, through),
        ...(through < cut.to ? { next: `${cut.ref}@${through}` } : {}),
      },
    };
  }

  /**
   * Take back a page that was served and then removed from the pass before the Review was sent it: it was not
   * read, so it counts neither as evidence nor against what the pass may read. Another serving of it stands.
   */
  withdraw(page: LateSourcePage): void {
    const spans = this.served.get(page.ref.slice(0, page.ref.indexOf('@'))) ?? [];
    const at = spans.findIndex(([from, through]) => from === page.from && through === page.through);
    if (at < 0) return;
    spans.splice(at, 1);
    this.servedChars -= page.through - page.from;
    this.pagesServed--;
  }

  /** The first character of the omitted part that was not served yet (`cut.to` when all of it was). */
  private readThrough(cut: LateSourceCut): number {
    const spans = [...(this.served.get(cut.ref) ?? [])].sort((a, b) => a[0] - b[0]);
    let at = cut.from;
    for (const [from, through] of spans) {
      if (from > at) break;
      if (through > at) at = through;
    }
    return Math.min(at, cut.to);
  }

  private isRead(cut: LateSourceCut): boolean {
    return this.readThrough(cut) >= cut.to;
  }

  /**
   * Of the block a ref names, only the pages in `shown` count as read from now on. What was served of it stays spent of
   * what the pass may read: unlike a withdrawn page, the Review was sent it.
   */
  holdTo(ref: string, shown: readonly LateSourcePage[]): void {
    const block = ref.slice(0, ref.indexOf('@'));
    if (!this.served.has(block)) return;
    this.served.set(block, shown.filter((page) => page.ref.startsWith(`${block}@`)).map((page) => [page.from, page.through]));
  }

  /** The refs, from the first omitted character, of every cut in the exchanges of these stored rows, read or not. */
  cutsIn(sequences: readonly Sequence[]): string[] {
    const wanted = new Set<Sequence>(sequences);
    return [...this.byRef.values()].filter((cut) => cut.rows.some((row) => wanted.has(row))).map((cut) => `${cut.ref}@${cut.from}`);
  }

  /** How many characters of the omitted part a ref names are left from the first one not served on. A ref of no such block: 0. */
  unreadChars(ref: string): number {
    const at = ref.indexOf('@');
    const cut = at > 0 ? this.byRef.get(ref.slice(0, at)) : undefined;
    return cut === undefined ? 0 : cut.to - this.readThrough(cut);
  }

  /** How many characters the whole omitted part of the block a ref names has, read or not. A ref of no such block: 0. */
  omittedChars(ref: string): number {
    const cut = this.byRef.get(ref.slice(0, Math.max(0, ref.indexOf('@'))));
    return cut === undefined ? 0 : cut.to - cut.from;
  }

  /** Whether the whole omitted part of the block a ref names was served. A ref of no such block: false. */
  isReadToEnd(ref: string): boolean {
    const at = ref.indexOf('@');
    const cut = at > 0 ? this.byRef.get(ref.slice(0, at)) : undefined;
    return cut !== undefined && this.isRead(cut);
  }

  /** Cuts of the stretch whose omitted part was not read to its end, by kind. Counts only. */
  unread(): { texts: number; inputs: number; results: number } {
    const count = { texts: 0, inputs: 0, results: 0 };
    for (const cut of this.byRef.values()) {
      if (!cut.stretch || this.isRead(cut)) continue;
      if (cut.kind === 'text') count.texts++;
      else if (cut.kind === 'input') count.inputs++;
      else count.results++;
    }
    return count;
  }

  /** Whether a message text or a call input of the stretch was not read to its end. */
  get saidUnread(): boolean {
    const { texts, inputs } = this.unread();
    return texts + inputs > 0;
  }

  /** What was served of the omitted parts, of the stretch and of what is shown beside it; touching pages as one. */
  readParts(): V1LateRead[] {
    const read: V1LateRead[] = [];
    for (const cut of this.byRef.values()) {
      for (const [from, through] of [...(this.served.get(cut.ref) ?? [])].sort((a, b) => a[0] - b[0])) {
        const last = read.at(-1);
        if (last?.ref === cut.ref && from <= last.through) last.through = Math.max(last.through, through);
        else read.push({ ref: cut.ref, from, through });
      }
    }
    return read;
  }

  /** A reader of the same source and bounds that has served nothing: what it serves is not read here. */
  fresh(): LateSourceReader {
    return new LateSourceReader([...this.byRef.values()], this.limits);
  }

  /**
   * The refs of the omitted parts that stand unread in the exchanges of these stored rows (stretch or context).
   * `saidOnly`: message texts and call inputs, not results.
   */
  unreadIn(sequences: readonly Sequence[], saidOnly = false): string[] {
    const wanted = new Set<Sequence>(sequences);
    const refs: string[] = [];
    for (const cut of this.byRef.values()) {
      if (saidOnly && cut.kind === 'result') continue;
      if (cut.rows.some((row) => wanted.has(row)) && !this.isRead(cut)) refs.push(`${cut.ref}@${this.readThrough(cut)}`);
    }
    return refs;
  }
}
