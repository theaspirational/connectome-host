/**
 * Facts (the extension's `facts` option): values that change, kept as rows of Markdown tables on pages of the type `facts`, and what
 * the Host works out from them. Each subject has a page of its own under notes/facts/ (facts-write.ts): its title is the subject, its
 * `aliases` are the other words for it. The words for a property stand on one page for all, notes/facts/names. A person may keep a page
 * of the type elsewhere under notes/, with rows of several subjects. Pure functions over page texts; notes-scope.ts reads the pages.
 *
 *   | subject | property | value | from | to | basis |
 *   | --- | --- | --- | --- | --- | --- |
 *   | Harbor | contact | Ihor | 2026-12-24 | 2027-01-08 | said Marta |
 *   | Harbor | contact | Marta | 2026-09-01 | | said Olena |
 *
 * The rows are the log of events, and there is no other. A change is a new row, and the row it replaces stays: a value
 * holds until a later one takes its place. So the order in which the rows were written says nothing, only their dates.
 * When a row was written down is Git's to say.
 *
 * What holds at a moment (`holdsAt`), for one property of one subject:
 *  1. the rows that cover the moment: `from` has come, and `to`, where there is one, has not passed;
 *  2. where one of them was said or seen, the guesses are laid aside;
 *  3. where one of them is an exception (it has a `to`), only the exceptions;
 *  4. of what is left, the row with the latest `from`. For `+ x` and `- x` this is asked of each element alone.
 * Two values of the same time are both given: nothing here picks one. No row at all is "unknown", which is not "no".
 *
 * `from` is an ISO date, or a date and time with its offset; `≤` before it: no later than. A plain date is a day of the memory's
 * time zone (the agent's, `agent.timezone`), and `to` holds through its day. Of a row with a time and one of the
 * same day without, neither is known to be later; but `≤` a day is earlier than what begins on that day. The columns are found by their names, so a table may have others.
 */

/** The type of the pages of facts, which the bundle has to declare; the Host's folder of them, and the page that says which names mean the same. */
export const FACTS_TYPE = 'facts';
export const FACTS_PREFIX = 'notes/facts';
export const FACTS_NAMES_PAGE = `${FACTS_PREFIX}/names`;
export const FACT_COLUMNS = ['subject', 'property', 'value', 'from', 'to', 'basis'] as const;
/** A longer value is an explanation, which belongs on a topic page. */
export const MAX_FACT_VALUE_CHARS = 200;
const ENDED = new Set(['—', '–']);
const CHANGED_UNKNOWN = '?';

/** Whether an ID is in the Host's folder. */
export const inFactsFolder = (id: string): boolean => id.startsWith(`${FACTS_PREFIX}/`);

/** A span of time in milliseconds: a day, or one instant (`end` is `start`). */
interface Span { start: number; end: number }

export interface FactRow {
  subject: string;
  property: string;
  value: string;
  /** As written, `≤` included. */
  from: string;
  /** As written; '' for an ordinary row. */
  to: string;
  basis: string;
  /** The page it stands on. */
  page: string;
  readonly at: Span;
  readonly until?: Span;
  readonly noLaterThan: boolean;
  readonly guess: boolean;
}

/** A table row that is no fact, with a clause that says why. */
export interface FactFault { page: string; line: string; fault: string }

// ---------------------------------------------------------------- dates
const DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/;
const dayFormats = new Map<string, Intl.DateTimeFormat>();

function dayFormat(zone: string): Intl.DateTimeFormat {
  let format = dayFormats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    dayFormats.set(zone, format);
  }
  return format;
}

/** What the clocks of the zone show at `ms`, as if it were UTC. */
function wallClock(ms: number, zone: string): number {
  const part = Object.fromEntries(dayFormat(zone).formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!);
}

