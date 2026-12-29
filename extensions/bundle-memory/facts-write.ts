/**
 * How rows get onto the pages under notes/facts/ (the `facts` option). A Review of any kind gives the rows with its decision, as data
 * ("facts", "names"), and the Host writes the pages: a Review never edits them. So a page keeps its form, a change is one added line in
 * Git, a page that fills up is divided here, a subject at a time, and the rows take nothing from the pages a plan may update.
 * Pure functions over page texts; review-runner.ts reads the pages and writes what `writeFacts` returns with the rest of the plan.
 */
import {
  bareName, factRow, factRows, holdsAt, isFactHead, isFactsPage, nameKey, tableRows, FactNames, FACT_COLUMNS, FACTS_NAMES_PAGE, FACTS_PREFIX,
  type FactRow, type TableRow,
} from './facts.js';
import { noteBytes } from './note-size.js';

/** The most rows and names of one decision. */
export const MAX_GIVEN_FACTS = 250;
export const MAX_GIVEN_NAMES = 50;
/** A page of facts is kept to this many bytes, less where nativeReview.maxNoteBytes is less: a reader gets it whole in one read. */
export const FACTS_PAGE_BYTES = 8000;
/** What a page takes before its first row, and one more row. */
const EMPTY_PAGE_BYTES = 700;
/** The most faults and open questions one correction names. */
const MAX_TOLD = 8;
/** A longer subject, property or basis is an explanation; a longer "other word" is no name. */
const MAX_NAME_CHARS = 200;
const MAX_OTHER_NAMES = 20;
const MAX_NAMES_PAGE_BYTES = 64_000;

/** A row as a decision gives it; `remove`: the row was never true. */
export interface GivenFact { subject: string; property: string; value: string; from: string; to: string; basis: string; remove?: true }
export interface GivenName { name: string; also: string[] }
export interface GivenFacts { facts: GivenFact[]; names: GivenName[] }
type Page = { id: string; text: string };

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
const cellsOf = ({ columns, cell }: Pick<TableRow, 'columns' | 'cell'>): Cells => Object.fromEntries(columns.map(name => [name, cell(name)]));
/** What a row that was never true is found by, without its `to`. */
const identity = (names: FactNames, row: Cells | GivenFact): string =>
  JSON.stringify([names.key(row.subject ?? ''), names.key(row.property ?? ''), nameKey(row.value ?? ''), bare(row.from ?? '')]);
/** A row and a line without bars and spaces: a line with a bar too many is found by what it says. */
const plain = (text: string): string => text.replace(/[|\\\s]+/g, '');
/** Which of the rows on the pages, rows that cannot be read among them, a "remove" takes: with a `to` the one that has it, without one the ordinary row, else the exceptions. */
function removedBy<T extends { cells: Cells; line: string }>(names: FactNames, row: GivenFact, all: readonly T[]): T[] {
  const same = all.filter(({ cells }) => identity(names, cells) === identity(names, row));
  const exact = same.filter(({ cells }) => bare(cells.to ?? '') === bare(row.to));
  if (exact.length || row.to || same.length) return exact.length || row.to ? exact : same;
  return all.filter(one => plain(one.line) === plain(FACT_COLUMNS.map(name => row[name]).join('')));
}

function namesOf(pages: readonly Page[], given: readonly GivenName[]): { names: FactNames; text: string | undefined; before: string | undefined } {
  const before = pages.find(({ id }) => id === FACTS_NAMES_PAGE)?.text;
  let text = before ?? NAMES_PAGE;
  for (const { name, also } of given) {
    const names = new FactNames(text);
    const known = names.also(names.key(name)).length;
    const fresh = also.filter((word, i) => !/[,;:]/.test(word) && word.length <= MAX_NAME_CHARS && names.key(word) !== names.key(name) && names.key(word) === nameKey(word) &&
      also.findIndex(other => nameKey(other) === nameKey(word)) === i).slice(0, Math.max(0, MAX_OTHER_NAMES - known));
    if (!fresh.length || /:/.test(name) || name.length > MAX_NAME_CHARS || noteBytes(text) > MAX_NAMES_PAGE_BYTES) continue;
    // One line for each name: the line that names it, or its main name, takes the new words.
    const lines = text.split('\n');
    const at = lines.findIndex(own => { const m = /^\s*[-*]\s+(.+?)\s*:\s+\S/.exec(own); return m !== null && nameKey(bareName(m[1]!)) === names.key(name); });
    if (at >= 0) lines[at] = `${lines[at]!.trimEnd()}, ${fresh.join(', ')}`;
    else lines.splice(lines.at(-1) === '' ? lines.length - 1 : lines.length, 0, `- ${name}: ${fresh.join(', ')}`);
    text = lines.join('\n');
  }
  return { names: new FactNames(text), text: text === (before ?? NAMES_PAGE) ? before : text, before };
}

