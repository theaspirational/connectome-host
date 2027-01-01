/**
 * nativeReview.v1TimelineFiles: the timeline page a Review writes into the bundle for the stretch it read.
 *
 * The Host builds the page, not the model: its path, `type: timeline`, the period, the tags and
 * `folded` come from what the Host knows (the stretch's stored rows, what started the pass and what it decided),
 * so a Review cannot get its period or its name wrong. The summary gives the dated title its topic and supplies
 * the description. The page keeps the whole summary beside the handoff; only the short record goes to the next
 * window. `folded: true` from the start (v1IdleReview.fold) marks
 * the record of a pass that changed nothing and left Idle nothing to weigh (timelineRecordNeedsFold).
 *
 *   notes/timeline/2026-12/20261216t141502z-to-20261216t183000z-idle-3f9c0a1b2c4d
 *
 * The month folder keeps each folder small; the stamps give order. The last part is the source key
 * (timelineSourceKey): the same stretch of the same session and branch gives the same ID on every retry and after a
 * restart, and two stretches never share one, even when their stamps are equal to the second.
 */
import { digest } from './digests.js';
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

/** A stored message as an end of a stretch, or null when its time is not usable. */
export function timelineSourceRow(message: { sequence: number; id: unknown; timestamp?: unknown }): TimelineSourceRow | null {
  const at = message.timestamp;
  const date = at instanceof Date ? at : typeof at === 'string' || typeof at === 'number' ? new Date(at) : null;
  return date && Number.isFinite(date.getTime()) ? { sequence: message.sequence, id: String(message.id), at: date } : null;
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
  return digest(canonical).slice(0, 12);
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

const TIMELINE_ID_RE = /^notes\/timeline\/\d{4}-\d{2}\/(\d{8}t\d{6}z)-to-(\d{8}t\d{6}z)-([a-z]+)-([0-9a-f]{12})$/;

/** A page and the stretch of stored rows its name proves it records. */
export interface TimelineStretch {
  page: string;
  kind: string;
  first: TimelineSourceRow;
  last: TimelineSourceRow;
}

/**
 * The stretches of `rows` that the pages `ids` record. The stamps of a name give the few rows that can be its ends; its
 * source key, over their sequences, message IDs and times and the session and branch, says which they are, or that the
 * page is of no row here: of another session, or of rows a fork or an older store does not have. `branches`: a page
 * of rows this branch shares with the one it was cut from has that one's name.
 */
export function timelineStretches(
  ids: readonly string[], rows: readonly TimelineSourceRow[], session: string, branches: readonly string[],
): TimelineStretch[] {
  const seconds = (stamp: string): number =>
    Date.parse(stamp.replace(/^(\d{4})(\d\d)(\d\d)t(\d\d)(\d\d)(\d\d)z$/, '$1-$2-$3T$4:$5:$6Z')) / 1000;
  const named = ids.flatMap((page) => {
    const [, start, end, kind, key] = TIMELINE_ID_RE.exec(page) ?? [];
    return start === undefined ? [] : [{ page, start: seconds(start), end: seconds(end!), kind: kind!, key: key! }];
  });
  // The rows of the named seconds only: a conversation of years has hundreds of thousands, and this is read at every look.
  const at = new Map<number, TimelineSourceRow[]>(named.flatMap(({ start, end }) => [[start, []], [end, []]]));
  for (const row of rows) at.get(Math.floor(row.at.getTime() / 1000))?.push(row);
  return named.flatMap(({ page, start, end, kind, key }) => {
    for (const first of at.get(start)!) {
      for (const last of at.get(end)!) {
        if (last.sequence >= first.sequence && branches.some((branch) => timelineSourceKey({ session, branch, first, last }) === key)) {
          return [{ page, kind, first, last }];
        }
      }
    }
    return [];
  });
}

/** Whether `id` is the page of an Idle Review, by the name the Host gave it (timelineId). */
export function isIdleTimelinePage(id: string): boolean {
  return /^notes\/timeline\/.*-idle-[0-9a-f]+$/.test(id);
}

export interface TimelineFileInput {
  kind: TimelineFileKind;
  /** The stretch: its period is when its first and last stored rows were stored. */
  source: TimelineSource;
  /** The final decision's summary (may be empty). */
  summary: string;
  /** The final decision's handoff record; absent when it carried none. */
  handoff?: string;
  /** What the Review left for the topic pages (`for_notes`): on the page under "For notes:", never in `entry`. */
  forNotes?: string;
  /** Written as already folded (`folded: true`): nothing in it is left for an idle pass to fold. Absent: `folded: false`. */
  folded?: true;
  /** `handoff` is the Host's own text in place of a record the store refused: the page holds no record. */
  recordless?: true;
  /** The page of a Gap Review: whether the pass read its stretch to the end, the Host's own fact (`gap_closed`). */
  gapClosed?: boolean;
}

/**
 * v1IdleReview.fold: whether the record of a pass is left for an idle pass to fold (`folded: false`). Only fields
 * decide, never the words of the record: a pass that wrote something, that said `"incomplete": true`, that said
 * `"idle_work": true` or that left something for the topic pages (`"for_notes"`) leaves it. A Gap Review always answers
 * `idle_work`, and so does step 1 of an Idle Review (called with `gapReview`, and with what it wrote to core left out of
 * `changed`), so its record also stays open when the
 * answer has none; any other pass leaves the field out when nothing remains, and its record is then folded at once.
 */
export function timelineRecordNeedsFold(input: {
  gapReview: boolean; changed: boolean; incomplete?: boolean; idleWork?: boolean; forNotes?: boolean;
}): boolean {
  if (input.changed || input.incomplete === true || input.idleWork === true || input.forNotes === true) return true;
  return input.gapReview && input.idleWork !== false;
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

  const forNotes = input.forNotes?.trim().replace(/\r\n?/g, '\n');
  const record = handoff || summary || 'No change.';
  const lead = handoff || summary || !forNotes ? [record] : [];
  const body = [...lead, ...(forNotes ? [`For notes:\n${forNotes}`] : []),
    ...(handoff && summary && summary !== handoff ? [`## Summary\n\n${summary}`] : [])].join('\n\n');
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
    // Idle takes a record that holds something for the topic pages before the others (timelineNeedsNotes).
    ...(forNotes ? ['needs_notes: true'] : []),
    // Read where the process ended between the publication and the credit (creditProvenRows).
    ...(input.gapClosed !== undefined ? [`gap_closed: ${input.gapClosed}`] : []),
    `has_record: ${Boolean(handoff) && !input.recordless}`,
    `lead_chars: ${lead[0]?.length ?? 0}`,
    '---',
    '',
    body,
    '',
  ].join('\n');
  const shown = handoff || (summary.length > MAX_TIMELINE_DESCRIPTION_CHARS ? description : record);
  const entry = `${title}\n${periodStart} to ${periodEnd}\n\n${shown}`;
  return { path, content, entry };
}

