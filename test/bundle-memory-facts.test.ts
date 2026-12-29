import { describe, expect, test } from 'bun:test';
import { dayOf, factDate, factRows, holdsAt, readFacts, FactNames, nameKey, type FactRow } from '../extensions/bundle-memory/facts.js';
import { factLine, factsAnswer, factsCatalog, findFacts, heldText, reviewedThrough } from '../extensions/bundle-memory/facts-read.js';
import { faultsText, givenFaults, parseGivenFacts, writeFacts, FACTS_PAGE_BYTES, type GivenFacts } from '../extensions/bundle-memory/facts-write.js';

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
    expect(factsCatalog(pages, { timeZone: 'UTC' }, at('2026-12-28'))).toMatchObject({ faults: [], open: [] });
    expect(factsCatalog(pages, { timeZone: 'UTC' }, at('2026-12-28')).subjects[0]).toBe('X');
  });
  test('two values of one time are named for the Review that tidies', () => {
    const open = [{ id: 'notes/facts/main', text: table('| A | s | on | 2026-12-01 | | said Ada |', '| A | s | off | 2026-12-01 | | seen |') }];
    expect(factsCatalog(open, { timeZone: 'UTC' }, at('2026-12-02')).open).toEqual(['A | s: on from 2026-12-01 (said Ada) or off from 2026-12-01 (seen)']);
  });
});

