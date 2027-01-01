/**
 * How rows get onto the pages of facts (the `facts` option). A Review of any kind gives the rows with its decision, as data ("facts",
 * "names"), and the Host writes the pages: a Review never edits them. So a page keeps its form, a change is one added line in Git, and the
 * rows take nothing from the pages a plan may update.
 *
 * Each subject has one page, `notes/facts/oakley-vets` (fact-id.ts): its title is the subject. Rows go to the page that has the title, also
 * where a person renamed or moved it, and no row is ever moved by the Host. A page that is full stays as it is: from then on the rows of
 * its subject go to a page for their year beside it, `notes/facts/oakley-vets-2027`, with the same title. Two pages of one subject, for
 * whatever reason, are read as one. Another word for a subject joins the `aliases` of its page; one for a property goes to notes/facts/names.
 *
 * Pure functions over page texts; review-runner.ts reads the pages and writes what `writeFacts` returns with the rest of the plan.
 */
import { factSlug } from './fact-id.js';
import {
  asYaml, bareName, cellOf, factRow, factRows, factsPage, frontmatterOf, holdsAt, isFactHead, nameKey, readFacts, tableRows, FactNames, MemoryNames, FACT_COLUMNS, FACTS_NAMES_PAGE,
  FACTS_PREFIX, FACTS_TYPE, type FactRow, type Facts, type FactsPage, type TableRow,
} from './facts.js';
import { noteBytes } from './note-size.js';
import type { GivenRules } from './rules-write.js';

/** The most rows and names of one decision. */
export const MAX_GIVEN_FACTS = 250;
export const MAX_GIVEN_NAMES = 50;
/** A page of facts that has this many bytes takes no more rows. A model is told single rows, not pages, so nativeReview.maxNoteBytes says nothing here. */
export const FACTS_PAGE_BYTES = 20_000;
/** The most faults and open questions one correction names. */
const MAX_TOLD = 8;
/** A longer subject, property or basis is an explanation; a longer "other word" is no name. */
export const MAX_NAME_CHARS = 200;
const MAX_OTHER_NAMES = 20;
const MAX_NAMES_PAGE_BYTES = 64_000;

/** A row as a decision gives it; `remove`: the row was never true. */
export interface GivenFact { subject: string; property: string; value: string; from: string; to: string; basis: string; remove?: true }
export interface GivenName { name: string; also: string[] }
/** `rules`: the events and rules given with them (the `rules` option, rules-write.ts). */
export interface GivenFacts { facts: GivenFact[]; names: GivenName[]; rules?: GivenRules }
/** The pages of facts as texts, or as they are read already. */
type From = Facts | ReadonlyArray<{ id: string; text: string }>;
const readIt = (from: From, zone: string): Facts => 'lines' in from ? from : readFacts(from, zone);

const line = (text: unknown): string => typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : typeof text === 'number' ? String(text) : '';
const object = (raw: unknown): raw is Record<string, unknown> => typeof raw === 'object' && raw !== null && !Array.isArray(raw);

/** The "facts" and "names" of a decision, or the clause that says what is wrong with their form. Absent, null and empty are none.
 * `late`: the source is older than memory, so nothing is removed by it. */
export function parseGivenFacts(facts: unknown, names: unknown, late = false): GivenFacts | undefined | string {
  const out: GivenFacts = { facts: [], names: [] };
  if (facts !== undefined && facts !== null) {
    if (!Array.isArray(facts) || !facts.every(object)) return '"facts" must be an array of rows {"subject","property","value","from","to","basis"}';
    if (facts.length > MAX_GIVEN_FACTS) return `"facts" has ${facts.length} rows, more than the ${MAX_GIVEN_FACTS} one decision takes`;
    const odd = facts.find(({ remove }) => ![undefined, null, true, false, 'true', 'false'].includes(remove as never));
    if (odd) return '"remove" of a row of "facts" must be true, or left out';
    out.facts = facts.map(row => ({ subject: line(row.subject), property: line(row.property), value: line(row.value), from: line(row.from), to: line(row.to), basis: line(row.basis),
      ...(row.remove === true || row.remove === 'true' ? { remove: true as const } : {}) })).filter(({ remove }) => !(late && remove));
  }
  if (names !== undefined && names !== null) {
    if (!Array.isArray(names) || !names.every(object)) return '"names" must be an array of {"name","also"}';
    if (names.length > MAX_GIVEN_NAMES) return `"names" has ${names.length} entries, more than the ${MAX_GIVEN_NAMES} one decision takes`;
    out.names = names.map(({ name, also }) => ({ name: bareName(line(name)), also: (Array.isArray(also) ? also : [also]).map(word => bareName(line(word))).filter(Boolean) })).filter(({ name, also }) => name && also.length > 0);
  }
  return out.facts.length || out.names.length ? out : undefined;
}

