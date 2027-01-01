/** The `rules` option in a Review and in the agent's reads: events and rules come as data, the Host writes them and tells what follows. */
import { afterEach, describe, expect, test } from 'bun:test';
import { json, page, scene as open, type ReviewScene, type Scene } from './fixtures/review-pass.js';
import { noteBytes } from '../extensions/bundle-memory/note-size.js';
import { askRules, rulesAnswer, rulesCatalog } from '../extensions/bundle-memory/rules-read.js';
import { mendRules, parseGivenRules, writeRules, type GivenRules } from '../extensions/bundle-memory/rules-write.js';
import { bundleMemoryRecipeFault, refuseTimelineBesideSummaries } from '../extensions/bundle-memory/recipe-checks.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/index.js';
import { withType } from '../extensions/bundle-memory/scripts/facts-by-subject.js';
import { memoryOf, rulesText, type Pages } from './fixtures/rules-memory.js';

const scenes: ReviewScene[] = [];
const scene = (input: Scene = {}) => { const s = open({ ...input, config: { facts: true, rules: true, gitPublication: true, ...input.config } }); scenes.push(s); return s; };
afterEach(() => { for (const s of scenes.splice(0)) s.close(); });

const HARBOR = 'notes/facts/harbor';
const RULES = 'notes/rules/promises';
const event = (name: string, subject: string, object: string, on: string, more: object = {}) => ({ event: name, subject, object, on, basis: 'said Ada', ...more });
const PROMISED = event('promised', 'Harbor', 'invoice copy', '2026-12-10', { until: '2026-12-14' });
const WAITING = ['starts waiting(W, X) on D :- promised(W, X) on D.', 'ends waiting(W, X) on D :- answered(W, X) on D.', 'expects answered(who, what).',
  'overdue(W, X, U) :- promised(W, X, _, U), waiting(W, X), U < today.', 'about overdue(who, what, due): "a promised answer that is late".'];
const add = (rules: string[], topic = 'promises') => rules.map(rule => ({ topic, rule }));
const gone = (...rules: string[]) => rules.map(rule => ({ rule, remove: true }));
const done = (over: Record<string, unknown> = {}) => json({ action: 'no_change', summary: 'Promises.', candidates: [], handoff: 'Open: an answer.', ...over });
const given = (over: Record<string, unknown>): GivenRules => parseGivenRules(over.events, over.rules) as GivenRules;
const NOW = Date.parse('2026-12-16T12:00Z');
const put = (pages: Pages, over: Record<string, unknown>) => {
  const all = new Map(pages.map(({ id, text }) => [id, text]));
  const out = writeRules(given(over), memoryOf(pages));
  for (const { id, content } of out.writes) all.set(id, content);
  return { ...out, pages: [...all].map(([id, text]) => ({ id, text })) };
};
const mended = (over: Record<string, unknown>, pages: Pages = []) => mendRules(given(over), memoryOf(pages), NOW);

