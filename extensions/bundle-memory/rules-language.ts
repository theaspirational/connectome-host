/**
 * The language of rules (rules.ts says what it means): the blocks on a page, the statements in a block, and a statement as it is read. It
 * is Datalog as Prolog writes it, so that whatever colours Prolog colours it. Pure functions over page texts.
 */
import { nameKey, FactNames, FACTS_TYPE, type FactFault } from './facts.js';
import { readDay, readValue, textValue, type Value } from './rules-values.js';

/** The type of the pages that hold rules, which the bundle has to declare, and the Host's folder of them. */
export const RULES_TYPE = 'rules';
export const RULES_PREFIX = 'notes/rules';
export const inRulesFolder = (id: string): boolean => id.startsWith(`${RULES_PREFIX}/`);
/** How a block of rules is marked. */
export const RULES_MARK = 'prolog';

export type CallName = 'workday' | 'time' | 'day' | 'clock' | 'weekday';
export type Term = { t: 'var'; name: string } | { t: 'const'; value: Value } | { t: 'op'; op: string; a: Term; b: Term } | { t: 'call'; fn: CallName; args: Term[] };
export interface Atom { name: string; args: Term[]; on?: Term }
export type Aggregate = 'sum' | 'count' | 'min' | 'max';
export type Literal = { l: 'atom'; not: boolean; atom: Atom } | { l: 'cmp'; op: string; a: Term; b: Term } | { l: 'agg'; op: string; a: Term; fn: Aggregate; of?: Term; body: Literal[] };
export interface Rule { page: string; text: string; head: 'rule' | 'starts' | 'ends' | 'never'; atom: Atom; body: Literal[] }
export interface About { name: string; args: string[]; text: string; page: string; source: string }
/** A name that no row and no rule gives yet, and the words in quotes that none has. */
export interface Expected { expects: string; words: string[] }

/** `expects`: the statement that would make it right, where a name is only not known yet. */
export class RuleFault extends Error { constructor(message: string, readonly expects?: string) { super(message); } }
export const fail = (why: string): never => { throw new RuleFault(why); };

// ---------------------------------------------------------------- names
/** What a rule calls an event: `call opened` is `call_opened`. */
export const ruleName = (name: string): string => nameKey(name).replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
export const TODAY = 'today';
export const NOW = 'now';
/** The names of conclusions that the Host tells the person by itself (reminders.ts). */
export const REMINDERS = ['remind', 'alarm'] as const;
const RESERVED: ReadonlySet<string> = new Set(['value', ...REMINDERS]);
/** The words for subjects and objects, and those for properties and events (MemoryNames). */
export interface RuleNames { subjects: FactNames; properties: FactNames }
export const noNames = (): RuleNames => ({ subjects: new FactNames(), properties: new FactNames() });

/** The same for a name written in a rule, whose other spellings stand on the names page. */
export const knownName = (text: string, { properties: names }: RuleNames): string => {
  const own = ruleName(text);
  // These mean something here, whatever a page of names says.
  if (RESERVED.has(own)) return own;
  const key = names.key(text);
  return ruleName(key === nameKey(text) ? names.key(text.replace(/_/g, ' ')) : key);
};

// ---------------------------------------------------------------- words
type Token = { k: 'str' | 'num' | 'day' | 'clock' | 'word' | 'sym'; text: string };
const TOKEN = new RegExp([
  String.raw`\s+|%[^\n]*`, String.raw`"((?:[^"\\\n]|\\.)*)"`, String.raw`(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2}))?)`,
  String.raw`(\d{1,2}:\d{2}(?!\d))`, String.raw`([$€£₴]?\d[\d,]*(?:\.\d+)?(?:%|(?:min|h)(?![\p{L}\p{N}_]))?)`, String.raw`([\p{L}_][\p{L}\p{M}\p{N}_ʼ]*)`, String.raw`(:-|<=|>=|!=|[=<>(){},:.+*/-])`,
].join('|'), 'uy');

