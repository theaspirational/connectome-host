/**
 * What the Host says of the conclusions (rules.ts) of one version of the notes: beside the facts that a search finds, as the answer of
 * the tool that asks for one, and in the opening of a Review. A conclusion is told with the rows it was worked out from.
 */
import type { ToolDefinition } from '@animalabs/agent-framework';
import { askedForms, sameWord, wordForms } from './fact-words.js';
import { dayOf, factDate, titleOf, type Facts } from './facts.js';
import { concludes, RuleFault, type Conclusions, type LeftOut, type Tuple } from './rules.js';
import { atomsIn, blocksOf, statements, type Rule } from './rules-language.js';
import { clockAt, clockText, DAY, MINUTE } from './rules-values.js';

/** The most conclusions a search tells, and the most answers to one question. */
const MAX_TOLD = 12;
const MAX_EVENTS = 6;
const MAX_ANSWERS = 50;
/** The most rows named as the ground of one conclusion. */
const MAX_BECAUSE = 5;
const MAX_LISTED = 8;
const MAX_RULES_CHARS = 8000;
/** The most reminders that are listed. */
const MAX_REMINDERS = 20;
/** The most characters of one conclusion as it is told, of one answer, and of the conditions of a question. */
const MAX_LINE = 700;
const MAX_ANSWER = 12_000;
const MAX_CONDITIONS = 2000;
const cut = (text: string): string => text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)} (cut here)` : text;
/** As many as fit into one answer. */
function fitting(lines: readonly string[], most: number): string[] {
  const out: string[] = [];
  let size = 0;
  for (const line of lines) { size += line.length; if (out.length >= most || (out.length && size > MAX_ANSWER)) break; out.push(line); }
  return out;
}
/** What was not counted, or nothing. `own`: of one question, beside what the conclusions passed over. */
const leftOut = (c: Conclusions, own: LeftOut = c.leftOut): string => {
  const both = (pick: (from: LeftOut) => Iterable<string>): string[] => [...new Set([...pick(c.leftOut), ...pick(own)])];
  const [unsettled, odd] = [both(one => one.unsettled), both(one => one.odd)];
  const parts = [...(c.withheld.size ? [`not worked out, because a rule cannot be used: ${[...c.withheld.keys()].slice(0, MAX_LISTED).join(', ')}`]
    : c.leftOut.unreadRules ? [`${c.leftOut.unreadRules} statements on the pages of rules cannot be read`] : []),
    ...(c.leftOut.guesses ? [`${c.leftOut.guesses} events that are only a guess are not counted`] : []),
    ...(c.leftOut.unreadable ? [`${c.leftOut.unreadable} rows that cannot be read are not counted`] : []),
    ...(unsettled.length ? [`taken as not known, being a guess or standing against each other: ${unsettled.slice(0, MAX_LISTED).join('; ')}${unsettled.length > MAX_LISTED ? ` and ${unsettled.length - MAX_LISTED} more` : ''}`] : []),
    ...(odd.length ? [`some rows do not fit: ${odd.slice(0, 3).join('; ')}`] : []),
    ...(own !== c.leftOut && own.empty ? ['a row with an empty cell is left out where a variable with a name stands for it: write "_" there to have those rows too'] : []),
    ...(c.leftOut.untimed || own.untimed ? ['some rows have a day and no time, so no hours are counted from them'] : [])];
  return parts.length ? ` Beware: ${parts.join('. ')}.` : '';
};

export const RULES_TOOL_NAME = 'rules';
export const RULES_TOOL: ToolDefinition = {
  name: RULES_TOOL_NAME,
  description: 'Works out an answer from the dated facts and events of your memory and the rules over them: who is late, how much in all, since when, what held on a day, what comes next. ' +
    'Give conditions as in a rule, for example: overdue(Who, What, Due), Due < today. Or: Total = sum{A : paid("Harbor", _, A) on D, D >= 2026-01-01}. ' +
    'A variable begins with a capital letter, a name with a small one or in double quotes; "on D" is the day; value(subject, property, V) is a fact; `now` and `today` are what they say. ' +
    'Call it without "conditions" for the names there are and for the reminders to come. Rows, rules and reminders get here only when your memory is written up, which may take a day: ' +
    'what the person said since is in the conversation, and a reminder for the next hours is set with a tool made for it. What memory does not hold is not known, which does not mean no.',
  inputSchema: {
    type: 'object',
    properties: {
      conditions: { type: 'string', description: 'Conditions, with commas between them.' },
      today: { type: 'string', description: 'Work it out as things stood when this day (2026-12-10) was over, in place of now. What happened after it, up to now, is left out.' },
    },
  },
};

const shownTuple = ({ name, values, row }: Tuple): string => {
  const [on, own] = row?.on && !name.includes(' | ') ? [row.on.text, values.slice(0, -1)] : [undefined, values];
  const said = own.map(({ text }) => text).filter(Boolean).join(', ');
  return `${name.replace(/_/g, ' ')}${said ? `: ${said}` : ''}${on ? ` on ${on}` : ''}`;
};
/** The rows under a conclusion, each once. */
function grounds(tuple: Tuple): Tuple[] {
  const out = new Map<string, Tuple>();
  const been = new Set<Tuple>();
  const visit = (one: Tuple, depth: number): void => {
    if (been.has(one)) return;
    been.add(one);
    if (one.row) out.set(`${one.name}|${one.values.map(({ key }) => key).join('|')}`, one);
    else if (depth < 1000) for (const used of one.uses) { if (out.size <= 40) visit(used, depth + 1); }
  };
  for (const used of tuple.uses) visit(used, 0);
  return [...out.values()];
}
const because = (tuple: Tuple): string => {
  const rows = grounds(tuple);
  return rows.length ? ` | because ${rows.slice(0, MAX_BECAUSE).map(row => `${shownTuple(row)}${row.name.includes(' | ') ? ` since ${row.row!.on?.text}` : ''} (${row.row!.basis})`).join('; ')}${rows.length > MAX_BECAUSE ? `; and ${rows.length - MAX_BECAUSE} more rows` : ''}` : '';
};
function told(c: Conclusions, tuple: Tuple, state: boolean): string {
  const about = c.abouts.get(tuple.name);
  const values = state ? tuple.values.slice(0, -1) : tuple.values;
  return `${tuple.name.replace(/_/g, ' ')} | ${values.map(({ text }, i) => about?.args[i] ? `${about.args[i]}: ${text}` : text).join(', ')}${state ? ` | since ${tuple.values.at(-1)!.text}` : ''}` +
    `${about ? ` | ${about.text}` : ''}${because(tuple)}`;
}
const isState = (c: Conclusions, name: string): boolean => c.rules.some(({ head, atom }) => head === 'starts' && atom.name === name);

/** Conclusions are kept with the facts they were worked out from: the same ones are asked for again and again. */
const HURRIED_FOR = 600_000;
const kept = new WeakMap<Facts, { made: Conclusions; again: number }>();
/** `need`: `minute` for a question of its own that asks for `now`; `reminders` where only these are looked at. */
export function conclusionsOf(facts: Facts, now: number, need?: 'minute' | 'reminders'): Conclusions {
  const had = kept.get(facts);
  const minute = (at: number): number => Math.floor(at / MINUTE);
  if (had && now >= had.made.at && now < (need === 'reminders' ? had.made.remindersUntil : had.made.until) && had.again > performance.now() && (need !== 'minute' || minute(now) === minute(had.made.at))) return had.made;
  const made = concludes(facts, facts.rules, now);
  // What took too long is tried again later.
  kept.set(facts, { made, again: made.hurried ? performance.now() + HURRIED_FOR : Infinity });
  return made;
}
export const hasRules = (facts: Facts): boolean => facts.rules.some(({ text }) => blocksOf(text).length > 0);

/** What a search says of the conclusions, or nothing where none is asked for. Whatever goes wrong here costs no search its hits. */
export function rulesAnswer(facts: Facts, text: string, now: number): object {
  try {
    return answerOf(facts, text, now);
  } catch (err) {
    console.warn(`[bundle-memory] the rules were not worked out: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
    return { concluded_notice: 'The rules could not be worked out now, so nothing is concluded here. That is not a no.' };
  }
}
function answerOf(facts: Facts, text: string, now: number): object {
  const c = conclusionsOf(facts, now);
  const said = wordForms(text);
  const asked = askedForms(text);
  const whole = (words: string[][]): boolean => words.length > 0 && words.every(word => said.some(one => sameWord(word, one)));
  const ranked = [...c.found].flatMap(([name, tuples]) => {
    const about = c.abouts.get(name);
    const words = wordForms(`${name.replace(/_/g, ' ')} ${about?.text ?? ''} ${about?.args.join(' ') ?? ''}`);
    const topic = asked.filter(one => words.some(word => sameWord(word, one))).length;
    return tuples.map(tuple => ({ tuple, topic, named: tuple.values.filter(value => value.kind === 'text' && whole(wordForms(value.text))).length }));
  });
  // Who is named and what is asked, else who is named, else what is asked with two words of its own.
  const wanted = ranked.filter(({ named, topic }) => named > 0 || topic >= 2 || (topic === 1 && asked.length <= 2));
  const own = wanted.some(({ named }) => named > 0) ? wanted.filter(({ named }) => named > 0) : wanted;
  own.sort((a, b) => (b.named * 10 + b.topic) - (a.named * 10 + a.topic));
  const events = eventsFor(c, now, asked, whole);
  if (!own.length) {
    // A conclusion that was asked for and cannot be had is said, so that nobody takes its absence for a no.
    const lost = [...c.withheld.keys()].filter(name => asked.some(one => wordForms(`${name.replace(/_/g, ' ')} ${c.abouts.get(name)?.text ?? ''}`).some(word => sameWord(word, one))));
    return { ...events, ...(lost.length ? { concluded_notice: `Not worked out, because a rule cannot be used: ${lost.slice(0, MAX_LISTED).join(', ')}. That is not a no.` } : {}) };
  }
  const lines = fitting(own.slice(0, MAX_TOLD).map(({ tuple }) => cut(told(c, tuple, isState(c, tuple.name)))), MAX_TOLD);
  return {
    ...events,
    concluded: lines,
    ...(own.length > lines.length ? { more_concluded: own.length - lines.length } : {}),
    concluded_notice: `Worked out by the rules on ${[...new Set(own.flatMap(({ tuple }) => c.rules.filter(rule => rule.atom.name === tuple.name).map(rule => rule.page)))].slice(0, 3).join(', ')} from the rows named after "because", ` +
      `as of ${stamp(now, facts.zone)}. A conclusion permits nothing. Ask for another one with memory--${RULES_TOOL_NAME}.${leftOut(c)}`,
  };
}

