/** What the reviews of the rules found: each case once went wrong. Invented customers only. */
import { describe, expect, test } from 'bun:test';
import { concludes } from '../extensions/bundle-memory/rules.js';
import { askRules, rulesAnswer } from '../extensions/bundle-memory/rules-read.js';
import { mendRules, parseGivenRules, withoutGiven, writeRules, type GivenRules } from '../extensions/bundle-memory/rules-write.js';
import { memoryOf, rulesText, world, type Pages } from './fixtures/rules-memory.js';

const NOW = Date.parse('2026-12-16T12:00Z');
const work = (pages: Pages, zone = 'UTC') => { const facts = memoryOf(pages, zone); return concludes(facts, facts.rules, NOW); };
const said = (c: ReturnType<typeof work>, name: string) => (c.found.get(name) ?? []).map(({ values }) => values.map(({ text }) => text).join(', ')).sort();
/** Rules to add and to remove, as a Review gives them. */
const change = (add: string[] = [], remove: string[] = []) => [...add.map(rule => ({ topic: 'Main', rule })), ...remove.map(rule => ({ rule, remove: true }))];
const given = (over: Record<string, unknown>, late = false): GivenRules => parseGivenRules(over.events, over.rules, late) as GivenRules;
const mended = (over: Record<string, unknown>, pages: Pages) => { const out = mendRules(given(over), memoryOf(pages), NOW); return { ...out, add: out.given.rules.filter(one => !one.remove).map(one => one.rule), remove: out.given.rules.filter(one => one.remove).map(one => one.rule) }; };
const after = (some: GivenRules, pages: Pages): Pages => { const all = new Map(pages.map(({ id, text }) => [id, text])); for (const { id, content } of writeRules(some, memoryOf(pages)).writes) all.set(id, content); return [...all].map(([id, text]) => ({ id, text })); };
const row = (event: string, subject: string, object = '', amount = '', on = '2026-12-10', until = '', basis = 'seen') => `| ${event} | ${subject} | ${object} | ${amount} | ${on} | ${until} | ${basis} |`;
const ask = (pages: Pages, input: Record<string, unknown>, zone = 'UTC') => askRules(memoryOf(pages, zone), input, NOW);

describe('nothing in the rows stops the Host', () => {
  test('a day out of the calendar gives no conclusion, and the search and the tool still answer', () => {
    const pages = world([row('term', 'Harbor', '', '999999999'), row('term', 'Linden', '', '3')], 'due(W, D + A) :- term(W, _, A) on D.', ['| Harbor | plan | Basic | 2026-12-01 | | said Ada |']);
    expect(said(work(pages), 'due')).toEqual(['Linden, 2026-12-13']);
    expect(rulesAnswer(memoryOf(pages), 'Linden due', NOW)).toMatchObject({ concluded: [expect.stringContaining('2026-12-13')] });
    expect(ask(pages, { conditions: 'due(W, D)' })).toMatchObject({ found: 1 });
    expect(ask(pages, { conditions: `${'('.repeat(100_000)}1` })).toContain('longer than');
  });
  test('a rule that joins too much stops soon, alone, and is named', () => {
    const many = Array.from({ length: 500 }, (_, i) => row('called', `C${i}`));
    const pages = world([...many, row('go', 'Harbor')], 'pairs(A, B) :- called(A) on D, called(B) on D, A != B.\nz(W) :- go(W).');
    const began = performance.now();
    const c = work(pages);
    expect(performance.now() - began).toBeLessThan(4000);
    expect(c.faults).toEqual([expect.objectContaining({ line: expect.stringContaining('pairs'), fault: expect.stringContaining('too long') })]);
    expect(said(c, 'z')).toEqual(['Harbor']);
  });
  test('a state asked about for each of two thousand subjects is looked up, not searched for', () => {
    const many = Array.from({ length: 2000 }, (_, i) => row('promised', `C${i}`, 'copy', '', '2026-12-10', '2026-12-12'));
    const began = performance.now();
    const c = work(world(many, 'starts waiting(W, X) on D :- promised(W, X) on D.\noverdue(W, X) :- promised(W, X, _, U), waiting(W, X), U < today.'));
    expect([c.faults, c.found.get('overdue')!.length]).toEqual([[], 2000]);
    expect(performance.now() - began).toBeLessThan(3000);
  });
  test('the ground of a long chain is found once for each step', () => {
    const rules = 'n(W, 0) :- go(W).\nn(W, K) :- n(W, J), J < 40, K = J + 1.\nm(W, K) :- n(W, K), n(W, J), J <= K.';
    const began = performance.now();
    expect(ask(world([row('go', 'Harbor')], rules), { conditions: 'm("Harbor", 40)' })).toMatchObject({ found: 1 });
    expect(performance.now() - began).toBeLessThan(4000);
  });
  test('a long answer is cut and says so', () => {
    const many = Array.from({ length: 400 }, (_, i) => row('called', `C${i} ${'x'.repeat(150)}`));
    const answer = ask(world(many, 'seen(W) :- called(W).'), { conditions: 'seen(W)' }) as { found: number; notice: string };
    expect(JSON.stringify(answer).length).toBeLessThan(16_000);
    expect(answer).toMatchObject({ found: 400, notice: expect.stringContaining('of 400 are shown') });
  });
});