const shown = (row: GivenFact | FactRow): string => `${row.subject} | ${row.property} | ${row.value} | ${row.from}${row.to ? ` to ${row.to}` : ''}`;
const read = (given: GivenFact, zone: string): FactRow | string => {
  for (const name of ['subject', 'property', 'basis'] as const) if (given[name].length > MAX_NAME_CHARS) return `its ${name} is longer than ${MAX_NAME_CHARS} characters`;
  return factRow(name => line(given[name as keyof Omit<GivenFact, 'remove'>]), false, '', zone);
};
type Cells = Record<string, string>;
const bare = (text: string): string => text.replace(/\s+/g, '');
const dayIn = (from: string): string => bare(from).replace(/^(?:≤|<=)/, '').slice(0, 10);
const cellsOf = (row: Pick<TableRow, 'columns' | 'cell'>, title?: string): Cells => { const cell = cellOf(row, title); return Object.fromEntries(['subject', ...row.columns].map(name => [name, cell(name)])); };
/** What a row that was never true is found by, without its `to`. */
const identity = (names: MemoryNames, row: Cells | GivenFact): string =>
  JSON.stringify([names.subjects.key(row.subject ?? ''), names.properties.key(row.property ?? ''), nameKey(row.value ?? ''), bare(row.from ?? '')]);
/** A row and a line without bars and spaces: a line with a bar too many is found by what it says. */
const plain = (text: string): string => text.replace(/[|\\\s]+/g, '');
/** Which of the rows on the pages, rows that cannot be read among them, a "remove" takes: with a `to` the one that has it, without one the ordinary row, else the exceptions. */
function removedBy<T extends { cells: Cells; line: string }>(names: MemoryNames, zone: string, row: GivenFact, all: readonly T[]): T[] {
  const same = all.filter(({ cells }) => identity(names, cells) === identity(names, row));
  const exact = same.filter(({ cells }) => bare(cells.to ?? '') === bare(row.to));
  if (exact.length || row.to || same.length) return exact.length || row.to ? exact : same;
  const said = plain(FACT_COLUMNS.map(name => row[name]).join(''));
  return all.filter(one => plain(one.line) === said && (typeof factRow(name => one.cells[name] ?? '', false, '', zone) === 'string' || one.line.split(/(?<!\\)\|/).length - 2 > Object.keys(one.cells).length));
}

const MARKS = /[,;:]/;
/** The names of the memory with those of a decision, and the words each of these adds: no word is taken from another name. */
function withGiven({ pages }: Facts, given: GivenFacts): { names: MemoryNames; fresh: Array<GivenName & { subject: boolean }> } {
  const names = new MemoryNames(pages, given.facts);
  // What the names page says already is not said again, whichever of the two its line is taken for.
  const written = new FactNames(pages.find(({ id }) => id === FACTS_NAMES_PAGE)?.text);
  const fresh: Array<GivenName & { subject: boolean }> = [];
  for (const { name, also } of given.names) {
    const kind = names.kind({ name, also });
    const table = kind === 'subject' ? names.subjects : names.properties;
    // The marks that divide a line of the names page mean nothing among the aliases of a subject.
    const line = kind !== 'subject';
    const known = table.also(table.key(name)).length;
    const words = also.filter((word, i) => !(line && MARKS.test(word)) && written.key(word) !== written.key(name) && word.length <= MAX_NAME_CHARS && table.key(word) !== table.key(name) && table.key(word) === nameKey(word) &&
      also.findIndex(other => nameKey(other) === nameKey(word)) === i).slice(0, Math.max(0, MAX_OTHER_NAMES - known));
    if (!words.length || (line && MARKS.test(name)) || name.length > MAX_NAME_CHARS) continue;
    table.add(name, words);
    fresh.push({ name, also: words, subject: kind === 'subject' });
  }
  return { names, fresh };
}

