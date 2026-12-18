/**
 * nativeReview.v1TimelineFiles: the timeline page a Review writes into the bundle for the stretch it read.
 *
 * The Host builds the page, not the model: its path, `type: timeline`, the period, the tags and
 * `folded` come from what the Host knows (the stretch's stored rows, what started the pass and what it decided),
 * so a Review cannot get its period or its name wrong. The Review gives only words: its summary becomes the
 * title and the description, its handoff record the body. `folded: true` from the start (v1IdleReview.fold) marks
 * the record of a pass that changed nothing and left Idle nothing to weigh (timelineRecordNeedsFold).
 *
 *   notes/timeline/2026-12/20261216t141502z--20261216t183000z-idle
 *
 * Only lower-case letters, digits, `-` and `_` (the notes/ ID rule of notes-scope.ts). The month folder keeps
 * each folder small; the name gives order and keeps two pages apart.
 */
import type { ReviewWriteTrigger } from './write-origin.js';

export type TimelineFileKind = 'idle' | 'full' | 'gap' | 'manual' | 'review';

/** What started the pass, as the page's kind: the three idle starts are one kind. */
export function timelineFileKind(trigger: ReviewWriteTrigger): TimelineFileKind {
  switch (trigger) {
    case 'early':
    case 'cache-ttl':
    case 'quiet':
      return 'idle';
    case 'context-full':
      return 'full';
    case 'gap':
      return 'gap';
    case 'manual':
      return 'manual';
    default:
      return 'review';
  }
}

const KIND_TITLE: Record<TimelineFileKind, string> = {
  idle: 'Idle Review',
  full: 'Context Full Review',
  gap: 'Gap Review',
  manual: 'Manual Review',
  review: 'Review',
};

/** The longest title the Host writes, in characters, the kind's own words included. */
export const MAX_TIMELINE_TITLE_CHARS = 120;
/** The longest description the Host writes, in characters. */
export const MAX_TIMELINE_DESCRIPTION_CHARS = 300;

