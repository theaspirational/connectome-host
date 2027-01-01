/** What follows from facts and events by the rules (the `rules` option). Invented customers only. */
import { describe, expect, test } from 'bun:test';
import { concludes, eventRows } from '../extensions/bundle-memory/rules.js';
import { EVENTS, memoryOf, world, type Pages } from './fixtures/rules-memory.js';

const shuffled = <T>(items: readonly T[], seed: number): T[] => items.map((item, i) => ({ item, key: Math.sin(seed * 999 + i) })).sort((a, b) => a.key - b.key).map(({ item }) => item);
const work = (pages: Pages, day: string, maxSteps?: number) => { const facts = memoryOf(pages); return concludes(facts, facts.rules, Date.parse(`${day}T12:00Z`), maxSteps); };
const said = (c: ReturnType<typeof work>, name: string) => (c.found.get(name) ?? []).map(({ values }) => values.map(({ text }) => text).join(', ')).sort();

const PROMISES = ['| promised | Harbor | invoice copy | | 2026-12-10 | 2026-12-14 | said Marta |', '| promised | Linden | price list | | 2026-12-11 | 2026-12-20 | said Ivo |',
  '| answered | Harbor | invoice copy | | 2026-12-16 | | seen |', '| promised | Orchid | sample | | 2026-12-01 | 2026-12-03 | said Ada |'];
const WAITING = `about overdue(who, what, due): "a promised answer that is late".
starts waiting(W, X) on D :- promised(W, X) on D.
ends waiting(W, X) on D :- answered(W, X) on D.
overdue(W, X, U) :- promised(W, X, _, U), waiting(W, X), U < today.`;

describe('events, states and conclusions', () => {
  test('a state holds from its start to the day it ends; a conclusion rests on it', () => {
    expect(said(work(world(PROMISES, WAITING), '2026-12-15'), 'overdue')).toEqual(['Harbor, invoice copy, 2026-12-14', 'Orchid, sample, 2026-12-03']);
    expect(said(work(world(PROMISES, WAITING), '2026-12-16'), 'overdue')).toEqual(['Orchid, sample, 2026-12-03']);
    const c = work(world(PROMISES, WAITING), '2026-12-15');
    expect(c.faults).toEqual([]);
    expect(c.abouts.get('overdue')).toMatchObject({ args: ['who', 'what', 'due'], text: 'a promised answer that is late' });
    expect(c.ask('waiting(W, X) on "2026-12-12"').found.length + c.ask('waiting(W, X) on 2026-12-12').found.length).toBeGreaterThanOrEqual(3);
  });
  test('the answer is the same in any order of rows, rules and conditions', () => {
    const conditions = ['promised(W, X, _, U)', 'waiting(W, X)', 'U < today'];
    for (let seed = 1; seed <= 60; seed++) {
      const lines = shuffled([...WAITING.split('\n').slice(0, 3), `overdue(W, X, U) :- ${shuffled(conditions, seed).join(', ')}.`], seed);
      expect(said(work(world(shuffled(PROMISES, seed), lines.join('\n')), '2026-12-15'), 'overdue')).toEqual(['Harbor, invoice copy, 2026-12-14', 'Orchid, sample, 2026-12-03']);
    }
  });
  test('sums, numbers, working days and values: a margin call', () => {
    const events = ['| margin call | Ann Poole | ZQTR | $5,000 | 2026-03-13 | | seen |', '| funds credited | Ann Poole | | 2,000 | 2026-03-16 | | seen |', '| funds credited | Ann Poole | | 1000.50 | 2026-03-17 | | seen |',
      '| funds credited | Ann Poole | | 9000 | 2026-03-19 | | seen |', '| closed | Ann Poole | ZQTR | | 2026-03-18 | | seen |', '| margin call | Bo Reed | LMNO | $700 | 2026-03-13 | | seen |', '| funds credited | Bo Reed | | 700 | 2026-03-17 | | seen |',
      '| day off | market | | | 2026-03-16 | | said desk |'];
    const rules = `due(C, S, M, workday(D, N, "market")) :- margin_call(C, S, M) on D, value("margin call", "days", N) on D.
paid(C, S, P) :- due(C, S, _, T), margin_call(C, S) on D, P = sum{A : funds_credited(C, _, A) on E, E >= D, E <= T}.
missed(C, S, M - P) :- due(C, S, M, T), paid(C, S, P), P < M, T < today.`;
    const c = work(world(events, rules, ['| margin call | days | 2 | 2026-01-01 | | said desk |']), '2026-03-25');
    expect(c.faults).toEqual([]);
    // The 16th is a day off of the market, so two working days after Friday the 13th end on the 18th.
    expect(said(c, 'due')).toEqual(['Ann Poole, ZQTR, $5,000, 2026-03-18', 'Bo Reed, LMNO, $700, 2026-03-18']);
    expect(said(c, 'missed')).toEqual(['Ann Poole, ZQTR, $1999.5']);
  });
  test('two spellings are one, a guess is no event, one event written twice counts once', () => {
    const events = ['| paid | Harbor | | 10 | 2026-12-01 | | seen |', '| paid | harbor freight | | 5 | 2026-12-02 | | seen |', '| paid | Harbor | | 10 | 2026-12-01 | | said Ada |', '| paid | Harbor | | 99 | 2026-12-03 | | guess |'];
    const c = work(world(events, 'total(W, S) :- paid(W), S = sum{A : paid(W, _, A)}.', [], '- Harbor: Harbor Freight\n'), '2026-12-05');
    expect(said(c, 'total')).toEqual(['Harbor, 15']);
  });
  test('"never" tells what cannot be', () => {
    const c = work(world([...PROMISES, '| answered | Linden | price list | | 2026-12-01 | | seen |'], `${WAITING}\nnever promised(W, X) on D, answered(W, X) on E, E < D.`), '2026-12-15');
    expect(c.contradictions).toHaveLength(1);
    expect(c.contradictions[0]!.values).toContain('Linden');
  });
  test('chains of any length, and a state that ends itself elsewhere', () => {
    const c = work(world(['| reports to | Ada | Bo | | 2026-01-01 | | said |', '| reports to | Bo | Cy | | 2026-01-01 | | said |', '| reports to | Cy | Di | | 2026-01-01 | | said |'],
      'above(A, B) :- reports_to(A, B).\nabove(A, C) :- reports_to(A, B), above(B, C).'), '2026-12-15');
    expect(said(c, 'above')).toEqual(['Ada, Bo', 'Ada, Cy', 'Ada, Di', 'Bo, Cy', 'Bo, Di', 'Cy, Di']);
  });
});

