/**
 * How events and rules (the `rules` option, rules.ts) get onto their pages. As with facts, a Review gives them with its decision, as data
 * ("events", "rules"), and the Host writes: an event as a row on the page of its subject (facts-write.ts says which that is), a rule as one
 * line of the code block on the page of its topic, `notes/rules/<topic>`, with the note that explains it as a comment above. What a person
 * wrote on a page beside that stays as it is. A rule that cannot be read or worked out is asked about once, and then not written: a page
 * never gets a rule that would take others down with it. Pure functions over what the pages hold.
 */
import { factSlug } from './fact-id.js';
import { allFacts, cellOf, closedFor, factsPage, FACTS_NAMES_PAGE, FACTS_PREFIX, isRule, isTableLine, nameKey, tableRows, titleOf, type Facts, type TableRow } from './facts.js';
import { escape, FACTS_PAGE_BYTES, frontmatter, refusedLine, tableLine, type WriteOptions } from './facts-write.js';
import { noteBytes } from './note-size.js';
import { concludes, eventRows, isEventHead, NOT_REACHED, type Conclusions } from './rules.js';
import { blocksOf, knownName, readRules, readStatement, REMINDERS, ruleName, RULES_MARK, RULES_PREFIX, RULES_TYPE, statementName, statements, withoutComments, type RuleNames } from './rules-language.js';
import { readDay, readValue } from './rules-values.js';

export const EVENT_COLUMNS = ['event', 'subject', 'object', 'amount', 'on', 'until', 'basis'] as const;
const ROW_COLUMNS = EVENT_COLUMNS.filter(name => name !== 'subject');
export const MAX_GIVEN_EVENTS = 250;
export const MAX_GIVEN_RULES = 40;
/** A longer statement is no rule. */
const MAX_RULE_CHARS = 800;
const MAX_NOTE_CHARS = 300;
const MAX_TOPIC_CHARS = 80;
const MAX_CELL_CHARS = 200;
const MAX_TOLD = 8;

type EventCells = Record<typeof EVENT_COLUMNS[number], string>;
export type GivenEvent = EventCells & { remove?: true };
/** `rule`: a statement; with `remove` also the name of a conclusion, for everything that gives it. */
export interface GivenRule { topic: string; rule: string; note: string; remove?: true }
/** `late`: from a pass over older messages, which changes no row that is there. */
export interface GivenRules { events: GivenEvent[]; rules: GivenRule[]; late?: true }