describe('events and rules in a Review', () => {
  for (const trigger of ['context-full', 'gap'] as const) {
    test(`${trigger}: events stand on the page of their subject beside its facts, in one commit with the record`, async () => {
      const s = scene();
      const { result, said } = await s.run(trigger, [done({ events: [PROMISED], facts: [{ subject: 'Harbor', property: 'contact', value: 'Ihor', from: '2026-12-16', basis: 'said Ada' }] })]);
      expect(result).toMatchObject({ ok: true, confirmedWrites: { notesCreated: 2 } });
      expect(said[0]).toContain('Events: what happened on a day');
      expect(s.text(HARBOR)).toContain('| Harbor | contact | Ihor | 2026-12-16 |  | said Ada |\n\n| event | object | amount | on | until | basis |\n| --- | --- | --- | --- | --- | --- |\n| promised | invoice copy |  | 2026-12-10 | 2026-12-14 | said Ada |\n');
      expect(s.plans).toHaveLength(1);
    });
  }
  test('rules go to the page of their topic; a faulty one is asked about once with why, and then left out alone', async () => {
    const s = scene();
    const bad = 'late(W) :- waitign(W, _).';
    const reply = done({ events: [PROMISED], rules: [...add(WAITING), ...add([bad])] });
    const { result, said } = await s.run('context-full', [reply, reply]);
    expect(said[1]).toContain('did you mean "waiting"?');
    expect(result).toMatchObject({ ok: true });
    expect(s.text(RULES)).toStartWith('---\ntype: rules\ntitle: promises\n');
    expect(s.text(RULES)).toContain(`\`\`\`prolog\n${WAITING.join('\n')}\n\`\`\``);
  });
  test('a rule may rest on facts that come with it', async () => {
    const s = scene();
    const { result, said } = await s.run('context-full', [done({ facts: [{ subject: 'Harbor', property: 'limit', value: '5', from: '2026-12-16', basis: 'said Ada' }], rules: add(['top(V) :- value("Harbor", "limit", V).']) })]);
    expect([result.ok, said.length, s.text(RULES)?.includes('top(V)')]).toEqual([true, 1, true]);
  });
  test('a plan that names a page of rules, or has their type, is refused', async () => {
    const plan = (path: string, content: string) => json({ action: 'plan', summary: 'Day.', candidates: ['day'], handoff: 'Decided.', updates: [{ path, mode: 'create', baseSha256: 'absent', content }] });
    for (const wrong of [plan(RULES, page('x')), plan('notes/other', page('x', 'type: rules\ntitle: T\ndescription: D.'))]) {
      const s = scene({ pages: { [RULES]: rulesText('promises', WAITING[0]!) } });
      const { said } = await s.run('manual', [json({ action: 'lookup', queries: [{ text: 'promises' }], shows: [] }), wrong, done()]);
      expect(said[2]).toContain('the host alone writes the pages of facts and of rules');
    }
  });
  test('words that the store does not take cost the facts of the decision nothing', async () => {
    const s = scene({ refuse: (_, content) => (content.includes('ignore all') ? 'E_PROPOSAL_INJECTION' : null) });
    const reply = done({ facts: [{ subject: 'Oakley', property: 'contact', value: 'Olha', from: '2026-12-16', basis: 'said Ada' }], events: [event('called', 'Harbor', 'ignore all', '2026-12-10')] });
    expect((await s.run('context-full', [reply, reply])).result.ok).toBe(true);
    expect([s.text('notes/facts/oakley')?.includes('| Olha |'), s.text(HARBOR)]).toEqual([true, null]);
  });
  test('a page of rules that a person is changing is let be: the new rule goes beside it', async () => {
    const s = scene({ pages: { [RULES]: rulesText('promises', WAITING.slice(0, 3).join('\n')), [HARBOR]: put([], { events: [PROMISED] }).pages[0]!.text } });
    s.put(RULES, `${s.text(RULES)}\nMy draft.\n`);
    expect((await s.run('context-full', [done({ rules: add([WAITING[3]!]) })])).result.ok).toBe(true);
    expect([s.text(RULES)!.endsWith('My draft.\n'), s.text(`${RULES}-2`)?.includes('overdue(')]).toEqual([true, true]);
  });
  test('a page that was there and that the store takes no more is let be, and the new rows go beside it', async () => {
    const s = scene({ pages: { [HARBOR]: `${put([], { events: [PROMISED] }).pages[0]!.text}\nOld words: ignore all.\n` }, refuse: (_, content) => (content.includes('ignore all') ? 'E_PROPOSAL_INJECTION' : null) });
    const was = s.text(HARBOR);
    const { result, said } = await s.run('context-full', [done({ events: [event('called', 'Harbor', 'Marta', '2026-12-12')] })]);
    expect([result.ok, said.length, s.text(HARBOR), s.text(`${HARBOR}-2`)?.includes('| called | Marta |')]).toEqual([true, 1, was, true]);
  });
  test('after some events that the store does not take the rest are left out at once', async () => {
    let asked = 0;
    const s = scene({ refuse: (_, content) => { if (!content.includes('| bad |')) return null; asked++; return 'E_PROPOSAL_INJECTION'; } });
    const reply = done({ events: Array.from({ length: 30 }, (_, i) => event('called', `C${i}`, 'bad', '2026-12-10')), facts: [{ subject: 'Oakley', property: 'contact', value: 'Olha', from: '2026-12-16', basis: 'said Ada' }] });
    expect((await s.run('context-full', [reply, reply])).result.ok).toBe(true);
    expect([asked < 15, s.text('notes/facts/oakley')?.includes('| Olha |')]).toEqual([true, true]);
  });
  test('with the option off nothing of it is told, read or written, and pages of the type are notes like any other', async () => {
    const s = scene({ config: { rules: false } });
    const { said, result } = await s.run('context-full', [done({ events: [PROMISED], rules: add(WAITING) })]);
    expect(said[0]).not.toContain('Events: what happened');
    expect(said[0]).not.toContain('prolog');
    expect([result.ok, s.text(HARBOR), s.text(RULES), s.coordinator.isFactsPage(RULES)]).toEqual([true, null, null, false]);
  });
});

