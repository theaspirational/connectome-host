/**
 * What the Host says of the facts (facts.ts) of one version of the notes: beside the hits of the agent's search, and in the
 * opening of an Idle Review. The facts come from the caller, so that rows and hits are of one commit.
 */
import { askedForms, sameWord, wordForms } from './fact-words.js';
import {
  dayOf, holdsAt, nameKey, readFacts, type FactLine, type FactRow, type Facts, type Held,
} from './facts.js';

/** The `facts` option as the Host runs it. */
export interface FactsOption {
  /** The time zone in which a plain date is a day. */
  timeZone: string;
  /** The `rules` option (rules.ts). */
  rules?: true;
}

/** Pages of facts, or facts that are read already. */
export type FactsSource = Facts | ReadonlyArray<{ id: string; text: string }>;
const read = (from: FactsSource, zone: string): Facts => 'lines' in from ? from : readFacts(from, zone);

/** The most facts one search answers with. */
export const MAX_FOUND_FACTS = 15;
/** The most values from before the present one that a search tells of each. */
const MAX_EARLIER = 3;
const MAX_SET_CHANGES = 6;

/** The words of a line's names and values, kept with the line: the same facts are searched again and again. */
const formsOf = new WeakMap<FactLine, { subject: string[][][]; property: string[][][]; words: string[][] }>();

/** The facts a search asks for, the likeliest first, and how many more there are. */
export function findFacts(facts: Facts, text: string, limit = MAX_FOUND_FACTS): { found: FactLine[]; more: number } {
  const asked = askedForms(text);
  const named = (names: readonly string[]): string[][][] => names.map(name => wordForms(name)).filter(words => words.length > 0);
  // «Олена (бухгалтер)» is asked for as «Олена» too.
  const short = (name: string): string => name.replace(/\s*\([^)]*\)\s*$/, '');
  const all = wordForms(text);
  const whole = (names: readonly string[][][]): boolean =>
    names.some(words => words.every(word => all.some(said => sameWord(word, said))));
  const scored = facts.lines.map(line => {
    let forms = formsOf.get(line);
    if (!forms) {
      const subject = named([...line.subjectNames, ...line.subjectNames.map(short)]);
      const property = named(line.propertyNames);
      formsOf.set(line, forms = { subject, property, words: [...subject, ...property, ...named(line.rows.map(({ value }) => value))].flat() });
    }
    const { subject, property, words } = forms;
    const hit = asked.map(said => words.some(word => sameWord(word, said)));
    return { line, subject: whole(subject), property: whole(property), hit };
  });
  // A word that stands in few facts tells them from the others; one that stands in many does not.
  const rare = asked.map((_, i) => scored.filter(({ hit }) => hit[i]).length <= 3);
  const ranked = scored.map(({ line, subject, property, hit }) => {
    const words = hit.filter(Boolean).length;
    const near = words >= 2 || hit.some((yes, i) => yes && rare[i]) || (property && words > 0);
    return { line, rank: (subject ? 100 : 0) + (property ? 20 : 0) + words, near };
  // Where a subject is named, the facts of others are not what is asked for.
  }).filter(({ rank, near }, _, every) => rank >= 100 || (near && !every.some(other => other.rank >= 100)));
  ranked.sort((a, b) => b.rank - a.rank);
  return { found: ranked.slice(0, limit).map(({ line }) => line), more: Math.max(0, ranked.length - limit) };
}

const quoted = (row: FactRow): string => `${row.value} from ${row.from}${row.to ? ` to ${row.to}` : ''}`;

/** What a present state is in words: the value, or that there is none and why. */
export function heldText(held: Held): string {
  const { kind, values, rows } = held;
  const text = {
    value: () => values[0]!,
    set: () => values.length ? values.join(', ') : 'none (all were removed)',
    ended: () => 'none (it ended)',
    changed: () => 'changed, and to what is not known',
    unknown: () => 'not known for this time',
    lapsed: () => `${values.join(' / ')} until ${rows[0]!.to}, after that not known`,
    conflict: () => `not settled: ${rows.map(row => `${row.value} from ${row.from} (${row.basis})`).join(' or ')}`,
  }[kind]();
  return held.guess ? `a guess: ${text}` : text;
}

/** The rows up to `last` that give its value one after another, the oldest first: ordinary rows, and guesses only where it is one. */
function sameSince(rows: readonly FactRow[], last: FactRow): FactRow[] {
  let before = rows.filter(row => !row.until && row.guess === last.guess && row.at.start < last.at.start);
  const same = [last];
  while (before.length) {
    // The rows of one time together: where they do not all say it, that time was not settled.
    const start = Math.max(...before.map(({ at }) => at.start));
    const time = before.filter(({ at }) => at.end > start || at.start === start);
    if (!time.every(({ value }) => nameKey(value) === nameKey(last.value))) break;
    same.unshift(...time.sort((a, b) => a.at.start - b.at.start));
    before = before.filter(row => !time.includes(row));
  }
  return same;
}

