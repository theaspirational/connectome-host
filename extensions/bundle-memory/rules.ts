/**
 * Rules (the extension's `rules` option, over `facts`): what follows from the facts and events of a memory. The agent writes both in its
 * Reviews, in words of its own, and a person may write them too; the Host reads them and works the conclusions out. Pure functions over
 * what the pages hold.
 *
 * Events are rows of a second kind of table on the pages of the type `facts`, one row for each thing that happened. On the page of its
 * subject it needs no column for it:
 *
 *   | event | object | amount | on | until | basis |
 *   | --- | --- | --- | --- | --- | --- |
 *   | promised | the invoice copy | | 2026-12-10 | 2026-12-14 | said Marta |
 *   | answered | the invoice copy | | 2026-12-12 | | seen |
 *
 * Rules stand on pages of the type `rules`, in code blocks marked `prolog`, with any text between them; a rule may use what rules on other
 * pages conclude. They are Datalog with negation, sums, dates and times, and the two words of the Event Calculus: what an event `starts`
 * and what it `ends`.
 *
 *   about overdue(who, what, due): "an answer that was promised and is late".
 *   starts waiting(W, X) on D :- promised(W, X) on D.
 *   ends waiting(W, X) on D :- answered(W, X) on D.
 *   overdue(W, X, U) :- promised(W, X, _, U), waiting(W, X), U < today.
 *   never promised(W, X) on D, answered(W, X) on E, E < D.
 *   remind("take", T) on time(today, 08:00) :- active(T).
 *
 * A name in a rule is, in this order: `value(subject, property, V)`, the value that facts.ts works out; a state, which some rule starts; a
 * conclusion of other rules; else an event, with its subject, object, amount and until (missing ones may stand for anything).
 * `on D` is the day of an event, and the day asked about of a state or value (today where it is left out). A state holds from the day it
 * starts until the day it ends, that day no longer. What no row says is not known, and `not` says no more than that.
 *
 * `now` is the minute it is, `today` its day in the memory's time zone. Instants and lengths of time (8h, 30min) go together; a row with a
 * day alone has no hours, so nothing that counts hours follows from it. `remind` and `alarm` are told by the Host at their time (reminders.ts).
 *
 * A name that nothing gives is a fault and not an empty answer: an event, a property or a subject in quotes that no row has, until a
 * statement `expects` it. The answer is the same whatever the order of the rows, the rules and the conditions in a rule. A rule that cannot
 * be read or worked out is left out together with everything that rests on it, and that is said: nothing is concluded from half of the rules.
 */
import { cellOf, holdsAt, isBasis, nameKey, tableRows, factDate, FACTS_NAMES_PAGE, NO_BASIS, TOO_LONG, type FactFault, type Facts } from './facts.js';
import {
  atomsIn, fail, headsOf, isWild, knownName, noNames, ofAtom, ofLiteral, readQuery, readRules, REMINDERS, RuleFault, variables, NOW, TODAY,
  type About, type Atom, type Literal, type Rule, type RuleNames, type Term,
} from './rules-language.js';
import {
  atClock, clockAt, clockValue, DAY, dayNumber, dayValue, instantValue, isDay, MINUTE, MINUTES, NONE, numberValue, order, plainKey, readDay, readValue, same, textValue, unitOf, weekdayValue,
  type NumberValue, type Value,
} from './rules-values.js';

export { RuleFault };

// ---------------------------------------------------------------- events
export interface EventRow { event: string; subject: Value; object?: Value; amount?: Value; on: Value; until?: Value; basis: string; guess: boolean; page: string }
const EVENT_HEAD = ['event', 'on', 'basis'];
export const isEventHead = (names: readonly string[]): boolean => EVENT_HEAD.every(name => names.includes(name));

/** The events of a page. `title`: the page's, the subject of a table without a column for it. */
export function eventRows(page: string, text: string, zone: string, names: RuleNames = noNames(), title?: string): { rows: EventRow[]; faults: FactFault[] } {
  const rows: EventRow[] = [];
  const faults: FactFault[] = [];
  for (const row of tableRows(text, isEventHead)) {
    const cell = cellOf(row, title);
    const read = ((): EventRow | string => {
      if (row.tooLong) return TOO_LONG;
      for (const name of ['event', 'subject', 'on']) if (cell(name) === '') return `it has no ${name}`;
      if (!isBasis(cell('basis'))) return NO_BASIS;
      const days: Partial<Record<'on' | 'until', Value>> = {};
      for (const name of ['on', 'until'] as const) {
        if (cell(name) === '') continue;
        const span = factDate(cell(name), zone);
        if (typeof span === 'string') return `its ${name} ${span}`;
        days[name] = readDay(cell(name), zone)!;
      }
      const amount = cell('amount') === '' ? undefined : readValue(cell('amount'), zone);
      if (amount && amount.kind !== 'number') return `its amount ${JSON.stringify(cell('amount'))} is not a number`;
      return { event: cell('event'), subject: readValue(cell('subject'), zone, names.subjects), ...(cell('object') ? { object: readValue(cell('object'), zone, names.subjects) } : {}),
        ...(amount ? { amount } : {}), on: days.on!, ...(days.until ? { until: days.until } : {}), basis: cell('basis'), guess: /^guess/i.test(cell('basis')), page };
    })();
    if (typeof read === 'string') faults.push({ page, line: row.line, fault: read });
    else rows.push(read);
  }
  return { rows, faults };
}