describe('what the Host writes', () => {
  type Pages = Array<{ id: string; text: string }>;
  const row = (subject: string, property: string, value: string, from: string, more: object = {}) => ({ subject, property, value, from, to: '', basis: 'said Ada', ...more });
  const give = (facts: GivenFacts['facts'], names: GivenFacts['names'] = []): GivenFacts => ({ facts, names });
  const put = (pages: Pages, given: GivenFacts, limit?: number) => {
    const done = writeFacts(given, pages, 'UTC', limit);
    const after = new Map(pages.map(({ id, text }) => [id, text]));
    for (const { id, mode, content } of done.writes) {
      expect(mode).toBe(after.has(id) ? 'update' : 'create');
      after.set(id, content);
    }
    return { ...done, pages: [...after].map(([id, text]) => ({ id, text })) };
  };
  const said = (pages: Pages, subject: string, property: string, day: string) => {
    const names = new FactNames(pages.find(({ id }) => id === 'notes/facts/names')?.text ?? '');
    const line = readFacts(pages, 'UTC').lines.find(l => names.key(l.subject) === names.key(subject) && names.key(l.property) === names.key(property));
    return line && heldText(holdsAt(line.rows, at(day)));
  };

  test('the form of what a decision gives', () => {
    expect(parseGivenFacts(undefined, null)).toBeUndefined();
    expect(parseGivenFacts([], [])).toBeUndefined();
    expect(parseGivenFacts('x', null)).toContain('"facts" must be');
    expect(parseGivenFacts([], [3])).toContain('"names" must be');
    expect(parseGivenFacts(Array.from({ length: 251 }, () => ({})), null)).toContain('251 rows');
    expect(parseGivenFacts([{ subject: ' A\nb ', property: 'n', value: 5, from: '2026-12-01', basis: 'said' }], [{ name: 'A b', also: 'AB' }])).toEqual({
      facts: [{ subject: 'A b', property: 'n', value: '5', from: '2026-12-01', to: '', basis: 'said' }], names: [{ name: 'A b', also: ['AB'] }] });
    const removal = [{ ...row('A', 's', 'on', '2026-12-01'), remove: true }];
    expect(parseGivenFacts(removal, null)).toMatchObject({ facts: [{ remove: true }] });
    expect(parseGivenFacts(removal, null, true)).toBeUndefined();
  });
  test('the first rows make a page that every row can be read from', () => {
    const { pages, added } = put([], give([row('A', 's', 'a | b \\ c', '2026-12-01'), row('B', 'лимит', '— ', '2026-12-02', { basis: 'seen' })], [{ name: 's', also: ['state', 'стан'] }]));
    expect(added).toBe(2);
    expect(pages.map(({ id }) => id).sort()).toEqual(['notes/facts/main', 'notes/facts/names']);
    expect(readFacts(pages, 'UTC').faults).toEqual([]);
    expect(said(pages, 'A', 'стан', '2026-12-03')).toBe('a | b \\ c');
  });
  test('a change is one line more, beside the other rows of its subject; nothing else moves', () => {
    const text = `${table('| A | s | on | 2026-12-01 | | said |', '| B | s | on | 2026-12-01 | | said |')}`;
    const { pages } = put([{ id: 'notes/facts/main', text }], give([row('a', 's', 'off', '2026-12-05')]));
    const lines = pages[0]!.text.split('\n');
    const at = lines.indexOf('| a | s | off | 2026-12-05 |  | said Ada |');
    expect(lines[at - 1]).toBe('| A | s | on | 2026-12-01 | | said |');
    lines.splice(at, 1);
    expect(lines.join('\n')).toBe(text);
  });
  test('a table of a person\'s own columns keeps them', () => {
    const text = '# F\n\n| from | note | subject | property | value | basis |\n|---|---|---|---|---|---|\n| 2026-12-01 | n | A | s | on | said |\n';
    expect(put([{ id: 'notes/facts/own', text }], give([row('A', 's', 'off', '2026-12-05')])).pages[0]!.text).toContain('| 2026-12-05 |  | A | s | off | said Ada |');
  });
  test('a row that is there is not written again; one that says a value again is, and the search tells since when it holds', () => {
    const start = put([], give([row('A', 's', 'on', '2026-12-01')])).pages;
    for (const again of [row('A', 's', 'On', '2026-12-01'), row('a', 's', 'on', '2026-12-01', { basis: 'guess' })]) {
      expect(put(start, give([again]))).toMatchObject({ writes: [], known: 1, added: 0 });
    }
    for (const news of [row('A', 's', 'on', '2026-11-01'), row('A', 's', 'on', '2026-12-09', { to: '2026-12-10' }), row('A', 's', '+ x', '2026-12-09')]) expect(put(start, give([news])).added).toBe(1);
    // A guess gives way to what was said, and a value that comes back is a change.
    const guessed = put([], give([row('A', 's', 'on', '2026-12-01', { basis: 'guess' })])).pages;
    expect(said(put(guessed, give([row('A', 's', 'on', '2026-12-03')])).pages, 'A', 's', '2026-12-04')).toBe('on');
    const [again, late] = [row('A', 's', 'on', '2026-12-20'), row('A', 's', 'off', '2026-12-10')];
    const told = (pages: Pages) => factLine(readFacts(pages, 'UTC').lines[0]!, at('2026-12-21'));
    expect(told(put(start, give([again])).pages)).toBe('A | s | on since 2026-12-01 | said Ada');
    // In whatever order the two are told.
    for (const [first, second] of [[again, late], [late, again]] as const) {
      expect(told(put(put(start, give([first])).pages, give([second])).pages)).toBe('A | s | on since 2026-12-20 | said Ada | before: off from 2026-12-10; on from 2026-12-01');
    }
  });
  test('a row that was never true goes, by any of its names; one that cannot be read is left out', () => {
    const start = put([], give([row('A', 's', 'on', '2026-12-01'), row('A', 's', 'off', '2026-12-10')], [{ name: 's', also: ['state'] }])).pages;
    const { pages, removed, unusable } = put(start, give([row('A', 'state', 'off', '2026-12-10', { remove: true }), row('A', 's', 'x', 'soon'), row('A', 's', 'z', '2026-01-01', { remove: true })]));
    expect([removed, unusable]).toEqual([1, 2]);
    expect(said(pages, 'A', 's', '2026-12-28')).toBe('on');
  });
  test('names: one line for a name, new words join it, no word is taken from another name', () => {
    const start = put([], give([], [{ name: 'A', also: ['Alpha'] }, { name: 'B', also: ['Beta'] }])).pages;
    const { pages } = put(start, give([], [{ name: 'Alpha', also: ['A1', 'alpha', 'Beta', 'x, y'] }, { name: 'C', also: ['C'] }]));
    expect(pages[0]!.text.split('\n').filter(l => l.startsWith('- '))).toEqual(['- A: Alpha, A1', '- B: Beta']);
    expect(put(pages, give([], [{ name: 'A', also: ['A1'] }])).writes).toEqual([]);
  });
  test('what a Review is asked to look at again', () => {
    const pages = put([], give([row('A', 's', 'on', '2026-12-01')])).pages;
    const told = (...facts: GivenFacts['facts']) => faultsText(givenFaults(give(facts), pages, 'UTC'));
    expect(told(row('A', 's', 'off', '2026-12-02'))).toBeNull();
    expect(told(row('A', 's', 'x', 'soon'))).toContain('A | s | x | soon: its from "soon" is not a date');
    expect(told(row('A', 's', 'z', '2026-12-01', { remove: true }))).toContain('no such row');
    expect(told(row('A', 's', 'off', '2026-12-01'))).toContain('A | s | off | 2026-12-01 AND A | s | on | 2026-12-01');
    expect(told(row('A', 's', 'off', '2026-12-01'), row('A', 's', 'on', '2026-12-01', { remove: true }))).toBeNull();
    // One time beside a day without one settles nothing; both with their times do.
    expect(told(row('A', 's', 'off', '2026-12-01T10:00Z'))).toContain('two values of one time');
    expect(told(row('A', 's', 'on', '2026-12-01', { remove: true }), row('A', 's', 'on', '2026-12-01T08:00Z'), row('A', 's', 'off', '2026-12-01T10:00Z'))).toBeNull();
    expect(told(row('A', 's', '+ x', '2026-12-05'))).toContain('two values of one time');
    expect(told(row('A', 's', 'off', '2026-12-05'), row('A', 's', 'on', '2026-12-05'))).toContain('two values of one time');
    expect(told(row('A', 's', 'x', '2026-12-05', { basis: `said ${'x'.repeat(200)}` }))).toContain('its basis is longer than 200');
    expect(told(row('A', 'regions', '+ US', '2026-12-01'), row('A', 'regions', '+ EU', '2026-12-01'))).toBeNull();
    expect(told(row('A', 's', 'off', '2026-12-01', { basis: 'guess' }))).toBeNull();
    expect(told(row('A', 's', 'off', '2026-12-01', { to: '2026-12-02' }))).toBeNull();
  });
  test('pages fill up and divide: every row stays readable once, no page passes its size, a subject keeps together', () => {
    const random = (seed: number) => () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (const limit of [undefined, 1500]) {
      const next = random(7);
      let pages: Pages = [];
      const truth = new Map<string, string>();
      for (let day = 1; day <= 120; day++) {
        const date = new Date(Date.UTC(2026, 0, day)).toISOString().slice(0, 10);
        const facts = Array.from({ length: 5 }, () => row(`Клієнт ${Math.floor(next() * (limit ? 12 : 60))}`, ['plan', 'contact', 'limit'][Math.floor(next() * 3)]!, `v${Math.floor(next() * 1000)}`, date));
        const once = facts.filter((fact, i) => !facts.slice(0, i).some(other => other.subject === fact.subject && other.property === fact.property));
        for (const fact of once) truth.set(`${fact.subject}/${fact.property}`, fact.value);
        pages = put(pages, give(once), limit).pages;
      }
      const { lines, faults } = readFacts(pages, 'UTC');
      expect(faults).toEqual([]);
      expect(new Map(lines.map(line => [`${line.subject}/${line.property}`, heldText(holdsAt(line.rows, at('2026-12-31')))]))).toEqual(truth);
      const rows = lines.flatMap(line => line.rows.map(r => `${r.subject}/${r.property}/${r.from}`));
      expect(new Set(rows).size).toBe(rows.length);
      expect(pages.length).toBeGreaterThan(2);
      for (const { text } of pages) expect(Buffer.byteLength(text)).toBeLessThanOrEqual(limit ?? FACTS_PAGE_BYTES);
      const homes = new Map<string, Set<string>>();
      for (const line of lines) for (const r of line.rows) homes.set(line.subject, (homes.get(line.subject) ?? new Set()).add(r.page));
      if (!limit) expect(Math.max(...[...homes.values()].map(({ size }) => size))).toBeLessThanOrEqual(2);
    }
  });
  test('the page that takes a subject is written before the one that gives it away', () => {
    const filled = put([], give(Array.from({ length: 30 }, (_, i) => row(`S${i % 6}`, `p${i}`, 'x'.repeat(20), '2026-12-01'))), 2500).pages;
    const { writes } = put(filled, give(Array.from({ length: 6 }, (_, i) => row('S1', `q${i}`, 'y'.repeat(40), '2026-12-02'))), 2500);
    const giver = writes.findIndex(({ id }) => id === filled[0]!.id);
    expect(writes.length).toBeGreaterThan(1);
    expect(giver).toBe(writes.length - 1);
  });
  test('a person\'s own page: nothing goes into an example, an exception goes into no table without a "to", no column is lost', () => {
    const fenced = `# How to\n\n\`\`\`\n${HEAD}| X | s | on | 2026-01-01 | | said |\n\`\`\`\n`;
    for (const text of [fenced, `# Open\n\`\`\`\n${HEAD}`]) {
      const { pages } = put([{ id: 'notes/facts/how-to', text }], give([row('A', 's', 'on', '2026-12-01')]));
      expect(pages[0]!.text).toBe(text);
      expect(said(pages, 'A', 's', '2026-12-02')).toBe('on');
    }
    const five = '| subject | property | value | from | basis |\n| --- | --- | --- | --- | --- |\n| A | contact | Marta | 2026-12-01 | said |\n';
    const { pages } = put([{ id: 'notes/facts/five', text: five }], give([row('A', 'contact', 'Ihor', '2026-12-24', { to: '2027-01-08' })]));
    expect([said(pages, 'A', 'contact', '2027-01-01'), said(pages, 'A', 'contact', '2027-02-01')]).toEqual(['Ihor', 'Marta']);
    const noted = `| subject | property | value | from | to | basis | note |\n| --- | --- | --- | --- | --- | --- | --- |\n| A | s | on | 2026-12-01 | | said | keep |\n${'| B | s | on | 2026-12-01 | | said | b |\n'.repeat(5)}`;
    const divided = put([{ id: 'notes/facts/noted', text: noted }], give([row('A', 's', 'off', '2026-12-05')]), Buffer.byteLength(noted) + 5);
    expect(divided.pages[0]!.text).toBe(noted);
    expect(said(divided.pages, 'A', 's', '2026-12-06')).toBe('off');
  });
  test('"remove" takes the row it names: by its "to", and one that cannot be read too', () => {
    const both = put([], give([row('A', 'c', 'Ihor', '2026-12-24', { to: '2027-01-08' }), row('A', 'c', 'Ihor', '2026-12-24'), row('A', 'c', 'Marta', '2026-12-01')])).pages;
    const gone = (more: object) => put(both, give([row('A', 'c', 'Ihor', '2026-12-24', { remove: true, ...more })]));
    expect([gone({ to: '2027-01-08' }).removed, said(gone({ to: '2027-01-08' }).pages, 'A', 'c', '2027-02-01')]).toEqual([1, 'Ihor']);
    expect([gone({}).removed, said(gone({}).pages, 'A', 'c', '2027-02-01'), said(gone({}).pages, 'A', 'c', '2027-01-01')]).toEqual([1, 'Marta', 'Ihor']);
    const wrong = [{ id: 'notes/facts/main', text: table('| A | s | on | soon | | said |') }];
    const removal = give([{ subject: 'A', property: 's', value: 'on', from: 'soon', to: '', basis: 'said', remove: true }]);
    expect(faultsText(givenFaults(removal, wrong, 'UTC'))).toBeNull();
    expect(readFacts(put(wrong, removal).pages, 'UTC').faults).toEqual([]);
    const barred = [{ id: 'notes/facts/main', text: table('| A | s | a | b | 2026-12-01 | | said |') }];
    expect(put(barred, give([row('A', 's', 'a | b', '2026-12-01', { basis: 'said', remove: true })])).removed).toBe(1);
    const twice = row('A', 'c', 'Ihor', '2026-12-24', { remove: true });
    expect(put(both, give([twice, { ...twice, subject: 'a' }])).removed).toBe(1);
    expect(parseGivenFacts([{ ...row('A', 's', 'on', '2026-12-01'), remove: 'yes' }], null)).toContain('"remove"');
  });
  test('words are kept as the names page reads them, and only so many', () => {
    const names = (pages: Pages, also: string[]) => put(pages, give([], [{ name: 'lang', also }].map(entry => (parseGivenFacts(null, [entry]) as GivenFacts).names[0]!)));
    const once = names([], ['C*', '"see"', ...Array.from({ length: 30 }, (_, i) => `w${i}`)]);
    expect(names(once.pages, ['C*', '"see"']).writes).toEqual([]);
    expect(new FactNames(once.pages[0]!.text).also('lang')).toHaveLength(20);
  });
  test('after each write alone no row that was there is gone', () => {
    let pages: Pages = [];
    const rowsOf = (all: Pages) => new Set(readFacts(all, 'UTC').lines.flatMap(l => l.rows.map(r => `${r.subject}|${r.property}|${r.value}`)));
    let n = 0;
    for (let i = 0; i < 16; i++) {
      const before = rowsOf(pages);
      const { writes, pages: after } = put(pages, give(Array.from({ length: 60 }, () => row(`Customer ${(n * 7919) % 120}`, `p${n % 5}`, `value ${n++}`, '2026-12-01'))));
      const so = new Map(pages.map(({ id, text }) => [id, text]));
      for (const { id, content } of writes) {
        so.set(id, content);
        const now = rowsOf([...so].map(([id, text]) => ({ id, text })));
        expect([...before].filter(one => !now.has(one))).toEqual([]);
      }
      pages = after;
    }
    expect(pages.length).toBeGreaterThan(5);
  });
  test('what is asked, and what is not, where exceptions and sets meet ordinary values', () => {
    const asked = (there: GivenFacts['facts'], ...given: GivenFacts['facts']) => givenFaults(give(given), put([], give(there)).pages, 'UTC').open.length;
    expect(asked([row('A', 's', 'x', '2026-12-01', { to: '2026-12-31' }), row('A', 's', 'b', '2026-12-10')], row('A', 's', 'c', '2026-12-10'))).toBe(1);
    expect(asked([row('A', 's', '+ EU', '2026-12-01')], row('A', 's', 'PL', '2026-11-01'))).toBe(1);
    expect(asked([row('A', 's', '+ EU', '2026-12-01')], row('A', 's', 'closed', '2026-12-24', { to: '2027-01-08' }))).toBe(0);
    expect(asked([row('A', 's', 'b', '2026-12-01')], row('A', 's', 'c', '2026-11-01'), row('A', 's', 'd', '2026-12-05'))).toBe(0);
    const set = put([], give([row('A', 's', '+ EU', '2026-12-01'), row('A', 's', 'closed', '2026-12-24', { to: '2027-01-08' })])).pages;
    expect([said(set, 'A', 's', '2026-12-25'), said(set, 'A', 's', '2027-01-09')]).toEqual(['closed', 'EU']);
  });
  test('the search tells since when in any order of the rows, and no guess of what was said since', () => {
    const told = (...rows: string[]) => factLine(readFacts([{ id: 'notes/facts/main', text: table(...rows) }], 'UTC').lines[0]!, at('2026-12-12'));
    const [on, off, later, guess] = ['| A | s | on | 2026-12-01 | | said |', '| A | s | off | 2026-12-01 | | said |', '| A | s | on | 2026-12-10 | | said |', '| A | s | on | 2026-12-10 | | guess |'];
    expect(told(on!, off!, later!)).toStartWith('A | s | on since 2026-12-10 | said | before: ');
    expect(told(off!, on!, later!)).toStartWith('A | s | on since 2026-12-10 | said | before: ');
    expect(told(on!, guess!)).toBe('A | s | on since 2026-12-01 | said');
    expect(told(on!, guess!, later!)).toBe('A | s | on since 2026-12-01 | said');
  });
  test('250 rows into sixty full pages take well under a second or two', () => {
    let pages: Pages = [];
    for (let i = 0; i < 24; i++) pages = put(pages, give(Array.from({ length: 250 }, (_, n) => row(`Customer ${(i * 250 + n) % 1500}`, `property ${n % 7}`, `value ${i}-${n} of a usual length`, '2026-12-01', { from: `2026-${String(1 + i % 12).padStart(2, '0')}-10` })))).pages;
    expect(pages.length).toBeGreaterThan(50);
    const more = give(Array.from({ length: 250 }, (_, n) => row(`Customer ${n * 5}`, 'property 1', `new ${n}`, '2026-12-20')));
    const from = performance.now();
    givenFaults(more, pages, 'UTC');
    put(pages, more);
    expect(performance.now() - from).toBeLessThan(2500);
    console.log('250 rows, ms:', Math.round(performance.now() - from), 'pages', pages.length);
  }, 60_000);
});