describe('what is not worked out', () => {
  test('a rule that cannot be read takes with it what rests on it, and nothing else', () => {
    const c = work(world(PROMISES, `${WAITING.replace('answered(W, X) on D.', 'answered(W, X on D.')}\nmany(W) :- promised(W).`), '2026-12-15');
    expect(c.faults).toHaveLength(1);
    expect([said(c, 'overdue'), said(c, 'many')]).toEqual([[], ['Harbor', 'Linden', 'Orchid']]);
    expect([...c.withheld.keys()].sort()).toEqual(['overdue', 'waiting']);
  });
  test('each fault says why', () => {
    const fault = (rules: string) => work(world(PROMISES, rules), '2026-12-15').faults.map(({ fault: why }) => why).join('; ');
    expect(fault('a(X, X) :- promised(_).')).toContain('X stands in the conclusion');
    expect(fault('a(W) :- promised(W), not b(W).\nb(W) :- promised(W), not a(W).')).toContain('its own opposite');
    expect(fault('a(W) :- not promised(W).')).toContain('nothing says what W is');
    expect(fault('promised(W) :- answered(W).')).toContain('what the tables say already');
    expect(fault('a("x").')).toContain('conditions after ":-"');
    expect(fault('a(W) :- promised(W)')).toContain('dot');
    expect(fault('ends z(W) on D :- promised(W) on D.')).toContain('nothing starts z');
    expect(fault('starts z(W) :- promised(W) on D.')).toContain('needs the day');
    expect(fault('a(W) :- promised(W, _, _, _, _, _).')).toContain('an event');
  });
  test('a rule that joins everything with everything stops, and says so', () => {
    const many = Array.from({ length: 300 }, (_, i) => `| paid | C${i} | | ${i} | 2026-12-01 | | seen |`);
    const c = work(world(many, 'pairs(A, B, C) :- paid(A), paid(B), paid(C).\nfew(A) :- paid(A, _, N), N < 2.'), '2026-12-15', 100_000);
    expect(c.faults.map(({ fault }) => fault).join()).toContain('too long');
    expect(said(c, 'pairs')).toEqual([]);
  });
  test('rows that are no events are named', () => {
    const { faults } = eventRows('notes/facts/main', `${EVENTS}| paid | A | | much | 2026-12-01 | | seen |\n| paid | A | | | soon | | seen |\n| paid | A | | | 2026-12-01 | | Ada |`, 'UTC');
    expect(faults.map(({ fault }) => fault.split(':')[0])).toEqual([expect.stringContaining('its amount'), expect.stringContaining('its on "soon"'), expect.stringContaining('its basis')]);
  });
});