/** The events that a search names, the nearest to now first. */
function eventsFor(c: Conclusions, now: number, asked: string[][], whole: (words: string[][]) => boolean): object {
  const names = new Map<string, number>();
  const topicOf = (name: string): number => {
    const words = wordForms(name.replace(/_/g, ' '));
    const had = names.get(name) ?? asked.filter(one => words.some(word => sameWord(word, one))).length;
    names.set(name, had);
    return had;
  };
  const named = new Map<string, boolean>();
  const isNamed = (text: string): boolean => { const had = named.get(text) ?? whole(wordForms(text)); named.set(text, had); return had; };
  const all = c.happened.flatMap(tuple => {
    const on = tuple.row?.on;
    const score = tuple.values.filter(value => value.kind === 'text' && isNamed(value.text)).length * 10 + topicOf(tuple.name);
    return score >= 10 || score >= 2 || (score === 1 && asked.length <= 2) ? [{ tuple, score, far: on?.kind === 'day' ? Math.abs(now - (on.at ?? on.day * DAY + DAY / 2)) : Infinity }] : [];
  });
  const own = all.some(({ score }) => score >= 10) ? all.filter(({ score }) => score >= 10) : all;
  // Who and what, else who: of these the last ones.
  const both = own.filter(({ score }) => score % 10 > 0);
  const shown = (both.length ? both : own).sort((a, b) => b.score - a.score || a.far - b.far);
  if (!shown.length) return {};
  const lines = fitting(shown.slice(0, MAX_EVENTS).map(({ tuple }) => cut(`${shownTuple(tuple)} (${tuple.row!.basis})`)), MAX_EVENTS);
  return {
    events: lines, ...(shown.length > lines.length ? { more_events: shown.length - lines.length } : {}),
    events_notice: `What happened or is to happen, as the rows of memory have it, the nearest to now first: a subject, an object, an amount and the day it is due or lasts to. Count or compare them with memory--${RULES_TOOL_NAME}.`,
  };
}

