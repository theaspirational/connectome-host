/**
 * nativeReview.v1TimelineFiles: the timeline page a Review writes into the bundle for the stretch it read.
 *
 * The Host builds the page, not the model: its path, `type: timeline`, the period, the tags and
 * `folded` come from what the Host knows (the stretch's stored rows, what started the pass and what it decided),
 * so a Review cannot get its period or its name wrong. The summary gives the dated title its topic and supplies
 * the description. The page keeps the whole summary beside the handoff; only the short record goes to the next
 * window. `folded: true` from the start (v1IdleReview.fold) marks
 * the record of a pass that changed nothing, did not say `"idle_work": true` and left Idle nothing to weigh
 * (timelineRecordNeedsFold).
 *
 *   notes/timeline/2026-12/20261216t141502z-to-20261216t183000z-idle-3f9c0a1b2c4d
 *
 * The month folder keeps each folder small; the stamps give order. The last part is the source key
 * (timelineSourceKey): the same stretch of the same session and branch gives the same ID on every retry and after a
 * restart, and two stretches never share one, even when their stamps are equal to the second.
 */
import { createHash } from 'node:crypto';
import { isIsoPageDate } from './frontmatter-dates.js';
import type { ReviewWriteTrigger } from './write-origin.js';

/** `full` is the name `pressure` had before: no new page has it, and a page that does is still this stretch's page. */
export const TIMELINE_FILE_KINDS = ['idle', 'pressure', 'full', 'gap', 'manual', 'review'] as const;
export type TimelineFileKind = typeof TIMELINE_FILE_KINDS[number];

/** The concept type of every page the Host writes; the bundle must declare it (timelineTypeFault). */
export const TIMELINE_CONCEPT_TYPE = 'timeline';

// The pinned OKFy (d657c0ee0f31667087612d71da72812fa27eaf73) refuses a write target unless every `/` segment is
// lower-kebab: core/src/okfy/proposals.py _validate_write_id over transcript_lint.py
// `_SEGMENT = r"[a-z0-9]+(?:-[a-z0-9]+)*"`. No `_`, no `--`, no leading or trailing `-`.
const OKFY_ID_SEGMENT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Whether pinned OKFy accepts `id` as the target of a create (its segment grammar). */
export function isOkfyWriteId(id: string): boolean {
  const segments = id.split('/');
  return segments.length > 1 && segments.every((segment) => OKFY_ID_SEGMENT_RE.test(segment));
}

/**
 * v1TimelineFiles: why the bundle cannot take the Host's pages, or null when it can. `declared` is the bundle's
 * `types` (BundleStore.declaredConceptTypes); null (none, or a declaration the Host cannot read exactly) is refused
 * too: the page is admitted only by a declaration that names it.
 */
export function timelineTypeFault(declared: readonly string[] | null): 'timeline-type-undeclared' | null {
  return declared?.includes(TIMELINE_CONCEPT_TYPE) ? null : 'timeline-type-undeclared';
}

/** What started the pass, as the page's kind: the three idle starts are one kind; the full context is the Pressure Review. */
export function timelineFileKind(trigger: ReviewWriteTrigger): TimelineFileKind {
  switch (trigger) {
    case 'early':
    case 'cache-ttl':
    case 'quiet':
      return 'idle';
    case 'context-full':
      return 'pressure';
    case 'gap':
      return 'gap';
    case 'manual':
      return 'manual';
    default:
      return 'review';
  }
}

/** The longest title the Host writes, in characters, the dates included. */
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

const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Permit word boundaries in unspaced Chinese and Japanese too. Don't take
 * the segmenter's breaks at punctuation inside a note ID or release tag. */
function cjkCut(text: string, budget: number): number {
  const words = new Intl.Segmenter(KANA.test(text) ? 'ja' : 'zh', { granularity: 'word' });
  let end = 0;
  let cut = 0;
  for (const { segment, isWordLike } of words.segment(text)) {
    end += [...segment].length;
    if (end > budget) break;
    if ((isWordLike && CJK.test(segment)) || /^[。！？、，]$/u.test(segment)) cut = end;
  }
  return cut;
}