const dayStarts = new Map<string, number>();
const MAX_DAY_STARTS = 50_000;
/** The first instant of a day of the zone. Kept: the same few days stand in many rows, and asking the clocks costs more than all else of a row. */
function dayStart(year: number, month: number, day: number, zone: string): number {
  const wall = Date.UTC(year, month - 1, day);
  const key = `${wall} ${zone}`;
  let start = dayStarts.get(key);
  if (start === undefined) {
    if (dayStarts.size >= MAX_DAY_STARTS) dayStarts.clear();
    dayStarts.set(key, start = instantAt(wall, zone));
  }
  return start;
}
/** The instant at which the clocks of the zone show `wall`, given as if it were UTC; where they leap over it, as much later as they leap. */
export function instantAt(wall: number, zone: string): number {
  // The offset at the guess, then at what it gives: the clocks may change in between.
  const guess = wall - (wallClock(wall, zone) - wall);
  const at = wall - (wallClock(guess, zone) - guess);
  return wallClock(at, zone) < wall ? Math.max(at, guess) : at;
}

/** The day of the zone that `ms` falls on, as 2026-12-28. */
export const dayOf = (ms: number, zone: string): string => new Date(wallClock(ms, zone)).toISOString().slice(0, 10);

/** The span of an ISO date or date and time, or the clause that says what is wrong with it. */
export function factDate(text: string, zone: string): Span | string {
  const m = DATE.exec(text);
  const example = 'write 2026-12-10, or with a time 2026-12-10T14:00+02:00';
  if (!m) return `${JSON.stringify(text)} is not a date: ${example}`;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    return `${JSON.stringify(text)} is a day that does not exist`;
  }
  if (m[4] === undefined) return { start: dayStart(year, month, day, zone), end: dayStart(year, month, day + 1, zone) };
  const [hour, minute, second] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  if (hour > 23 || minute > 59 || second > 59) return `${JSON.stringify(text)} is a time that does not exist`;
  if (m[7] === undefined) return `${JSON.stringify(text)} has a time and no zone: ${example}`;
  const offset = m[7] === 'Z' ? 0 : (m[7].startsWith('-') ? -1 : 1) * (Number(m[7].slice(1, 3)) * 60 + Number(m[7].slice(-2)));
  const at = Date.UTC(year, month - 1, day, hour, minute - offset, second);
  return { start: at, end: at };
}

// ---------------------------------------------------------------- tables
/** The cells of a table line, `\|` read as a bar. */
function cells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  return inner.split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));
}
export const isTableLine = (line: string): boolean => line.trimStart().startsWith('|');
export const isRule = (line: string): boolean => isTableLine(line) && /^[|\s:-]+$/.test(line) && line.includes('-');

/** `at`: which line of the text; `columns`: the names in the head of its table, in their order. */
export interface TableRow { line: string; at: number; columns: string[]; cell: (name: string) => string; tooLong: boolean }