function tokens(source: string): Token[] {
  const out: Token[] = [];
  TOKEN.lastIndex = 0;
  for (let at = 0; at < source.length; at = TOKEN.lastIndex) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(source);
    if (!m) return fail(`${JSON.stringify(source.slice(at, at + 12))} is no part of a rule: a name with other signs goes in double quotes`);
    const [, str, day, clock, num, word, sym] = m;
    if (str !== undefined) out.push({ k: 'str', text: str.replace(/\\(.)/g, '$1') });
    else if (day !== undefined) out.push({ k: 'day', text: day });
    else if (clock !== undefined) out.push({ k: 'clock', text: clock });
    // `3,` before a space is a number and a comma.
    else if (num !== undefined) { const own = num.replace(/,(?!\d{3})[\d,.]*$/, ''); TOKEN.lastIndex = at + own.length; out.push({ k: 'num', text: own }); }
    else if (word !== undefined) out.push({ k: 'word', text: word });
    else if (sym !== undefined) out.push({ k: 'sym', text: sym });
  }
  return out;
}
const isVariable = (word: string): boolean => /^(?:_|\p{Lu})/u.test(word);
/** `_`, which stands for anything. */
export const isWild = (name: string): boolean => name.startsWith('_');
const AGGREGATES: ReadonlySet<string> = new Set(['sum', 'count', 'min', 'max']);
/** What each function takes. */
const CALLS: Record<CallName, { takes: number; also?: number; like: string }> = {
  workday: { takes: 2, also: 3, like: 'workday(D, 2), or workday(D, 2, "exchange") to leave out the days off of the exchange too' }, time: { takes: 2, like: 'time(D, 08:00)' }, day: { takes: 1, like: 'day(now)' },
  clock: { takes: 1, like: 'clock(now)' }, weekday: { takes: 1, like: 'weekday(today)' },
};
const isCall = (word: string): word is CallName => Object.hasOwn(CALLS, word);

// ---------------------------------------------------------------- statements
/** A statement without its comments, on one line. */
export const withoutComments = (source: string): string => source.replace(/"(?:[^"\\\n]|\\.)*"|\d%|%[^\n]*/g, own => own.startsWith('%') ? ' ' : own).replace(/\s+/g, ' ').trim();

/** The statements of a block, each as its text with the comments before it: they end with a dot that is in no string, number or comment. */
export function statements(source: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (const m of source.matchAll(/"(?:[^"\\\n]|\\.)*"|%[^\n]*|\d[\d,]*\.\d+|\./g)) {
    // A percent sign after a number belongs to it. What looks like a comment there may hold the dot.
    if (m[0].startsWith('%') && /\d$/.test(source.slice(from, m.index))) {
      for (const dot of m[0].matchAll(/"(?:[^"\\\n]|\\.)*"|\d[\d,]*\.\d+|\./g)) if (dot[0] === '.') { const end = m.index + dot.index + 1; out.push(source.slice(from, end)); from = end; }
      continue;
    }
    if (m[0] !== '.') continue;
    out.push(source.slice(from, m.index + 1));
    from = m.index + 1;
  }
  const rest = source.slice(from);
  return withoutComments(rest) ? [...out, rest] : out;
}

export const variables = (term: Term | undefined): string[] => !term ? [] : term.t === 'var' ? [term.name] : term.t === 'const' ? []
  : term.t === 'op' ? [...variables(term.a), ...variables(term.b)] : term.args.flatMap(variables);
export const ofAtom = ({ args, on }: Atom): string[] => [...args.flatMap(variables), ...variables(on)];
export const ofLiteral = (l: Literal): string[] => l.l === 'atom' ? ofAtom(l.atom) : l.l === 'cmp' ? [...variables(l.a), ...variables(l.b)]
  : [...variables(l.a), ...variables(l.of), ...l.body.flatMap(ofLiteral)];
/** The atoms of some conditions, those inside a sum among them. */
export const atomsIn = (body: readonly Literal[]): Atom[] => body.flatMap(l => l.l === 'atom' ? [l.atom] : l.l === 'agg' ? atomsIn(l.body) : []);

