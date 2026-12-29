/**
 * How rows get onto the pages under notes/facts/ (the `facts` option). A Review of any kind gives the rows with its decision, as data
 * ("facts", "names"), and the Host writes the pages: a Review never edits them. So a page keeps its form, a change is one added line in
 * Git, a page that fills up is divided here, a subject at a time, and the rows take nothing from the pages a plan may update.
 * Pure functions over page texts; review-runner.ts reads the pages and writes what `writeFacts` returns with the rest of the plan.
 */
import {
  element, factRow, factRows, holdsAt, isFactHead, isFactsPage, nameKey, tableRows, FactNames, FACT_COLUMNS, FACTS_NAMES_PAGE, FACTS_PREFIX, type FactRow,
} from './facts.js';
import { noteBytes } from './note-size.js';

/** The most rows and names of one decision. */
export const MAX_GIVEN_FACTS = 250;
export const MAX_GIVEN_NAMES = 50;
/** A page of facts is kept to this many bytes, less where nativeReview.maxNoteBytes is less: a reader gets it whole in one read. */
export const FACTS_PAGE_BYTES = 8000;
/** The most faults and open questions one correction names. */
const MAX_TOLD = 8;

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
    out.facts = facts.map(row => ({ subject: line(row.subject), property: line(row.property), value: line(row.value), from: line(row.from), to: line(row.to), basis: line(row.basis),
      ...(row.remove === true ? { remove: true as const } : {}) })).filter(({ remove }) => !(late && remove));
  }
  if (names !== undefined && names !== null) {
    if (!Array.isArray(names) || !names.every(object)) return '"names" must be an array of {"name","also"}';
    if (names.length > MAX_GIVEN_NAMES) return `"names" has ${names.length} entries, more than the ${MAX_GIVEN_NAMES} one decision takes`;
    out.names = names.map(({ name, also }) => ({ name: line(name), also: (Array.isArray(also) ? also : [also]).map(line).filter(Boolean) })).filter(({ name, also }) => name && also.length > 0);
  }
  return out.facts.length || out.names.length ? out : undefined;
}

const shown = (row: GivenFact | FactRow): string => `${row.subject} | ${row.property} | ${row.value} | ${row.from}${row.to ? ` to ${row.to}` : ''}`;
const read = (given: GivenFact, zone: string): FactRow | string => factRow(name => given[name as keyof Omit<GivenFact, 'remove'>] ?? '', false, '', zone);
/** What a row that was never true is found by. */
const identity = (names: FactNames, row: Pick<FactRow, 'subject' | 'property' | 'value' | 'from'>): string =>
  JSON.stringify([names.key(row.subject), names.key(row.property), nameKey(row.value), row.from.replace(/\s+/g, '')]);