/** The rows of those tables of a page whose head `wanted` takes, with their cells by name. What is inside a code fence is an example. */
export function tableRows(text: string, wanted: (names: readonly string[]) => boolean): TableRow[] {
  const rows: TableRow[] = [];
  let head: Map<string, number> | null = null;
  let fence: string | null = null;
  const lines = text.split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    const mark = /^\s*(```+|~~~+)/.exec(line)?.[1];
    if (mark && (fence === null || (mark[0] === fence[0] && mark.length >= fence.length))) {
      fence = fence === null ? mark : null;
      head = null;
      continue;
    }
    if (fence !== null || !isTableLine(line)) {
      head = null;
      continue;
    }
    if (isRule(line)) continue;
    if (isRule(lines[i + 1] ?? '')) {
      const names = cells(line).map(cell => cell.toLowerCase());
      head = wanted(names) ? new Map(names.map((name, at) => [name, at])) : null;
      continue;
    }
    if (!head) continue;
    const [row, columns] = [cells(line), head];
    rows.push({ line: line.trim(), at: i, columns: [...columns.keys()], cell: name => row[columns.get(name) ?? -1] ?? '', tooLong: row.length > columns.size });
  }
  return rows;
}

/** Whether the head of a table is one of facts. */
export const isFactHead = (names: readonly string[]): boolean => FACT_COLUMNS.every(name => name === 'to' || name === 'subject' || names.includes(name));
/** A row's basis, and what one may be. */
export const isBasis = (basis: string): boolean => /^(?:said|seen|guess)(?![\p{L}\p{N}])/iu.test(basis);
export const TOO_LONG = 'it has more cells than its table has columns (a bar inside a cell is written \\|)';
export const NO_BASIS = 'its basis is not "said" with a name, "seen" or "guess"';

/** The cells of a row by name. In a table without the column the subject is the page's: its title. */
export const cellOf = ({ columns, cell }: Pick<TableRow, 'columns' | 'cell'>, title = ''): ((name: string) => string) =>
  columns.includes('subject') ? cell : name => name === 'subject' ? title : cell(name);

/**
 * The rows of the fact tables of a page: tables whose head names a property, a value, a `from` and a basis. Any other
 * table, and every other line, is text. `title`: the page's.
 */
export function factRows(page: string, text: string, zone: string, title?: string): { rows: FactRow[]; faults: FactFault[] } {
  const rows: FactRow[] = [];
  const faults: FactFault[] = [];
  for (const row of tableRows(text, isFactHead)) {
    const read = factRow(cellOf(row, title), row.tooLong, page, zone);
    if (typeof read === 'string') faults.push({ page, line: row.line, fault: read });
    else rows.push(read);
  }
  return { rows, faults };
}

/** One row, or the clause that says why it is none. */
export function factRow(cell: (name: string) => string, tooLong: boolean, page: string, zone: string): FactRow | string {
  if (tooLong) return TOO_LONG;
  const [subject, property, value, from, to, basis] = FACT_COLUMNS.map(cell) as [string, string, string, string, string, string];
  for (const [name, text] of [['subject', subject], ['property', property], ['value', value], ['from', from]] as const) {
    if (text === '') return `it has no ${name}`;
  }
  if (value.length > MAX_FACT_VALUE_CHARS) return `its value is longer than ${MAX_FACT_VALUE_CHARS} characters: put the explanation on a topic page`;
  if (!isBasis(basis)) return NO_BASIS;
  const noLaterThan = /^(?:≤|<=)/.test(from);
  const at = factDate(from.replace(/^(?:≤|<=)\s*/, ''), zone);
  if (typeof at === 'string') return `its from ${at}`;
  const until = to === '' ? undefined : factDate(to, zone);
  if (typeof until === 'string') return `its to ${until}`;
  if (until && until.end < at.start) return 'its to is before its from';
  return { subject, property, value, from, to, basis, page, at, ...(until ? { until } : {}), noLaterThan, guess: /^guess/i.test(basis) };
}

// ---------------------------------------------------------------- names
/** What two spellings of one name have in common. */
export const nameKey = (name: string): string =>
  name.normalize('NFC').toLowerCase().replace(/['’‘ʼʻ`´]/g, 'ʼ').replace(/\s+/g, ' ').trim();