class Parser {
  private at = 0;
  private wild = 0;
  constructor(private readonly t: Token[], private readonly zone: string, private readonly names: RuleNames) {}
  private is(text: string, k: Token['k'] = 'sym'): boolean { const t = this.t[this.at]; return t?.k === k && t.text === text; }
  private take(text: string, k: Token['k'] = 'sym'): boolean { if (!this.is(text, k)) return false; this.at++; return true; }
  private need(text: string): void { if (!this.take(text)) fail(`${JSON.stringify(text)} is missing before ${JSON.stringify(this.t[this.at]?.text ?? 'the end')}`); }
  private name(): string {
    const t = this.t[this.at++];
    if (!t || (t.k !== 'word' && t.k !== 'str')) return fail(`a name is missing before ${JSON.stringify(t?.text ?? 'the end')}`);
    if (t.k === 'word' && isVariable(t.text)) return fail(`${t.text} stands where a name goes: a name begins with a small letter, a variable with a capital one`);
    return knownName(t.text, this.names);
  }
  /** The arguments of `about` and `expects`: words, and words in quotes. */
  private words(after: string): Token[] {
    const out: Token[] = [];
    if (this.take('(') && !this.take(')')) {
      do { const t = this.t[this.at++]; if (!t || t.k === 'sym') return fail(after); out.push(t); } while (this.take(','));
      this.need(')');
    }
    return out;
  }
  statement(page: string, text: string): Rule | About | Expected {
    if (this.is('about', 'word') && this.t[this.at + 1]?.k !== 'sym') {
      this.at++;
      const form = 'after "about" come a name, its arguments in words, a colon, and a text in quotes';
      const name = this.name();
      const args = this.words(form).map(t => t.text.replace(/_/g, ' '));
      this.need(':');
      const said = this.t[this.at++];
      if (said?.k !== 'str') return fail(form);
      this.end();
      return { name, args, text: said.text, page, source: text };
    }
    if (this.is('expects', 'word') && this.t[this.at + 1]?.k !== 'sym') {
      this.at++;
      const expects = this.name();
      const words = this.words('after "expects" come a name and its arguments in words: expects stopped(medicine)').filter(({ k }) => k === 'str').map(t => t.text);
      this.end();
      return { expects, words };
    }
    let head: Rule['head'] = 'rule';
    for (const word of ['starts', 'ends', 'never'] as const) if (this.is(word, 'word') && this.t[this.at + 1]?.k !== 'sym') { head = word; this.at++; break; }
    const atom = head === 'never' ? { name: 'never', args: [] } : this.atom();
    if ((head === 'starts' || head === 'ends') && !atom.on) fail(`"${head}" needs the day: ${head} ${atom.name}(...) on D`);
    if (head === 'rule' && (REMINDERS as readonly string[]).includes(atom.name)) {
      if (!atom.on) fail(`${atom.name} needs its time: ${atom.name}(...) on time(today, 08:00)`);
      if (!atom.args.length) fail(`${atom.name} needs its words: ${atom.name}("what it is about") on ...`);
    }
    const body = head === 'never' || this.take(':-') ? this.body() : [];
    if (!body.length) fail('a rule needs conditions after ":-"; what simply is so goes in a table');
    this.end();
    const count = new Map<string, number>();
    for (const name of [...ofAtom(atom), ...body.flatMap(ofLiteral)]) count.set(name, (count.get(name) ?? 0) + 1);
    const once = [...count].filter(([name, n]) => n === 1 && !isWild(name) && name !== TODAY && name !== NOW).map(([name]) => name);
    if (once.length) fail(`${once.join(', ')} stands only once in it: is it a slip for another variable? Write "_" for what may be anything`);
    return { page, text, head, atom, body };
  }
  query(): Literal[] { const body = this.body(); this.take('.'); if (this.at < this.t.length) fail(`${JSON.stringify(this.t[this.at]!.text)} is too much`); return body; }
  private end(): void { if (!this.take('.') || this.at < this.t.length) fail(`the dot at its end is missing${this.t[this.at] ? ` or ${JSON.stringify(this.t[this.at]!.text)} is too much` : ''}`); }
  private body(): Literal[] { const out = [this.literal()]; while (this.take(',')) out.push(this.literal()); return out; }
  private atom(): Atom {
    const name = this.name();
    const args: Term[] = [];
    if (this.take('(') && !this.take(')')) {
      do args.push(this.term(name === 'value' && args.length === 1 ? this.names.properties : this.names.subjects)); while (this.take(','));
      this.need(')');
    }
    return { name, args, ...(this.take('on', 'word') ? { on: this.term() } : {}) };
  }
  private literal(): Literal {
    if (this.take('not', 'word')) return { l: 'atom', not: true, atom: this.atom() };
    const [t, next] = [this.t[this.at], this.t[this.at + 1]];
    const opens = next?.k === 'sym' && next.text === '(';
    const compared = next?.k === 'sym' && ['=', '!=', '<', '<=', '>', '>='].includes(next.text);
    if (t && !compared && (t.k === 'word' && !isVariable(t.text) && t.text !== TODAY && t.text !== NOW && !(isCall(t.text) && opens) && !(AGGREGATES.has(t.text) && next?.text === '{') || t.k === 'str' && opens)) {
      return { l: 'atom', not: false, atom: this.atom() };
    }
    const a = this.aggregate() ?? this.term();
    const op = this.t[this.at++];
    if (op?.k !== 'sym' || !['=', '!=', '<', '<=', '>', '>='].includes(op.text)) return fail(`a comparison such as = or <= is missing before ${JSON.stringify(op?.text ?? 'the end')}`);
    const b = this.aggregate() ?? this.term();
    if ('fn' in a && 'body' in a) {
      if ('fn' in b && 'body' in b) return fail('one condition holds one sum or count');
      const turned: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
      return { l: 'agg', op: turned[op.text] ?? op.text, a: b as Term, ...a };
    }
    if ('fn' in b && 'body' in b) return { l: 'agg', op: op.text, a: a as Term, ...b };
    return { l: 'cmp', op: op.text, a: a as Term, b: b as Term };
  }
  private aggregate(): { fn: Aggregate; of?: Term; body: Literal[] } | null {
    const t = this.t[this.at];
    if (t?.k !== 'word' || !AGGREGATES.has(t.text) || this.t[this.at + 1]?.text !== '{') return null;
    this.at += 2;
    const fn = t.text as Aggregate;
    let of: Term | undefined;
    if (fn !== 'count') { of = this.term(); this.need(':'); }
    const body = this.body();
    this.need('}');
    return { fn, ...(of ? { of } : {}), body };
  }
  private term(names = this.names.subjects): Term {
    let a = this.factor(names);
    while (this.is('+') || this.is('-')) { const op = this.t[this.at++]!.text; a = { t: 'op', op, a, b: this.factor(names) }; }
    return a;
  }
  private factor(names: FactNames): Term {
    let a = this.primary(names);
    while (this.is('*') || this.is('/')) { const op = this.t[this.at++]!.text; a = { t: 'op', op, a, b: this.primary(names) }; }
    return a;
  }
  private primary(names: FactNames): Term {
    if (this.take('(')) { const a = this.term(names); this.need(')'); return a; }
    if (this.is('-') && this.t[this.at + 1]?.k === 'num') { this.at++; return { t: 'const', value: readValue(`-${this.t[this.at++]!.text}`, this.zone) }; }
    const t = this.t[this.at++];
    if (!t || t.k === 'sym') return fail(`a value or a variable is missing before ${JSON.stringify(t?.text ?? 'the end')}`);
    if (t.k === 'word') {
      if (t.text === '_') return { t: 'var', name: `_${++this.wild}` };
      if (isVariable(t.text)) return { t: 'var', name: t.text };
      if (t.text === TODAY || t.text === NOW) return { t: 'var', name: t.text };
      if (this.is('(')) {
        if (!isCall(t.text)) return fail(`${t.text}(...) stands where a value goes: give it a condition of its own, and use its variable here`);
        this.at++;
        const args = [this.term()];
        while (this.take(',')) args.push(this.term());
        this.need(')');
        if (args.length !== CALLS[t.text].takes && args.length !== CALLS[t.text].also) fail(`${t.text} is written ${CALLS[t.text].like}`);
        return { t: 'call', fn: t.text, args };
      }
    }
    if (t.k === 'day' && !readDay(t.text, this.zone)) return fail(`${t.text} is a day that does not exist`);
    const text = t.k === 'word' ? t.text.replace(/_/g, ' ') : t.text;
    // The name of a property is a name, also where it looks like a number.
    const value = names === this.names.properties ? textValue(text, names) : readValue(text, this.zone, names);
    if (t.k === 'clock' && value.kind !== 'clock') return fail(`${t.text} is a time that no clock shows`);
    return { t: 'const', value };
  }
}
export const readQuery = (text: string, zone: string, names: RuleNames): Literal[] => new Parser(tokens(text), zone, names).query();

