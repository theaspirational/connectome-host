/**
 * memory--facts (the `facts` option): exact questions about the facts, beside the search, which finds them by words. Everything
 * here is a pure function of the facts and the arguments.
 */
import type { ToolDefinition } from '@animalabs/agent-framework';
import { dayOf, factDate, holdsAt, nameKey, type FactLine, type FactRow, type Facts, type Held } from './facts.js';
import { factLine, findFacts, heldText } from './facts-read.js';

export const FACTS_TOOL_NAME = 'facts';
const MAX_LINES = 40;
const MAX_ROWS = 200;
const MAX_NEAR = 10;

export const FACTS_TOOL: ToolDefinition = {
  name: FACTS_TOOL_NAME,
  description:
    'Facts of your memory by their exact names: values that change, each with the day it began to hold and who said it. Give a subject, a property, a value, or ' +
    'several of them; a name counts with every word that memory takes for the same. With a subject and a property you get every value there ever was, the oldest first. ' +
    '`on` asks what held on that day and not now. A value alone finds whatever has it ("who is the contact Ihor of?"). To find a fact by words, or when you do not ' +
    'know how it is named, search with memory--okfy_query. What is not here is not known to memory, which does not mean no.',
  inputSchema: {
    type: 'object',
    properties: {
      subject: { type: 'string', description: 'Whom or what the fact is about, as a search names it.' },
      property: { type: 'string', description: 'Which of its values, as a search names it.' },
      value: { type: 'string', description: 'Only facts with this value: held on the day asked about, or, with `history`, ever.' },
      on: { type: 'string', description: 'A day (2026-03-01) or a moment with its zone (2026-03-01T14:00+02:00). Without it: now.' },
      history: { type: 'boolean', description: 'true: every value with its dates also where several facts are found.' },
    },
  },
};

const full = (row: FactRow): string => `${row.value} | from ${row.from}${row.to ? ` to ${row.to}` : ''} | ${row.basis}`;

/** The answer, or a clause that says what is wrong with the arguments. */
export function askFacts(facts: Facts, input: Record<string, unknown>, now: number): object | string {
  const odd = Object.keys(input).find(name => !['subject', 'property', 'value', 'on', 'history'].includes(name));
  if (odd !== undefined) return `unknown argument ${JSON.stringify(odd)}`;
  const wrong = Object.entries(input).find(([name, given]) => given !== undefined && given !== null && typeof given !== (name === 'history' ? 'boolean' : 'string'));
  if (wrong) return `${wrong[0]} must be ${wrong[0] === 'history' ? 'true or false' : 'text in quotes'}`;
  const text = (name: string): string | undefined => typeof input[name] === 'string' && input[name].trim() ? input[name].trim() : undefined;
  const [subject, property, value, on] = [text('subject'), text('property'), text('value'), text('on')];
  if (subject === undefined && property === undefined && value === undefined) return 'give a subject, a property or a value';
  const span = on === undefined ? { start: now, end: now } : factDate(on, facts.zone);
  if (typeof span === 'string') return `on: ${span}`;
  const day = span.end > span.start;
  // Of a day: as things stood when it was over, and each way they stood in it.
  const at = day ? span.end - 1 : span.start;
  const inDay = (line: FactLine): Held[] => !day ? [holdsAt(line.rows, at)] : [...new Set([span.start, at, ...line.rows.flatMap(row => [row.at.start, (row.until?.end ?? 0) + 1])])]
    .filter(moment => moment >= span.start && moment <= at).sort((a, b) => a - b).map(moment => holdsAt(line.rows, moment));
  const every = input.history === true;
  const named = (names: readonly string[], asked: string | undefined): boolean => asked === undefined || names.some(name => nameKey(name) === nameKey(asked));
  const has = (row: { value: string }): boolean => nameKey(row.value.replace(/^[+-]\s+/, '')) === nameKey(value!.replace(/^[+-]\s+/, ''));
  const about = facts.lines.filter(line => named(line.subjectNames, subject) && named(line.propertyNames, property));
  const found = about.filter(line => value === undefined || (every ? line.rows.some(has) : inDay(line).some(({ kind, values }) => kind !== 'lapsed' && values.some(one => has({ value: one })))));
  const whole = every || (subject !== undefined && property !== undefined);
  let room = MAX_ROWS;
  const told = found.slice(0, MAX_LINES).map((line: FactLine) => {
    const rows = whole ? line.rows.slice(-Math.max(1, room)) : [];
    room -= rows.length;
    const held = holdsAt(line.rows, at);
    const after = heldText(held);
    const before = day ? heldText(holdsAt(line.rows, span.start - 1)) : after;
    const during = [...new Set([...inDay(line).map(heldText), after])];
    return {
      fact: on === undefined ? factLine(line, now, 0) : `${line.subject} | ${line.property} | ${after}`,
      ...(before !== after ? { until_that_day: before } : {}),
      ...(during.length > 1 ? { during_that_day: during } : {}),
      ...(on !== undefined && held.changedBy ? { may_have_changed_by_then: `it changed no later than ${held.changedBy}, and the day is not known` } : {}),
      ...(whole ? { history: rows.map(full), ...(rows.length < line.rows.length ? { older: line.rows.length - rows.length } : {}) } : {}),
    };
  });
  const near = (asked: string | undefined, names: (line: FactLine) => string): string[] => asked === undefined ? []
    : [...new Set(findFacts(facts, asked, 50).found.map(names))].slice(0, MAX_NEAR);
  return {
    on: on ?? dayOf(now, facts.zone), time_zone: facts.zone, facts: told,
    ...(found.length > told.length ? { more: found.length - told.length } : {}),
    ...(found.length ? {} : {
      ...(about.length && (subject !== undefined || property !== undefined) ? { notice: 'These facts are known, with other values.', known: about.slice(0, MAX_NEAR).map(line => factLine(line, at, 0)) } : {
        notice: 'No fact has these names. That does not mean no: it may be under another name, or not known to memory.',
        near_subjects: near(subject ?? value, line => line.subject), near_properties: near(property, line => line.property) }),
    }),
  };
}