// Signs that are not seen, and those that turn the direction of a text, are no part of a cell.
const line = (text: unknown): string => typeof text === 'string' ? text.replace(/\s+/g, ' ').replace(/[\p{Cc}\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, '').trim() : typeof text === 'number' ? String(text) : '';
const object = (raw: unknown): raw is Record<string, unknown> => typeof raw === 'object' && raw !== null && !Array.isArray(raw);
const removed = ({ remove }: Record<string, unknown>): { remove?: true } => remove === true || remove === 'true' ? { remove: true } : {};

/** The "events" and "rules" of a decision, or the clause that says what is wrong with their form. `late`: nothing is removed, and no rule is changed. */
export function parseGivenRules(events: unknown, rules: unknown, late = false): GivenRules | undefined | string {
  const out: GivenRules = { events: [], rules: [], ...(late ? { late: true as const } : {}) };
  if (events !== undefined && events !== null) {
    if (!Array.isArray(events) || !events.every(object)) return '"events" must be an array of rows {"event","subject","object","amount","on","until","basis"}';
    if (events.length > MAX_GIVEN_EVENTS) return `"events" has ${events.length} rows, more than the ${MAX_GIVEN_EVENTS} one decision takes`;
    out.events = events.map(row => ({ ...Object.fromEntries(EVENT_COLUMNS.map(name => [name, line(row[name])])) as EventCells, ...removed(row) })).filter(({ remove }) => !(late && remove));
  }
  if (rules !== undefined && rules !== null && !late) {
    if (!Array.isArray(rules) || !rules.every(row => object(row) && typeof row.rule === 'string')) return '"rules" must be an array of {"topic","rule","note"}, each "rule" one statement as a string';
    if (rules.length > MAX_GIVEN_RULES) return `"rules" has ${rules.length} statements, more than the ${MAX_GIVEN_RULES} one decision takes`;
    out.rules = rules.map(row => ({ topic: line(row.topic), rule: statement(row.rule as string), note: line(row.note), ...removed(row) })).filter(({ rule }) => rule !== '.');
  }
  return out.events.length || out.rules.length ? out : undefined;
}

// ---------------------------------------------------------------- events
/** One event is known by what it says, however it is spelt; `until` and the basis may be put right by a later row. */
const eventKey = (names: RuleNames, zone: string, row: EventCells): string =>
  JSON.stringify([knownName(row.event, names), names.subjects.key(row.subject), names.subjects.key(row.object), row.amount && readValue(row.amount, zone).key, readDay(row.on, zone)?.key ?? row.on]);
const cellsOf = (row: TableRow, title?: string): EventCells => { const cell = cellOf(row, title); return Object.fromEntries(EVENT_COLUMNS.map(name => [name, cell(name)])) as EventCells; };
const shown = (row: GivenEvent): string => `event ${EVENT_COLUMNS.map(name => row[name]).join(' | ')}`;
const head = (columns: readonly string[]): string[] => [`| ${columns.join(' | ')} |`, `|${' --- |'.repeat(columns.length)}`];

/** Why a row is no event, or null. */
function eventFault(row: GivenEvent, zone: string, names: RuleNames): string | null {
  for (const name of EVENT_COLUMNS) if (row[name].length > MAX_CELL_CHARS) return `its ${name} is longer than ${MAX_CELL_CHARS} characters`;
  if (row.event && !ruleName(row.event)) return `its event ${JSON.stringify(row.event)} has no word`;
  // An hour in Ukrainian and a year in Russian: nobody who reads it later can tell.
  if (/^(?:\d*[02-9])?1 ?год$/i.test(row.amount.trim())) return `its amount ${JSON.stringify(row.amount)} may be an hour or a year: write 1h, or 1 year`;
  return eventRows('', `${head(EVENT_COLUMNS).join('\n')}\n${tableLine(row as EventCells, EVENT_COLUMNS)}`, zone, names).faults[0]?.fault ?? null;
}

interface Sheet { id: string; title: string | undefined; before: string | undefined; text: string; closed: boolean }
const isOpen = ({ id, text }: { id: string; text: string }, still: ReadonlySet<string>): boolean => !still.has(id) && closedFor(text) === null;

/** How much longer than the limit a page may get by one cell, so that its row can stay where it is. */
const ROOM_FOR_A_CELL = 512;
/** The line of the head of the table that a line is in. */
function headOf(lines: readonly string[], at: number): number { let i = at; while (i > 0 && !isRule(lines[i]!)) i--; return i - 1; }
/** Which part of a line, split at its bars, is the cell of that name. */
function cellAt(lines: readonly string[], at: number, name: string): number | null {
  const names = lines[headOf(lines, at)]!.split(/(?<!\\)\|/).map(cell => cell.trim().toLowerCase());
  const i = names.lastIndexOf(name);
  return i < 1 ? null : i;
}
/** One more column at the end of the table. */
function widened(lines: string[], at: number, name: string): boolean {
  const head = headOf(lines, at);
  if (head < 0 || !isTableLine(lines[head]!)) return false;
  const width = (line: string): number => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).length;
  const columns = width(lines[head]!);
  for (let i = head; i < lines.length && isTableLine(lines[i]!); i++) {
    const own = lines[i]!.trimEnd();
    if (width(own) > columns) return false;
    const missing = i > head + 1 ? '  |'.repeat(columns - width(own)) : '';
    lines[i] = `${own}${/(?<!\\)\|$/.test(own) ? '' : ' |'}${missing} ${i === head ? name : i === head + 1 ? '---' : ''} |`;
  }
  return true;
}

/** The text with the row after the last event of its subject, else in a table of its own at the end; null where no table gives it back as it is. */
function withEvent({ text, title }: Sheet, row: EventCells, names: RuleNames): string | null {
  const rows = tableRows(text, isEventHead);
  const own = (one: TableRow): boolean => names.subjects.key(cellOf(one, title)('subject')) === names.subjects.key(row.subject);
  const after = rows.filter(one => own(one) && EVENT_COLUMNS.every(name => !row[name] || one.columns.includes(name) || name === 'subject')).at(-1);
  const lines = text.split('\n');
  const end = lines.at(-1)!.trim() === '' ? lines.length - 1 : lines.length;
  const places: Array<[at: number, added: string[]]> = [...(after ? [[after.at + 1, [tableLine(row, after.columns)]] as [number, string[]]] : []), [end, ['', ...head(ROW_COLUMNS), tableLine(row, ROW_COLUMNS)]]];
  for (const [at, added] of places) {
    const next = [...lines.slice(0, at), ...added, ...lines.slice(at)].join('\n');
    const now = tableRows(next, isEventHead);
    if (now.length === rows.length + 1 && now.some(one => own(one) && EVENT_COLUMNS.every(name => name === 'subject' || cellOf(one, title)(name) === row[name]))) return next;
  }
  return null;
}
const subjectPage = (subject: string, after?: { id: string; year: string }): string =>
  `${frontmatter(subject, `What happened with ${subject}, a dated row for each event${after ? `; rows of ${after.year}, more are on ${after.id}` : ''}`)}`;