// ---------------------------------------------------------------- near names
/** How many letters are wrong, left out, put in or changed about. */
function distance(a: string, b: string): number {
  let [two, one]: [number[], number[]] = [[], Array.from({ length: b.length + 1 }, (_, i) => i)];
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row.push(Math.min(one[j]! + 1, row[j - 1]! + 1, one[j - 1]! + Number(a[i - 1] !== b[j - 1])));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j]!, two[j - 2]! + 1);
    }
    [two, one] = [one, row];
  }
  return one[b.length]!;
}
/** The known names that `word` may be a slip for, the nearest first. */
export function nearest(word: string, known: Iterable<string>): string[] {
  const own = nameKey(word).replace(/[_\s]+/g, ' ');
  const most = own.length < 4 ? 1 : own.length < 8 ? 2 : 3;
  return [...new Set(known)].map(name => ({ name, d: Math.abs(name.length - word.length) > most ? 99 : distance(own, nameKey(name).replace(/[_\s]+/g, ' ')) }))
    .filter(({ d }) => d <= most).sort((a, b) => a.d - b.d || (a.name < b.name ? -1 : 1)).slice(0, 3).map(({ name }) => name);
}

// ---------------------------------------------------------------- the program: what each rule may be worked out from
const EVENT_ARGS = ['subject', 'object', 'amount', 'until'] as const;
const isReminder = (name: string): boolean => (REMINDERS as readonly string[]).includes(name);
/** A rule that no other rests on: what cannot be, and what is told at its time. Each is worked out by itself, so a bad one takes no other with it. */
const told = ({ head, atom }: Rule): boolean => head === 'never' || (head === 'rule' && isReminder(atom.name));
const atomsOf = (body: readonly Literal[], negative = false): Array<{ name: string; negative: boolean }> => body.flatMap(l =>
  l.l === 'atom' ? [{ name: l.atom.name, negative: negative || l.not }] : l.l === 'agg' ? atomsOf(l.body, true) : []);

/** A tuple with what it was worked out from. */
export interface Tuple { name: string; values: Value[]; uses: Tuple[]; row?: { on?: Value; basis: string; page: string }; rule?: Rule }
interface State { starts: Tuple[]; ends: Tuple[] }
type Env = Map<string, Value>;

/**
 * How much one conclusion, with those that rest on each other, may take: steps, rows it gives, and time; and the time of all of them. A rule
 * that joins everything with everything stops here, and says so; the others are worked out all the same.
 */
export const MAX_STEPS = 3_000_000;
const MAX_FOUND = 100_000;
const MAX_MS = 2000;
const MAX_MS_ALL = 5000;
/** The fault of a rule that was not reached because others took the time. */
export const NOT_REACHED = 'the rules together take too long, so this one was not reached';

export interface Conclusions {
  rules: Rule[];
  abouts: Map<string, About>;
  faults: FactFault[];
  /** Names that are not worked out, each with the reason. */
  withheld: Map<string, string>;
  /** What each conclusion rule gives, and each state that holds today, by name. */
  found: Map<string, Tuple[]>;
  /** What a `never` rule finds. */
  contradictions: Array<{ rule: Rule; values: string }>;
  events: Map<string, number>;
  /** Rows that no conclusion counts: events that are only a guess, those that cannot be read, and hours that were asked of a day without a time. */
  leftOut: { guesses: number; unreadable: number; untimed: number };
  /** Something stopped by the time it took, which may go through at a quieter moment. */
  hurried: boolean;
  /** When these conclusions were worked out, and the moment from which they may be others though no page changed. */
  at: number;
  until: number;
  /** The same for `reminders` and `silent` alone, which seldom ask for `now`. */
  remindersUntil: number;
  /** What `remind` and `alarm` say, each with its instant, the earliest first. */
  reminders: Array<{ tuple: Tuple; at: number; alarm: boolean }>;
  /** Reminders that cannot be worked out, so that none of them is ever told. */
  silent: Array<{ rule: Pick<Rule, 'page' | 'text'>; why: string }>;
  names: RuleNames;
  /** Answers conditions written as in a rule, with the variables that have a name. */
  ask(text: string): { names: string[]; found: Tuple[] };
}

/** At what time a reminder on a plain day is told. */
const REMIND_AT = 9 * 60;