/** The names page with these words: one line for each name; the line that names it, or its main name, takes the new words. */
function namesText(before: string | undefined, fresh: readonly GivenName[]): string {
  let text = before ?? NAMES_PAGE;
  for (const { name, also } of fresh) {
    const names = new FactNames(text);
    if (noteBytes(text) > MAX_NAMES_PAGE_BYTES) break;
    if ([name, ...also].some(word => MARKS.test(word))) continue;
    const lines = text.split('\n');
    const at = lines.findIndex(own => { const m = /^\s*[-*]\s+(.+?)\s*:\s+\S/.exec(own); return m !== null && nameKey(bareName(m[1]!)) === names.key(name); });
    if (at >= 0) lines[at] = `${lines[at]!.trimEnd()}, ${also.join(', ')}`;
    else lines.splice(lines.at(-1) === '' ? lines.length - 1 : lines.length, 0, `- ${name}: ${also.join(', ')}`);
    text = lines.join('\n');
  }
  return text;
}

export interface GivenFaults {
  /** Rows that cannot be read as facts, or that remove what is not there, each with why. */
  unusable: Array<{ row: GivenFact; why: string }>;
  /** Rows that would leave two values of the same time, where nothing says which of them holds. */
  open: string[];
}

/** What a Review is asked to look at again before its rows are written. */
export function givenFaults(given: GivenFacts, from: From, zone: string): GivenFaults {
  const facts = readIt(from, zone);
  const { names } = withGiven(facts, given);
  const all = !given.facts.some(({ remove }) => remove) ? [] : facts.pages.filter(({ id }) => id !== FACTS_NAMES_PAGE)
    .flatMap(({ text, title }) => tableRows(text, isFactHead).map(row => ({ cells: cellsOf(row, title), line: row.line })));
  const unusable: GivenFaults['unusable'] = [];
  const rows: FactRow[] = [];
  const gone = new Set<string>();
  const whole = (cells: Cells | FactRow): string => `${identity(names, cells as Cells)}${bare(cells.to ?? '')}`;
  for (const row of given.facts) {
    if (row.remove) {
      const found = removedBy(names, zone, row, all);
      // What was told and taken back between two Reviews never stood on a page: nothing is asked about it. A row that is much like one
      // of the page is meant to take that one away, so it has to name it.
      const like = all.some(({ cells }) => {
        const [subject, property, value, day] = [names.subjects.key(cells.subject) === names.subjects.key(row.subject), names.properties.key(cells.property) === names.properties.key(row.property), nameKey(cells.value) === nameKey(row.value), dayIn(cells.from) === dayIn(row.from)];
        return subject ? value || (property && day) : property && value && day;
      });
      if (!found.length && like) unusable.push({ row, why: 'there is no such row to remove: give its subject, property, value and from as they stand on the page' });
      for (const { cells } of found) gone.add(whole(cells));
      continue;
    }
    const fact = read(row, zone);
    if (typeof fact === 'string') unusable.push({ row, why: fact });
    else rows.push(fact);
  }
  const about = (row: FactRow): string => JSON.stringify([names.subjects.key(row.subject), names.properties.key(row.property)]);
  // Only what the given rows are about: a memory may hold many thousands.
  const lines = new Map<string, FactRow[]>(rows.map(row => [about(row), []]));
  for (const row of facts.pages.flatMap(page => page.rows)) if (lines.has(about(row)) && !gone.has(whole(row))) lines.get(about(row))!.push(row);
  for (const row of rows) lines.get(about(row))!.push(row);
  const open = new Set<string>();
  const last = ({ at }: FactRow): number => at.end > at.start ? at.end - 1 : at.start;
  for (const row of rows) {
    if (row.guess) continue;
    const line = lines.get(about(row))!;
    // As things stood once the day of the row was over, at the row's own time and at the newest one; and without the exceptions, under which the rest goes on.
    const moments = new Set([last(row), ...line.filter(({ at }) => at.start <= last(row) && at.end > row.at.start).map(last), Math.max(...line.map(last))]);
    for (const [moment, among] of [...moments].flatMap(one => [[one, line], ...(row.until ? [] : [[one, line.filter(({ until }) => !until)]])] as Array<[number, FactRow[]]>)) {
      const held = holdsAt(among, moment);
      if (held.kind === 'conflict' && held.rows.includes(row)) open.add([row, ...held.rows.filter(other => nameKey(other.value) !== nameKey(row.value)).slice(0, 3)].map(shown).sort().join(' AND '));
    }
  }
  return { unusable, open: [...open] };
}