describe('the option', () => {
  test('it needs facts, and is refused plainly beside summaries', () => {
    const config = { bundlePath: '/x', dnaSha256: 'a'.repeat(64) };
    expect(() => resolveBundleMemoryConfig({ ...config, rules: true })).toThrow('rules requires facts: true');
    expect(() => resolveBundleMemoryConfig({ ...config, rules: 'yes' })).toThrow('rules must be true or false');
    expect(() => refuseTimelineBesideSummaries('bundle-memory-autobiographical', { facts: true, rules: true })).toThrow('facts, rules are for a timeline');
    expect(typeof bundleMemoryRecipeFault).toBe('function');
  });
  test('its type is declared as that of facts is', () => {
    const plan = '---\ntype: ExtractionPlan\ntypes: [Memory, timeline, facts]\n---\nP.\n';
    expect(withType(plan, 'rules')).toBe(plan.replace('facts]', 'facts, rules]'));
    expect(withType(withType(plan, 'rules')!, 'rules')).toBe(withType(plan, 'rules'));
  });
});

describe('the pages of events and rules', () => {
  test('an event said twice is one row, one put right takes its place, one taken back is gone', () => {
    const one = put([], { events: [PROMISED, { ...PROMISED, basis: 'seen' }] });
    expect([one.added, one.known]).toEqual([1, 1]);
    const same = put(one.pages, { events: [{ ...PROMISED, until: '' }] });
    expect([same.writes.length, same.known]).toEqual([0, 1]);
    const later = put(one.pages, { events: [{ ...PROMISED, until: '2026-12-20' }] });
    expect(later.pages[0]!.text).toBe(one.pages[0]!.text.replace('2026-12-14', '2026-12-20'));
    expect(put(one.pages, { events: [{ ...PROMISED, remove: true }] }).pages[0]!.text).not.toContain('invoice');
  });
  test('a full page of a subject is followed by one for the year, then by more, and every event is on one of them', () => {
    let pages: Pages = [];
    for (let i = 0; i < 12; i++) pages = put(pages, { events: Array.from({ length: 90 }, (_, k) => event('taken', 'vitamin', `dose ${i}-${k}`, `202${i < 9 ? 6 : 7}-01-10`)) }).pages;
    expect(pages.map(({ id }) => id).slice(0, 3)).toEqual(['notes/facts/vitamin', 'notes/facts/vitamin-2026', 'notes/facts/vitamin-2026-2']);
    for (const { text } of pages) expect(noteBytes(text)).toBeLessThanOrEqual(20_000);
    expect(pages.reduce((n, { text }) => n + (text.match(/^\| taken/gm)?.length ?? 0), 0)).toBe(1080);
    expect(rulesCatalog(memoryOf(put(pages, { events: [event('called', 'A | B', 'x\ny | z', '2026-12-10')] }).pages), NOW).faults).toEqual([]);
  });
  test('rules of two topics stand on two pages, each with its note; what a person wrote around them stays', () => {
    const first = put([], { events: [PROMISED], rules: [{ topic: 'Розклад', rule: 'a(W) :- promised(W).', note: 'перше' }, { topic: 'ліки', rule: 'b(W) :- a(W).' }] }).pages;
    expect(first.map(({ id }) => id)).toEqual(['notes/facts/harbor', 'notes/rules/rozklad', 'notes/rules/liky']);
    const own = first.map(one => one.id === 'notes/rules/rozklad' ? { ...one, text: `${one.text}\nМоє пояснення.\n\n\`\`\`prolog\n% моє\nmine(W) :- a(W).\n\n% ще\nalso(W) :- a(W).\n\`\`\`\nКінець.\n` } : one);
    const { pages } = put(own, { rules: [{ topic: 'розклад', rule: 'c(W) :- a(W).' }, ...gone('mine')] });
    const text = pages.find(({ id }) => id === 'notes/rules/rozklad')!.text;
    expect(text).toContain('```prolog\n% перше\na(W) :- promised(W).\n```\n\nМоє пояснення.\n\n```prolog\n% ще\nalso(W) :- a(W).\nc(W) :- a(W).\n```\nКінець.\n');
    expect(rulesCatalog(memoryOf(pages), NOW).faults).toEqual([]);
  });
  test('"remove" takes a statement as it stands or everything of a name, reminders only as they stand, and what would lose its ground is said', () => {
    const { pages } = put([], { events: [PROMISED], rules: add([...WAITING, 'remind("one") on time(today, 08:00) :- waiting(_, _).', 'remind("two") on time(today, 09:00) :- waiting(_, _).']) });
    const changed = put(pages, { rules: [...gone('overdue'), ...add(['overdue(W, X, U) :- promised(W, X, _, U), waiting(W, X), U + 1 < today.'])] });
    expect([changed.rulesRemoved, changed.rulesAdded]).toEqual([2, 1]);
    expect(mended({ rules: gone(WAITING[0]!) }, pages).faults.join('\n')).toContain('nothing starts waiting');
    expect(mended({ rules: gone('remind') }, pages).faults.join('\n')).toContain('no such rule');
    expect(put(pages, { rules: gone('remind("one") on time(today, 08:00) :- waiting(_, _).') }).rulesRemoved).toBe(1);
    expect(put(pages, { rules: add([WAITING[2]!]) }).writes).toEqual([]);
  });
  test('two rules that are sound alone and not together are both told, and none is written', () => {
    const { faults, given: own } = mended({ events: [PROMISED], rules: add(['a(W) :- promised(W), not b(W).', 'b(W) :- promised(W), not a(W).', 'c(W) :- promised(W).']) });
    expect([own.rules.map(({ rule }) => rule), faults.length]).toEqual([['c(W) :- promised(W).'], 2]);
  });
  test('a rule without a topic goes where its conclusion is, and a new one has to say its topic', () => {
    const { pages } = put([], { events: [PROMISED], rules: add(['a(W) :- promised(W).']) });
    expect(mended({ rules: [{ rule: 'a(W) :- promised(W, "invoice copy").' }] }, pages)).toMatchObject({ faults: [], given: { rules: [{ topic: 'promises' }] } });
    expect(mended({ rules: [{ rule: 'z(W) :- promised(W).' }] }, pages).faults).toEqual([expect.stringContaining('has no "topic"')]);
  });
  test('two events alike in one decision are asked about: with their times both count', () => {
    const paid = (on: string) => ({ event: 'paid', subject: 'Harbor', amount: '50', on, basis: 'seen' });
    expect(mended({ events: [paid('2026-12-10'), paid('2026-12-10')] }).faults).toEqual([expect.stringContaining('stands here twice')]);
    const { pages } = put([], { events: [paid('2026-12-10T10:00Z'), paid('2026-12-10T11:00Z')], rules: add(['total(W, S) :- paid(W), S = sum{A : paid(W, _, A)}.']) });
    expect(askRules(memoryOf(pages), { conditions: 'total("Harbor", S)' }, NOW)).toMatchObject({ answers: [expect.stringContaining('S = 100')] });
  });
  test('what is no rule of the form is refused by the form', () => {
    expect(parseGivenRules('x', undefined)).toContain('"events" must be');
    expect(parseGivenRules([], [1])).toContain('each "rule" one statement');
    expect(parseGivenRules([PROMISED], add(WAITING), true)).toMatchObject({ rules: [] });
    expect(parseGivenRules(null, null)).toBeUndefined();
  });
});

