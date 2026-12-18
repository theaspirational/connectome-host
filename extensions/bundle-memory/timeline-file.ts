/**
 * nativeReview.v1TimelineFiles: the timeline page a Review writes into the bundle for the stretch it read.
 *
 * The Host builds the page, not the model: its path, `type: timeline`, the period, the tags and
 * `folded: false` come from what the Host knows (the stretch's stored rows and what started the pass), so a
 * Review cannot get its period or its name wrong. The Review gives only words: its summary becomes the
 * title and the description, its handoff record the body.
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
    'folded: false',
    '---',
    '',
    body,
    '',
  ].join('\n');
  const entry = `${title}\n${isoSeconds(start)} to ${isoSeconds(end)}\n\n${body}`;
  return { path, content, entry };
}