/** The clause of a correction, or null where there is nothing to look at again. */
export function faultsText({ unusable, open }: GivenFaults): string | null {
  const some = <T>(items: readonly T[], one: (item: T) => string): string =>
    items.slice(0, MAX_TOLD).map(item => `\n- ${one(item)}`).join('') + (items.length > MAX_TOLD ? `\n- and ${items.length - MAX_TOLD} more` : '');
  return [
    ...(unusable.length ? [`these rows of "facts" cannot be read:${some(unusable, ({ row, why }) => `${shown(row)}: ${why}`)}`] : []),
    ...(open.length ? [`two values of one time, and nothing says which holds:${some(open, pair => pair)}\nWhere both held that day, one after the other, give each with its time of day, and "remove" the row ` +
      'without a time. "remove" the one that was never true, give two things two names, or write values that hold together as "+ one" and "+ two", all of them. Where the conversation does not settle it, '+
      'send the row again as it is'] : []),
  ].join('\n') || null;
}

// ---------------------------------------------------------------- pages
export const escape = (cell: string): string => cell.replace(/\|/g, '\\|');
const HEAD = [`| ${FACT_COLUMNS.join(' | ')} |`, `|${' --- |'.repeat(FACT_COLUMNS.length)}`];
/** A row as a line of a table with these columns. */
export const tableLine = (row: Record<string, string>, columns: readonly string[] = FACT_COLUMNS): string => `| ${columns.map(name => escape(row[name] ?? '')).join(' | ')} |`;
/** A text as a YAML value of one line. */
const scalar = (text: string): string => /^\p{L}[\p{L}\p{M}\p{N} ._,ʼ'’()&+/-]*$/u.test(text) && !/^(?:true|false|yes|no|on|off|null|y|n)$/i.test(text) ? text : JSON.stringify(text);
export const frontmatter = (title: string, description: string, type = FACTS_TYPE): string => `---\ntype: ${type}\ntitle: ${scalar(title)}\ndescription: ${scalar(description)}\n---\n`;
const HOW_TO_READ = 'Of one property, the row with the latest `from` that has come holds now; a row with a `to` holds only through that day. ' +
  'A change is a new row, so older rows are history.';
/** `after`: the full page of the subject, beside which this one takes the rows of a year. */
const subjectPage = (subject: string, after?: { id: string; year: string }): string =>
  `${frontmatter(subject, `Values of ${subject} that change, a dated row for each change${after ? `; rows of ${after.year}, more are on ${after.id}` : ''}`)}${HOW_TO_READ}\n\n${HEAD.join('\n')}\n`;
const NAMES_PAGE = `${frontmatter('Names in facts', 'Words that mean the same property in the tables of facts')}One line for each name: the first is the one the tables use, the others mean the same. ` +
  'Other words for a subject are the aliases of its page.\n\n';

/** The text of a page with these words after its `aliases`, whose own lines stay as they are, or null where that cannot be done or would not give them back. */
function withAliases(page: Pick<FactsPage, 'id' | 'text' | 'also'>, words: readonly string[]): string | null {
  const lines = page.text.split('\n');
  const own = frontmatterOf(page.text);
  if (!own) return null;
  const items = (indent: string): string[] => words.map(word => `${indent}- ${scalar(word)}`);
  const at = own.findIndex(line => /^aliases:/.test(line));
  if (at < 0) own.push('aliases:', ...items(''));
  else {
    const [, flow, rest] = /^aliases:(?:[ \t]*(\[.*\]))?([^#]*)/.exec(own[at]!)!;
    let after = at + 1;
    while (after < own.length && /^(?:\s|-(?:\s|$)|$)/.test(own[after]!)) after++;
    if (flow && !rest!.trim()) {
      const inner = flow.slice(1, -1).trim().replace(/,$/, '');
      own[at] = own[at]!.replace(flow, () => `[${[...(inner ? [inner] : []), ...words.map(word => JSON.stringify(word))].join(', ')}]`);
    } else if (!rest!.trim()) {
      while (after > at + 1 && !own[after - 1]!.trim()) after--;
      own.splice(after, 0, ...items(/^(\s*)-/.exec(own[at + 1] ?? '')?.[1] ?? ''));
    } else if (!flow && after === at + 1 && page.also.length === 1) {
      // One word alone, as Obsidian and people write it.
      own[at] = own[at]!.replace(rest!, () => ` [${[...page.also, ...words].map(word => JSON.stringify(word)).join(', ')}] `).trimEnd();
    } else return null;
  }
  const text = [lines[0]!, ...own, ...lines.slice(frontmatterOf(page.text)!.length + 1)].join('\n');
  const [was, now] = [factsPage(page, 'UTC'), factsPage({ id: page.id, text }, 'UTC')];
  return was.title === now.title && now.closed === was.closed && JSON.stringify(now.also) === JSON.stringify([...was.also, ...words]) ? text : null;
}

/** A page and its rows. */
class Sheet {
  readonly before: string | undefined;
  readonly title: string | undefined;
  private rowsNow: TableRow[] | undefined;
  private bytesNow: number | undefined;
  /** `closed`: nothing is written on it. */
  constructor(private page: FactsPage, exists: boolean, private readonly names: MemoryNames, readonly closed = false) { this.before = exists ? page.text : undefined; this.title = page.title; }
  get id(): string { return this.page.id; }
  get text(): string { return this.page.text; }
  set text(text: string) { this.page = { ...this.page, text }; this.rowsNow = this.bytesNow = undefined; }
  get rows(): TableRow[] { return this.rowsNow ??= tableRows(this.text, isFactHead); }
  get bytes(): number { return this.bytesNow ??= noteBytes(this.text); }

  alias(words: readonly string[]): boolean {
    const fresh = words.filter(word => ![this.title ?? '', ...this.page.also].some(own => nameKey(own) === nameKey(word)));
    const text = fresh.length ? withAliases(this.page, fresh) : this.text;
    if (text === null) return false;
    this.text = text;
    this.page.also = [...this.page.also, ...fresh];
    return true;
  }

  /** The row after the last one of its property, else after the last of its subject, or false where it does not fit or no table gives it back as it is. */
  add(row: Cells, limit = Number.POSITIVE_INFINITY): boolean {
    if (this.bytes + Buffer.byteLength(tableLine(row)) + 1 > limit) return false;
    const was = this.text;
    const count = this.rows.length;
    const lines = was.split('\n');
    const [subject, property] = [this.names.subjects.key(row.subject!), this.names.properties.key(row.property!)];
    const own = (one: TableRow): boolean => this.names.subjects.key(cellOf(one, this.title)('subject')) === subject;
    // A table without the column would lose what the row says there: an exception would hold for ever.
    const fits = this.rows.filter(({ columns }) => Object.entries(row).every(([name, text]) => !text || columns.includes(name) || (name === 'subject' && this.names.subjects.key(this.title ?? '') === subject)));
    const after = fits.filter(one => own(one) && this.names.properties.key(one.cell('property')) === property).at(-1) ?? fits.filter(own).at(-1) ?? fits.at(-1);
    const heads = lines.flatMap((line, i) => line.trim() === HEAD[0] && lines[i + 1]?.trim() === HEAD[1] ? [i + 2] : []);
    const places: Array<[at: number, lines: string[]]> = [
      ...(after ? [[after.at + 1, [tableLine(row, after.columns)]] as [number, string[]]] : heads.map((at): [number, string[]] => [at, [tableLine(row)]])),
      [lines.at(-1)!.trim() === '' ? lines.length - 1 : lines.length, ['', ...HEAD, tableLine(row)]],
    ];
    for (const [at, added] of places) {
      this.text = [...lines.slice(0, at), ...added, ...lines.slice(at)].join('\n');
      // It counts only if it reads back: a head inside a code fence is an example.
      if (this.rows.length === count + 1 && this.bytes <= limit && this.rows.some(one => FACT_COLUMNS.every(name =>
        cellOf(one, this.title)(name) === (row[name] ?? '') || (name === 'subject' && !one.columns.includes(name) && own(one))))) return true;
    }
    this.text = was;
    return false;
  }
  drop(gone: readonly TableRow[]): void {
    const at = new Set(gone.map(row => row.at));
    this.text = this.text.split('\n').filter((_, i) => !at.has(i)).join('\n');
  }
}

export interface FactsWritten {
  writes: Array<{ id: string; mode: 'create' | 'update'; content: string }>;
  added: number;
  /** Rows that are on the pages already, or that say again what holds. */
  known: number;
  removed: number;
  /** Rows that could not be read, left out. */
  unusable: number;
  /** The page that each new row went to. */
  placed: Map<GivenFact, string>;
}
export interface WriteOptions {
  /** Whether a file stands at an ID, also one that is no readable page of facts: nothing is written over it. */
  taken?: (id: string) => boolean;
  /** Pages that are not to be changed now, as while a person edits one: their rows and names count. */
  still?: ReadonlySet<string>;
  limit?: number;
  /** A row that says the same with another basis is written too (scripts/facts-by-subject.ts). */
  everyBasis?: boolean;
}

/** The pages with the given rows on them. */
export function writeFacts(given: GivenFacts, from: From, zone: string, { taken = () => false, still = new Set(), limit = FACTS_PAGE_BYTES, everyBasis = false }: WriteOptions = {}): FactsWritten {
  const facts = readIt(from, zone);
  const { names, fresh: words } = withGiven(facts, given);
  const sheets = facts.pages.filter(({ id }) => id !== FACTS_NAMES_PAGE).map(page => new Sheet(page, true, names, page.closed !== undefined || still.has(page.id)));
  const ids = new Set(facts.pages.map(({ id }) => id));
  const out: FactsWritten = { writes: [], added: 0, known: 0, removed: 0, unusable: 0, placed: new Map() };

  // Every removal goes by the pages as they were, so that one said twice takes no second row.
  const gone = new Set<TableRow>();
  const removals = given.facts.filter(({ remove }) => remove);
  const present = removals.length ? sheets.flatMap(sheet => sheet.rows.map(on => ({ on, cells: cellsOf(on, sheet.title), line: on.line, closed: sheet.closed }))) : [];
  for (const row of removals) {
    const found = removedBy(names, zone, row, present).filter(({ closed }) => !closed);
    for (const { on } of found) gone.add(on);
    if (!found.length) out.unusable++;
  }
  out.removed = gone.size;
  if (gone.size) for (const sheet of sheets) if (sheet.rows.some(row => gone.has(row))) sheet.drop(sheet.rows.filter(row => gone.has(row)));

  const same = (row: FactRow): string => JSON.stringify([names.subjects.key(row.subject), names.properties.key(row.property), nameKey(row.value), bare(row.from), bare(row.to), ...(everyBasis ? [nameKey(row.basis)] : [])]);
  // A row is known by its value and its dates; a guess that is said now is written again.
  const known = new Map<string, boolean>();
  const know = (row: FactRow): void => { known.set(same(row), row.guess && known.get(same(row)) !== false); };
  const readRows = new Map(facts.pages.map(page => [page.id, page.rows]));
  for (const { id, text, title, before } of sheets) (text === before ? readRows.get(id)! : factRows(id, text, zone, title).rows).forEach(know);
  const fresh = given.facts.filter(({ remove }) => !remove).flatMap(row => {
    const fact = read(row, zone);
    if (typeof fact !== 'string') return [{ row, fact }];
    out.unusable++;
    return [];
  }).sort((a, b) => a.fact.at.start - b.fact.at.start);
  const pagesOf = new Map<string, Sheet[]>();
  const join = (sheet: Sheet): void => {
    if (!sheet.title || sheet.closed) return;
    const key = names.subjects.key(sheet.title);
    // The page of the main name first, then the one of the shortest ID: a page beside it has a longer one.
    pagesOf.set(key, [...(pagesOf.get(key) ?? []), sheet].sort((a, b) => Number(nameKey(b.title!) === key) - Number(nameKey(a.title!) === key) ||
      a.id.length - b.id.length || (a.id < b.id ? -1 : 1)));
  };
  sheets.forEach(join);
  for (const { row, fact } of fresh) {
    const guessed = known.get(same(fact));
    if (guessed === false || (guessed && fact.guess)) { out.known++; continue; }
    const page = place(fact);
    if (page === null) { out.unusable++; continue; }
    know(fact);
    out.placed.set(row, page);
    out.added++;
  }

  /** The page that took the row, or null where no table gives it back as it is. */
  function place(fact: FactRow): string | null {
    const row: Cells = { subject: fact.subject, property: fact.property, value: fact.value, from: fact.from, to: fact.to, basis: fact.basis };
    const own = pagesOf.get(names.subjects.key(fact.subject)) ?? [];
    if (!own.length) return make(`${FACTS_PREFIX}/${factSlug(fact.subject)}`, subjectPage(fact.subject), row);
    if (own[0]!.add(row, limit)) return own[0]!.id;
    const [title, year] = [own[0]!.title!, dayIn(fact.from).slice(0, 4)];
    const beside = `${FACTS_PREFIX}/${factSlug(title)}-${year}`;
    return own.find(({ id }, i) => i > 0 && (id === beside || id.startsWith(`${beside}-`)) && own[i]!.add(row, limit))?.id ??
      make(beside, subjectPage(title, { id: own[0]!.id, year }), row);
  }
  function make(wanted: string, text: string, row: Cells): string | null {
    let id = wanted;
    for (let n = 2; ids.has(id) || taken(id); n++) id = `${wanted}-${n}`;
    const made = new Sheet(factsPage({ id, text }, zone), false, names);
    if (!made.add(row)) return null;
    ids.add(id);
    sheets.push(made);
    join(made);
    return id;
  }

  // A word for a subject goes to its page, any other to the names page.
  const page = facts.pages.find(({ id }) => id === FACTS_NAMES_PAGE);
  const rest = words.filter(({ name, also, subject }) => {
    const own = subject ? pagesOf.get(names.subjects.key(name))?.[0] : undefined;
    return !own?.alias([...(facts.names.subjects.key(name) === facts.names.subjects.key(own.title!) ? [] : [name]), ...also]);
  });
  const open = page ? page.closed === undefined && !still.has(page.id) : !still.has(FACTS_NAMES_PAGE) && !taken(FACTS_NAMES_PAGE);
  const text = rest.length && open ? namesText(page?.text, rest) : page?.text;
  if (text !== undefined && text !== page?.text) out.writes.push({ id: FACTS_NAMES_PAGE, mode: page ? 'update' : 'create', content: text });
  for (const { id, text, before } of sheets) if (text !== before) out.writes.push({ id, mode: before === undefined ? 'create' : 'update', content: text });
  return out;
}

/**
 * Which of `given` stands on the line of the body that OKFy named when it refused the page's words, or undefined. The lines of the
 * body alone are counted: OKFy adds fields of its own to a page before it looks at its words.
 */
export function refusedRow(text: string, message: string | undefined, given: readonly GivenFact[]): GivenFact | undefined {
  const at = refusedLine(text, message);
  if (at === undefined) return undefined;
  const row = tableRows(text, isFactHead).find(one => one.at === at);
  return row && given.find(one => (['property', 'value', 'basis'] as const).every(name => nameKey(line(one[name])) === nameKey(row.cell(name))));
}
/** The line of the page, from 0, that OKFy named so, or undefined. */
export function refusedLine(text: string, message: string | undefined): number | undefined {
  const named = Number(/\bat line (\d+) of the body\b/.exec(message ?? '')?.[1]);
  const front = frontmatterOf(text);
  return named && front ? front.length + 2 + named - 1 : undefined;
}
