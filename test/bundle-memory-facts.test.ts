import { describe, expect, test } from 'bun:test';
import { dayOf, factDate, factRows, holdsAt, readFacts, FactNames, nameKey, type FactRow } from '../extensions/bundle-memory/facts.js';
import { factLine, factsAnswer, factsCatalog, findFacts, heldText, newFactFault, reviewedThrough } from '../extensions/bundle-memory/facts-read.js';

// Invented agents only.
const HEAD = '| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n';
const table = (...rows: string[]): string => `---\ntype: Memory\ntitle: Facts\ndescription: d\n---\n${HEAD}${rows.join('\n')}\n\nSource: said.\n`;
const read = (zone: string, ...rows: string[]): FactRow[] => {
  const { rows: found, faults } = factRows('notes/facts/main', table(...rows), zone);
  expect(faults).toEqual([]);
  return found;
};
/** The end of a day, or an instant. */
const at = (text: string, zone = 'UTC'): number => {
  const span = factDate(text, zone);
  if (typeof span === 'string') throw new Error(span);
  return span.end > span.start ? span.end - 1 : span.start;
};
const shuffled = <T>(items: readonly T[], seed: number): T[] =>
  items.map((item, i) => ({ item, key: Math.sin(seed * 1000 + i) })).sort((a, b) => a.key - b.key).map(({ item }) => item);

const ROWS = [
  '| X | contact | Marta | 2026-09-01 | | said Olena |', '| X | contact | Ihor | 2026-12-24 | 2027-01-08 | said Marta |', '| X | contact | Olha | 2027-01-02 | | said Marta |',
  '| X | plan | Basic | 2026-09-01 | | said |', '| X | plan | Pro | ≤2026-12-10 | | seen |',
  '| X | limit | 500 | 2026-12-15 | 2026-12-31 | said |', '| X | owner | Petro | 2026-12-01 | | said |', '| X | owner | ? | 2026-12-20 | | said |',
  '| X | tz | a | 2026-12-20T23:30Z | | seen |', '| X | tz | b | 2026-12-21T01:00+02:00 | | seen |',
  '| X | lang | Polish | 2026-09-01 | | guess |', '| X | lang | Czech | 2026-12-01 | | said |',
  '| Harbor | regions | + EU | 2026-09-01 | | seen |', '| Harbor | regions | + US | 2026-11-03 | | seen |', '| Harbor | regions | - EU | 2026-12-01 | | seen |',
  '| AT-41 | status | in review | 2026-12-20 | | seen |', '| AT-41 | status | done | 2026-12-22 | | seen |',
  '| Atlas staging | owner | Oleh | 2026-09-01 | | said |', '| Atlas staging | owner | — | 2026-12-01 | | said |',
  '| internet | price | 300 | 2026-02-01 | | seen |', '| internet | price | 360 | 2027-02-01 | | seen |',
];
const ASKED: Array<[string, string, string, string]> = [
  ['X', 'contact', '2026-12-01', 'Marta'], ['X', 'contact', '2027-01-05', 'Ihor'], ['X', 'contact', '2027-01-08', 'Ihor'], ['X', 'contact', '2027-01-09', 'Olha'],
  ['X', 'plan', '2026-12-05', 'Basic'], ['X', 'plan', '2026-12-28', 'Pro'], ['X', 'plan', '2026-08-01', 'not known for this time'],
  ['X', 'limit', '2026-12-31', '500'], ['X', 'limit', '2027-01-05', '500 until 2026-12-31, after that not known'],
  ['X', 'owner', '2026-12-28', 'changed, and to what is not known'], ['X', 'tz', '2026-12-28', 'a'],
  ['X', 'lang', '2026-10-01', 'a guess: Polish'], ['X', 'lang', '2026-12-28', 'Czech'],
  ['Harbor', 'regions', '2026-11-20', 'EU, US'], ['Harbor', 'regions', '2026-12-28', 'US'],
  ['AT-41', 'status', '2026-12-21T12:00Z', 'in review'], ['AT-41', 'status', '2026-12-28', 'done'],
  ['Atlas staging', 'owner', '2026-12-28', 'none (it ended)'], ['internet', 'price', '2026-12-28', '300'], ['internet', 'price', '2027-02-01', '360'],
];