/** All conclusions of a memory at `now`, from its facts and events and the pages of its rules. */
export function concludes(facts: Facts, pages: ReadonlyArray<{ id: string; text: string }>, now: number, maxSteps = MAX_STEPS): Conclusions {
  const { zone, names } = facts;
  const read = pages.map(({ id, text }) => readRules(id, text, zone, names));
  const rows = facts.pages.filter(({ id }) => id !== FACTS_NAMES_PAGE).map(({ id, text, title }) => eventRows(id, text, zone, names, title));
  const faults = [...read.flatMap(page => page.faults), ...rows.flatMap(page => page.faults)];
  const minute = Math.floor(now / MINUTE) * MINUTE;
  const moment = instantValue(minute, zone);
  const today = dayValue(moment.day);

  // One event written down twice, as after a retried Review, is one event.
  const events = new Map<string, Tuple[]>();
  const known = new Map<string, Set<string>>();
  // A name that only guesses have is a name all the same.
  const named = new Set(rows.flatMap(page => page.rows).map(row => knownName(row.event, names)));
  const guesses = rows.flatMap(page => page.rows).filter(row => row.guess).length;
  for (const row of rows.flatMap(page => page.rows)) {
    if (row.guess) continue;
    const name = knownName(row.event, names);
    const values = [...EVENT_ARGS.map(arg => row[arg] ?? NONE), row.on];
    // $100 and €100 are two payments; 100 is either, written without its sign.
    const unit = row.amount?.kind === 'number' ? row.amount.unit ?? '' : '';
    const key = `${name}|${values.map(plainKey).join('|')}`;
    const units = known.get(key);
    if (units && (unit === '' || units.has('') || units.has(unit))) continue;
    known.set(key, (units ?? new Set<string>()).add(unit));
    const all = events.get(name) ?? [];
    events.set(name, all);
    all.push({ name, values, uses: [], row: { on: row.on, basis: row.basis, page: row.page } });
  }
  const daysOff = new Set((events.get('day_off') ?? []).map(({ values }) => values.at(-1)!).flatMap(value => value.kind === 'day' ? [value.day] : []));

  const rules = read.flatMap(page => page.rules);
  const states = new Set(rules.filter(({ head }) => head === 'starts').map(({ atom }) => atom.name));
  const derived = new Set(rules.filter(rule => rule.head === 'rule' && !told(rule)).map(({ atom }) => atom.name));
  const expected = read.flatMap(page => page.expected);
  const awaited = new Set(expected.map(({ expects }) => expects));
  const withheld = new Map<string, string>();
  const bad = (rule: Rule, fault: string): void => { faults.push({ page: rule.page, line: rule.text, fault }); withhold(rule.atom.name, rule.text); };
  const withhold = (name: string, why: string): void => { if (name !== 'never' && !isReminder(name) && !withheld.has(name)) withheld.set(name, why); };
  // A rule that could not even be read says by its head what it was about.
  for (const { line } of read.flatMap(page => page.faults)) for (const name of headsOf(line, names)) withhold(name, line);

  const kindOf = (name: string): 'value' | 'state' | 'derived' | 'event' => name === 'value' ? 'value' : states.has(name) ? 'state' : derived.has(name) ? 'derived' : 'event';
  const width = new Map<string, number>();
  const wide = (rule: { head: string; atom: Atom }): number => rule.atom.args.length + (rule.head === 'rule' && rule.atom.on ? 1 : 0);
  /** The words that a name in quotes may be a slip for: every subject and object of a row, and what a statement expects. */
  const words = ((): (() => { keys: Set<string>; texts: string[] }) => {
    let made: { keys: Set<string>; texts: string[] } | undefined;
    return () => made ??= ((texts: string[]) => ({ keys: new Set(texts.map(text => readValue(text, zone, names.subjects).key)), texts }))([
      ...facts.lines.flatMap(line => line.subjectNames), ...facts.pages.flatMap(({ title, also }) => title ? [title, ...also] : []),
      ...rows.flatMap(page => page.rows).flatMap(row => [row.subject, ...(row.object ? [row.object] : [])]).filter(({ kind }) => kind === 'text').map(({ text }) => text),
      ...expected.flatMap(one => one.words)]);
  })();
  const like = (word: string, among: Iterable<string>): string => { const near = nearest(word, among); return near.length ? `: did you mean ${near.map(one => JSON.stringify(one)).join(' or ')}?` : ''; };
  const right = (near: string, otherwise: string, statement: string): string => `${near || `.${otherwise}`} If it is right and only has not come up yet, add: expects ${statement}.`;
  const properties = new Set([...facts.lines.map(line => names.properties.key(line.property)), ...expected.filter(({ expects }) => expects === 'value').flatMap(one => one.words).map(word => names.properties.key(word))]);
  const checkNames = ({ name, args }: Atom): void => {
    if (isReminder(name)) fail(`${name} is told by the host at its time, and no condition asks for it`);
    const kind = kindOf(name);
    if (kind === 'event' && !named.has(name) && !awaited.has(name) && name !== 'day_off') {
      const all = [...new Set([...named, ...derived, ...states, ...awaited])];
      fail(`no row and no rule is named ${name}${right(like(name, all), all.length ? ` There are: ${all.slice(0, 30).join(', ')}.` : '', `${name}(...)`)}`);
    }
    const [subject, property] = args;
    if (kind === 'value' && property?.t === 'const' && property.value.kind === 'text' && !properties.has(names.properties.key(property.value.text))) {
      fail(`no fact has the property ${JSON.stringify(property.value.text)}${right(like(property.value.text, facts.lines.flatMap(line => line.propertyNames)), '', `value("subject", ${JSON.stringify(property.value.text)})`)}`);
    }
    if (kind === 'value' && subject?.t === 'const' && subject.value.kind === 'text' && !words().keys.has(subject.value.key)) {
      fail(`nothing is known of ${JSON.stringify(subject.value.text)}${right(like(subject.value.text, words().texts), '', `value(${JSON.stringify(subject.value.text)}, "property")`)}`);
    }
    // Who is named in an event may not have come into one yet: only what looks like a slip is asked about.
    if (kind === 'event') for (const arg of args.slice(0, 2)) if (arg.t === 'const' && arg.value.kind === 'text' && !words().keys.has(arg.value.key)) {
      const near = like(arg.value.text, words().texts);
      if (near) fail(`no row has ${JSON.stringify(arg.value.text)}${right(near, '', `${name}(${JSON.stringify(arg.value.text)})`)}`);
    }
  };
  const checkAtom = (atom: Atom): void => {
    const { name, args, on } = atom;
    const kind = kindOf(name);
    if (kind === 'value' && args.length !== 3) fail('value has a subject, a property and a value: value("Harbor", "limit", V)');
    if (kind === 'event' && args.length > EVENT_ARGS.length) fail(`${name} is an event, which has a subject, an object, an amount and an until, in this order`);
    if ((kind === 'state' || kind === 'derived') && args.length + (kind === 'derived' && on ? 1 : 0) > (width.get(name) ?? 0)) fail(`${name} has only ${width.get(name)} arguments in the rule that gives it`);
    checkNames(atom);
  };

  // ---- the order in which the conditions of a rule can be worked out, whatever order they were written in
  const plan = (body: readonly Literal[], bound: ReadonlySet<string>, outer: ReadonlySet<string>): Literal[] => {
    const have = new Set([...bound, TODAY, NOW]);
    const left = [...body];
    const out: Literal[] = [];
    const free = (names: string[]): string[] => names.filter(name => !have.has(name));
    // What stands only inside another sum is that sum's own.
    const elsewhere = (l: Literal): Set<string> => new Set([...outer, ...body.filter(other => other !== l).flatMap(other => other.l === 'agg' ? variables(other.a) : ofLiteral(other))]);
    const ready = (l: Literal): number => {
      if (l.l === 'cmp') {
        const [a, b] = [free(variables(l.a)), free(variables(l.b))];
        if (!a.length && !b.length) return 1000;
        return l.op === '=' && ((l.a.t === 'var' && !b.length) || (l.b.t === 'var' && !a.length)) ? 900 : -1;
      }
      if (l.l === 'agg') {
        const shared = elsewhere(l);
        if (free([...variables(l.of), ...l.body.flatMap(ofLiteral)].filter(name => shared.has(name) && !(l.a.t === 'var' && l.a.name === name))).length) return -1;
        return !free(variables(l.a)).length || (l.op === '=' && l.a.t === 'var') ? 500 : -1;
      }
      const kind = kindOf(l.atom.name);
      if ((kind === 'state' || kind === 'value') && free(variables(l.atom.on)).length) return -1;
      if (l.not) { const shared = elsewhere(l); return free(ofAtom(l.atom).filter(name => !isWild(name) && shared.has(name))).length ? -1 : 800; }
      // Arithmetic inside an atom is worked out first.
      if ([...l.atom.args, l.atom.on].some(term => term && term.t !== 'var' && free(variables(term)).length)) return -1;
      return 100 + ofAtom(l.atom).filter(name => have.has(name)).length * 10 + l.atom.args.filter(({ t }) => t === 'const').length * 10 + (l.atom.on && !free(variables(l.atom.on)).length ? 5 : 0);
    };
    while (left.length) {
      const best = left.map((l, i) => ({ l, i, score: ready(l) })).sort((a, b) => b.score - a.score || a.i - b.i)[0]!;
      if (best.score < 0) {
        const missing = [...new Set(left.flatMap(ofLiteral))].filter(name => !have.has(name) && !isWild(name));
        return fail(`nothing says what ${missing.join(', ') || 'one of its values'} is: each variable has to stand in an event, a value or another conclusion that is not under "not"`);
      }
      left.splice(best.i, 1);
      let l = best.l;
      if (l.l === 'agg') {
        const inner = plan(l.body, have, new Set(variables(l.of)));
        const known = new Set([...have, ...inner.flatMap(one => one.l === 'atom' ? (one.not ? [] : ofAtom(one.atom)) : one.l === 'cmp' ? ofLiteral(one) : variables(one.a))]);
        const loose = variables(l.of).filter(name => !known.has(name));
        if (loose.length) fail(`${l.fn} is of ${loose.join(', ')}, which stands in none of its conditions`);
        l = { ...l, body: inner };
      }
      out.push(l);
      if (l.l === 'atom' && !l.not) for (const name of ofAtom(l.atom)) have.add(name);
      if (l.l === 'cmp' || l.l === 'agg') for (const name of l.l === 'cmp' ? ofLiteral(l) : variables(l.a)) have.add(name);
    }
    return out;
  };
  const planned = new Map<Rule, Literal[]>();
  for (const rule of rules) width.set(rule.atom.name, Math.max(width.get(rule.atom.name) ?? 0, wide(rule)));
  for (const rule of rules) {
    try {
      const { name } = rule.atom;
      if (isReminder(name) && rule.head !== 'rule') fail(`${name} is told at its time: write ${name}(...) on T :- ...`);
      if (name === 'value' || (rule.head !== 'never' && named.has(name))) fail(`${name} is what the tables say already: give the conclusion another name`);
      if (rule.head === 'rule' && states.has(name)) fail(`${name} is a state that "starts" and "ends" give, so no other rule may give it`);
      if (rule.head === 'ends' && !states.has(name)) fail(`nothing starts ${name}: write "starts ${name}(...) on D :- ..." as well`);
      if (!told(rule) && wide(rule) !== width.get(name)) fail(`${name} has ${wide(rule)} arguments here and ${width.get(name)} in another rule`);
      if (awaited.has(name) && name !== 'never') fail(`${name} is expected as an event, and a rule gives it: take the "expects" out or give the conclusion another name`);
      atomsIn(rule.body).forEach(checkAtom);
      const head = new Set(ofAtom(rule.atom));
      const order = plan(rule.body, new Set(), head);
      const bound = new Set([TODAY, NOW, ...order.flatMap(l => l.l === 'atom' ? (l.not ? [] : ofAtom(l.atom)) : l.l === 'cmp' ? ofLiteral(l) : variables(l.a))]);
      const loose = [...head].filter(v => !bound.has(v) || isWild(v));
      if (loose.length) fail(`${loose.map(v => isWild(v) ? '_' : v).join(', ')} stands in the conclusion and in no condition that gives it a value`);
      planned.set(rule, order);
    } catch (err) {
      if (!(err instanceof RuleFault)) throw err;
      bad(rule, err.message);
    }
  }

  // ---- which name rests on which; a name that rests on its own opposite has no answer
  const uses = new Map<string, Array<{ name: string; negative: boolean }>>();
  for (const rule of rules) {
    if (told(rule)) continue;
    const own = atomsOf(rule.body).filter(({ name }) => ['state', 'derived'].includes(kindOf(name)) || withheld.has(name)).map(use => ({ ...use, negative: use.negative || rule.head === 'ends' }));
    uses.set(rule.atom.name, [...(uses.get(rule.atom.name) ?? []), ...own]);
  }
  const groupsInOrder = connected([...uses.keys()], name => (uses.get(name) ?? []).map(use => use.name));
  for (const group of groupsInOrder) {
    const inside = new Set(group);
    if (!group.some(name => uses.get(name)!.some(use => use.negative && inside.has(use.name)))) continue;
    for (const rule of rules) {
      if (inside.has(rule.atom.name) && atomsOf(rule.body).some(({ name }) => inside.has(name))) {
        bad(rule, `${group.join(' and ')} would rest on its own opposite, through a "not", a sum or an "ends": use the event that starts or ends it instead`);
      }
    }
  }
  for (const group of groupsInOrder) {
    for (const name of group) {
      const lost = (uses.get(name) ?? []).find(use => withheld.has(use.name));
      if (lost) withhold(name, withheld.get(lost.name)!);
    }
  }

  // ---- working out
  const derivedTuples = new Map<string, Tuple[]>();
  const stateTuples = new Map<string, Map<string, State>>();
  /** The states of a name by their first value, as `narrowed` has it for tuples. */
  const stateByFirst = new Map<string, Map<string, State[]>>();
  let steps = 0;
  let began = performance.now();
  let spent = 0;
  let hurried = false;
  const slow = (): never => fail('working it out takes too long: it joins too much, so give its conditions a subject or a day in common');
  const step = (): void => { if (++steps > maxSteps || (steps % 1024 === 0 && performance.now() - began > MAX_MS && (hurried = true))) slow(); };
  // What a sum came to for the values it was asked with; nothing that it rests on changes while a rule is worked out.
  const sums = new Map<Literal, Map<string, { total: Value | undefined; rested: Tuple[] }>>();
  const start = (): void => { steps = 0; began = performance.now(); sums.clear(); };
  const sound = (n: number, unit?: string): Value | null => Number.isFinite(n) && Math.abs(n) < 1e15 ? numberValue(n, unit) : null;
  let untimed = 0;
  const call = (term: Extract<Term, { t: 'call' }>, env: Env): Value | null => {
    const [a, b] = term.args.map(arg => evaluate(arg, env));
    if (!a || a.kind !== 'day') return null;
    switch (term.fn) {
      case 'day': return dayValue(a.day);
      case 'weekday': return weekdayValue(a.day);
      case 'clock': if (a.at === undefined) { untimed++; return null; } return clockValue(clockAt(a.at, zone));
      case 'time': return b?.kind === 'clock' ? instantValue(atClock(a.day, b.minutes, zone), zone) : null;
      case 'workday': {
        if (b?.kind !== 'number' || b.number < 0 || b.number > 5000) return null;
        let { day } = a;
        for (let n = Math.floor(b.number); n > 0;) { day++; const week = (((day + 4) % 7) + 7) % 7; if (week !== 0 && week !== 6 && !daysOff.has(day)) n--; }
        return isDay(day) ? dayValue(day) : null;
      }
    }
  };
  const evaluate = (term: Term, env: Env): Value | null => {
    if (term.t === 'const') return term.value;
    if (term.t === 'var') return term.name === TODAY ? today : term.name === NOW ? moment : env.get(term.name) ?? null;
    if (term.t === 'call') return call(term, env);
    const [a, b] = [evaluate(term.a, env), evaluate(term.b, env)];
    if (!a || !b) return null;
    if (a.kind === 'day' && b.kind === 'number' && (term.op === '+' || term.op === '-')) {
      const sign = term.op === '+' ? 1 : -1;
      if (b.unit === MINUTES) {
        // A day alone says no hour to count from.
        if (a.at === undefined) { untimed++; return null; }
        const at = a.at + sign * b.number * MINUTE;
        return isDay(Math.floor(at / DAY)) ? instantValue(at, zone) : null;
      }
      const day = a.day + sign * b.number;
      return isDay(day) ? dayValue(day) : null;
    }
    // Between two instants a length of time, else whole days.
    if (a.kind === 'day' && b.kind === 'day' && term.op === '-') return a.at !== undefined && b.at !== undefined ? numberValue((a.at - b.at) / MINUTE, MINUTES) : numberValue(a.day - b.day);
    if (a.kind !== 'number' || b.kind !== 'number') return null;
    return calculated(term.op, a, b);
  };
  const calculated = (op: string, a: NumberValue, b: NumberValue): Value | null => {
    const n = op === '+' ? a.number + b.number : op === '-' ? a.number - b.number : op === '*' ? a.number * b.number : b.number === 0 ? NaN : a.number / b.number;
    // $5 and $3 make $8, $5 by 3 makes $15, and $6 to $3 is 2; what mixes two units is no number.
    const both = a.unit !== undefined && b.unit !== undefined;
    if (op === '*' || op === '/') {
      // 10% of $200 is $20, and $20 is 10% of $200.
      if (b.unit === '%' && a.unit !== '%') return sound(op === '*' ? n / 100 : n * 100, a.unit);
      if (a.unit === '%' && b.unit !== '%') return op === '*' ? sound(n / 100, b.unit) : b.unit === undefined ? sound(n, '%') : null;
      if (both) return op === '*' ? (a.unit === '%' ? sound(n / 100, '%') : null) : a.unit === b.unit ? sound(n) : null;
      return sound(n, a.unit ?? b.unit);
    }
    const unit = unitOf(a, b);
    return unit === null ? null : sound(n, unit);
  };
  const holds = (op: string, a: Value, b: Value): boolean => {
    if (a.kind === 'number' && b.kind === 'number' && a.unit !== b.unit && (a.unit === MINUTES && b.unit === undefined || b.unit === MINUTES && a.unit === undefined)) {
      const [time, bare] = a.unit === MINUTES ? [a, b] : [b, a];
      fail(`it compares a length of time (${time.text}) with the plain number ${bare.text}: write ${bare.text}h or ${bare.text}min, or day(...) on both sides for whole days`);
    }
    if (op === '=') return same(a, b);
    if (op === '!=') return !same(a, b);
    const o = order(a, b);
    return o !== null && (op === '<' ? o < 0 : op === '<=' ? o <= 0 : op === '>' ? o > 0 : o >= 0);
  };
  /** The values against the terms; the variables that this settles are added. */
  const match = (terms: ReadonlyArray<Term | undefined>, values: readonly Value[], env: Env): Env | null => {
    let out = env;
    for (const [i, term] of terms.entries()) {
      if (!term) continue;
      const value = values[i]!;
      if (term.t === 'var' && term.name !== TODAY && term.name !== NOW) {
        const had = out.get(term.name);
        // An empty cell is no value: only "_" may stand for it.
        if (value === NONE && !isWild(term.name)) return null;
        if (had) { if (!same(had, value)) return null; }
        else { if (out === env) out = new Map(env); out.set(term.name, value); }
      } else {
        const wanted = evaluate(term, out);
        if (!wanted || !same(wanted, value)) return null;
      }
    }
    return out;
  };
  // The tuples of a name by their first value, where a condition has it.
  const byFirst = new Map<Tuple[], Map<string, Tuple[]>>();
  const narrowed = (all: Tuple[], first: Term | undefined, env: Env): Tuple[] => {
    const value = first && evaluate(first, env);
    if (!value || value.kind === 'day' || all.length < 8) return all;
    let index = byFirst.get(all);
    if (!index) { index = new Map(); for (const tuple of all) { const k = plainKey(tuple.values[0]!); const at = index.get(k); if (at) at.push(tuple); else index.set(k, [tuple]); } byFirst.set(all, index); }
    return index.get(plainKey(value)) ?? [];
  };
  const linesRead = facts.lines.map(line => ({ line, front: [readValue(line.subject, zone, names.subjects), textValue(line.property, names.properties)] }));
  const linesOf = new Map<string, typeof linesRead>();
  for (const one of linesRead) { const key = plainKey(one.front[0]!); const at = linesOf.get(key); if (at) at.push(one); else linesOf.set(key, [one]); }
  function* atomTuples({ name, args, on }: Atom, env: Env): Generator<{ env: Env; tuple: Tuple }> {
    const kind = kindOf(name);
    if (kind === 'value') {
      const day = on ? evaluate(on, env) : moment;
      if (day?.kind !== 'day') return;
      // A day alone: as things stood when it was over.
      const at = day.at === undefined ? factEnd(day.day, zone) : on ? day.at : now;
      const first = args[0] && evaluate(args[0], env);
      for (const { line, front: own } of (first && first.kind !== 'day' ? linesOf.get(plainKey(first)) : linesRead) ?? []) {
        step();
        const front = match(args.slice(0, 2), own, env);
        if (!front) continue;
        const held = holdsAt(line.rows, at);
        if (held.guess || !['value', 'set'].includes(held.kind)) continue;
        for (const value of held.values) {
          const next = match([args[2]], [readValue(value, zone, names.subjects)], front);
          const last = held.rows.at(-1)!;
          if (next) yield { env: next, tuple: { name: `${line.subject} | ${line.property}`, values: [readValue(value, zone, names.subjects)], uses: [], row: { on: readDay(last.from.replace(/^(?:≤|<=)\s*/, ''), zone)!, basis: last.basis, page: last.page } } };
        }
      }
      return;
    }
    if (kind === 'state') {
      const day = on ? evaluate(on, env) : moment;
      if (day?.kind !== 'day') return;
      const first = args[0] && evaluate(args[0], env);
      const near = first && first.kind !== 'day' ? stateByFirst.get(name)?.get(plainKey(first)) : stateTuples.get(name)?.values();
      for (const state of near ?? []) {
        step();
        // An end that no start goes with ends nothing.
        if (!state.starts.length) continue;
        const next = match(args, state.starts[0]!.values, env);
        const start = next && startOf(state, day);
        if (start) yield { env: next, tuple: start };
      }
      return;
    }
    const all = (kind === 'derived' ? derivedTuples : events).get(name) ?? [];
    const terms: Array<Term | undefined> = kind === 'event' ? [...EVENT_ARGS.map((_, i) => args[i]), on]
      : on ? [...Array.from({ length: width.get(name)! - 1 }, (_, i) => args[i]), on] : args;
    for (const tuple of narrowed(all, args[0], env)) {
      step();
      const next = match(terms, tuple.values, env);
      if (next) yield { env: next, tuple };
    }
  }
  function* solve(body: readonly Literal[], env: Env, used: readonly Tuple[], at = 0): Generator<{ env: Env; used: readonly Tuple[] }> {
    const l = body[at];
    if (!l) { yield { env, used }; return; }
    if (l.l === 'cmp') {
      const [a, b] = [evaluate(l.a, env), evaluate(l.b, env)];
      if (a && b) { if (holds(l.op, a, b)) yield* solve(body, env, used, at + 1); return; }
      const [target, value] = a ? [l.b, a] : [l.a, b];
      if (l.op === '=' && value && target.t === 'var') yield* solve(body, new Map(env).set(target.name, value), used, at + 1);
      return;
    }
    if (l.l === 'agg') {
      const inside = [...new Set([...variables(l.of), ...l.body.flatMap(ofLiteral)])].filter(name => env.has(name)).sort();
      const key = inside.map(name => env.get(name)!.key).join('|');
      const made = sums.get(l) ?? new Map<string, { total: Value | undefined; rested: Tuple[] }>();
      sums.set(l, made);
      const was = made.get(key);
      const values: Value[] = [];
      const rested: Tuple[] = was?.rested ?? [];
      let unit: string | undefined;
      if (!was) for (const inner of solve(l.body, env, [])) {
        if (l.of) {
          const value = evaluate(l.of, inner.env);
          if (!value) continue;
          const first = values[0];
          if (l.fn === 'sum' && value.kind !== 'number') fail(`it sums ${JSON.stringify(value.text)}, which is no number`);
          if (value.kind === 'text') fail(`${l.fn} of ${JSON.stringify(value.text)}: words have no order`);
          if (first && (first.kind !== value.kind || (value.kind === 'number' && unit !== undefined && value.unit !== undefined && unit !== value.unit))) fail(`${l.fn} of ${first.text} and ${value.text}: these are of two kinds, so give each its own ${l.fn}`);
          if (value.kind === 'number') unit ??= value.unit;
          values.push(value);
        } else values.push(today);
        rested.push(...inner.used);
      }
      const total = was ? was.total : l.fn === 'count' ? numberValue(values.length)
        : l.fn === 'sum' ? numberValue(values.reduce((n, value) => n + (value.kind === 'number' ? value.number : 0), 0), unit)
          : values.reduce<Value | undefined>((best, value) => { const o = best && order(value, best); return best === undefined || (typeof o === 'number' && (l.fn === 'min' ? o < 0 : o > 0)) ? value : best; }, undefined);
      if (!was) made.set(key, { total, rested });
      if (!total) return;
      const had = evaluate(l.a, env);
      if (had ? !holds(l.op, had, total) : !(l.op === '=' && l.a.t === 'var')) return;
      yield* solve(body, had ? env : new Map(env).set((l.a as { name: string }).name, total), [...used, ...rested], at + 1);
      return;
    }
    if (l.not) {
      for (const _ of atomTuples(l.atom, env)) return;
      yield* solve(body, env, used, at + 1);
      return;
    }
    for (const { env: next, tuple } of atomTuples(l.atom, env)) yield* solve(body, next, [...used, tuple], at + 1);
  }
  const ran = (work: () => void, name: string, why: string): void => {
    start();
    try {
      if (spent > MAX_MS_ALL) fail(NOT_REACHED);
      work();
    } catch (err) {
      if (!(err instanceof RuleFault)) throw err;
      withhold(name, why);
      faults.push({ page: rules.find(({ text }) => text === why)?.page ?? '', line: why, fault: err.message });
    }
    spent += performance.now() - began;
  };
  const run = (rule: Rule, add: (tuple: Tuple) => void): void => {
    for (const { env, used } of solve(planned.get(rule)!, new Map(), [])) {
      const values = [...rule.atom.args, ...(rule.atom.on ? [rule.atom.on] : [])].map(term => evaluate(term, env));
      if (values.every((value): value is Value => value !== null)) add({ name: rule.atom.name, values, uses: [...new Set(used)], rule });
    }
  };
  for (const group of groupsInOrder) {
    // The rule at work when it stops is the one that is told.
    let why = rules.find(({ atom }) => atom.name === group[0])!.text;
    // What rests on something withheld a moment ago is withheld too.
    const lost = group.flatMap(name => uses.get(name)!).find(use => withheld.has(use.name));
    if (lost) for (const name of group) withhold(name, withheld.get(lost.name)!);
    if (group.some(name => withheld.has(name))) continue;
    const own = rules.filter(rule => !told(rule) && group.includes(rule.atom.name));
    const seen = new Set<string>();
    const work = (): void => {
      for (let grew = true; grew;) {
        grew = false;
        const fresh: Tuple[] = [];
        for (const rule of own) {
          why = rule.text;
          run(rule, tuple => {
            const key = `${rule.head === 'ends' ? '-' : '+'}${tuple.name}|${tuple.values.map(value => value.key).join('|')}`;
            if (seen.has(key)) return;
            seen.add(key);
            if (seen.size > MAX_FOUND) slow();
            fresh.push(tuple);
          });
        }
        for (const tuple of fresh) {
          if (states.has(tuple.name)) {
            const of = stateTuples.get(tuple.name) ?? new Map<string, State>();
            stateTuples.set(tuple.name, of);
            const key = tuple.values.slice(0, -1).map(value => value.key).join('|');
            const had = of.get(key);
            const state = had ?? { starts: [], ends: [] };
            if (!had) {
              of.set(key, state);
              const by = stateByFirst.get(tuple.name) ?? new Map<string, State[]>();
              stateByFirst.set(tuple.name, by);
              const first = tuple.values.length > 1 ? plainKey(tuple.values[0]!) : '';
              const beside = by.get(first);
              if (beside) beside.push(state); else by.set(first, [state]);
            }
            state[tuple.rule!.head === 'ends' ? 'ends' : 'starts'].push(tuple);
          } else {
            const all = derivedTuples.get(tuple.name) ?? [];
            derivedTuples.set(tuple.name, all);
            all.push(tuple);
            // What was looked up by the first value has grown.
            byFirst.delete(all);
          }
        }
        // Only names that rest on each other need another round.
        grew = fresh.length > 0 && group.some(name => uses.get(name)!.some(use => group.includes(use.name)));
      }
    };
    start();
    try {
      if (spent > MAX_MS_ALL) fail(NOT_REACHED);
      work();
    } catch (err) {
      if (!(err instanceof RuleFault)) throw err;
      withhold(group[0]!, why);
      faults.push({ page: own.find(({ text }) => text === why)?.page ?? '', line: why, fault: err.message });
    }
    spent += performance.now() - began;
    if (withheld.has(group[0]!)) for (const name of group) { withhold(name, why); derivedTuples.delete(name); stateTuples.delete(name); }
  }

  const contradictions: Conclusions['contradictions'] = [];
  for (const rule of rules.filter(({ head }) => head === 'never')) {
    if (!planned.has(rule) || atomsOf(rule.body).some(({ name }) => withheld.has(name))) continue;
    ran(() => {
      const shown = [...new Set(rule.body.flatMap(ofLiteral))].filter(name => !isWild(name) && name !== TODAY && name !== NOW);
      const said = new Set<string>();
      for (const { env } of solve(planned.get(rule)!, new Map(), [])) said.add(shown.filter(name => env.has(name)).map(name => `${name} = ${env.get(name)!.text}`).join(', '));
      for (const values of said) contradictions.push({ rule, values });
    }, 'never', rule.text);
  }

  const found = new Map<string, Tuple[]>();
  for (const name of [...derived, ...states]) {
    if (withheld.has(name)) continue;
    found.set(name, states.has(name) ? [...stateTuples.get(name)?.values() ?? []].flatMap(state => startOf(state, moment) ?? []) : derivedTuples.get(name) ?? []);
  }
  const reminders: Conclusions['reminders'] = [];
  const silent: Conclusions['silent'] = [];
  for (const rule of rules.filter(one => one.head === 'rule' && told(one))) {
    const lost = atomsOf(rule.body).find(({ name }) => withheld.has(name));
    if (lost) silent.push({ rule, why: `${lost.name} is not worked out, because of a rule that cannot be used: ${withheld.get(lost.name)}` });
    if (lost || !planned.has(rule)) continue;
    ran(() => {
      const said = new Set<string>();
      const own: Conclusions['reminders'] = [];
      run(rule, tuple => {
        const key = tuple.values.map(value => value.key).join('|');
        const on = tuple.values.at(-1)!;
        if (said.has(key) || said.size > MAX_FOUND) return;
        said.add(key);
        if (on.kind !== 'day') fail(`${rule.atom.name} needs a time after "on", and ${on.text} is none: on time(today, 08:00)`);
        else own.push({ tuple, at: on.at ?? atClock(on.day, REMIND_AT, zone), alarm: rule.atom.name === 'alarm' });
      });
      reminders.push(...own);
    }, rule.atom.name, rule.text);
  }
  reminders.sort((a, b) => a.at - b.at);
  for (const { page, line, fault } of faults) {
    const rule = rules.find(one => one.page === page && one.text === line);
    if (rule ? told(rule) && rule.head === 'rule' : /^(?:remind|alarm)\b/.test(line)) silent.push({ rule: rule ?? { page, text: line }, why: fault });
  }
  // Nothing here changes by itself before the day is over, a row with a time has its time, a state begins or ends, or, where a rule asks for `now`, the minute is over.
  const asksNow = (rule: Rule): boolean => [...ofAtom(rule.atom), ...rule.body.flatMap(ofLiteral)].includes(NOW);
  const minutely = new Set(rules.filter(asksNow).map(({ atom }) => atom.name));
  for (let size = -1; size < minutely.size;) { size = minutely.size; for (const { atom, body } of rules) if (atomsOf(body).some(({ name }) => minutely.has(name))) minutely.add(atom.name); }
  const later = (times: Iterable<number>): number => { let least = Infinity; for (const at of times) if (at > now && at < least) least = at; return least; };
  const steady = Math.min(atClock(today.day + 1, 0, zone),
    later(facts.lines.flatMap(line => line.rows.flatMap(row => [row.at.start, ...(row.until ? [row.until.end] : [])]))),
    later([...stateTuples.values()].flatMap(of => [...of.values()].flatMap(({ starts, ends }) => [...starts, ...ends].flatMap(({ values }) => { const on = values.at(-1)!; return on.kind === 'day' && on.at !== undefined ? [on.at] : []; })))));
  return {
    at: now, until: minutely.size ? Math.min(steady, minute + MINUTE) : steady, remindersUntil: REMINDERS.some(name => minutely.has(name)) ? Math.min(steady, minute + MINUTE) : steady, reminders, silent, names,
    rules, faults, withheld, found, contradictions, abouts: new Map(read.flatMap(page => page.abouts).map(about => [about.name, about])),
    events: new Map([...events].map(([name, all]) => [name, all.length])),
    hurried: hurried || faults.some(({ fault }) => fault === NOT_REACHED),
    leftOut: { guesses, unreadable: rows.reduce((n, page) => n + page.faults.length, 0), untimed },
    ask(text) {
      const body = readQuery(text, zone, names);
      for (const atom of atomsIn(body)) {
        if (withheld.has(atom.name)) fail(`${atom.name} is not worked out, because of a rule that cannot be used: ${withheld.get(atom.name)}`);
        checkAtom(atom);
      }
      const shown = [...new Set(body.flatMap(l => l.l === 'agg' ? variables(l.a) : l.l === 'atom' && l.not ? [] : ofLiteral(l)))].filter(name => !isWild(name) && name !== TODAY && name !== NOW);
      const order = plan(body, new Set(), new Set());
      start();
      const out = new Map<string, Tuple>();
      for (const { env, used } of solve(order, new Map(), [])) {
        const values = shown.flatMap(name => env.get(name) ?? []);
        const key = values.map(value => value.key).join('|');
        if (!out.has(key)) out.set(key, { name: 'asked', values, uses: [...new Set(used)] });
        if (out.size > MAX_FOUND) slow();
      }
      return { names: shown, found: [...out.values()] };
    },
  };
}