/** A name as the names page is read: without the quotes or marks around it. */
export const bareName = (word: string): string => word.trim().replace(/^["'«“„`*]+|["'»”“`*]+$/g, '').trim();

export interface NameEntry { name: string; also: string[] }
/** The lines of the names page: `- status: state, статус` says that the last two mean the first. */
export const nameEntries = (text: string): NameEntry[] => text.split(/\r?\n/).flatMap(line => {
  const m = /^\s*[-*]\s+(.+?)\s*:\s+(.+)$/.exec(line);
  return m ? [{ name: bareName(m[1]!), also: m[2]!.split(/[,;]/).map(bareName) }] : [];
});

/** Which words mean the same. */
export class FactNames {
  private readonly canonical = new Map<string, string>();
  private readonly others = new Map<string, string[]>();
  private readonly spelling = new Map<string, string>();

  constructor(entries: readonly NameEntry[] | string = []) {
    for (const { name, also } of typeof entries === 'string' ? nameEntries(entries) : entries) this.add(name, also);
  }

  add(name: string, also: readonly string[]): void {
    if (!name) return;
    if (!this.spelling.has(nameKey(name))) this.spelling.set(nameKey(name), name);
    for (const other of also) {
      // The first that names a word keeps it, and no name may lead round to itself.
      if (!other || this.canonical.has(nameKey(other)) || this.key(name) === nameKey(other)) continue;
      this.canonical.set(nameKey(other), nameKey(name));
      this.others.set(nameKey(name), [...(this.others.get(nameKey(name)) ?? []), other]);
    }
  }

  /** How a key is spelt as a main name, where it is one. */
  spelt(key: string): string | undefined { return this.spelling.get(key); }

  /** The one key of a name and of every word that means it. */
  key(name: string): string {
    let key = nameKey(name);
    for (let next = this.canonical.get(key); next !== undefined; next = this.canonical.get(key)) key = next;
    return key;
  }

  /** The other words for a key, those of its other words included. */
  also(key: string): string[] {
    return (this.others.get(key) ?? []).flatMap(other => [other, ...this.also(nameKey(other))]);
  }
}

// ---------------------------------------------------------------- what holds
export interface Held {
  /**
   * `value`: `values` holds one value. `set`: the elements (none when all were removed). `conflict`: different values of the same time,
   * or a set beside a single value. `ended`: it ended and nothing took its place. `changed`: it changed, and to what is not known.
   * `lapsed`: only an exception was known, and it has passed. `unknown`: no row covers the moment.
   */
  kind: 'value' | 'set' | 'conflict' | 'ended' | 'changed' | 'lapsed' | 'unknown';
  values: string[];
  /** The rows the answer rests on. */
  rows: FactRow[];
  /** It rests on guesses alone. */
  guess: boolean;
  /** A guess of a later date than what was said or seen. */
  laterGuess?: FactRow;
  /** The value changes after the moment, by a row that only says "no later than": it may have changed already. */
  changedBy?: string;
}

export const element = (row: FactRow): string | null => /^[+-]\s+\S/.test(row.value) ? row.value.slice(1).trim() : null;

/** The rows of the latest date. A day and an instant on it are of the same time, as far as is known. */
function latest(rows: readonly FactRow[]): FactRow[] {
  const start = Math.max(...rows.map(({ at }) => at.start));
  const top = rows.filter(({ at }) => at.end > start || at.start === start);
  // `≤ D` held on that day already when what begins on D began: the change comes after it.
  // One seen at a time of that day is not earlier than a day without a time: then nothing says which holds.
  const begun = top.filter(({ noLaterThan }) => !noLaterThan);
  return top.filter(row => !row.noLaterThan || !begun.some(({ at: other }) => other.start >= row.at.start));
}
/** The exceptions that cover the moment, where there are any, else the ordinary rows; of them the latest. */
const winners = (rows: readonly FactRow[]): FactRow[] => {
  const exceptions = rows.filter(({ until }) => until);
  return latest(exceptions.length ? exceptions : rows);
};

/** What holds at the instant `at`, of the rows of one property of one subject. */
export function holdsAt(rows: readonly FactRow[], at: number): Held {
  const begun = rows.filter(row => row.at.start <= at);
  const covering = begun.filter(({ until }) => !until || at <= until.end - (until.end > until.start ? 1 : 0));
  if (!covering.length) {
    if (!begun.length) return { kind: 'unknown', values: [], rows: [], guess: false };
    const end = Math.max(...begun.map(({ until }) => until!.end));
    const last = begun.filter(({ until }) => until!.end === end);
    return { kind: 'lapsed', values: distinct(last.map(({ value }) => value)), rows: last, guess: last.every(({ guess }) => guess) };
  }
  const solid = covering.filter(({ guess }) => !guess);
  const known = solid.length ? solid : covering;
  // An exception that is a whole value stands over a set as it stands over a value.
  const over = known.filter(row => row.until);
  const used = over.length && over.every(row => element(row) === null && !ENDED.has(row.value)) ? over : known;
  const later = solid.length ? latest(covering).find(({ guess, at: { start } }) => guess && start > Math.max(...solid.map(row => row.at.start))) : undefined;
  const next = rows.filter(row => row.noLaterThan && !row.guess && !row.until && row.at.start > at).sort((a, b) => a.at.start - b.at.start)[0];
  const about = (held: Pick<Held, 'kind' | 'values' | 'rows'>): Held => ({
    ...held, guess: !solid.length, ...(later ? { laterGuess: later } : {}),
    ...(next && !held.rows.some(({ until }) => until) ? { changedBy: next.from.replace(/^(?:≤|<=)\s*/, '') } : {}),
  });
  const parts = used.filter(row => element(row) !== null);
  // `—` ends a set as it ends a value: what was added before it is gone.
  if (parts.length && used.every(row => element(row) !== null || ENDED.has(row.value))) {
    const ends = used.filter(row => element(row) === null);
    const kept: string[] = [];
    const from: FactRow[] = [];
    const unsettled: FactRow[] = [];
    for (const [, one] of groups(parts, row => nameKey(element(row)!))) {
      const top = winners([...one, ...ends]);
      if (distinct(top.map(row => ENDED.has(row.value) ? '-' : row.value[0]!)).length > 1) unsettled.push(...top);
      else if (top[0]!.value.startsWith('+')) {
        kept.push(element(top[0]!)!);
        from.push(...top);
      }
    }
    if (unsettled.length) return about({ kind: 'conflict', values: distinct(unsettled.map(({ value }) => value)), rows: unsettled });
    return about({ kind: 'set', values: kept, rows: from.length ? from : winners(used) });
  }
  if (parts.length) return about({ kind: 'conflict', values: distinct(used.map(({ value }) => value)), rows: used });
  const top = winners(used);
  const values = distinct(top.map(({ value }) => ENDED.has(value) ? '—' : value));
  if (values.length > 1) return about({ kind: 'conflict', values, rows: top });
  const kind = values[0] === '—' ? 'ended' : values[0] === CHANGED_UNKNOWN ? 'changed' : 'value';
  return about({ kind, values: kind === 'value' ? values : [], rows: top });
}

function groups<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const [at, group] = [key(item), out.get(key(item))];
    if (group) group.push(item);
    else out.set(at, [item]);
  }
  return out;
}