// ---------------------------------------------------------------- blocks
/** A block of rules: the lines of its fences, and what is between. `end`: null where nobody closed it, and so it goes to the end of the page. */
export interface Block { open: number; end: number | null; fence: string; text: string }
export function blocksOf(text: string): Block[] {
  const out: Block[] = [];
  const lines = text.split('\n').map(line => line.replace(/\r$/, ''));
  for (let i = 0; i < lines.length; i++) {
    const [, , fence, mark] = /^([ \t]*)(```+|~~~+)[ \t]*([^\s`]*)/.exec(lines[i]!) ?? [];
    if (!fence) continue;
    let end = i + 1;
    while (end < lines.length && !(lines[end]!.trim().startsWith(fence) && lines[end]!.trim() === fence[0]!.repeat(lines[end]!.trim().length))) end++;
    if (mark!.toLowerCase() === RULES_MARK) out.push({ open: i, end: end < lines.length ? end : null, fence, text: lines.slice(i + 1, end).join('\n') });
    i = end;
  }
  return out;
}

const MAX_STATEMENT = 4000;
export interface RulesRead { rules: Rule[]; abouts: About[]; expected: Expected[]; faults: FactFault[] }
/** One statement, or why it is none. */
export function readStatement(page: string, own: string, zone: string, names: RuleNames): Rule | About | Expected | string {
  try {
    if (own.length > MAX_STATEMENT) fail(`it is longer than ${MAX_STATEMENT} characters`);
    return new Parser(tokens(own), zone, names).statement(page, withoutComments(own));
  } catch (err) {
    if (!(err instanceof RuleFault)) throw err;
    return err.message;
  }
}
/** The rules on a page, and the statements that are none. */
export function readRules(page: string, text: string, zone: string, names: RuleNames = noNames()): RulesRead {
  const out: RulesRead = { rules: [], abouts: [], expected: [], faults: [] };
  for (const block of blocksOf(text)) {
    const all = statements(block.text).map(own => ({ own, read: readStatement(page, own, zone, names) }));
    // The rest of the page stands in it: where that is not all rules, the slip is the missing line, and not what is read wrong for lack of it.
    if (block.end === null && all.some(({ read }) => typeof read === 'string')) {
      out.faults.push({ page, line: withoutComments(all.map(({ own }) => own).join(' ')), fault: 'this block of rules is not closed, so nothing in it is used: close it with a line of three backticks' });
      continue;
    }
    for (const { own, read } of all) {
      if (typeof read === 'string') out.faults.push({ page, line: withoutComments(own), fault: read });
      else if ('body' in read) out.rules.push(read);
      else if ('expects' in read) out.expected.push(read);
      else out.abouts.push(read);
    }
  }
  return out;
}