describe('what the first run on a real model showed', () => {
  const pageOf = (...facts: GivenFacts['facts']) => { const { writes } = writeFacts({ facts, names: [] }, [], 'UTC'); return writes.map(({ id, content }) => ({ id, text: content })); };
  const row = (subject: string, property: string, value: string, from: string, more: object = {}) => ({ subject, property, value, from, to: '', basis: 'said Ada', ...more });
  test('a value that held no later than a day gives way to what begins on that day', () => {
    const rows = read('UTC', '| Team | price | 13.80 | ≤2026-01-26 | | said Ada |', '| Team | price | 12.40 | 2026-01-26 | | said Ivo |');
    for (const some of [rows, [...rows].reverse()]) expect(holdsAt(some, at('2026-01-26'))).toMatchObject({ kind: 'value', values: ['12.40'] });
    expect(givenFaults({ facts: [row('Team', 'price', '13.80', '≤2026-01-26'), row('Team', 'price', '12.40', '2026-01-26')], names: [] }, [], 'UTC').open).toEqual([]);
    // Two that both begin on it, or both held by it, are still two.
    expect(holdsAt(read('UTC', '| T | p | a | ≤2026-01-26 | | said |', '| T | p | b | ≤2026-01-26 | | said |'), at('2026-01-27')).kind).toBe('conflict');
    // One seen late on that day may well be the later one.
    expect(holdsAt(read('UTC', '| T | p | a | ≤2026-01-26T23:00Z | | seen |', '| T | p | b | 2026-01-26 | | said |'), at('2026-01-27')).kind).toBe('conflict');
  });
  test('taking back what never stood on a page is not asked about; a slip in naming a row that stands there is', () => {
    const pages = pageOf(row('Harbor', 'plan', 'Basic', '≤2026-01-05'));
    const asked = (some: GivenFacts['facts'][number]) => givenFaults({ facts: [{ ...some, remove: true }], names: [] }, pages, 'UTC').unusable.length;
    expect([asked(row('Harbor', 'bill', '€155', '≤2026-01-07')), asked(row('Harbor', 'plan', 'Pro', '≤2026-01-12'))]).toEqual([0, 0]);
    expect([asked(row('Harbor', 'plan', 'Basic', '2026-01-06')), asked(row('Harbor', 'plan', 'Basik', '≤2026-01-05')), asked(row('Harbor', 'plan', 'Basik', '2026-01-05')), asked(row('Harbor Ltd', 'plan', 'Basic', '≤2026-01-05'))]).toEqual([1, 1, 1, 1]);
  });
});