export interface RulesWritten {
  writes: Array<{ id: string; mode: 'create' | 'update'; content: string }>;
  added: number; known: number; removed: number; unusable: number; rulesAdded: number; rulesRemoved: number;
  /** Rules that wait because the one they replace cannot be removed now. */
  rulesHeld: number;
  /** Rows that should say something new and cannot be changed. */
  unchanged: string[];
  /** The page that each given event and rule went to. */
  placed: Map<GivenEvent | GivenRule, string>;
}

/** The pages with the given events and rules on them. `given` has to be what `mendRules` left. */
export function writeRules(given: GivenRules, facts: Facts, { taken = () => false, still = new Set(), limit = FACTS_PAGE_BYTES }: WriteOptions = {}): RulesWritten {
  const { zone, names } = facts;
  const out: RulesWritten = { writes: [], added: 0, known: 0, removed: 0, unusable: 0, rulesAdded: 0, rulesRemoved: 0, rulesHeld: 0, unchanged: [], placed: new Map() };
  const sheets: Sheet[] = facts.pages.filter(({ id }) => id !== FACTS_NAMES_PAGE).map(page => ({ id: page.id, title: page.title, before: page.text, text: page.text, closed: !isOpen(page, still) }));
  const topics: Sheet[] = facts.rules.map(page => ({ ...page, title: titleOf(page.text), before: page.text, closed: !isOpen(page, still) || (blocksOf(page.text).some(({ end }) => end === null) && readRules(page.id, page.text, zone, names).faults.length > 0) }));
  const there = (id: string): boolean => [...sheets, ...topics].some(sheet => sheet.id === id) || taken(id);
  const free = (wanted: string): string => { let id = wanted; for (let n = 2; there(id); n++) id = `${wanted}-${n}`; return id; };
  const key = (row: EventCells): string => eventKey(names, zone, row);

  // Removals go by the pages as they were.
  const gone = new Set(given.events.filter(({ remove }) => remove).map(key));
  const rowsOn = given.events.length ? sheets.flatMap(sheet => tableRows(sheet.text, isEventHead).map(row => ({ sheet, row, cells: cellsOf(row, sheet.title) }))) : [];
  const drop = (sheet: Sheet, rows: readonly TableRow[]): void => { const at = new Set(rows.map(row => row.at)); sheet.text = sheet.text.split('\n').filter((_, i) => !at.has(i)).join('\n'); };
  for (const sheet of new Set(rowsOn.map(one => one.sheet))) {
    if (sheet.closed || !gone.size) continue;
    const own = rowsOn.filter(one => one.sheet === sheet && gone.has(key(one.cells))).map(({ row }) => row);
    out.removed += own.length;
    if (own.length) drop(sheet, own);
  }
  const known = new Map(rowsOn.filter(({ sheet, cells }) => sheet.closed || !gone.has(key(cells))).map(({ sheet, cells }) => [key(cells), { sheet, cells }]));
  const pagesOf = (subject: string): Sheet[] => {
    const own = names.subjects.key(subject);
    // As facts-write.ts has it: the page of the main name first, then the one of the shortest ID.
    return sheets.filter(({ title, closed }) => title && !closed && names.subjects.key(title) === own)
      .sort((a, b) => Number(nameKey(b.title!) === own) - Number(nameKey(a.title!) === own) || a.id.length - b.id.length || (a.id < b.id ? -1 : 1));
  };
  const put = (row: EventCells): Sheet | null => {
    const fits = (sheet: Sheet): boolean => {
      const text = withEvent(sheet, row, names);
      if (text === null || noteBytes(text) > limit) return false;
      sheet.text = text;
      return true;
    };
    const own = pagesOf(row.subject);
    const year = (readDay(row.on, zone)?.text ?? row.on).slice(0, 4);
    const beside = own.length ? `${FACTS_PREFIX}/${factSlug(own[0]!.title!)}-${year}` : undefined;
    const took = own.find((sheet, i) => (i === 0 || sheet.id === beside || sheet.id.startsWith(`${beside}-`)) && fits(sheet));
    if (took) return took;
    const title = own[0]?.title ?? row.subject;
    const made: Sheet = { id: free(beside ?? `${FACTS_PREFIX}/${factSlug(row.subject)}`), title, before: undefined, text: subjectPage(title, own[0] && { id: own[0].id, year }), closed: false };
    if (!fits(made)) return null;
    sheets.push(made);
    return made;
  };
  /**
   * What is new of an event goes into its row: its `until` and its basis, each in its cell, and everything else of the line stays as it is, as
   * the words that a person wrote in columns of their own. A table without a column for `until` gets one.
   */
  const replaced = (sheet: Sheet, row: EventCells): boolean => {
    const mine = (text: string): TableRow[] => tableRows(text, isEventHead).filter(one => key(cellsOf(one, sheet.title)) === key(row));
    const old = mine(sheet.text);
    const lines = sheet.text.split('\n');
    const wider = new Set<string>();
    for (const one of old) for (const name of ['until', 'basis'] as const) {
      if (!row[name] || one.cell(name) === row[name]) continue;
      const table = `${name}|${headOf(lines, one.at)}`;
      if (!one.columns.includes(name) && !wider.has(table) && !widened(lines, one.at, name)) return false;
      wider.add(table);
      const at = cellAt(lines, one.at, name);
      const parts = lines[one.at]!.split(/(?<!\\)\|/);
      if (at === null || parts.length <= at) return false;
      parts[at] = ` ${escape(row[name])} `;
      lines[one.at] = parts.join('|');
    }
    const text = lines.join('\n');
    const now = mine(text);
    if (noteBytes(text) > limit + ROOM_FOR_A_CELL || tableRows(text, isEventHead).length !== tableRows(sheet.text, isEventHead).length || now.length !== old.length || now.some(one => one.tooLong || (['until', 'basis'] as const).some(name => row[name] && one.cell(name) !== row[name]))) return false;
    sheet.text = text;
    return true;
  };
  /** Whether a row holds more than the Host wrote there. */
  const withOwnWords = (one: TableRow): boolean => one.columns.some(name => !(EVENT_COLUMNS as readonly string[]).includes(name) && one.cell(name) !== '') || one.line.split(/(?<!\\)\|/).length > one.columns.length + 2;
  const stays = (row: EventCells, { id }: Sheet, why: string): void => { out.unusable++; out.unchanged.push(`${id}: ${row.event} of ${row.subject} on ${row.on} could not get ${row.until ? `its day ${row.until}` : 'its basis'}, since ${why}`); };
  for (const one of given.events) {
    const { remove, ...own } = one;
    if (remove) continue;
    let row: EventCells = own;
    if (eventFault(row, zone, names) !== null) { out.unusable++; continue; }
    const had = known.get(key(row));
    const [oldGuess, newGuess] = [/^guess/i.test(had?.cells.basis ?? ''), /^guess/i.test(row.basis)];
    // A guess takes nothing from what was said, and a pass over older messages changes no row that is there.
    if (had && (had.sheet.closed || (newGuess && !oldGuess) || (given.late && !(oldGuess && !newGuess)) || ((nameKey(had.cells.until) === nameKey(row.until) || !row.until) && !(oldGuess && !newGuess)))) { out.known++; continue; }
    // Two rows of it that differ in their day are two events to the rules: this one is one of them, or nobody knows which.
    if (had && new Set(tableRows(had.sheet.text, isEventHead).filter(one => key(cellsOf(one, had.sheet.title)) === key(row)).map(one => nameKey(one.cell('until')))).size > 1) { stays(row, had.sheet, 'it stands there twice with two days'); continue; }
    // What the row said beside that still holds.
    if (had && !row.until) row = { ...row, until: had.cells.until };
    // The same event with what was not known of it before: its row says it now.
    if (had && replaced(had.sheet, row)) { known.set(key(row), { sheet: had.sheet, cells: row }); out.placed.set(one, had.sheet.id); out.added++; continue; }
    const old = had ? tableRows(had.sheet.text, isEventHead).filter(one => key(cellsOf(one, had.sheet.title)) === key(row)) : [];
    // A person's words are not moved and not lost for it.
    if (had && old.some(withOwnWords)) { stays(row, had.sheet, 'the table has no room for it'); continue; }
    if (had) drop(had.sheet, old);
    const sheet = put(row);
    if (!sheet) { out.unusable++; if (had) had.sheet.text = withEvent(had.sheet, had.cells, names) ?? had.sheet.text; continue; }
    known.set(key(row), { sheet, cells: row });
    out.placed.set(one, sheet.id);
    out.added++;
  }

  const removals = given.rules.filter(({ remove }) => remove).map(({ rule }) => removes(rule, names));
  // A rule that cannot be removed, as on a page that somebody is changing, would stand beside the one that is to replace it: then all of that name waits.
  const stuck = new Set(topics.filter(({ closed }) => closed).flatMap(({ text }) => statementsOn(text)).filter(own => removals.some(goes => goes(own))).flatMap(own => statementName(own, names) ?? []));
  if (removals.length) for (const sheet of topics) {
    if (sheet.closed) continue;
    const { text, count } = withoutRules(sheet.text, own => !stuck.has(statementName(own, names) ?? '') && removals.some(goes => goes(own)));
    sheet.text = text;
    out.rulesRemoved += count;
  }
  const have = new Set(topics.flatMap(({ text }) => statementsOn(text)));
  for (const one of given.rules) {
    const { remove, rule, topic, note } = one;
    if (remove || have.has(rule)) continue;
    if (stuck.has(statementName(rule, names) ?? '')) { out.rulesHeld++; continue; }
    const added = [...(note ? [`% ${note}`] : []), rule];
    const own = topics.filter(({ title, closed }) => title && !closed && nameKey(title) === nameKey(topic)).sort((a, b) => a.id.length - b.id.length || (a.id < b.id ? -1 : 1));
    const fits = (sheet: Sheet): boolean => { const text = withRule(sheet.text, added); if (text === null || noteBytes(text) > limit) return false; sheet.text = text; out.placed.set(one, sheet.id); return true; };
    if (!own.some(fits)) {
      const made: Sheet = { id: free(`${RULES_PREFIX}/${factSlug(topic)}`), title: topic, before: undefined, text: rulesPage(topic), closed: false };
      fits(made);
      topics.push(made);
    }
    have.add(rule);
    out.rulesAdded++;
  }
  out.writes = [...sheets, ...topics].filter(({ before, text }) => before !== text).map(({ id, before, text }) => ({ id, mode: before === undefined ? 'create' as const : 'update' as const, content: text }));
  return out;
}