/** 2026-12-16T14:15:02.345Z → 20261216t141502z (seconds; the milliseconds are dropped). */
export function timelineStamp(at: Date): string {
  const iso = at.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}t${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}z`;
}

/** 2026-12-16T14:15:02.345Z → 2026-12-16T14:15:02Z. */
function isoSeconds(at: Date): string {
  return `${at.toISOString().slice(0, 19)}Z`;
}

/** One line, inner whitespace folded, cut to `max` characters with an ellipsis. */
function oneLine(text: string, max: number): string {
  const folded = text.replace(/\s+/g, ' ').trim();
  const chars = [...folded];
  return chars.length <= max ? folded : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** The first sentence or line of the summary, for the title. */
function headline(summary: string): string {
  const line = summary.trim().split(/\r?\n/, 1)[0] ?? '';
  const sentence = /^(.+?[.!?])(\s|$)/u.exec(line);
  return (sentence ? sentence[1]! : line).replace(/[.!?]$/u, '');
}

export interface TimelineFileInput {
  kind: TimelineFileKind;
  /** When the stretch's first and last stored rows were stored. */
  periodStart: Date;
  periodEnd: Date;
  /** The final decision's summary (may be empty). */
  summary: string;
  /** The final decision's handoff record; absent when it carried none. */
  handoff?: string;
  /** Written as already folded (`folded: true`): nothing in it is left for an idle pass to fold. Absent: `folded: false`. */
  folded?: true;
}

/** A part of a record that names nothing: "none", "nothing", "n/a", a dash. */
const NOTHING_PART_RE = /^(?:none|nothing|no|n\/a|-+|—)[.!]?$/i;
const RECORD_PART_RE = /^[ \t]*(?:Decided|Open|Last|For core):/i;

/**
 * Whether a handoff record has a "For core:" part that names something (gap.handoff asks a Gap Review to put each
 * standing rule or correction there for Idle to weigh against core): the text after the label, on its line and on
 * the lines up to the next part label (Decided:, Open:, Last:), list marks taken off, that is not empty and not a
 * word for nothing such as "none".
 */
export function handoffHasForCore(handoff: string): boolean {
  const lines = handoff.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const head = /^[ \t]*For core:(.*)$/i.exec(lines[i]!);
    if (!head) continue;
    const part = [head[1]!];
    for (let j = i + 1; j < lines.length && !RECORD_PART_RE.test(lines[j]!); j++) part.push(lines[j]!);
    const text = part.map((line) => line.replace(/^[ \t]*(?:[-*•]|\d+[.)])[ \t]+/u, '').trim()).filter(Boolean).join(' ');
    if (text !== '' && !NOTHING_PART_RE.test(text)) return true;
  }
  return false;
}

/**
 * v1IdleReview.fold: whether the record of a pass is left for an idle pass to fold (`folded: false`). A pass that
 * wrote something always leaves it. A pass that changed nothing (no_change, or a plan whose writes all fell away)
 * leaves it only when Idle must still weigh what it says: a Gap Review's record that is `incomplete` or carries a
 * "For core:" part (handoffHasForCore). Every other record of such a pass is written already folded.
 */
export function timelineRecordNeedsFold(input: { kind: TimelineFileKind; changed: boolean; incomplete?: boolean; handoff?: string }): boolean {
  if (input.changed) return true;
  return input.kind === 'gap' && (input.incomplete === true || handoffHasForCore(input.handoff ?? ''));
}

export interface TimelineFile {
  path: string;
  content: string;
  /** The page as the window that follows it shows it (nativeReview.v1LatestTimelineEntry): title, period, body. */
  entry: string;
}

/**
 * The page for one Review, or null when a time is not usable (the Host then writes no page and the pass
 * goes on as without v1TimelineFiles). An end before the start is put at the start.
 */
export function buildTimelineFile(input: TimelineFileInput): TimelineFile | null {
  const start = input.periodStart;
  const end = input.periodEnd.getTime() < start.getTime() ? start : input.periodEnd;
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) return null;
  const startStamp = timelineStamp(start);
  const endStamp = timelineStamp(end);
  const month = `${start.toISOString().slice(0, 4)}-${start.toISOString().slice(5, 7)}`;
  const path = `notes/timeline/${month}/${startStamp}--${endStamp}-${input.kind}`;

  const kindTitle = KIND_TITLE[input.kind];
  const head = headline(input.summary);
  const title = head ? oneLine(`${kindTitle}: ${head}`, MAX_TIMELINE_TITLE_CHARS) : kindTitle;
  const description = oneLine(input.summary, MAX_TIMELINE_DESCRIPTION_CHARS) || `${kindTitle} of this stretch, with no summary.`;

  const tags: string[] = [];
  const add = (tag: string) => { if (!tags.includes(tag)) tags.push(tag); };
  for (const stamp of [startStamp, endStamp]) add(`d${stamp.slice(0, 8)}`);
  for (const stamp of [startStamp, endStamp]) add(`m${stamp.slice(0, 6)}`);
  add(`review-${input.kind}`);

  const body = (input.handoff?.trim() || input.summary.trim() || 'No change.').replace(/\r\n?/g, '\n');
  // A JSON string is a YAML double-quoted scalar: quotes, backslashes and control characters stay safe.
  const content = [
    '---',
    'type: timeline',
    `title: ${JSON.stringify(title)}`,
    `description: ${JSON.stringify(description)}`,
    `tags: [${tags.join(', ')}]`,
    `period_start: ${isoSeconds(start)}`,
    `period_end: ${isoSeconds(end)}`,
    `folded: ${input.folded ? 'true' : 'false'}`,
    '---',
    '',
    body,
    '',
  ].join('\n');
  const entry = `${title}\n${isoSeconds(start)} to ${isoSeconds(end)}\n\n${body}`;
  return { path, content, entry };
}

/** The longest frontmatter block the fold helpers read, in characters. */
export const MAX_TIMELINE_FRONTMATTER_CHARS = 16_384;
const FOLDED_LINE_RE = /^folded:[ \t]*(\S.*?)?[ \t]*$/;

/** The frontmatter block of a page (between its first two `---` lines, LF only), or null when it has none. */
function frontmatterLines(text: string): { lines: string[]; end: number } | null {
  if (!text.startsWith('---\n')) return null;
  const close = text.indexOf('\n---', 3);
  if (close < 0 || close > MAX_TIMELINE_FRONTMATTER_CHARS) return null;
  const after = text.slice(close + 4, close + 5);
  if (after !== '' && after !== '\n') return null;
  const front = text.slice(4, close);
  if (front.includes('\r')) return null;
  return { lines: front === '' ? [] : front.split('\n'), end: close };
}

/**
 * v1IdleReview.fold: what a timeline page's frontmatter says of `folded`. `folded`: `folded: true`; `unfolded`:
 * `folded: false`, or no such key (a page built before the key existed); null: no frontmatter block the Host can
 * read, a second `folded` key, or any other value. Only the top-level key counts; nothing else is interpreted.
 */
export function timelineFoldState(text: string): 'folded' | 'unfolded' | null {
  const front = frontmatterLines(text);
  if (!front) return null;
  const values = front.lines.map((line) => FOLDED_LINE_RE.exec(line)).filter((m): m is RegExpExecArray => m !== null);
  if (values.length === 0) return 'unfolded';
  if (values.length > 1) return null;
  const value = values[0]![1];
  if (value === 'true') return 'folded';
  if (value === 'false') return 'unfolded';
  return null;
}

/**
 * v1IdleReview.fold: the same page with `folded: true` in its frontmatter: the one `folded` line rewritten in
 * place, or (no such key) added as the last frontmatter line. Every other byte, the body included, is kept. Null
 * when the page is not one timelineFoldState reads as unfolded.
 */
export function foldTimelineText(text: string): string | null {
  if (timelineFoldState(text) !== 'unfolded') return null;
  const front = frontmatterLines(text)!;
  const at = front.lines.findIndex((line) => FOLDED_LINE_RE.test(line));
  const lines = [...front.lines];
  if (at >= 0) lines[at] = 'folded: true';
  else lines.push('folded: true');
  return `---\n${lines.join('\n')}${text.slice(front.end)}`;
}