describe('no wrong conclusion without a word', () => {
  test('an end counts also where its state starts in a later round', () => {
    const c = work(world([row('broke', 'db', '', '', '2026-12-01'), row('needs', 'api', 'db', '', '2026-01-01'), row('fixed', 'db', '', '', '2026-12-03'), row('fixed', 'api', '', '', '2026-12-04')],
      'starts blocked(X) on D :- broke(X) on D.\nstarts blocked(Y) on D :- needs(Y, X), broke(_) on D, blocked(X) on D.\nends blocked(X) on D :- fixed(X) on D.'));
    expect([c.faults, said(c, 'blocked')]).toEqual([[], []]);
  });
  test('two currencies are two sums, and a sum of both is no sum', () => {
    const paid = [row('paid', 'Harbor', '', '$100'), row('paid', 'Harbor', '', '€100'), row('paid', 'Linden', '', '$100'), row('paid', 'Linden', '', '50', '2026-12-11')];
    const c = work(world(paid, 'total(W, S) :- paid(W), S = sum{A : paid(W, _, A)}.'));
    expect(c.faults[0]!.fault).toContain('$100 and €100');
    expect(said(work(world(paid.slice(2), 'total(W, S) :- paid(W), S = sum{A : paid(W, _, A)}.')), 'total')).toEqual(['Linden, $150']);
    expect(said(work(world(paid.slice(0, 2), 'n(W, N) :- paid(W), N = count{paid(W, _, A)}.\nleft(W, A - 30) :- paid(W, _, A), A - 30 > 0.')), 'left')).toEqual(['Harbor, $70', 'Harbor, €70']);
  });
  test('a sum of something that no condition gives, or of words, is refused', () => {
    const fault = (rule: string, facts: string[] = []) => work(world([row('paid', 'Harbor', '', '5')], rule, facts)).faults.map(({ fault: why }) => why).join();
    expect(fault('t(W, S) :- paid(W), S = sum{B + B : paid(W, _, _)}.')).toContain('stands in none of its conditions');
    expect(fault('t(S) :- S = sum{V : value(_, "price", V)}.', ['| Harbor | price | about 300 | 2026-12-01 | | said |'])).toContain('no number');
  });
  test('each of two sums has its own variables; numbers may be below zero; an account number is one in facts and events', () => {
    const c = work(world([row('paid', '1024', '', '5'), row('called', '1024', '', '', '2026-12-11')], 'n(X, Y) :- X = count{paid(_)}, Y = count{called(_)}.\nover(S) :- paid(S, _, A), value(S, "limit", L), A > L, A > -10.', ['| 1024 | limit | 3 | 2026-12-01 | | said |']));
    expect([c.faults, said(c, 'n'), said(c, 'over')]).toEqual([[], ['1, 1'], ['1024']]);
  });
  test('the names page holds for names in rules too', () => {
    const c = work(world([row('promised', 'Harbor'), row('replied', 'Harbor', '', '', '2026-12-11')], 'late(W) :- promised(W), not answered(W).', [], '- replied: answered\n'));
    expect(said(c, 'late')).toEqual([]);
  });
  test('rules that ran together, or a block that is not closed, withhold what they were about', () => {
    const c = work(world([row('promised', 'Harbor')], 'other(W) :- promised(W)\nlate(W) :- promised(W).\nfree(W) :- promised(W), not late(W).'));
    expect([[...c.withheld.keys()].sort(), said(c, 'free')]).toEqual([['free', 'late', 'other'], []]);
    const open = [...world([row('promised', 'Harbor')], '').slice(0, 1), { id: 'notes/rules/main', text: rulesText('Main', 'late(W) :- promised(W).').slice(0, -4) }];
    // As whatever shows Markdown has it, a block that is not closed goes to the end of the page.
    expect(said(work(open), 'late')).toEqual(['Harbor']);
    const text = [...open.slice(0, 1), { id: 'notes/rules/main', text: `${open[1]!.text}\nA word about it. And more.\n` }];
    expect([work(text).faults.map(({ fault }) => fault), [...work(text).withheld.keys()]]).toEqual([[expect.stringContaining('not closed')], ['late']]);
    const beside = after(given({ rules: change(['new(W) :- promised(W).']) }), text);
    expect([beside.find(({ id }) => id === 'notes/rules/main')!.text, said(work(beside), 'new')]).toEqual([text[1]!.text, ['Harbor']]);
    const pages = after(given({ rules: change(['new(W) :- promised(W).']) }), open);
    expect([said(work(pages), 'late'), said(work(pages), 'new')]).toEqual([['Harbor'], ['Harbor']]);
  });
  test('what is left out is said', () => {
    const pages = world([row('paid', 'Harbor', '', '5'), row('paid', 'Harbor', '', '50', '2026-12-11', '', 'guess'), row('paid', 'Harbor', '', 'much')], 'late(W) :- paid(W, .');
    expect(ask(pages, { conditions: 'S = sum{A : paid(W, _, A)}' })).toMatchObject({ answers: [expect.stringContaining('S = 5')], notice: expect.stringMatching(/late.*1 events that are only a guess.*1 rows that cannot be read/) });
    expect(rulesAnswer(memoryOf(pages), 'who is late', NOW)).toMatchObject({ concluded_notice: expect.stringContaining('late') });
  });
  test('the day asked about is a day of the zone, and a state rests on no order of rows', () => {
    const pages = world([row('go', 'Harbor', '', '', '2026-12-10')], 'on_day(W, today) :- go(W).');
    expect(ask(pages, { conditions: 'on_day(W, D)', today: '2026-12-10' }, 'Pacific/Auckland')).toMatchObject({ as_of: '2026-12-10 23:59' });
    const rows = [row('up', 'x', '', '', '2026-12-10'), row('up', 'x', '', '', '2026-12-10T15:00Z'), row('down', 'x', '', '', '2026-12-10T12:00Z')];
    const rules = 'starts live(X) on D :- up(X) on D.\nends live(X) on D :- down(X) on D.';
    expect(said(work(world(rows, rules)), 'live')).toEqual(said(work(world([...rows].reverse(), rules)), 'live'));
  });
});