const HEAD_NAME = String.raw`("[^"]+"|[\p{L}_][\p{L}\p{M}\p{N}_ʼ]*)`;
/** The name that a statement gives or tells about; null for a `never` and for what cannot be read. */
export function statementName(text: string, names: RuleNames = noNames()): string | null {
  const name = new RegExp(String.raw`^\s*(?:(?:starts|ends|about|expects)\s+(?!\())?${HEAD_NAME}\s*[(:.]`, 'u').exec(text)?.[1];
  return name ? knownName(name.replace(/"/g, ''), names) : null;
}
/** Every name that a statement gives, also one that ran together with the next because its dot is missing. */
export function headsOf(text: string, names: RuleNames): string[] {
  const own = statementName(text, names);
  // Also where what follows the name is the slip: `late W) :- ...`.
  const lead = /:-/.test(text) ? new RegExp(String.raw`^\s*(?:(?:starts|ends)\s+)?(?!(?:starts|ends|never|about|expects)\b)${HEAD_NAME}`, 'u').exec(text)?.[1] : undefined;
  const more = [...(lead ? [[text, lead]] : []), ...text.matchAll(new RegExp(String.raw`${HEAD_NAME}\s*\((?:[^()"]|"[^"]*"|\([^()]*\))*\)?\s*(?:on\s+[^:]+?)?:-`, 'gu'))].map(([, name]) => knownName(name!.replace(/"/g, ''), names));
  return [...new Set([...(own && !/^\s*(?:about|expects)\b/.test(text) ? [own] : []), ...more])];
}

/** The types of the Host's pages by the `facts` and `rules` options, which the bundle has to declare. */
export const ownTypes = (config: { facts?: boolean; rules?: boolean }): string[] => [...(config.facts ? [FACTS_TYPE] : []), ...(config.rules ? [RULES_TYPE] : [])];