/**
 * What of the given events and rules is at fault when OKFy refuses a page for its words: the one on the line that it named, else all that went to that page.
 * `text`: the page as it was to be written.
 */
export function refusedGiven(page: string, text: string, message: string | undefined, placed: RulesWritten['placed']): Set<GivenEvent | GivenRule> {
  const own = [...placed].flatMap(([one, id]) => (id === page ? [one] : []));
  const at = refusedLine(text, message);
  if (at === undefined) return new Set(own);
  const row = tableRows(text, isEventHead).find(one => one.at === at);
  const named = text.split('\n')[at] ?? '';
  const found = own.filter(one => 'rule' in one ? named === one.rule || (one.note !== '' && named === `% ${one.note}`) : row !== undefined && (['event', 'object', 'amount', 'on', 'basis'] as const).every(name => one[name] === row.cell(name)));
  return new Set(found);
}

/**
 * `given` without some of it. Where it replaces something, all of the replacement waits with it: nothing old goes that the new one was to stand
 * for, and no half of a conclusion's new rules stands beside its old ones.
 */
export function withoutGiven(given: GivenRules, gone: ReadonlySet<GivenEvent | GivenRule>): GivenRules | undefined {
  const nameOf = (rule: string): string => statementName(rule) ?? '';
  const removed = new Set(given.rules.filter(({ remove }) => remove).map(({ rule }) => nameOf(rule)));
  const waits = new Set([...gone].flatMap(one => 'rule' in one && removed.has(nameOf(one.rule)) ? [nameOf(one.rule)] : []));
  const of = ({ event, subject }: GivenEvent): string => `${nameKey(event)}|${nameKey(subject)}`;
  const put = new Set([...gone].flatMap(one => 'rule' in one ? [] : [of(one)]));
  const events = given.events.filter(one => !gone.has(one) && !(one.remove && put.has(of(one))));
  const rules = given.rules.filter(one => !gone.has(one) && !waits.has(nameOf(one.rule)));
  return events.length + rules.length === given.events.length + given.rules.length || !(events.length + rules.length) ? undefined : { ...given, events, rules };
}