describe('what a Review gives takes nothing down', () => {
  const PROMISED = [row('promised', 'Harbor', 'copy', '', '2026-12-01', '2026-12-05')];
  const LATE = 'overdue(W) :- promised(W, _, _, U), U < today.';
  test('a rule that rests on a faulty one goes with it: "not" would hold for everybody', () => {
    const { add: kept, remove: gone, faults } = mended({ rules: change(['overdue(W :- promised(W).', 'fine(W) :- promised(W), not overdue(W).']) }, world(PROMISED, ''));
    expect([kept, faults.length]).toEqual([[], 2]);
  });
  test('a rule that others rest on is not removed under them', () => {
    const pages = world(PROMISED, `${LATE}\nfine(W) :- promised(W), not overdue(W).`);
    const { add: kept, remove: gone, faults } = mended({ rules: change([], ['overdue']) }, pages);
    expect([gone, faults[0]]).toEqual([[], expect.stringContaining('Change or remove that one too')]);
    expect(mended({ rules: change([], ['overdue', 'fine']) }, pages)).toMatchObject({ faults: [], remove: ['overdue.', 'fine.'] });
    expect(mended({ rules: change(['overdue(W) :- promised(W, _, _, U), U + 1 < today.'], ['overdue']) }, pages).faults).toEqual([]);
    expect(mended({ rules: change([], ['nothing like it']) }, pages).faults[0]).toContain('no such rule');
  });
  test('a new rule or event that clashes with a standing rule is the one that goes', () => {
    const pages = world(PROMISED, LATE);
    for (const add of ['overdue(W, X) :- promised(W, X).', 'starts overdue(W) on D :- promised(W) on D.', 'overdue(W) :- promised(X). % why']) {
      const { add: kept, remove: gone, faults } = mended({ rules: change([add]) }, pages);
      expect([add, kept, faults.length]).toEqual([add, [], 1]);
    }
    const event = { event: 'overdue', subject: 'Linden', on: '2026-12-10', basis: 'seen' };
    expect(mended({ events: [event] }, pages)).toMatchObject({ faults: [expect.stringContaining('another name')], given: { events: [] } });
    const both = mended({ events: [{ ...event, event: 'late' }], rules: change(['late(W) :- promised(W).']) }, pages);
    expect(said(work(after(both.given, pages)), 'late')).toEqual(['Harbor']);
  });
  test('a guess, or a pass over older messages, takes nothing from what was said', () => {
    const pages = world([row('promised', 'Harbor', 'copy', '', '2026-12-01', '2026-12-20', 'said Ada')], '');
    const older = { event: 'promised', subject: 'Harbor', object: 'copy', on: '2026-12-01', until: '2026-12-05', basis: 'said Ada' };
    expect(writeRules(given({ events: [{ ...older, basis: 'guess (said Ada)' }] }), memoryOf(pages)).writes).toEqual([]);
    expect(writeRules(given({ events: [older] }, true), memoryOf(pages)).writes).toEqual([]);
    expect(writeRules(given({ events: [older] }), memoryOf(pages)).writes).toHaveLength(1);
  });
  test('signs that are not seen are taken out of a cell', () => {
    expect(given({ events: [{ event: 'promised', subject: 'Har\u202Ebor\u0007', on: '2026-12-01', basis: 'seen' }] }).events[0]!.subject).toBe('Harbor');
  });
});