describe('what holds', () => {
  const answers = (rows: readonly string[]) => {
    const { lines } = readFacts([{ id: 'notes/facts/main', text: table(...rows) }], 'UTC');
    return ASKED.map(([subject, property, day]) => {
      const line = lines.find(l => l.subject === subject && l.property === property)!;
      return heldText(holdsAt(line.rows, at(day)));
    });
  };
  test('the latest row that covers the moment, by its date', () => {
    expect(answers(ROWS)).toEqual(ASKED.map(([, , , wanted]) => wanted));
  });
  test('in whatever order the rows were written', () => {
    for (let seed = 1; seed <= 200; seed++) expect(answers(shuffled(ROWS, seed))).toEqual(ASKED.map(([, , , wanted]) => wanted));
  });
  test('the ordinary value after an exception is the one that changed meanwhile', () => {
    const [line] = readFacts([{ id: 'notes/facts/main', text: table(...ROWS.slice(0, 3)) }], 'UTC').lines;
    expect(factLine(line!, at('2027-01-05'))).toBe(
      'X | contact | Ihor since 2026-12-24, until 2027-01-08 | said Marta | after that again: Olha | before: Marta from 2026-09-01');
  });
  test('two values of one time are both given, with who said them', () => {
    const rows = read('UTC', '| A | s | on | 2026-12-01 | | said Ada |', '| A | s | off | 2026-12-01T10:00Z | | seen |');
    const held = holdsAt(rows, at('2026-12-02'));
    expect(held.kind).toBe('conflict');
    expect(heldText(held)).toBe('not settled: on from 2026-12-01 (said Ada) or off from 2026-12-01T10:00Z (seen)');
  });
  test('the same value twice is no conflict, whatever its case', () => {
    expect(heldText(holdsAt(read('UTC', '| A | s | On | 2026-12-01 | | said |', '| A | s | on | 2026-12-01 | | seen |'), at('2026-12-02')))).toBe('On');
  });
  test('a set beside a single value is not settled, and an end ends a set', () => {
    expect(holdsAt(read('UTC', '| A | s | + x | 2026-12-01 | | said |', '| A | s | y | 2026-12-02 | | said |'), at('2026-12-03')).kind).toBe('conflict');
    const rows = read('UTC', '| A | s | + x | 2026-12-01 | | said |', '| A | s | — | 2026-12-02 | | said |', '| A | s | + z | 2026-12-04 | | said |');
    expect(heldText(holdsAt(rows, at('2026-12-03')))).toBe('none (all were removed)');
    expect(heldText(holdsAt(rows, at('2026-12-05')))).toBe('z');
  });
  test('a guess never covers what was said, and a later one is shown beside it', () => {
    const { lines } = readFacts([{ id: 'notes/facts/main', text: table('| A | s | on | 2026-12-01 | | said Ada |', '| A | s | off | 2026-12-09 | | guess |') }], 'UTC');
    expect(factLine(lines[0]!, at('2026-12-10'))).toBe('A | s | on since 2026-12-01 | said Ada | a later guess: off from 2026-12-09');
  });
});