export interface GivenFaults {
  /** Rows that cannot be read as facts, or that remove what is not there, each with why. */
  unusable: Array<{ row: GivenFact; why: string }>;
  /** Rows that would leave two values of the same time, where nothing says which of them holds. */
  open: string[];
}

/** What a Review is asked to look at again before its rows are written. */
export function givenFaults(given: GivenFacts, pages: readonly Page[], zone: string): GivenFaults {
  const { names } = namesOf(pages, given.names);
  const own = pages.filter(({ id }) => id !== FACTS_NAMES_PAGE);
  const all = own.flatMap(({ text }) => tableRows(text, isFactHead).map(row => ({ cells: cellsOf(row), line: row.line })));
  const unusable: GivenFaults['unusable'] = [];
  const rows: FactRow[] = [];
  const gone = new Set<string>();
  const whole = (cells: Cells | FactRow): string => `${identity(names, cells as Cells)}${bare(cells.to ?? '')}`;
  for (const row of given.facts) {
    if (row.remove) {
      const found = removedBy(names, row, all);
      // What was told and taken back between two Reviews never stood on a page: nothing is asked about it. A row that is much like one
      // of the page is meant to take that one away, so it has to name it.
      const like = all.some(({ cells }) => {
        const [subject, property, value, day] = [names.key(cells.subject) === names.key(row.subject), names.key(cells.property) === names.key(row.property), nameKey(cells.value) === nameKey(row.value), dayIn(cells.from) === dayIn(row.from)];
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
  const about = (row: FactRow): string => JSON.stringify([names.key(row.subject), names.key(row.property)]);
  const lines = new Map<string, FactRow[]>();
  for (const row of [...own.flatMap(({ id, text }) => factRows(id, text, zone).rows).filter(row => !gone.has(whole(row))), ...rows]) lines.set(about(row), [...(lines.get(about(row)) ?? []), row]);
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
const escape = (cell: string): string => cell.replace(/\|/g, '\\|');
const HEAD = [`| ${FACT_COLUMNS.join(' | ')} |`, `|${' --- |'.repeat(FACT_COLUMNS.length)}`];
const rendered = (row: Record<string, string>, columns: readonly string[] = FACT_COLUMNS): string => `| ${columns.map(name => escape(row[name] ?? '')).join(' | ')} |`;
const HOW_TO_READ = 'Of one subject and property, the row with the latest `from` that has come holds now; a row with a `to` holds only through that day. ' +
  'A change is a new row, so older rows are history.';
const page = (n: number): string => `---\ntype: Memory\ntitle: Facts${n > 1 ? ` ${n}` : ''}\ndescription: Values that change, a dated row for each change\n---\n${HOW_TO_READ}\n\n${HEAD.join('\n')}\n`;
const NAMES_PAGE = '---\ntype: Memory\ntitle: Names in facts\ndescription: Words that mean the same subject or property in the tables of facts\n---\n' +
  'One line for each name: the first is the one the tables use, the others mean the same.\n\n';
const pageId = (n: number): string => n > 1 ? `${FACTS_PREFIX}/page-${n}` : `${FACTS_PREFIX}/main`;

const HOST_PAGE = new RegExp(`^${FACTS_PREFIX}/(?:main|page-\\d+)$`);

/** A page and its rows. */
class Sheet {
  readonly before: string | undefined;
  private rowsNow: TableRow[] | undefined;
  private subjectsNow: Set<string> | undefined;
  private bytesNow: number | undefined;
  constructor(readonly id: string, private textNow: string, exists: boolean, private readonly names: FactNames) { this.before = exists ? textNow : undefined; }
  get text(): string { return this.textNow; }
  set text(text: string) { this.textNow = text; this.rowsNow = this.subjectsNow = this.bytesNow = undefined; }
  get rows(): TableRow[] { return this.rowsNow ??= tableRows(this.textNow, isFactHead); }
  get bytes(): number { return this.bytesNow ??= noteBytes(this.textNow); }
  get subjects(): Set<string> { return this.subjectsNow ??= new Set(this.rows.map(({ cell }) => this.names.key(cell('subject')))); }
  of(subject: string): TableRow[] { return this.subjects.has(subject) ? this.rows.filter(({ cell }) => this.names.key(cell('subject')) === subject) : []; }
  /** Whether rows of a new subject may come here: a page of the Host's, or one that has a table of facts with every column. */
  get takesMore(): boolean { return HOST_PAGE.test(this.id) || this.rows.some(({ columns }) => FACT_COLUMNS.every(name => columns.includes(name))); }

  /** All the rows, each after the last one of its subject, or none of them where they do not fit. */
  add(rows: readonly Cells[], limit = Number.POSITIVE_INFINITY): boolean {
    if (this.bytes + rows.reduce((n, row) => n + Buffer.byteLength(rendered(row)), 0) > limit) return false;
    const was = this.textNow;
    if (rows.every(row => this.addOne(row)) && this.bytes <= limit) return true;
    this.text = was;
    return false;
  }
  private addOne(row: Cells): boolean {
    const was = this.textNow;
    const count = this.rows.length;
    const lines = was.split('\n');
    const subject = this.names.key(row.subject!);
    // A table without the column would lose what the row says there: an exception would hold for ever.
    const fits = this.rows.filter(({ columns }) => Object.entries(row).every(([name, text]) => !text || columns.includes(name)));
    const after = fits.filter(({ cell }) => this.names.key(cell('subject')) === subject).at(-1) ?? fits.at(-1);
    const heads = lines.flatMap((own, i) => own.trim() === HEAD[0] && lines[i + 1]?.trim() === HEAD[1] ? [i + 2] : []);
    const places: Array<[at: number, lines: string[]]> = [
      ...(after ? [[after.at + 1, [rendered(row, after.columns)]] as [number, string[]]] : heads.map((at): [number, string[]] => [at, [rendered(row)]])),
      [lines.at(-1)!.trim() === '' ? lines.length - 1 : lines.length, ['', ...HEAD, rendered(row)]],
    ];
    for (const [at, added] of places) {
      this.text = [...lines.slice(0, at), ...added, ...lines.slice(at)].join('\n');
      // It counts only if it reads back: a head inside a code fence is an example.
      if (this.rows.length === count + 1 && this.rows.some(({ cell }) => FACT_COLUMNS.every(name => cell(name) === (row[name] ?? '')))) return true;
    }
    this.text = was;
    return false;
  }
  drop(gone: readonly TableRow[]): void {
    const at = new Set(gone.map(row => row.at));
    this.text = this.textNow.split('\n').filter((_, i) => !at.has(i)).join('\n');
  }
}

export interface FactsWritten {
  /** What to write, the page that takes a row before the page that gives it away. */
  writes: Array<{ id: string; mode: 'create' | 'update'; content: string }>;
  added: number;
  /** Rows that are on the pages already, or that say again what holds. */
  known: number;
  removed: number;
  /** Rows that could not be read, left out. */
  unusable: number;
}

/** The pages with the given rows on them. `taken`: whether a file stands at an ID, also one that is no readable page: nothing is written over it. */
export function writeFacts(given: GivenFacts, pages: readonly Page[], zone: string, maxNoteBytes = FACTS_PAGE_BYTES, taken: (id: string) => boolean = () => false): FactsWritten {
  const limit = Math.min(FACTS_PAGE_BYTES, maxNoteBytes);
  const own = pages.filter(({ id }) => isFactsPage(id));
  const closed = (id: string): boolean => !own.some(page => page.id === id) && taken(id);
  const { names, text: namesText, before: namesBefore } = namesOf(own, closed(FACTS_NAMES_PAGE) ? [] : given.names);
  const sheets = own.filter(({ id }) => id !== FACTS_NAMES_PAGE).map(({ id, text }) => new Sheet(id, text, true, names));
  const out: FactsWritten = { writes: [], added: 0, known: 0, removed: 0, unusable: 0 };

  // Every removal goes by the pages as they were, so that one said twice takes no second row.
  const gone = new Set<TableRow>();
  const removals = given.facts.filter(({ remove }) => remove);
  const present = removals.length ? sheets.flatMap(sheet => sheet.rows.map(on => ({ on, cells: cellsOf(on), line: on.line }))) : [];
  for (const row of removals) {
    const found = removedBy(names, row, present);
    for (const { on } of found) gone.add(on);
    if (!found.length) out.unusable++;
  }
  out.removed = gone.size;
  if (gone.size) for (const sheet of sheets) if (sheet.rows.some(row => gone.has(row))) sheet.drop(sheet.rows.filter(row => gone.has(row)));

  const same = (row: FactRow): string => JSON.stringify([names.key(row.subject), names.key(row.property), nameKey(row.value), bare(row.from), bare(row.to)]);
  // A row is known by its value and its dates; a guess that is said now is written again.
  const known = new Map<string, boolean>();
  const know = (row: FactRow): void => { known.set(same(row), row.guess && known.get(same(row)) !== false); };
  for (const { id, text } of sheets) factRows(id, text, zone).rows.forEach(know);
  const fresh = given.facts.filter(({ remove }) => !remove).flatMap(row => {
    const fact = read(row, zone);
    if (typeof fact !== 'string') return [fact];
    out.unusable++;
    return [];
  }).sort((a, b) => a.at.start - b.at.start);
  // A page that takes rows from another never gives any away, nor the other way round: so the page that takes can be written first, and no row is ever on no page.
  const took = new Set<Sheet>();
  const gave = new Set<Sheet>();
  for (const fact of fresh) {
    const guessed = known.get(same(fact));
    if (guessed === false || (guessed && fact.guess)) { out.known++; continue; }
    if (!place({ subject: fact.subject, property: fact.property, value: fact.value, from: fact.from, to: fact.to, basis: fact.basis })) { out.unusable++; continue; }
    know(fact);
    out.added++;
  }

  /** False where no table gives the row back as it is. */
  function place(row: Cells): boolean {
    const subject = names.key(row.subject!);
    const home = sheets.filter(sheet => sheet.subjects.has(subject)).at(-1);
    if (home?.add([row], limit)) return true;
    if (home) {
      // The subject goes whole to a page with room, unless it fills most of a page alone, or a person's own columns would be lost: then it goes on there.
      const all = home.of(subject);
      const bytes = all.reduce((n, { line: text }) => n + Buffer.byteLength(text), 0);
      const whole = !took.has(home) && home.subjects.size > 1 && bytes <= Math.min(limit / 2, limit - EMPTY_PAGE_BYTES) && all.every(({ columns, tooLong }) => !tooLong && columns.every(name => (FACT_COLUMNS as readonly string[]).includes(name)));
      const target = settle(whole ? [...all.map(cellsOf), row] : [row], whole ? sheet => sheet === home || gave.has(sheet) : sheet => sheet === home);
      if (!target) return false;
      if (whole) {
        took.add(target);
        gave.add(home);
        home.drop(all);
      }
      return true;
    }
    return settle([row]) !== undefined;
  }
  function settle(rows: readonly Cells[], not: (sheet: Sheet) => boolean = () => false): Sheet | undefined {
    const roomy = sheets.find(sheet => !not(sheet) && sheet.takesMore && sheet.add(rows, limit));
    if (roomy) return roomy;
    let n = 1;
    while (sheets.some(({ id }) => id === pageId(n)) || taken(pageId(n))) n++;
    const made = new Sheet(pageId(n), page(n), false, names);
    if (!made.add(rows)) return undefined;
    sheets.push(made);
    return made;
  }

  const changed = sheets.filter(({ before, text }) => before !== text);
  const order = [...new Set([...[...took].filter(sheet => changed.includes(sheet)), ...changed])];
  out.writes = order.map(({ id, text, before }) => ({ id, mode: before === undefined ? 'create' as const : 'update' as const, content: text }));
  if (namesText !== undefined && namesText !== namesBefore) out.writes.unshift({ id: FACTS_NAMES_PAGE, mode: namesBefore === undefined ? 'create' : 'update', content: namesText });
  return out;
}