const stamp = (at: number, zone: string): string => `${dayOf(at, zone)} ${clockText(clockAt(at, zone))}`;
/** What a reminder says: its words, one after the other. */
export const reminderText = (tuple: Tuple): string => tuple.values.slice(0, -1).map(({ text }) => text).filter(Boolean).join(', ');

/** The names a question or a rule may use. */
function namesIn(c: Conclusions): { conclusions: string[]; events: string[] } {
  const width = new Map<string, Rule>(c.rules.filter(({ head, atom }) => (head === 'rule' && !['remind', 'alarm'].includes(atom.name)) || head === 'starts').map(rule => [rule.atom.name, rule]));
  return {
    conclusions: [...width].map(([name, rule]) => `${name}(${c.abouts.get(name)?.args.join(', ') ?? rule.atom.args.map((_, i) => String.fromCharCode(65 + i)).join(', ')})${rule.head === 'starts' ? ' [on a day]' : ''}` +
      `${c.abouts.has(name) ? `: ${c.abouts.get(name)!.text}` : ''}${c.withheld.has(name) ? ' (cannot be used now)' : ''}`),
    events: [...c.events].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name}(subject, object, amount, until) on day: ${n}`),
  };
}

/** The answer of memory--rules, or a clause that says what is wrong with the question. */
export function askRules(facts: Facts, input: Record<string, unknown>, now: number): object | string {
  const { zone } = facts;
  const odd = Object.keys(input).find(key => key !== 'conditions' && key !== 'today');
  if (odd) return `${JSON.stringify(odd)} is no argument of this tool: give "conditions" and, if you like, "today"`;
  if (input.conditions !== undefined && typeof input.conditions !== 'string') return '"conditions" must be text';
  let at = now;
  if (input.today !== undefined && input.today !== '') {
    const span = typeof input.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.today) ? factDate(input.today, zone) : 'is no day';
    if (typeof span === 'string') return '"today" must be a day such as 2026-12-10';
    at = span.end - MINUTE;
  }
  const text = input.conditions?.trim() ?? '';
  if (text.length > MAX_CONDITIONS) return `"conditions" is longer than ${MAX_CONDITIONS} characters`;
  const c = at === now ? conclusionsOf(facts, now, /\bnow\b/.test(text) ? 'minute' : undefined) : concludes(facts, facts.rules, at, undefined, Math.max(now, at));
  if (!text) {
    const uses = new Map<string, Set<string>>();
    for (const line of facts.lines) uses.set(line.property, (uses.get(line.property) ?? new Set()).add(line.subject));
    const next = c.reminders.filter(one => one.at > at);
    return {
      ...namesIn(c), facts: [...uses].sort((a, b) => b[1].size - a[1].size).slice(0, 60).map(([property, subjects]) => `value(subject, "${property}", V): ${subjects.size} subjects`),
      reminders_to_come: next.slice(0, MAX_REMINDERS).map(one => `${stamp(one.at, zone)}: ${reminderText(one.tuple)}${one.alarm ? ' (also in quiet hours)' : ''}`),
      ...(next.length > MAX_REMINDERS ? { more_reminders: next.length - MAX_REMINDERS } : {}),
      ...(c.silent.length ? { never_told: c.silent.slice(0, MAX_LISTED).map(({ rule, why }) => cut(`${rule.text} (${rule.page}): ${why}`)) } : {}),
      notice: 'Reminders are worked out for what is known now and for "today" of the rules, so those of later days come later.',
    };
  }
  try {
    const { names, found, leftOut: own } = c.ask(text);
    const answers = fitting(found.slice(0, MAX_ANSWERS).map(tuple => cut(`${names.map((name, i) => `${name} = ${tuple.values[i]?.text}`).join(', ') || 'yes'}${because(tuple)}`)), MAX_ANSWERS);
    return {
      as_of: stamp(at, zone), time_zone: zone, found: found.length, answers,
      notice: `${found.length ? 'Worked out from the rows named after "because". It permits nothing.'
        : 'No rows of memory give this. That is not a no: what was never said or written down is not known.'}${found.length > answers.length ? ` Only ${answers.length} of ${found.length} are shown: ask more narrowly.` : ''}${leftOut(c, own)}`,
    };
  } catch (err) {
    if (!(err instanceof RuleFault)) throw err;
    const { conclusions, events } = namesIn(c);
    return `${err.message}\nConclusions: ${conclusions.slice(0, 30).join('; ') || 'none'}\nEvents: ${events.slice(0, 30).join('; ') || 'none'}`;
  }
}

/** What the opening of a Review says of the rules. */
export interface RulesCatalog {
  /** Events with rows, the most used first, and events that only a rule names. */
  events: string[]; waited: string[];
  rules: string; faults: string[]; contradictions: string[];
}
export function rulesCatalog(facts: Facts, now: number): RulesCatalog {
  const c = conclusionsOf(facts, now);
  const given = new Set(c.rules.filter(({ head }) => head === 'rule' || head === 'starts').map(({ atom }) => atom.name));
  const inRules = new Set(c.rules.flatMap(({ body }) => atomsIn(body)).map(({ name }) => name).filter(name => name !== 'value' && !given.has(name)));
  const plain = (name: string): string => name.replace(/_/g, ' ');
  const text = facts.rules.flatMap(({ id, text: page }) => {
    // With the comments, which say why a rule is so.
    const own = blocksOf(page).flatMap(block => statements(block.text)).map(one => one.trim());
    return own.length ? [`Topic "${titleOf(page) ?? id}" (${id}):\n${own.join('\n')}`] : [];
  }).join('\n');
  return {
    events: [...c.events].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 60).map(([name]) => plain(name)),
    waited: [...inRules].filter(name => !c.events.has(name)).map(plain),
    rules: text.length > MAX_RULES_CHARS ? `${text.slice(0, MAX_RULES_CHARS)}\n(cut here; the rest is on the pages under notes/rules)` : text,
    faults: c.faults.slice(0, MAX_LISTED).map(({ page, line, fault }) => `${page}: ${line} (${fault})`),
    contradictions: c.contradictions.slice(0, MAX_LISTED).map(({ rule, values }) => `${values}, against: ${rule.text}`),
  };
}