/** If even the first token won't fit, supply a label rather than a misleading fragment. */
function oneLine(text: string, max: number): string {
  // Sanitize only the YAML fields. In Unicode mode Cs matches lone surrogates, never a valid pair.
  const folded = text.replace(/[\s\p{Cc}]+/gu, ' ').replace(/[\p{Cs}\ufffe\uffff]/gu, '\ufffd').trim();
  const chars = [...folded];
  if (chars.length <= max) return folded;
  const space = chars.lastIndexOf(' ', max - 1);
  const cut = CJK.test(folded) ? Math.max(space, cjkCut(folded, max - 1)) : space;
  return cut <= 0 ? '' : `${chars.slice(0, cut).join('')}…`;
}

/** The first sentence or line of the summary, skipping Markdown dividers and heading marks. */
function headline(summary: string): string {
  for (const raw of summary.split(/[\n\u0085\u2028\u2029]/u)) {
    const line = raw.trim().replace(/^#{1,6}\s+/u, '');
    if (!line || /^(?:-{3,}|\*{3,}|_{3,})$/u.test(line)) continue;
    const sentence = /^(.+?)(?:[.!?](?=\s|$)|[。！？])/u.exec(line);
    return sentence ? sentence[1]! : line;
  }
  return '';
}

/** One stored row at an end of the stretch: its sequence, its store ID and when it was stored. */
export interface TimelineSourceRow {
  sequence: number;
  id: string;
  at: Date;
}

/** The stretch a page records, as the Host's store has it. */
export interface TimelineSource {
  /**
   * The Review state the stretch belongs to: one value per session store, kept across restarts (the strategy gives
   * its first generation's activation time).
   */
  session: string;
  branch: string;
  first: TimelineSourceRow;
  last: TimelineSourceRow;
}

/** 12 hex digits of sha256 over the source: the same stretch of the same session and branch, the same key. */
export function timelineSourceKey(source: TimelineSource): string {
  const row = (r: TimelineSourceRow) => [r.sequence, r.id, r.at.getTime()];
  const canonical = JSON.stringify(['timeline-source', 1, source.session, source.branch, row(source.first), row(source.last)]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 12);
}

/** The period a source covers (an end before the start is put at the start), or null when a time is not usable. */
function timelinePeriod(source: TimelineSource): { start: Date; end: Date } | null {
  const start = source.first.at;
  const end = source.last.at.getTime() < start.getTime() ? start : source.last.at;
  return Number.isFinite(start.getTime()) && Number.isFinite(end.getTime()) ? { start, end } : null;
}

function timelineId(kind: TimelineFileKind, start: Date, end: Date, key: string): string {
  const month = `${start.toISOString().slice(0, 4)}-${start.toISOString().slice(5, 7)}`;
  return `notes/timeline/${month}/${timelineStamp(start)}-to-${timelineStamp(end)}-${kind}-${key}`;
}

/** ID order gives start order only with a real start stamp in its matching month folder. */
export function hasTimelineStartStamp(id: string): boolean {
  const stamp = /^notes\/timeline\/(\d{4})-(\d{2})\/\1\2(\d{2})t(\d{2})(\d{2})(\d{2})z-/.exec(id);
  if (!stamp) return false;
  const [, year, month, day, hour, minute, second] = stamp;
  return isIsoPageDate(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
}

/**
 * Every ID a page for this source can have, one per kind: a retry the Host started another way still finds the page
 * an earlier attempt wrote. Empty when a time is not usable.
 */
export function timelineSourceIds(source: TimelineSource): string[] {
  const period = timelinePeriod(source);
  if (!period) return [];
  const key = timelineSourceKey(source);
  return TIMELINE_FILE_KINDS.map((kind) => timelineId(kind, period.start, period.end, key));
}

export interface TimelineFileInput {
  kind: TimelineFileKind;
  /** The stretch: its period is when its first and last stored rows were stored. */
  source: TimelineSource;
  /** The final decision's summary (may be empty). */
  summary: string;
  /** The final decision's handoff record; absent when it carried none. */
  handoff?: string;
  /** Written as already folded (`folded: true`): nothing in it is left for an idle pass to fold. Absent: `folded: false`. */
  folded?: true;
}

/** A part of a record that names nothing: "none", "nothing", "n/a", a dash. */
const NOTHING_PART_RE = /^(?:none|nothing|no|n\/a|-+|—)[.!]?$/i;
// A part label at the start of a line, plain or in Markdown: a heading, quote or list mark before it, emphasis round
// it, the colon inside or outside the emphasis ("For core:", "- For core:", "**For core:**", "**For core**:",
// "## For core:"); a heading may leave the colon out ("## For core"). Group 1: the rest of the line.
const MD_LEAD = String.raw`[ \t]*(?:(?:#{1,6}|>)[ \t]*|(?:[-*•+]|\d+[.)])[ \t]+)*`;
const MD_EMPH = String.raw`(?:\*\*|__|\*|_)?`;
const partLabelRe = (label: string): RegExp =>
  new RegExp(`^(?:${MD_LEAD}${MD_EMPH}(?:${label})${MD_EMPH}[ \\t]*:${MD_EMPH}|[ \\t]*#{1,6}[ \\t]*${MD_EMPH}(?:${label})${MD_EMPH}[ \\t]*$)(.*)$`, 'i');
const FOR_CORE_LABEL_RE = partLabelRe('For core');
const RECORD_PART_RE = partLabelRe('Decided|Open|Last|For core');

/** Each "For core:" part of a record: its lines (label line first, up to the next part label) and whether it names something. */
function forCoreParts(handoff: string): Array<{ from: number; to: number; names: boolean }> {
  const lines = handoff.replace(/\r\n?/g, '\n').split('\n');
  const parts: Array<{ from: number; to: number; names: boolean }> = [];
  for (let i = 0; i < lines.length; i++) {
    const head = FOR_CORE_LABEL_RE.exec(lines[i]!);
    if (!head) continue;
    const part = [head[1] ?? ''];
    let j = i + 1;
    for (; j < lines.length && !RECORD_PART_RE.test(lines[j]!); j++) part.push(lines[j]!);
    const text = part
      .map((line) => line.replace(/^[ \t]*(?:[-*•+]|\d+[.)])[ \t]+/u, '').replace(/^[\s*_]+|[\s*_]+$/gu, '').trim())
      .filter(Boolean).join(' ');
    parts.push({ from: i, to: j, names: text !== '' && !NOTHING_PART_RE.test(text) });
    i = j - 1;
  }
  return parts;
}

/**
 * Whether a handoff record has a "For core:" part that names something (gap.handoff asks a Gap Review to put each
 * standing rule or correction there for Idle to weigh against core): the text after the label, on its line and on
 * the lines up to the next part label (Decided:, Open:, Last:), list marks and emphasis taken off, that is not empty
 * and not a word for nothing such as "none". The label may carry Markdown ("**For core:**", "- For core:", "## For
 * core").
 */
export function handoffHasForCore(handoff: string): boolean {
  return forCoreParts(handoff).some((part) => part.names);
}

/**
 * Whether a record speaks of "for core" anywhere but in a "For core:" part that names nothing: a label the Host does
 * not read as one (in the middle of a line, or in another shape) may still hold a rule for core.
 */
function handoffMentionsForCore(handoff: string): boolean {
  const lines = handoff.replace(/\r\n?/g, '\n').split('\n');
  const empty = forCoreParts(handoff).filter((part) => !part.names);
  const rest = lines.filter((_, i) => !empty.some((part) => i >= part.from && i < part.to));
  return /for[\s*_]+core/i.test(rest.join('\n'));
}

/**
 * Whether a handoff record is written in the Host's record parts at all: some line opens with a part label (Decided:,
 * Open:, Last:, For core:, plain or in Markdown). Only such a record can be read as having no "For core:" part; any
 * other (written in another language, or in another shape) cannot, and is left open (timelineRecordNeedsFold).
 */
export function handoffHasRecordParts(handoff: string): boolean {
  return handoff.replace(/\r\n?/g, '\n').split('\n').some((line) => RECORD_PART_RE.test(line));
}

/**
 * v1IdleReview.fold: whether the record of a pass is left for an idle pass to fold (`folded: false`). A pass that
 * wrote something always leaves it. So does one whose final decision said `"idle_work": true` (`idleWork`): the
 * machine signal of a record that leaves work for Idle, whatever its kind and whatever language its words are in.
 * Without either, a pass that changed nothing (no_change, or a plan whose writes all fell away) leaves it only when
 * Idle must still weigh what it says: a Gap Review's record that is `incomplete`, carries a "For core:" part
 * (handoffHasForCore, Markdown labels included), speaks of "for core" anywhere else (a label the Host does not read
 * as one, mid-line), or cannot be read as the Host's record parts at all (handoffHasRecordParts: another language,
 * another shape, or no record), since the Host cannot tell that such a record holds nothing for core. Only a record
 * in the Host's parts whose every mention of core is a "For core:" part naming nothing is written already folded;
 * so is every other pass's record that changed nothing.
 */
export function timelineRecordNeedsFold(input: {
  kind: TimelineFileKind; changed: boolean; incomplete?: boolean; handoff?: string; idleWork?: boolean;
}): boolean {
  if (input.changed || input.idleWork === true) return true;
  if (input.kind !== 'gap') return false;
  const handoff = input.handoff ?? '';
  return input.incomplete === true || handoffHasRecordParts(handoff) === false || handoffMentionsForCore(handoff);
}

export interface TimelineFile {
  path: string;
  content: string;
  /** The next window (nativeReview.v1LatestTimelineEntry): title, period, handoff or short summary. */
  entry: string;
}

/**
 * The page for one Review, or null when a time is not usable (the Host then writes no page and the pass
 * goes on as without v1TimelineFiles). An end before the start is put at the start.
 */
export function buildTimelineFile(input: TimelineFileInput): TimelineFile | null {
  const period = timelinePeriod(input.source);
  if (!period) return null;
  const { start, end } = period;
  const startStamp = timelineStamp(start);
  const endStamp = timelineStamp(end);
  const path = timelineId(input.kind, start, end, timelineSourceKey(input.source));

  const summary = input.summary.trim().replace(/\r\n?/g, '\n');
  const handoff = input.handoff?.trim().replace(/\r\n?/g, '\n');
  const periodStart = isoSeconds(start);
  const periodEnd = isoSeconds(end);
  const firstDay = periodStart.slice(0, 10);
  const lastDay = periodEnd.slice(0, 10);
  const prefix = firstDay === lastDay ? `${firstDay}: ` : `${firstDay} – ${lastDay}: `;
  const topic = oneLine(headline(summary), MAX_TIMELINE_TITLE_CHARS - prefix.length);
  const title = prefix + (topic || (summary ? 'Conversation' : 'No summary'));
  const description = oneLine(summary, MAX_TIMELINE_DESCRIPTION_CHARS)
    || (summary ? 'Full summary on the timeline page.' : 'No summary.');

  const tags: string[] = [];
  const add = (tag: string) => { if (!tags.includes(tag)) tags.push(tag); };
  for (const stamp of [startStamp, endStamp]) add(`d${stamp.slice(0, 8)}`);
  for (const stamp of [startStamp, endStamp]) add(`m${stamp.slice(0, 6)}`);
  add(`review-${input.kind}`);

  const body = handoff && summary && summary !== handoff
    ? `${handoff}\n\n## Summary\n\n${summary}`
    : handoff || summary || 'No change.';
  // A JSON string is a YAML double-quoted scalar: quotes, backslashes and control characters stay safe.
  const content = [
    '---',
    'type: timeline',
    `title: ${JSON.stringify(title)}`,
    `description: ${JSON.stringify(description)}`,
    `tags: [${tags.join(', ')}]`,
    `period_start: ${periodStart}`,
    `period_end: ${periodEnd}`,
    `folded: ${input.folded ? 'true' : 'false'}`,
    '---',
    '',
    body,
    '',
  ].join('\n');
  const record = handoff || (summary.length > MAX_TIMELINE_DESCRIPTION_CHARS ? description : body);
  const entry = `${title}\n${periodStart} to ${periodEnd}\n\n${record}`;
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

/** Only a single, explicit top-level boolean in a timeline head gives priority. Legacy pages are ordinary. */
export function timelineNeedsNotes(text: string): boolean {
  const keys = frontmatterLines(text)?.lines.filter((line) => line.startsWith('needs_notes:'));
  return keys?.length === 1 && /^needs_notes:[ \t]+true[ \t]*$/.test(keys[0]!);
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

const TYPE_LINE_RE = /^type:[ \t]*(\S.*?)?[ \t]*$/;

/**
 * Whether a page's frontmatter (its file head, as BundleStore.conceptFrontmatter gives it) says `type: timeline` in
 * exactly one top-level `type` line, plain or quoted as OKFy's serializer may write it.
 */
export function isTimelinePageHead(text: string): boolean {
  const front = frontmatterLines(text);
  if (!front) return false;
  const values = front.lines.map((line) => TYPE_LINE_RE.exec(line)).filter((m): m is RegExpExecArray => m !== null);
  if (values.length !== 1) return false;
  const value = values[0]![1] ?? '';
  return value === TIMELINE_CONCEPT_TYPE || value === `'${TIMELINE_CONCEPT_TYPE}'` || value === `"${TIMELINE_CONCEPT_TYPE}"`;
}

/** The folder of the Host's timeline pages: no Review creates, updates, moves or deletes a page in it. */
export const TIMELINE_NAMESPACE = 'notes/timeline/';

/** A top-level `type` line whose plain or quoted value is exactly the reserved type, with or without a comment. */
const RESERVED_TYPE_LINE_RE = /^(?:type|'type'|"type")[ \t]*:[ \t]+(?:timeline|'timeline'|"timeline")[ \t]*(?:[ \t]#.*)?$/;

/**
 * Whether a file a Review wrote or read declares the reserved type in its frontmatter: the block between a first
 * line `---` and the next `---` line, never the body. The block is read as YAML, so a quoted, escaped, folded or
 * aliased value counts and a `type: timeline` inside another field's text does not. A top-level line that says it
 * plainly also counts, for a block the YAML reader here cannot read or that repeats the key. No block, or one not
 * closed: false (OKFy judges those). The type is compared exactly, as OKFy compares it: `Timeline` is another type.
 */
export function declaresTimelineType(content: string): boolean {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  const fence = (line: string): boolean => /^---[ \t]*$/.test(line);
  if (!fence(lines[0]!)) return false;
  const close = lines.findIndex((line, i) => i > 0 && fence(line));
  if (close < 0) return false;
  const front = lines.slice(1, close);
  if (front.some((line) => RESERVED_TYPE_LINE_RE.test(line))) return true;
  if (typeof Bun === 'undefined') return false;
  try {
    const parsed: unknown = Bun.YAML.parse(front.join('\n'));
    const type = parsed !== null && typeof parsed === 'object' ? (parsed as { type?: unknown }).type : undefined;
    return typeof type === 'string' && type.trim() === TIMELINE_CONCEPT_TYPE;
  } catch {
    return false;
  }
}

/**
 * The first create or update of a Review plan that writes what is the Host's alone, as its index (-1: none): a page
 * under notes/timeline/, a page whose content declares the reserved type, or an update of a page that has that type
 * now (`current`: its text as this pass read it), whatever type the update gives it: OKFy refuses a retype.
 */
export function reservedTimelineUpdate(
  updates: ReadonlyArray<{ path: string; mode: string; content: string }>,
  current: (path: string) => string | undefined,
): number {
  return updates.findIndex(({ path, mode, content }) => {
    if (path.startsWith(TIMELINE_NAMESPACE) || declaresTimelineType(content)) return true;
    const before = mode === 'update' ? current(path) : undefined;
    return before !== undefined && declaresTimelineType(before);
  });
}

/** The declared concept types a Review may write: all but the Host's own (null: the Host could not read them). */
export function reviewConceptTypes(declared: readonly string[] | null): readonly string[] {
  return (declared ?? []).filter((type) => type !== TIMELINE_CONCEPT_TYPE);
}