/** The values, one of each: of two that differ in case or spaces alone the first. */
function distinct(values: readonly string[]): string[] {
  return [...groups(values, nameKey).values()].map(([first]) => first!);
}

// ---------------------------------------------------------------- pages
/** A page of facts as it is read. */
export interface FactsPage {
  id: string;
  text: string;
  /** Its title: the subject of a page of the Host's. */
  title?: string;
  /** Its `aliases`. */
  also: string[];
  rows: FactRow[];
  faults: FactFault[];
  /** Why OKFy would take no change of the page, as after a slip in its frontmatter: its rows count, and the Host writes nothing on it. */
  closed?: string;
}

/** What OKFy asks of every page it writes, or null. */
export function closedFor(text: string): string | null {
  if (text.includes('\r')) return 'its lines end in CR';
  if (!text.startsWith('---\n')) return 'it does not start with ---';
  const front = frontmatterOf(text);
  if (!front || text.split('\n', front.length + 2).at(-1) !== '---') return 'its frontmatter does not end with ---';
  const keys = front.flatMap(line => /^([^\s#'"-][^:]*):(?:\s|$)/.exec(line)?.[1] ?? []);
  if (new Set(keys).size < keys.length) return 'a field stands twice in its frontmatter';
  try {
    const head = Bun.YAML.parse(asYaml(front)) as Record<string, unknown> | null;
    const missing = ['title', 'description'].find(name => typeof head?.[name] !== 'string' || !(head[name] as string).trim());
    return missing ? `it has no ${missing} in words` : null;
  } catch {
    return 'its frontmatter is not YAML';
  }
}

/** The lines of a page's frontmatter with the number of the first, or null where it has none. */
export function frontmatterOf(text: string): string[] | null {
  const lines = text.split('\n', 200);
  if (!/^\uFEFF?---[ \t]*\r?$/.test(lines[0]!)) return null;
  const close = lines.findIndex((line, i) => i > 0 && /^---[ \t]*\r?$/.test(line));
  return close < 0 ? null : lines.slice(1, close);
}

/**
 * The block for the YAML reader. A name such as 7e3 or 0o17 is a word for the YAML of OKFy, which writes it without quotes, and a
 * number for the one here: such a title or alias is quoted first. What is a number for both stays one.
 */
const NUMERAL = /^[-+.]?\d[\w.+-]*$/;
/** The integers, floats and dates of YAML 1.1, as PyYAML reads them. */
const NUMBER = /^(?:[-+]?(?:0b[01_]+|0[0-7_]*|[1-9][\d_]*|0x[\da-fA-F_]+)|[-+]?\d[\d_]*\.[\d_]*(?:[eE][-+]\d+)?|[-+]?\.\d[\d_]*(?:[eE][-+]\d+)?|\d{4}-\d\d?-\d\d?)$/;
const isWord = (text: string): boolean => NUMERAL.test(text) && !NUMBER.test(text);
export const asYaml = (front: readonly string[]): string => front.map(line => line
  .replace(/^(title:\s+|\s*-\s+)(\S+)(\s*)$/, (all, lead: string, word: string, end: string) => isWord(word) ? `${lead}"${word}"${end}` : all)
  .replace(/^(aliases:\s+\[)(.*)(\]\s*)$/, (_, lead: string, list: string, end: string) => lead +
    list.replace(/(^|,)(\s*)([^\s,"']+)(\s*)(?=,|$)/g, (all, comma: string, gap: string, word: string, rest: string) => isWord(word) ? `${comma}${gap}"${word}"${rest}` : all) + end)).join('\n');

/** The title and the `aliases` of a page. Where the block is no YAML, as after a slip of a person, the title as its line has it. */
function headOf(text: string): Pick<FactsPage, 'title' | 'also'> {
  const front = frontmatterOf(text)?.map(line => line.replace(/\r$/, ''));
  if (!front) return { also: [] };
  const words = (raw: unknown): string[] => (Array.isArray(raw) ? raw : [raw]).filter(one => typeof one === 'string' || typeof one === 'number')
    .map(one => String(one).replace(/\s+/g, ' ').trim()).filter(Boolean);
  try {
    const head = Bun.YAML.parse(asYaml(front)) as { title?: unknown; aliases?: unknown } | null;
    const [title] = words(head?.title);
    return { ...(title ? { title } : {}), also: words(head?.aliases) };
  } catch {
    const title = bareName((front.map(line => /^title:\s*(.*)$/.exec(line)?.[1]).find(Boolean) ?? '').replace(/\s+#.*$/, ''));
    return { ...(title ? { title } : {}), also: [] };
  }
}

/** The title of a page, or undefined. */
export const titleOf = (text: string): string | undefined => headOf(text).title;

export function factsPage({ id, text }: { id: string; text: string }, zone: string): FactsPage {
  const why = closedFor(text);
  const closed = why === null ? {} : { closed: why };
  if (id === FACTS_NAMES_PAGE) return { id, text, also: [], rows: [], faults: [], ...closed };
  const head = headOf(text);
  return { id, text, ...head, ...factRows(id, text, zone, head.title), ...closed };
}

// ---------------------------------------------------------------- all facts of a memory
/** The rows of one property of one subject, by the names of the memory, oldest `from` first. */
export interface FactLine {
  subject: string;
  property: string;
  rows: FactRow[];
  /** Every word that names the subject or the property, the main name first. */
  subjectNames: string[];
  propertyNames: string[];
}

/** The words for the subjects and those for the properties: "accountant" may be another word for Olena and what is asked of Harbor. */
export class MemoryNames {
  readonly subjects: FactNames;
  readonly properties: FactNames;
  private readonly known: { subjects: Set<string>; properties: Set<string> };

  /** `given`: rows that are not on the pages yet. */
  constructor(pages: readonly FactsPage[], given: ReadonlyArray<Pick<FactRow, 'subject' | 'property'>> = []) {
    const rows = [...pages.flatMap(page => page.rows), ...given];
    this.known = {
      subjects: new Set([...pages.flatMap(({ title, also }) => title ? [title, ...also] : []), ...rows.map(({ subject }) => subject)].map(nameKey)),
      properties: new Set(rows.map(({ property }) => nameKey(property))),
    };
    const entries = nameEntries(pages.find(({ id }) => id === FACTS_NAMES_PAGE)?.text ?? '');
    this.subjects = new FactNames([...pages.flatMap(({ title, also }) => title ? [{ name: title, also }] : []), ...entries.filter(entry => this.kind(entry) !== 'property')]);
    this.properties = new FactNames(entries.filter(entry => this.kind(entry) !== 'subject'));
  }

  /** What an entry names, by the rows and pages; undefined where none has a word of it. Where its words name one of each, its main name says which. */
  kind({ name, also }: NameEntry): 'subject' | 'property' | undefined {
    const among = (known: Set<string>, words: readonly string[]): boolean => words.some(word => known.has(nameKey(word)));
    const [subject, property] = [among(this.known.subjects, [name, ...also]), among(this.known.properties, [name, ...also])];
    if (subject && property) return among(this.known.subjects, [name]) && !among(this.known.properties, [name]) ? 'subject' : 'property';
    return subject ? 'subject' : property ? 'property' : undefined;
  }
}

/** `rules`: the pages of rules over them (the `rules` option, rules.ts); none with it off. */
export interface Facts { lines: FactLine[]; faults: FactFault[]; zone: string; names: MemoryNames; pages: readonly FactsPage[]; rules: ReadonlyArray<{ id: string; text: string }> }

/** The facts of a memory's pages of facts, the names page among them. */
export const readFacts = (pages: ReadonlyArray<{ id: string; text: string }>, zone: string): Facts => allFacts(pages.map(page => factsPage(page, zone)), zone);

/** The same of pages that are read already. The order of the pages says nothing. */
export function allFacts(read: readonly FactsPage[], zone: string, rules: Facts['rules'] = []): Facts {
  const pages = [...read].sort((a, b) => (a.id < b.id ? -1 : 1));
  const names = new MemoryNames(pages);
  const rows = pages.flatMap(page => page.rows).sort((a, b) => a.at.start - b.at.start);
  const lines = [...groups(rows, row => JSON.stringify([names.subjects.key(row.subject), names.properties.key(row.property)]))].map(([key, own]): FactLine => {
    const [subject, property] = JSON.parse(key) as [string, string];
    const spelled = (key: string, used: string[], names: FactNames): string[] => {
      const main = names.spelt(key) ?? used.find(name => nameKey(name) === key);
      return distinct([...(main !== undefined ? [main] : []), ...used, ...names.also(key), key]);
    };
    const subjectNames = spelled(subject, own.map(row => row.subject), names.subjects);
    const propertyNames = spelled(property, own.map(row => row.property), names.properties);
    return { subject: subjectNames[0]!, property: propertyNames[0]!, rows: own, subjectNames, propertyNames };
  });
  return { lines, faults: pages.flatMap(page => page.faults), zone, names, pages, rules: [...rules].sort((a, b) => (a.id < b.id ? -1 : 1)) };
}