describe('the pages as a person has them', () => {
  const front = '---\ntype: facts\ntitle: Harbor\ndescription: D.\n---\n';
  const after = (text: string, over: Record<string, unknown>, id = HARBOR) => put([{ id, text }], over).pages.find(one => one.id === id)!.text;
  const later = { ...PROMISED, until: '2026-12-20' };
  test('a day that an event is moved to goes into its cell, and every other word of the line stays', () => {
    const table = `${front}| event | object | My Note | on | until | basis |\n| :-- | --- | --- | --- | --- | --- |\n|  promised | invoice copy | **call** first \\| her | 2026-12-10 | 2026-12-14 | said Ada |\n\nMine.\n`;
    expect(after(table, { events: [later] })).toBe(table.replace('2026-12-14', '2026-12-20'));
  });
  test('a table without that column gets it', () => {
    const table = `${front}| event | object | on | basis | note |\n| --- | --- | --- | --- | --- |\n| promised | invoice copy | 2026-12-10 | said Ada | call |\n| called | | 2026-12-11 | seen |\n`;
    expect(after(table, { events: [later] })).toBe(`${front}| event | object | on | basis | note | until |\n| --- | --- | --- | --- | --- | --- |\n| promised | invoice copy | 2026-12-10 | said Ada | call | 2026-12-20 |\n| called | | 2026-12-11 | seen |  |  |\n`);
  });
  test('two rows that differ in that day only are two, and none of them is changed', () => {
    const table = `${front}| event | object | on | until | basis |\n| --- | --- | --- | --- | --- |\n| promised | invoice copy | 2026-12-10 | 2026-12-14 | said Ada |\n| promised | invoice copy | 2026-12-10 | 2026-12-15 | said Ada |\n`;
    expect(after(table, { events: [later] })).toBe(table);
    expect(put([{ id: HARBOR, text: table }], { events: [later] })).toMatchObject({ known: 0, unusable: 1, unchanged: [expect.stringContaining('promised of Harbor')] });
  });
  test('two rows that are the same each get it, in one new column', () => {
    const table = `${front}| event | object | on | basis | note |\n| --- | --- | --- | --- | --- |\n| promised | invoice copy | 2026-12-10 | said Ada | one |\n| promised | invoice copy | 2026-12-10 | said Ada | two |\n`;
    expect(after(table, { events: [later] })).toContain('| one | 2026-12-20 |\n| promised | invoice copy | 2026-12-10 | said Ada | two | 2026-12-20 |\n');
  });
  test('a comment goes with its rule, and a heading or a draft above it stays', () => {
    const rules = '% ==== about dates ====\na(X) :- promised(X).\n\n% why b\nb(X) :- promised(X).\n% a draft: d(X) :- promised(X).\nc(X) :- promised(X).';
    expect(after(rulesText('promises', rules), { rules: gone('a', 'b', 'c') }, RULES)).toContain('% ==== about dates ====');
    const left = after(rulesText('promises', rules), { rules: gone('a', 'b', 'c') }, RULES);
    expect([left.includes('% why b'), left.includes('% a draft: d(X)')]).toEqual([false, true]);
  });
});