function namesOf(pages: readonly Page[], given: readonly GivenName[]): { names: FactNames; text: string | undefined; before: string | undefined } {
  const before = pages.find(({ id }) => id === FACTS_NAMES_PAGE)?.text;
  let text = before ?? NAMES_PAGE;
  for (const { name, also } of given) {
    const names = new FactNames(text);
    const fresh = also.filter(word => !/[,;:\n]/.test(word) && names.key(word) !== names.key(name) && names.key(word) === nameKey(word));
    if (!fresh.length || /[:\n]/.test(name)) continue;
    // One line for each name: the line that names it, or its main name, takes the new words.
    const lines = text.split('\n');
    const at = lines.findIndex(own => { const m = /^\s*[-*]\s+(.+?)\s*:\s+\S/.exec(own); return m !== null && nameKey(m[1]!) === names.key(name); });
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
  const present = pages.filter(({ id }) => id !== FACTS_NAMES_PAGE).flatMap(({ id, text }) => factRows(id, text, zone).rows);
  const have = new Set(present.map(row => identity(names, row)));
  const unusable: GivenFaults['unusable'] = [];
  const rows: FactRow[] = [];
  const removed = new Set<string>();
  for (const row of given.facts) {
    if (row.remove) {
      if (!have.has(identity(names, row))) unusable.push({ row, why: 'there is no such row to remove: give its subject, property, value and from as they stand on the page' });
      else removed.add(identity(names, row));
      continue;
    }
    const fact = read(row, zone);
    if (typeof fact === 'string') unusable.push({ row, why: fact });
    else rows.push(fact);
  }
  const open: string[] = [];
  const kept = present.filter(row => !removed.has(identity(names, row)));
  const told = new Set<string>();
  for (const row of rows) {
    if (row.guess || element(row) !== null) continue;
    const other = [...kept, ...rows].find(also => also !== row && !also.guess && element(also) === null && Boolean(also.until) === Boolean(row.until) &&
      names.key(also.subject) === names.key(row.subject) && names.key(also.property) === names.key(row.property) &&
      nameKey(also.value) !== nameKey(row.value) && also.at.start === row.at.start && also.at.end === row.at.end);
    const pair = other && [shown(row), shown(other)].sort().join(' AND ');
    if (!pair || told.has(pair)) continue;
    told.add(pair);
    open.push(pair);
  }
  return { unusable, open };
}

/** The clause of a correction, or null where there is nothing to look at again. */
export function faultsText({ unusable, open }: GivenFaults): string | null {
  const some = <T>(items: readonly T[], one: (item: T) => string): string =>
    items.slice(0, MAX_TOLD).map(item => `\n- ${one(item)}`).join('') + (items.length > MAX_TOLD ? `\n- and ${items.length - MAX_TOLD} more` : '');
  return [
    ...(unusable.length ? [`these rows of "facts" cannot be read:${some(unusable, ({ row, why }) => `${shown(row)}: ${why}`)}`] : []),
    ...(open.length ? [`two values of one time, and nothing says which holds:${some(open, pair => pair)}\nGive the later one its time of day, remove the one that was never true, ` +
      'give two things two names, or write values that hold together as "+ one" and "+ two". Where the conversation does not settle it, send the row again as it is'] : []),
  ].join('\n') || null;
}

// ---------------------------------------------------------------- pages
const escape = (cell: string): string => cell.replace(/\|/g, '\\|');
const HEAD = `| ${FACT_COLUMNS.join(' | ')} |\n|${' --- |'.repeat(FACT_COLUMNS.length)}`;
const rendered = (row: Record<string, string>, columns: readonly string[] = FACT_COLUMNS): string => `| ${columns.map(name => escape(row[name] ?? '')).join(' | ')} |`;
const HOW_TO_READ = 'Of one subject and property, the row with the latest `from` that has come holds now; a row with a `to` holds only through that day. ' +
  'A change is a new row, so older rows are history.';
const page = (n: number): string => `---\ntype: Memory\ntitle: Facts${n > 1 ? ` ${n}` : ''}\ndescription: Values that change, a dated row for each change\n---\n${HOW_TO_READ}\n\n${HEAD}\n`;
const NAMES_PAGE = '---\ntype: Memory\ntitle: Names in facts\ndescription: Words that mean the same subject or property in the tables of facts\n---\n' +
  'One line for each name: the first is the one the tables use, the others mean the same.\n\n';
const pageId = (n: number): string => n > 1 ? `${FACTS_PREFIX}/page-${n}` : `${FACTS_PREFIX}/main`;

/** A page as its lines; its rows are found anew after each change, so nothing here goes stale. */
class Sheet {
  readonly before: string | undefined;
  constructor(readonly id: string, public text: string, exists: boolean, private readonly names: FactNames) { this.before = exists ? text : undefined; }
  private rows() { return tableRows(this.text, isFactHead); }
  bytes(): number { return noteBytes(this.text); }
  of(subject: string): string[] { return this.rows().filter(({ cell }) => this.names.key(cell('subject')) === subject).map(({ line: own }) => own); }
  subjects(): Set<string> { return new Set(this.rows().map(({ cell }) => this.names.key(cell('subject')))); }
  /** The row after the last of its subject, else at the end of the last table; its columns in the table's own order. */
  add(row: Record<string, string>): void {
    const rows = this.rows();
    const lines = this.text.split('\n');
    const subject = this.names.key(row.subject!);
    const after = rows.filter(({ cell }) => this.names.key(cell('subject')) === subject).at(-1) ?? rows.at(-1);
    if (after) lines.splice(after.at + 1, 0, rendered(row, after.columns));
    else {
      const head = lines.findIndex((own, i) => own.trim() === HEAD.split('\n')[0] && lines[i + 1]?.trim() === HEAD.split('\n')[1]);
      if (head >= 0) lines.splice(head + 2, 0, rendered(row));
      else lines.splice(lines.at(-1) === '' ? lines.length - 1 : lines.length, 0, '', ...HEAD.split('\n'), rendered(row));
    }
    this.text = lines.join('\n');
  }
  drop(which: (row: { cell: (name: string) => string }) => boolean): Array<Record<string, string>> {
    const gone = this.rows().filter(which);
    const at = new Set(gone.map(row => row.at));
    if (at.size) this.text = this.text.split('\n').filter((_, i) => !at.has(i)).join('\n');
    return gone.map(({ columns, cell }) => Object.fromEntries(columns.map(name => [name, cell(name)])));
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

/** The pages with the given rows on them. */
export function writeFacts(given: GivenFacts, pages: readonly Page[], zone: string, maxNoteBytes = FACTS_PAGE_BYTES): FactsWritten {
  const limit = Math.min(FACTS_PAGE_BYTES, maxNoteBytes);
  const own = pages.filter(({ id }) => isFactsPage(id));
  const { names, text: namesText, before: namesBefore } = namesOf(own, given.names);
  const sheets = own.filter(({ id }) => id !== FACTS_NAMES_PAGE).map(({ id, text }) => new Sheet(id, text, true, names));
  const out: FactsWritten = { writes: [], added: 0, known: 0, removed: 0, unusable: 0 };

  for (const row of given.facts.filter(({ remove }) => remove)) {
    const wanted = identity(names, row);
    const gone = sheets.reduce((n, sheet) => n + sheet.drop(({ cell }) => identity(names, { subject: cell('subject'), property: cell('property'), value: cell('value'), from: cell('from') }) === wanted).length, 0);
    out.removed += gone;
    if (!gone) out.unusable++;
  }

  const fresh = given.facts.filter(({ remove }) => !remove).flatMap(row => {
    const fact = read(row, zone);
    if (typeof fact === 'string') { out.unusable++; return []; }
    return [{ fact }];
  }).sort((a, b) => a.fact.at.start - b.fact.at.start);
  const took: Sheet[] = [];
  const present = new Map<string, FactRow[]>();
  const about = (row: FactRow): string => JSON.stringify([names.key(row.subject), names.key(row.property)]);
  const know = (row: FactRow): void => { present.set(about(row), [...(present.get(about(row)) ?? []), row]); };
  for (const { id, text } of sheets) factRows(id, text, zone).rows.forEach(know);
  for (const { fact } of fresh) {
    if (saysNothingNew(fact, present.get(about(fact)) ?? [])) { out.known++; continue; }
    know(fact);
    out.added++;
    const cells = { subject: fact.subject, property: fact.property, value: fact.value, from: fact.from, to: fact.to, basis: fact.basis } satisfies Record<string, string>;
    place(cells, names.key(fact.subject));
  }

  function place(cells: Record<string, string>, subject: string): void {
    const size = Buffer.byteLength(rendered(cells)) + 1;
    const roomy = (need: number, not?: Sheet): Sheet => {
      const found = sheets.find(sheet => sheet !== not && sheet.bytes() + need <= limit);
      if (found) return found;
      let n = 1;
      while (sheets.some(({ id }) => id === pageId(n))) n++;
      const made = new Sheet(pageId(n), page(n), false, names);
      sheets.push(made);
      return made;
    };
    const home = sheets.filter(sheet => sheet.of(subject).length > 0).at(-1);
    if (home && home.bytes() + size > limit) {
      const all = home.of(subject).reduce((n, text) => n + Buffer.byteLength(text) + 1, size);
      // The subject goes whole to a page with room. One that fills most of a page alone goes on on the next.
      const target = roomy(all <= limit / 2 ? all : size, home);
      took.push(target);
      if (all <= limit / 2 && home.subjects().size > 1) for (const moved of home.drop(({ cell }) => names.key(cell('subject')) === subject)) target.add(moved);
      target.add(cells);
      return;
    }
    (home ?? roomy(size)).add(cells);
  }

  const changed = sheets.filter(({ before, text }) => before !== text);
  const order = [...new Set([...took.filter(sheet => changed.includes(sheet)), ...changed])];
  out.writes = order.map(({ id, text, before }) => ({ id, mode: before === undefined ? 'create' as const : 'update' as const, content: text }));
  if (namesText !== undefined && namesText !== namesBefore) out.writes.unshift({ id: FACTS_NAMES_PAGE, mode: namesBefore === undefined ? 'create' : 'update', content: namesText });
  return out;
}

/** Whether a row is there already, or says of an ordinary value that it still holds: then `since when` would only be lost. */
function saysNothingNew(fact: FactRow, present: readonly FactRow[]): boolean {
  const same = (row: FactRow): boolean => nameKey(row.value) === nameKey(fact.value);
  if (present.some(row => same(row) && row.from.replace(/\s+/g, '') === fact.from.replace(/\s+/g, '') && row.to === fact.to && (!row.guess || fact.guess))) return true;
  if (fact.until || element(fact) !== null) return false;
  const held = holdsAt(present.filter(({ until }) => !until), fact.at.end > fact.at.start ? fact.at.end - 1 : fact.at.start);
  return held.kind === 'value' && held.rows.every(same) && (!held.guess || fact.guess);
}