/** The longest frontmatter block the fold helpers read, in characters. */
export const MAX_TIMELINE_FRONTMATTER_CHARS = 16_384;
const FOLDED_LINE_RE = /^folded:[ \t]*(\S.*?)?[ \t]*$/;

/** Where the frontmatter block that opens `text` ends (the line end before its closing `---` line), within `maxChars`, or null. */
export function frontmatterEnd(text: string, maxChars: number): number | null {
  if (!text.startsWith('---\n')) return null;
  const close = text.indexOf('\n---', 3);
  if (close < 0 || close > maxChars) return null;
  const after = text.slice(close + 4, close + 5);
  return after === '' || after === '\n' ? close : null;
}

/** The frontmatter block of a page (between its first two `---` lines, LF only), or null when it has none. */
function frontmatterLines(text: string): { lines: string[]; end: number } | null {
  const end = frontmatterEnd(text, MAX_TIMELINE_FRONTMATTER_CHARS);
  if (end === null) return null;
  const front = text.slice(4, end);
  if (front.includes('\r')) return null;
  return { lines: front === '' ? [] : front.split('\n'), end };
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

/** Whether the page of a Gap Review says that the Review closed its gap. A page an earlier Host wrote does not say. */
export function timelineClosesGap(text: string): boolean {
  const keys = frontmatterLines(text)?.lines.filter((line) => line.startsWith('gap_closed:'));
  return keys?.length === 1 && /^gap_closed:[ \t]+true[ \t]*$/.test(keys[0]!);
}

/**
 * What a committed timeline page says at its head, before "For notes:" and the summary, and whether that is the record its
 * Review gave: by the Host's own fields `has_record` and `lead_chars` (the length of that part). A page an earlier Host
 * wrote has neither: its whole body counts as the record. So does the body of a page with a record whose length no longer
 * ends that part, as after an edit; a page without one has none all the same.
 */
export function timelineLead(text: string): { text: string; record: boolean } {
  const front = frontmatterLines(text);
  const body = front ? text.slice(front.end).replace(/^\n---\n?/, '').trim() : text.trim();
  const field = (key: string): string | undefined => {
    const lines = front?.lines.filter((line) => line.startsWith(`${key}:`)) ?? [];
    return lines.length === 1 ? lines[0]!.slice(key.length + 1).trim() : undefined;
  };
  const [has, chars] = [field('has_record'), field('lead_chars')];
  if (chars === undefined || !/^\d{1,9}$/.test(chars) || (has !== 'true' && has !== 'false')) return { text: body, record: has !== 'false' };
  const end = Number(chars);
  const whole = end === 0 ? has === 'false' : body.length === end || body.startsWith('\n\n', end);
  return { text: whole ? body.slice(0, end) : body, record: has === 'true' };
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

/** A top-level `type` line whose plain or quoted value is exactly `type`, with or without a comment. */
const typeLine = (type: string): RegExp => new RegExp(`^(?:type|'type'|"type")[ \\t]*:[ \\t]+(?:${type}|'${type}'|"${type}")[ \\t]*(?:[ \\t]#.*)?$`);

/**
 * Whether a file a Review wrote or read declares the reserved type in its frontmatter: the block between a first
 * line `---` and the next `---` line, never the body. The block is read as YAML, so a quoted, escaped, folded or
 * aliased value counts and a `type: timeline` inside another field's text does not. A top-level line that says it
 * plainly also counts, for a block the YAML reader here cannot read or that repeats the key. No block, or one not
 * closed: false (OKFy judges those). The type is compared exactly, as OKFy compares it: `Timeline` is another type.
 */
export const declaresTimelineType = (content: string): boolean => declaresType(content, TIMELINE_CONCEPT_TYPE);
/** The same for another type of the Host's (facts.ts). */
export function declaresType(content: string, type: string): boolean {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  const fence = (line: string): boolean => /^---[ \t]*$/.test(line);
  if (!fence(lines[0]!)) return false;
  const close = lines.findIndex((line, i) => i > 0 && fence(line));
  if (close < 0) return false;
  const front = lines.slice(1, close);
  if (front.some((line) => typeLine(type).test(line))) return true;
  if (typeof Bun === 'undefined') return false;
  try {
    const parsed: unknown = Bun.YAML.parse(front.join('\n'));
    const said = parsed !== null && typeof parsed === 'object' ? (parsed as { type?: unknown }).type : undefined;
    return typeof said === 'string' && said.trim() === type;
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

/** The declared concept types a Review may write: all but the Host's own (null: the Host could not read them). `own`: further types that are the Host's. */
export function reviewConceptTypes(declared: readonly string[] | null, own: readonly string[] = []): readonly string[] {
  return (declared ?? []).filter((type) => type !== TIMELINE_CONCEPT_TYPE && !own.includes(type));
}