describe('dates', () => {
  test('a day is a day of the zone, the change of the clocks included', () => {
    expect(factDate('2026-12-10', 'Europe/Kyiv')).toEqual({ start: Date.parse('2026-12-09T22:00Z'), end: Date.parse('2026-12-10T22:00Z') });
    expect(factDate('2026-03-29', 'Europe/Kyiv')).toEqual({ start: Date.parse('2026-03-28T22:00Z'), end: Date.parse('2026-03-29T21:00Z') });
    expect(factDate('2026-10-25', 'Europe/Kyiv')).toEqual({ start: Date.parse('2026-10-24T21:00Z'), end: Date.parse('2026-10-25T22:00Z') });
    expect(factDate('2026-03-08', 'America/New_York')).toEqual({ start: Date.parse('2026-03-08T05:00Z'), end: Date.parse('2026-03-09T04:00Z') });
    expect(dayOf(Date.parse('2026-12-09T22:00Z'), 'Europe/Kyiv')).toBe('2026-12-10');
  });
  test('what is no date is named', () => {
    for (const [text, why] of [['yesterday', 'is not a date'], ['2026-02-30', 'does not exist'], ['2026-13-01', 'does not exist'],
      ['2026-12-10T14:00', 'no zone'], ['2026-12-10T25:00Z', 'does not exist'], ['10.12.2026', 'is not a date']]) {
      expect(factDate(text!, 'UTC')).toContain(why!);
    }
  });
});

describe('rows', () => {
  const faults = (row: string) => factRows('notes/facts/main', table(row), 'UTC').faults.map(({ fault }) => fault);
  test('a row that is none is named with the reason, and the others stay', () => {
    const { rows, faults: bad } = factRows('notes/facts/main', table('| A | s | on | soon | | said |', '| A | s | on | 2026-12-01 | | said |'), 'UTC');
    expect(rows).toHaveLength(1);
    expect(bad).toEqual([{ page: 'notes/facts/main', line: '| A | s | on | soon | | said |', fault: expect.stringContaining('its from "soon" is not a date') }]);
    expect(faults('| A | s | | 2026-12-01 | | said |')).toEqual(['it has no value']);
    expect(faults('| A | s | on | 2026-12-01 | | Ada |')[0]).toContain('its basis');
    expect(faults('| A | s | on | 2026-12-05 | 2026-12-01 | said |')).toEqual(['its to is before its from']);
    expect(faults(`| A | s | ${'x'.repeat(201)} | 2026-12-01 | | said |`)[0]).toContain('longer than 200');
    expect(faults('| A | s | a | b | 2026-12-01 | | said |')[0]).toContain('more cells');
  });
  test('columns go by name, others are let be, and a bar in a cell is written with a backslash', () => {
    const text = '| From | Subject | Note | Property | Value | Basis |\n|---|---|---|---|---|---|\n| 2026-12-01 | A | n | s | a \\| b | seen |\n';
    expect(factRows('notes/facts/main', text, 'UTC').rows).toMatchObject([{ subject: 'A', property: 's', value: 'a | b', to: '' }]);
  });
  test('another table, a fenced one and prose are text', () => {
    const text = `| a | b |\n| --- | --- |\n| 1 | 2 |\n\n\`\`\`\n${HEAD}| A | s | on | never | | x |\n\`\`\`\nSubject | property\n`;
    expect(factRows('notes/facts/main', text, 'UTC')).toEqual({ rows: [], faults: [] });
  });
  test('only a fault the page did not have before is refused', () => {
    const facts = { timeZone: 'UTC' };
    const old = table('| A | s | on | soon | | said |');
    expect(newFactFault('notes/facts/main', old, old, facts)).toBeNull();
    expect(newFactFault('notes/facts/main', old, undefined, facts)?.fault).toContain('not a date');
    expect(newFactFault('notes/a', old, undefined, facts)).toBeNull();
    expect(newFactFault('notes/facts/names', old, undefined, facts)).toBeNull();
  });
});