/** One fact in one line: what holds at `at`, since when, who said so, what comes next and what was before. `mostEarlier`: how many values from before are told, the rest is counted. */
export function factLine(line: FactLine, at: number, mostEarlier = MAX_EARLIER): string {
  const held = holdsAt(line.rows, at);
  if (held.kind === 'set') {
    // Of a set the changes say more than one date does.
    const changes = line.rows.slice(-MAX_SET_CHANGES);
    return [`${line.subject} | ${line.property} | ${heldText(held)}`, held.rows.at(-1)!.basis,
      `changes: ${changes.map(quoted).join('; ')}${line.rows.length > changes.length ? `; ${line.rows.length - changes.length} older` : ''}`].join(' | ');
  }
  const said = held.kind === 'conflict' || held.kind === 'unknown' ? undefined : held.rows.at(-1)!;
  // A value that later rows only say again holds since the first of them.
  const again = said && held.kind === 'value' && !said.to ? sameSince(line.rows, said) : [];
  const since = said && held.kind !== 'lapsed' ? ` since ${(again[0] ?? said).from}${said.to ? `, until ${said.to}` : ''}` : '';
  const next = line.rows.filter(row => row.at.start > at);
  // Under an exception the ordinary value is what holds again after it.
  const beneath = said?.to ? holdsAt(line.rows, said.until!.end) : undefined;
  const back = beneath && ['value', 'set', 'ended'].includes(beneath.kind) && !beneath.rows.some(row => row.to) ? heldText(beneath) : undefined;
  const told = new Set([...held.rows, ...again, ...next, ...(held.laterGuess ? [held.laterGuess] : []), ...(beneath && back !== undefined ? beneath.rows : [])]);
  // A guess of what was said since is no value of its own.
  const earlier = line.rows.filter(row => !told.has(row) && !(row.guess && line.rows.some(other => !other.guess && nameKey(other.value) === nameKey(row.value) && other.at.start === row.at.start)));
  const laterGuess = held.laterGuess && !held.values.some(value => nameKey(value) === nameKey(held.laterGuess!.value)) ? held.laterGuess : undefined;
  const shown = mostEarlier ? earlier.slice(-mostEarlier).reverse() : [];
  return [
    `${line.subject} | ${line.property} | ${heldText(held)}${since}`,
    ...(said ? [said.basis] : []),
    ...(back !== undefined ? [`after that again: ${back}`] : []),
    ...(laterGuess ? [`a later guess: ${quoted(laterGuess)}`] : []),
    ...(next.length ? [`next: ${next.map(row => quoted(row)).join('; ')}`] : []),
    ...(shown.length ? [`before: ${shown.map(quoted).join('; ')}${earlier.length > shown.length ? `; ${earlier.length - shown.length} older` : ''}`] : []),
  ].join(' | ');
}

/** What a search says of the facts, or nothing where it finds none. `tool`: who searches has memory--facts (facts-tool.ts). */
export function factsAnswer(from: FactsSource, text: string, option: FactsOption, now: number, reviewedThrough?: string, tool = false): object {
  const facts = read(from, option.timeZone);
  const { found, more } = findFacts(facts, text);
  if (!found.length) return {};
  const pagesOf = [...new Set(found.flatMap(line => line.rows.map(({ page }) => page)))];
  return {
    facts: found.map(line => factLine(line, now)),
    ...(more ? { more_facts: more } : {}),
    facts_notice: `What holds now (${dayOf(now, option.timeZone)}, ${option.timeZone}), worked out from dated rows: where a note says otherwise, compare the dates. ` +
      (tool ? 'memory--facts gives every value of a fact with its dates, and what held on a day. '
        : `Every row with its date is on ${pagesOf.slice(0, 3).join(', ')}${pagesOf.length > 3 ? ' and others' : ''}. `) +
      `A fact that is not here is not known to memory, which does not mean no.${reviewedThrough
        ? ` Memory was last reviewed through ${reviewedThrough}; what was said after that is not in it.` : ''}`,
  };
}

/** The end of the newest timeline page, by its name (timeline-file.ts), as 2026-12-28 14:15 UTC. */
export function reviewedThrough(timelineIds: Iterable<string>): string | undefined {
  let last = '';
  for (const id of timelineIds) {
    const end = /-to-(\d{8}t\d{6}z)-/.exec(id)?.[1];
    if (end && end > last) last = end;
  }
  return last ? `${last.slice(0, 4)}-${last.slice(4, 6)}-${last.slice(6, 8)} ${last.slice(9, 11)}:${last.slice(11, 13)} UTC` : undefined;
}

/** The names a memory's facts use already, for the Review that writes rows: a new row takes one of them where one fits. */
/** `open`: facts with two values of one time, where nothing says which holds. */
export interface FactsCatalog { subjects: string[]; properties: string[]; faults: string[]; open: string[] }

/** The most characters of names, and the most faulty rows and open questions, told to a Review. */
const MAX_CATALOG_CHARS = 3000;
const MAX_CATALOG_FAULTS = 5;

export function factsCatalog(from: FactsSource, option: FactsOption, now: number): FactsCatalog {
  const facts = read(from, option.timeZone);
  const count = (name: (line: FactLine) => string): string[] => {
    const uses = new Map<string, number>();
    for (const line of facts.lines) uses.set(name(line), (uses.get(name(line)) ?? 0) + line.rows.length);
    const listed: string[] = [];
    let chars = 0;
    const sorted = [...uses].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    for (const [text] of sorted) {
      if ((chars += text.length + 2) > MAX_CATALOG_CHARS) return [...listed, `and ${sorted.length - listed.length} more`];
      listed.push(text);
    }
    return listed;
  };
  return {
    subjects: count(line => line.subject),
    properties: count(line => line.property),
    faults: facts.faults.slice(0, MAX_CATALOG_FAULTS).map(({ page, line, fault }) => `${page}: ${line} (${fault})`),
    open: facts.lines.flatMap(line => {
      const held = holdsAt(line.rows, now);
      return held.kind === 'conflict' ? [`${line.subject} | ${line.property}: ${held.rows.map(row => `${quoted(row)} (${row.basis})`).join(' or ')}`] : [];
    }).slice(0, MAX_CATALOG_FAULTS),
  };
}