const factEnds = new Map<string, number>();
/** The last instant of a day of the zone. */
function factEnd(day: number, zone: string): number {
  const key = `${zone}${day}`;
  let end = factEnds.get(key);
  if (end === undefined) {
    const span = factDate(new Date(day * DAY).toISOString().slice(0, 10), zone);
    end = typeof span === 'string' ? day * DAY : span.end - 1;
    if (factEnds.size > 5000) factEnds.clear();
    factEnds.set(key, end);
  }
  return end;
}

/** One order for all days, with or without a time of day, so that the answer rests on no order of rows. */
const instant = (value: Value): number => value.kind === 'day' ? value.day * 2 * DAY + (value.at === undefined ? 0 : value.at - value.day * DAY + DAY / 2) : 0;
/** The start that makes a state hold on a day: the latest that has come, where no end has come on its day or after it. */
function startOf(state: State, day: Value): Tuple | undefined {
  const come = (tuples: readonly Tuple[]): Tuple[] => tuples.filter(({ values }) => order(values.at(-1)!, day)! <= 0);
  const ends = come(state.ends);
  return come(state.starts).filter(start => !ends.some(end => order(end.values.at(-1)!, start.values.at(-1)!)! >= 0))
    .reduce<Tuple | undefined>((last, tuple) => !last || instant(tuple.values.at(-1)!) > instant(last.values.at(-1)!) ? tuple : last, undefined);
}

/** The names in groups that rest on each other, each group after those it rests on (Tarjan). */
function connected(names: readonly string[], uses: (name: string) => string[]): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const out: string[][] = [];
  const all = new Set(names);
  const visit = (name: string): void => {
    index.set(name, index.size);
    low.set(name, index.get(name)!);
    stack.push(name);
    for (const next of uses(name)) {
      if (!all.has(next)) continue;
      if (!index.has(next)) { visit(next); low.set(name, Math.min(low.get(name)!, low.get(next)!)); }
      else if (stack.includes(next)) low.set(name, Math.min(low.get(name)!, index.get(next)!));
    }
    if (low.get(name) === index.get(name)) out.push(stack.splice(stack.indexOf(name)));
  };
  for (const name of names) if (!index.has(name)) visit(name);
  return out;
}