describe('names', () => {
  test('other words for a name mean it, in a chain too, and never lead round', () => {
    const names = new FactNames('- status: state, «стан»\n- стан: становище\n- становище: status\n- a: b\n- b: a\n');
    expect(['Status', 'STATE', 'стан', 'становище'].map(name => names.key(name))).toEqual(['status', 'status', 'status', 'status']);
    expect(names.key('b')).toBe('a');
    expect(names.also('status')).toEqual(['state', 'стан', 'становище']);
  });
  test('rows of two spellings are one fact', () => {
    const { lines } = readFacts([
      { id: 'notes/facts/names', text: '- status: state\n- Harbor: Harbor Freight Ltd' },
      { id: 'notes/facts/main', text: table('| Harbor | status | on | 2026-12-01 | | said |', '| harbor freight ltd | State | off | 2026-12-05 | | said |') },
    ], 'UTC');
    expect(lines).toHaveLength(1);
    expect(factLine(lines[0]!, at('2026-12-06'))).toBe('Harbor | status | off since 2026-12-05 | said | before: on from 2026-12-01');
  });
  test('one key for an apostrophe of any kind', () => expect(nameKey("пам'ять")).toBe(nameKey('Пам’ять')));
});

describe('what a search finds', () => {
  const pages = [{ id: 'notes/facts/main', text: table(...ROWS,
    '| Соня | алергія | + горіхи | 2024-05-01 | | said Марія |', '| Соня | алергія | + полуниця | 2024-05-01 | | said Марія |', '| Соня | алергія | - полуниця | 2026-12-03 | | said Марія |',
    '| Соня | гурток у середу | плавання 17:00 | 2026-09-01 | | said Марія |', '| Олена (лікар) | телефон | кабінет 12 | 2026-01-01 | | seen |',
    '| Олена (бухгалтер) | телефон | кабінет 3 | 2026-01-01 | | seen |') }, { id: 'notes/facts/names', text: '- Соня: Софійка\n- price: ціна, тариф\n- internet: інтернет вдома' }];
  const facts = readFacts(pages, 'UTC');
  const found = (text: string) => findFacts(facts, text).found.map(({ subject, property }) => `${subject}/${property}`);
  test('the subject in any form of its name or by another word for it', () => {
    expect(found('що не можна Соні?')).toEqual(['Соня/алергія', 'Соня/гурток у середу']);
    expect(found('алергія в Софійки')[0]).toBe('Соня/алергія');
    expect(found('AT-41')).toEqual(['AT-41/status']);
    expect(found("Harbor's regions")).toEqual(['Harbor/regions']);
    expect(found('ціна інтернету вдома')).toEqual(['internet/price']);
  });
  test('one of two with one name: both', () => expect(found('кабінет Олени').sort()).toEqual(['Олена (бухгалтер)/телефон', 'Олена (лікар)/телефон']));
  test('without the subject, by what the row says', () => {
    expect(found('who has nuts or горіхи')).toEqual(['Соня/алергія']);
    expect(found('staging owner')[0]).toBe('Atlas staging/owner');
  });
  test('nothing where nothing fits', () => {
    expect(found('how is the weather')).toEqual([]);
    expect(factsAnswer(pages, 'how is the weather', { timeZone: 'UTC' }, 0)).toEqual({});
  });
  test('the answer tells the day it is for, the pages and how far memory reaches', () => {
    expect(factsAnswer(pages, 'Harbor', { timeZone: 'UTC' }, at('2026-12-28'), '2026-12-27 18:00 UTC')).toEqual({
      facts: ['Harbor | regions | US | seen | changes: + EU from 2026-09-01; + US from 2026-11-03; - EU from 2026-12-01'],
      facts_notice: expect.stringMatching(/2026-12-28, UTC.*notes\/facts\/main.*through 2026-12-27 18:00 UTC/),
    });
  });
  test('the newest record by name', () => {
    expect(reviewedThrough(['notes/timeline/2026-12/20261216t141502z-to-20261216t183000z-idle-3f9c0a1b2c4d',
      'notes/timeline/2026-12/20261210t141502z-to-20261211t183000z-gap-3f9c0a1b2c4d'])).toBe('2026-12-16 18:30 UTC');
    expect(reviewedThrough([])).toBeUndefined();
  });
  test('the names for a Review, the most used first', () => {
    expect(factsCatalog(pages, { timeZone: 'UTC' })).toMatchObject({ pages: ['notes/facts/main'], faults: [] });
    expect(factsCatalog(pages, { timeZone: 'UTC' }).subjects[0]).toBe('X');
  });
});