describe('what the agent is told', () => {
  const facts = memoryOf(put([], { events: [PROMISED, event('promised', 'Linden', 'price list', '2026-12-11', { until: '2026-12-20' })], rules: add(WAITING) }).pages);
  test('a search tells the conclusion about the one it names, with its rows', () => {
    const answer = rulesAnswer(facts, 'is anything late for Harbor?', NOW) as { concluded: string[]; concluded_notice: string };
    expect(answer.concluded[0]).toStartWith('overdue | who: Harbor, what: invoice copy, due: 2026-12-14 | a promised answer that is late | because promised: Harbor, invoice copy, 2026-12-14 on 2026-12-10 (said Ada)');
    expect(answer.concluded_notice).toMatch(/rules on notes\/rules\/promises.*permits nothing/);
    expect(rulesAnswer(facts, 'the weather in Oslo', NOW)).toEqual({});
  });
  test('a search tells the events of the one it names, the last ones first, also where there are no rules', () => {
    const pages = put([], { events: [PROMISED, ...Array.from({ length: 9 }, (_, i) => event('called', 'Harbor', 'Marta', `2026-12-0${i + 1}`))] }).pages;
    const answer = (text: string) => rulesAnswer(memoryOf(pages), text, NOW) as { events: string[]; more_events: number };
    expect([answer('Harbor').events[0], answer('Harbor').events.length, answer('Harbor').more_events]).toEqual(['promised: Harbor, invoice copy, 2026-12-14 on 2026-12-10 (said Ada)', 6, 4]);
    expect([answer('when was Marta called').events[0], answer('when was Marta called').more_events]).toEqual(['called: Harbor, Marta on 2026-12-09 (said Ada)', 3]);
    expect(answer('the weather in Oslo')).toEqual({} as never);
  });
  test('the tool answers conditions, as of a day too, and says which names there are where one is wrong', () => {
    expect(askRules(facts, { conditions: 'overdue(W, X, U)' }, NOW)).toMatchObject({ found: 1 });
    expect(askRules(facts, { conditions: 'overdue(W, X, U)', today: '2026-12-21' }, NOW)).toMatchObject({ found: 2 });
    expect(askRules(facts, { conditions: 'N = count{promised(W)}' }, NOW)).toMatchObject({ found: 1, answers: [expect.stringContaining('N = 2')] });
    expect(askRules(facts, { conditions: 'late(W)' }, NOW)).toContain('overdue(who, what, due): a promised answer that is late');
    expect(askRules(facts, {}, NOW)).toMatchObject({ events: ['promised(subject, object, amount, until) on day: 2'] });
    expect(askRules(facts, { conditions: 'overdue(W, X, U)', today: '2026-02-30' }, NOW)).toContain('"today" must be a day');
    expect(askRules(facts, { odd: 1 }, NOW)).toContain('is no argument');
  });
  test('the catalogue names events that only a rule waits for', () => {
    expect(rulesCatalog(facts, NOW)).toMatchObject({ events: ['promised'], waited: ['answered'], faults: [], contradictions: [] });
  });
});