// ---------------------------------------------------------------- rules
const rulesPage = (topic: string): string => `${frontmatter(topic, `Rules on ${topic}: what follows from the facts and events, worked out by the host`, RULES_TYPE)}` +
  `The host works out what these rules say from the dated rows on the pages of facts. They say what follows, and give nobody a permission.\n\n\`\`\`${RULES_MARK}\n\`\`\`\n`;
/** A statement as one line, with its dot. A comment inside would swallow what follows it. */
function statement(text: string): string { const own = withoutComments(text); return own.endsWith('.') ? own : `${own}.`; }
const statementsOn = (text: string): string[] => blocksOf(text).flatMap(block => statements(block.text)).map(statement);
const NAME_ALONE = /^"?[\p{L}\p{N}_ ]+"?\.$/u;

/** What a "remove" names: the statement as it stands, or everything that gives a conclusion of that name. */
function removes(rule: string, names: RuleNames): (own: string) => boolean {
  const name = NAME_ALONE.test(rule) ? knownName(rule.replace(/["."]/g, ''), names) : undefined;
  // Reminders of all topics have one name: each is removed by its own words.
  const whole = name !== undefined && !(REMINDERS as readonly string[]).includes(name) ? name : undefined;
  return own => own === rule || (whole !== undefined && statementName(own, names) === whole);
}
/** The text with a rule (`added`: its note, if it has one, and the rule) at the end of its last block of rules, or in one of its own; null where it would not be read there as it is. */
function withRule(text: string, added: readonly string[]): string | null {
  const next = placed(text, added);
  return sameLists(statementsOn(next), [...statementsOn(text), added.at(-1)!]) ? next : null;
}
const sameLists = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((one, i) => one === b[i]);
function placed(text: string, rule: readonly string[]): string {
  const block = blocksOf(text).at(-1);
  // A comment of its own at the end of a block stays what it is, and becomes no note of the rule.
  const last = block?.text.trimEnd().split('\n').at(-1) ?? '';
  const added = last.trim().startsWith('%') ? ['', ...rule] : rule;
  // A block that goes to the end of the page is closed there.
  if (block?.end === null) return `${text.trimEnd()}\n${added.join('\n')}\n${block.fence}\n`;
  const at = block?.end;
  const lines = text.split('\n');
  return at === undefined ? `${text.trimEnd()}\n\n\`\`\`${RULES_MARK}\n${added.join('\n')}\n\`\`\`\n` : [...lines.slice(0, at), ...added, ...lines.slice(at)].join('\n');
}
/** The text without some statements, and without the comment that stands right above each. */
function withoutRules(text: string, goes: (own: string) => boolean): { text: string; count: number } {
  let count = 0;
  const lines = text.split('\n');
  for (const block of blocksOf(text).reverse()) {
    const end = block.end ?? lines.length;
    const all = statements(block.text);
    const rest = block.text.slice(all.join('').length);
    // A comment on the line of a statement's dot is that statement's, though it is read before the next one.
    const beside = all.map((_, i) => /^[ \t]*%[^\n]*(?=\n|$)/.exec(all[i + 1] ?? rest)?.[0] ?? '');
    const kept = all.map((own, i) => {
      const text = own.slice(i === 0 ? 0 : beside[i - 1]!.length);
      if (!goes(statement(own))) return text + beside[i]!;
      count++;
      // The one line above it is its note, as the Host writes it. What stands higher may be about more than this.
      const before = text.slice(0, text.search(/^[ \t]*[^\s%]/m));
      const alone = !/%[^\n]*\n[ \t]*%[^\n]*\n$/.test(before) && !/%[^\n]*(?::-|[=*#-]{3})[^\n]*\n$/.test(before);
      const above = alone ? before.replace(/[ \t]*%[^\n]*\n$/, '') : before;
      return /%/.test(above) ? above : '';
    }).join('') + rest.slice(beside.at(-1)?.length ?? 0);
    if (kept !== block.text) lines.splice(block.open + 1, end - block.open - 1, ...kept.replace(/^\n+/, '').split('\n').filter((own, i, every) => own !== '' || i < every.length - 1));
  }
  return { text: lines.join('\n'), count };
}

/** The facts as they are once these pages are written. */
export function withWrites(facts: Facts, writes: ReadonlyArray<{ id: string; content: string }>): Facts {
  if (!writes.length) return facts;
  const fresh = new Map(writes.map(({ id, content }) => [id, content]));
  const rules = new Map(facts.rules.map(({ id, text }) => [id, text]));
  const pages = facts.pages.filter(({ id }) => !fresh.has(id));
  for (const [id, text] of fresh) if (rules.has(id) || id.startsWith(`${RULES_PREFIX}/`)) rules.set(id, text); else pages.push(factsPage({ id, text }, facts.zone));
  return allFacts(pages, facts.zone, [...rules].map(([id, text]) => ({ id, text })));
}

/**
 * What is wrong with the given events and rules, a clause for each, and `given` without what cannot be written: an event or a rule that
 * is none, one that would take down a conclusion that can be worked out without it, and a removal that would leave a rule without its ground.
 */
export function mendRules(given: GivenRules, facts: Facts, now: number, options: WriteOptions = {}): { faults: string[]; given: GivenRules } {
  const { zone, names } = facts;
  const faults: string[] = [];
  const own: GivenRules = { ...given, events: [], rules: [] };
  const key = (row: EventCells): string => eventKey(names, zone, row);
  const rows = given.events.length ? facts.pages.flatMap(({ text, title }) => tableRows(text, isEventHead).map(row => cellsOf(row, title))) : [];
  const have = new Set(rows.map(key));
  const still = options.still ?? new Set<string>();
  const closed = (page: { id: string; text: string }): boolean => !isOpen(page, still);
  const held = new Map(given.events.some(({ remove }) => remove) ? facts.pages.filter(closed).flatMap(({ id, text, title }) => tableRows(text, isEventHead).map((row): [string, string] => [key(cellsOf(row, title)), id])) : []);
  const notNow = (ids: readonly string[]): string => ids.some(id => still.has(id)) ? 'somebody is changing that page now, so nothing on it can be removed: leave it out, and give it again in a later Review'
    : 'the page takes no change from the host, so nothing on it can be removed: leave it out, and say so on a note';
  const said = new Set<string>();
  for (const row of given.events) {
    if (row.remove) {
      if (held.has(key(row))) faults.push(`${shown(row)}: ${notNow([held.get(key(row))!])}`);
      else if (have.has(key(row))) own.events.push(row);
      // What was told and taken back between two Reviews never stood on a page: only a row that is much like one of the page is asked about.
      else if (rows.some(one => knownName(one.event, names) === knownName(row.event, names) && names.subjects.key(one.subject) === names.subjects.key(row.subject))) {
        faults.push(`${shown(row)}: there is no such row to remove: give its event, subject, object, amount and on as they stand on the page`);
      }
      continue;
    }
    const fault = eventFault(row, zone, names);
    if (fault !== null) { faults.push(`${shown(row)}: ${fault}`); continue; }
    // Two payments of one sum on one day are two; the same row twice is one.
    if (said.has(key(row))) faults.push(`${shown(row)}: it stands here twice, which counts once: if it happened twice, give each its time in "on"`);
    else own.events.push(row);
    said.add(key(row));
  }

  const standing = facts.rules.flatMap(page => statementsOn(page.text).map(rule => ({ rule, title: titleOf(page.text) ?? '', id: page.id, closed: closed(page) })));
  const nameOf = (rule: string): string | null => /^\s*(?:about|expects)\b/.test(rule) ? null : statementName(rule, names);
  // ---- each by itself
  for (const row of given.rules) {
    const shownRule = row.rule.slice(0, 300);
    if (row.remove) {
      const meant = standing.filter(({ rule }) => removes(row.rule, names)(rule));
      // The one that stays would stand beside what was to take its place, so that waits too (`kept` and writeRules see to it).
      if (meant.some(one => one.closed)) faults.push(`"remove" ${shownRule}: ${notNow(meant.filter(one => one.closed).map(({ id }) => id))}, with what was to take its place`);
      if (meant.length) own.rules.push(row);
      else faults.push(`"remove" ${shownRule}: there is no such rule${NAME_ALONE.test(row.rule) ? '' : '. Give it as it stands, or the name of its conclusion'}`);
      continue;
    }
    const read = row.rule.length > MAX_RULE_CHARS ? `it is longer than ${MAX_RULE_CHARS} characters`
      : statements(row.rule).length > 1 ? 'give each statement as a row of its own' : row.note.length > MAX_NOTE_CHARS ? `its note is longer than ${MAX_NOTE_CHARS} characters`
        : readStatement('', row.rule, zone, names);
    if (typeof read === 'string') { faults.push(`rule ${shownRule}: ${read}`); continue; }
    const name = statementName(row.rule, names);
    const topic = row.topic || standing.find(({ rule }) => statementName(rule, names) === name)?.title || '';
    if (!topic || topic.length > MAX_TOPIC_CHARS) { faults.push(`rule ${shownRule}: ${topic ? `its topic is longer than ${MAX_TOPIC_CHARS} characters` : 'it has no "topic": name the page it belongs on in a word or two'}`); continue; }
    if (!own.rules.some(({ remove, rule }) => !remove && rule === row.rule)) own.rules.push(Object.assign(row, { topic }));
  }

  const added = (): GivenRule[] => own.rules.filter(({ remove }) => !remove);
  const takenOut = (): GivenRule[] => own.rules.filter(({ remove }) => remove);
  const givenBy = (rules: readonly string[]): Set<string> => new Set(rules.flatMap(rule => nameOf(rule) ?? []));
  const left = (): string[] => { const gone = takenOut().map(({ rule }) => removes(rule, names)); return standing.map(({ rule }) => rule).filter(rule => !gone.some(goes => goes(rule))); };
  // An event with the name of a conclusion takes it down, unless there are such events already: then it is the rule that goes.
  const inTables = new Set(rows.map(row => knownName(row.event, names)));
  const clashing = (): Set<GivenEvent> => {
    const all = givenBy([...left(), ...added().map(({ rule }) => rule)]);
    return new Set(own.events.filter(row => !row.remove && all.has(knownName(row.event, names)) && !inTables.has(knownName(row.event, names))));
  };
  const finish = (): { faults: string[]; given: GivenRules } => {
    const wrong = clashing();
    for (const row of wrong) faults.push(`${shown(row)}: ${knownName(row.event, names)} is what a rule concludes: give the event another name`);
    own.events = own.events.filter(row => !wrong.has(row));
    if (own.events.length && standing.length) expectNames();
    return { faults, given: own };
  };
  /** An event that goes, or one with a name much like another's, makes a name in a standing rule look like a slip. It was none before, so the rule's page says that it is expected. */
  const expectNames = (): void => {
    const was = new Set(concludes(facts, facts.rules, now).faults.map(({ line: text }) => text));
    for (let turns = 0; turns < 5; turns++) {
      const after = withWrites(facts, writeRules(own, facts, options).writes);
      const fresh = new Map(concludes(after, after.rules, now).faults.filter(({ line: text, expects }) => expects && !was.has(text)).map(({ page, expects }) => [expects!, titleOf(after.rules.find(({ id }) => id === page)?.text ?? '')]));
      const before = own.rules.length;
      for (const [rule, topic] of fresh) if (topic && !own.rules.some(one => one.rule === rule)) own.rules.push({ topic, rule, note: '' });
      if (own.rules.length === before) return;
    }
  };
  /** A rule that cannot be written does not take the one it was to replace with it. */
  const wanted = givenBy(given.rules.filter(({ remove }) => !remove).map(({ rule }) => rule));
  const kept = (): void => {
    const has = givenBy(added().map(({ rule }) => rule));
    own.rules = own.rules.filter(({ remove, rule }) => {
      const name = remove && standing.filter(one => removes(rule, names)(one.rule)).map(one => nameOf(one.rule)).find(one => one !== null && wanted.has(one) && !has.has(one));
      if (name) faults.push(`"remove" of ${name}: what was to take its place cannot be used, so it stays`);
      return !name;
    });
  };
  kept();
  // Events alone are written as they are: what they lead to, the rules that stand say.
  if (!own.rules.length) return finish();

  // ---- all together, with what stands
  const tried = (rules: GivenRule[]): Conclusions => {
    const wrong = clashing();
    const after = withWrites(facts, writeRules({ ...own, rules, events: own.events.filter(row => !wrong.has(row)) }, facts, options).writes);
    return concludes(after, after.rules, now);
  };
  // What is wrong already, also through the events of this decision, is not laid at the rules' door.
  const before = tried([]);
  const wasWrong = new Set(before.faults.map(({ line: text }) => text));
  const drop = (rule: string, why: string): void => { own.rules = own.rules.filter(one => one.remove || one.rule !== rule); faults.push(`rule ${rule.slice(0, 300)}: ${why}`); };
  for (let turns = 2 * own.rules.length + 2; turns > 0 && own.rules.length; turns--) {
    kept();
    const made = tried(own.rules);
    const mineAre = new Set(added().map(({ rule }) => rule));
    const wrong = made.faults.map(fault => ({ ...fault, rule: statement(fault.line) })).filter(({ line: text, rule }) => !wasWrong.has(text) || mineAre.has(rule));
    const mine = wrong.filter(({ rule }) => mineAre.has(rule));
    const first = mine.filter(({ fault }) => fault !== NOT_REACHED);
    if (first.length || (mine.length && mine.length === wrong.length)) {
      for (const { rule, fault } of first.length ? first : mine) if (added().some(one => one.rule === rule)) drop(rule, fault);
      continue;
    }
    // A rule that stood, and that these take down: the added ones go, those of its own name first.
    const standingNames = givenBy(left());
    const down = [...made.withheld.keys()].filter(name => !before.withheld.has(name) && standingNames.has(name));
    if (!down.length && !wrong.length) {
      // A reminder that cannot be told for some rows is written, and the rows are asked about.
      for (const { rule, why } of made.silent) if (mineAre.has(rule.text) && !faults.some(fault => fault.includes(rule.text))) faults.push(`rule ${rule.text.slice(0, 300)}: ${why}. Mend those rows, or give the rule another condition; else it is written as it is`);
      break;
    }
    const why = wrong[0] ? `with it, ${wrong[0].line.slice(0, 200)} cannot be worked out: ${wrong[0].fault}` : `with it, ${down.join(', ')} cannot be worked out`;
    const near = added().filter(({ rule }) => down.includes(nameOf(rule) ?? ''));
    if (mineAre.size) for (const { rule } of near.length ? near : added()) drop(rule, why);
    else {
      faults.push(`"remove" ${takenOut().map(({ rule }) => rule).join(' ').slice(0, 300)}: ${why.replace('with it', 'without it').replace(/\.$/, '')}. Change or remove that one too`);
      own.rules = [];
    }
  }
  kept();
  return finish();
}

/** The clause of a correction, or null. */
export const rulesFaultText = (faults: readonly string[]): string | null => faults.length === 0 ? null
  : `these "events" and "rules" cannot be used:${faults.slice(0, MAX_TOLD).map(fault => `\n- ${fault}`).join('')}${faults.length > MAX_TOLD ? `\n- and ${faults.length - MAX_TOLD} more` : ''}`;