describe('what the second review found', () => {
  const LATE = 'overdue(W) :- promised(W, _, _, U), U < today.';
  const PROMISED = [row('promised', 'Harbor', 'copy', '', '2026-12-01', '2026-12-05')];
  test('a replacement that cannot be used leaves the old rule where it is', () => {
    for (const add of ['overdue(W :- promised(W).', 'overdue(W) :- promised(_).']) {
      const { add: kept, remove: gone, faults } = mended({ rules: change([add], ['overdue']) }, world(PROMISED, LATE));
      expect([add, kept, gone]).toEqual([add, [], []]);
    }
  });
  test('an event stays where the rule of its name goes', () => {
    const late = { event: 'late', subject: 'Harbor', on: '2026-12-10', basis: 'seen' };
    expect(mended({ events: [late], rules: change(['late(W) :- promised(_).']) }, world(PROMISED, ''))).toMatchObject({ given: { events: [{ event: 'late' }] }, add: [] });
    expect(mended({ events: [late], rules: change(['late(W) :- promised(W).']) }, world([...PROMISED, row('late', 'Linden')], ''))).toMatchObject({ given: { events: [{ event: 'late' }] }, add: [] });
  });
  test('what an event of the decision does to a standing rule is not laid at a new rule', () => {
    const pages = world([...PROMISED, row('paid', 'Harbor', '', '$5')], 'total(W, S) :- paid(W), S = sum{A : paid(W, _, A)}.');
    const paid = { event: 'paid', subject: 'Harbor', amount: '€7', on: '2026-12-11', basis: 'seen' };
    expect(mended({ events: [paid], rules: change(['late(W) :- promised(W).']) }, pages)).toMatchObject({ faults: [], add: ['late(W) :- promised(W).'], given: { events: [{ amount: '€7' }] } });
  });
  test('names that mean something here keep their meaning, and a names line may be written with underscores', () => {
    const c = work(world([row('call opened', 'Harbor')], 'top(V) :- value("Harbor", "limit", V).\nopen(W) :- opened_call(W).', ['| Harbor | limit | 3 | 2026-12-01 | | said |'], '- budget: value\n- call_opened: opened_call\n'));
    expect([said(c, 'top'), said(c, 'open')]).toEqual([['3'], ['Harbor']]);
  });
  test('an ordinary memory of a year is worked out', () => {
    const paid = Array.from({ length: 4000 }, (_, i) => row('paid', `C${i % 10}`, `bill ${i}`, String(i % 90 + 1), `2026-${String(i % 12 + 1).padStart(2, '0')}-10`));
    const facts = Array.from({ length: 1200 }, (_, i) => `| C${i % 300} | prop${i % 4} | ${i} | 2026-01-01 | | said |`);
    const c = work(world(paid, 'total(W, S) :- paid(W), S = sum{A : paid(W, _, A)}.\nabove(W, X) :- paid(W, X, A) on D, value(W, "prop0", L) on D, A > L.', facts));
    expect([c.faults, said(c, 'total').length]).toEqual([[], 10]);
  });
  test('a payment with and without its sign is one; a percentage is a part; nothing is lost by rounding', () => {
    const c = work(world([row('paid', 'Harbor', 'bill', '$100'), row('paid', 'Harbor', 'bill', '100'), row('rate', 'Harbor', '', '10%'), row('paid', 'Linden', '', '1000')],
      'total(W, S) :- paid(W), S = sum{A : paid(W, _, A)}.\nfee(W, A * R, A - A * R) :- paid(W, _, A), rate(W, _, R).\nshort(W) :- paid(W, _, A), A / 30 * 30 < A.'));
    expect([c.faults, said(c, 'total'), said(c, 'fee'), said(c, 'short')]).toEqual([[], ['Harbor, $100', 'Linden, 1000'], ['Harbor, $10, $90'], []]);
  });
  test('words about a name are no rule that gives it', () => {
    expect(mended({ rules: change(['about answered(who): "an answer came".', 'silent(W) :- promised(W), not answered(W).']) }, world(PROMISED, '')).faults).toEqual([expect.stringContaining('expects answered.')]);
    expect(mended({ rules: change(['about answered(who): "an answer came".', 'expects answered.', 'silent(W) :- promised(W), not answered(W).']) }, world(PROMISED, '')).faults).toEqual([]);
  });
});

describe('what the third look found', () => {
  const found = (events: string[], rules: string, facts: string[] = [], names = '') => { const c = work(world(events, rules, facts, names)); return { faults: c.faults.map(({ fault }) => fault), all: (name: string) => said(c, name), c }; };
  test('"D = E" makes two variables one, in whatever order the conditions stand', () => {
    const rows = [row('gave', 'Ann', '', '', '2026-12-10'), row('took', 'Ann', '', '', '2026-12-10T09:00Z')];
    for (const body of ['gave(W) on D, took(W) on E, D = E', 'D = E, took(W) on E, gave(W) on D']) expect(found(rows, `both(W) :- ${body}.`).all('both')).toEqual(['Ann']);
    expect(ask(world(rows, 'x(W) :- gave(W).'), { conditions: 'gave(W) on D, took(W) on E, D = E' })).toMatchObject({ answers: [expect.stringMatching(/D = .*E = |E = .*D = /)] });
  });
  test('what cannot be measured is a slip only where nothing else rules the row out', () => {
    const rows = [row('spent', 'Ann', 'taxi', '$15'), row('spent', 'Ann', 'sport', '3 h')];
    for (const body of ['A > 10, X = "taxi"', 'X = "taxi", A > 10']) expect(found(rows, `big(W, A) :- spent(W, X, A), ${body}.`)).toMatchObject({ faults: [] });
    expect(found(rows, 'big(W, A) :- spent(W, X, A), A > 10, kept(X).\nexpects kept.').faults).toEqual([]);
    expect(found(rows, 'big(W, A) :- spent(W, _, A), A > 10.').faults).toEqual([expect.stringContaining('compares a length of time')]);
  });
  test('who is named in workday() has days off, or it is a slip', () => {
    const rows = [row('due', 'Ann'), row('day off', 'exchange', '', '', '2026-12-11')];
    expect(found(rows, 'w(W, E) :- due(W) on D, E = workday(D, 1, "exchange").').all('w')).toEqual(['Ann, 2026-12-14']);
    expect(found(rows, 'w(W, E) :- due(W) on D, E = workday(D, 1, "exchagne").').faults).toEqual([expect.stringContaining('did you mean "exchange"?')]);
    expect(found(rows, 'w(W, E) :- due(W) on D, E = workday(D, 1, "Harbor").\nexpects day_off("Harbor").').faults).toEqual([]);
    expect(found([row('due', 'Ann')], 'day_off("Ann") on D :- due(_) on D.').faults).toEqual([expect.stringContaining('is an event')]);
  });
  test('as of a day that is over, a fact written since is left out as an event is', () => {
    const pages = world([], '', ['| Ann | limit | 5 | 2026-12-01 | | said |', '| Ann | limit | 7 | 2026-12-15 | | said |', '| Ann | limit | 9 | 2026-12-20 | | said |']);
    const values = (today: string) => (ask(pages, { conditions: 'value("Ann", "limit", V) on 2026-12-15', today }) as { answers: string[] }).answers.map(one => /V = (\d)/.exec(one)![1]);
    expect(values('2026-12-16')).toEqual(['7']);
    expect(values('2026-12-12')).toEqual(['5']);
  });
  test('hours and days in one sum are hours; a number without a unit beside them is asked about', () => {
    expect(found([row('took', 'a', '', '24 h'), row('took', 'b', '', '2 days')], 'all(S) :- S = sum{A : took(_, _, A)}.').all('all')).toEqual(['72 h']);
    expect(found([row('took', 'a', '', '24 h'), row('took', 'b', '', '2 days'), row('took', 'c', '', '5')], 'all(S) :- S = sum{A : took(_, _, A)}.').faults).toEqual([expect.stringContaining('give each its')]);
  });
  test('`1 год` is an hour, and is asked about before it is written, since in Russian it is a year', () => {
    const c = found([row('took', 'a', '', '1 год'), row('took', 'b', '', '2 год'), row('took', 'c', '', '21 год')], 'all(S) :- S = sum{A : took(_, _, A)}.');
    expect([c.faults, c.all('all')]).toEqual([[], ['24 h']]);
    const one = (amount: string) => mended({ events: [{ event: 'took', subject: 'a', amount, on: '2026-12-10', basis: 'seen' }] }, world([], '')).faults;
    expect([one('1 год'), one('21 год'), one('11 год'), one('1,5 год')]).toEqual([[expect.stringContaining('write 1h, or 1 year')], [expect.stringContaining('an hour or a year')], [], []]);
  });
  test('24 hours are a day, whichever way they are compared', () => {
    const c = found([row('took', 'Ann', '', '1 day'), row('gave', 'Ann', '', '24 h')], 'eq(W) :- took(W, _, A), A = 24h.\nne(W) :- took(W, _, A), A != 24h.\nboth(W) :- took(W, _, A), gave(W, _, A).\npair(W) :- took(W, _, A), gave(W, _, B), A = B.\nstarts s(A) on D :- took(_, _, A) on D.\non(W) :- gave(W, _, A), s(A).');
    expect([c.faults, c.all('eq'), c.all('ne'), c.all('both'), c.all('pair'), c.all('on')]).toEqual([[], ['Ann'], [], ['Ann'], ['Ann'], ['Ann']]);
  });
  test('"D = E" of two names that nothing gives is a slip, and no condition that is always true', () => {
    const pages = world([row('paid', 'Ann', '', '$100', '2026-12-16'), row('paid', 'Ann', '', '$40', '2026-12-01')], '');
    for (const conditions of ['T = sum{A : paid(_, _, A) on D}, D = Today', 'paid(A, _, _), D = E', 'D = E']) expect(ask(pages, { conditions })).toContain('nothing says what');
    expect(ask(pages, { conditions: 'T = sum{A : paid(_, _, A) on D}, paid(_) on E, D = E' })).toMatchObject({ found: 2 });
  });
  test('a day off that is not counted is no slip', () => {
    const rule = 'due(X, D) :- sent(X) on S, D = workday(S, 3, "Olena").';
    const pages = world([row('sent', 'Ann', '', '', '2026-12-08'), row('day off', 'Olena', '', '', '2026-12-14')], rule);
    expect(ask(pages, { conditions: 'due(X, D)', today: '2026-12-10' })).toMatchObject({ found: 1 });
    expect(found([row('sent', 'Ann'), row('day off', 'Olena', '', '', '2026-12-14', '', 'guess')], rule).faults).toEqual([]);
  });
  test('the value of a fact is no slip for a subject that is like it', () => {
    expect(found([row('due', 'Oda')], 'ok(W) :- due(W), value(W, "state", "open").', ['| Oden | state | open | 2026-12-01 | | said |', '| Oda | state | open | 2026-12-01 | | said |']).all('ok')).toEqual(['Oda']);
  });
  test('amounts in minutes and a plain number beside them are two events', () => {
    const c = found([row('ran', 'Ann', 'park', '30 min'), row('ran', 'Ann', 'park', '30')], 'n(C) :- C = count{A : ran(_, _, A)}.');
    expect(c.c.happened).toHaveLength(2);
  });
  test('a removal waits with the new rule that the store did not take', () => {
    const all = given({ events: [], rules: change(['late(W) :- promised(W).', 'late(W) :- called(W).', 'other(W) :- called(W).'], ['late']) });
    const left = withoutGiven(all, new Set([all.rules[0]!]));
    expect(left!.rules.map(one => one.rule)).toEqual(['other(W) :- called(W).']);
  });
});
