/** Rules over the facts of a person's days: medicines, plans, a timetable, workouts; times of the clock, and names with a slip. An invented person. */
import { describe, expect, test } from 'bun:test';
import { concludes } from '../extensions/bundle-memory/rules.js';
import { askRules, rulesAnswer, rulesCatalog } from '../extensions/bundle-memory/rules-read.js';
import { readRules } from '../extensions/bundle-memory/rules-language.js';
import { readValue } from '../extensions/bundle-memory/rules-values.js';
import { memoryOf, rulesText, type Pages } from './fixtures/rules-memory.js';

const ZONE = 'Europe/Kyiv';
const subject = (title: string, facts: string[], events: string[] = []): { id: string; text: string } => ({
  id: `notes/facts/s${Math.abs(Bun.hash.crc32(title))}`,
  text: `---\ntype: facts\ntitle: ${title}\ndescription: D.\n---\n| property | value | from | to | basis |\n| --- | --- | --- | --- | --- |\n${facts.map(row => `| ${row} | | said Оля |\n`).join('')}` +
    `\n| event | object | amount | on | until | basis |\n| --- | --- | --- | --- | --- | --- |\n${events.map(row => `| ${row} | said Оля |\n`).join('')}`,
});
const rules = (title: string, text: string) => ({ id: `notes/rules/r${Math.abs(Bun.hash.crc32(title))}`, text: rulesText(title, text) });
const at = (time: string) => Date.parse(time);
const work = (pages: Pages, now: string, zone = ZONE) => { const facts = memoryOf(pages, zone); return concludes(facts, facts.rules, at(now)); };
const said = (c: ReturnType<typeof work>, name: string) => (c.found.get(name) ?? []).map(({ values }) => values.map(({ text }) => text).join(', ')).sort();
const reminders = (c: ReturnType<typeof work>) => c.reminders.map(one => `${new Date(one.at).toISOString().slice(0, 16)}Z ${one.tuple.values.slice(0, -1).map(({ text }) => text).join(', ')}`);

const MEDICINES: Pages = [
  subject('вітамін D', ['доза | 1 таблетка | 2026-12-01', 'година | 08:00 | 2026-12-01'], ['приймає | | | 2026-12-01 | ']),
  subject('краплі', ['кожні | 8 годин | 2026-12-30'], ['приймає | | | 2026-12-30 | 2027-01-05', 'прийнято | | | 2026-12-31T22:00+02:00 | ', 'прийнято | | | 2027-01-01T06:30+02:00 | ']),
  subject('сироп', ['година | 09:00 | 2026-12-01'], ['приймає | | | 2026-12-01 | ', 'скасовано | | | 2026-12-20 | ']),
  rules('ліки', `% ліки приймають, доки їх не скасували
starts active(T) on D :- приймає(T) on D.
ends active(T) on D :- скасовано(T) on D.
ends active(T) on U + 1 :- приймає(T, _, _, U).
remind("прийняти", T, M) on time(today, C) :- active(T), value(T, "година", C), value(T, "доза", M).
last(T, max_of) :- active(T), max_of = 0.`.split('\n').slice(0, -1).join('\n')),
  rules('краплі', `last(T, L) :- active(T), L = max{D : прийнято(T) on D}.
remind("прийняти", T) on L + H :- last(T, L), value(T, "кожні", H).
about late(medicine, length): "the time since the last one is longer than it should be".
late(T, now - L) :- last(T, L), value(T, "кожні", H), now - L > H.`)];

describe('medicines: what the person said, and when', () => {
  test('one is taken from its first day until it is called off or its last day is over', () => {
    expect(said(work(MEDICINES, '2027-01-01T07:00+02:00'), 'active')).toEqual(['вітамін D, 2026-12-01', 'краплі, 2026-12-30']);
    expect(said(work(MEDICINES, '2026-12-19T07:00+02:00'), 'active')).toEqual(['вітамін D, 2026-12-01', 'сироп, 2026-12-01']);
    expect(said(work(MEDICINES, '2027-01-05T23:00+02:00'), 'active')).toContain('краплі, 2026-12-30');
    expect(said(work(MEDICINES, '2027-01-06T00:01+02:00'), 'active')).toEqual(['вітамін D, 2026-12-01']);
  });
  test('each has its time: an hour of the day, or so many hours after the last', () => {
    const c = work(MEDICINES, '2027-01-01T07:00+02:00');
    expect(c.faults).toEqual([]);
    expect(reminders(c)).toEqual(['2027-01-01T06:00Z прийняти, вітамін D, 1 таблетка', '2027-01-01T12:30Z прийняти, краплі']);
  });
  test('"now" counts to the minute, and the answer says from which moment it may be another', () => {
    const facts = memoryOf(MEDICINES, ZONE);
    expect(said(work(MEDICINES, '2027-01-01T14:30+02:00'), 'late')).toEqual([]);
    expect(said(work(MEDICINES, '2027-01-01T14:45:30+02:00'), 'late')).toEqual(['краплі, 8 h 15 min']);
    expect(new Date(concludes(facts, facts.rules, at('2027-01-01T14:45:30+02:00')).until).toISOString()).toBe('2027-01-01T12:46:00.000Z');
    const still = memoryOf(MEDICINES.slice(0, 4), ZONE);
    expect(new Date(concludes(still, still.rules, at('2027-01-01T14:45:30+02:00')).until).toISOString()).toBe('2027-01-01T22:00:00.000Z');
  });
  test('reminders are worked out again each minute only where they ask for "now" themselves, or rest on what does', () => {
    const until = (more: string) => { const facts = memoryOf([...MEDICINES, rules('ще', more)], ZONE); const c = concludes(facts, facts.rules, at('2027-01-01T14:45:30+02:00')); return [c.until, c.remindersUntil].map(one => new Date(one).toISOString().slice(11, 16)); };
    expect(until('b(T) :- late(T, _).')).toEqual(['12:46', '22:00']);
    expect(until('b(T) :- late(T, _).\nremind(T) on time(today, 20:00) :- b(T).')).toEqual(['12:46', '12:46']);
  });
  test('the search tells it, the tool lists what is to come, and a Review sees the rules by their topics', () => {
    const facts = memoryOf(MEDICINES, ZONE);
    const now = at('2027-01-01T14:45+02:00');
    expect(rulesAnswer(facts, 'краплі', now)).toMatchObject({ concluded: expect.arrayContaining([expect.stringContaining('late | medicine: краплі, length: 8 h 15 min | the time since')]), concluded_notice: expect.stringContaining('as of 2027-01-01 14:45') });
    expect(askRules(facts, {}, at('2027-01-01T07:00+02:00'))).toMatchObject({ reminders_to_come: ['2027-01-01 08:00: прийняти, вітамін D, 1 таблетка', '2027-01-01 14:30: прийняти, краплі'] });
    expect(askRules(facts, { conditions: 'last(T, L), H = now - L' }, now)).toMatchObject({ answers: [expect.stringContaining('H = 8 h 15 min')] });
    expect(rulesCatalog(facts, now).rules).toContain('Topic "ліки" (notes/rules/');
  });
  test('a row with a day and no time gives no hours, and that is said', () => {
    const pages = [subject('краплі', ['кожні | 8 h | 2026-12-30'], ['прийнято | | | 2026-12-31 | ']), rules('краплі', 'next(T, L + H) :- прийнято(T) on L, value(T, "кожні", H).')];
    expect(said(work(pages, '2027-01-01T12:00Z'), 'next')).toEqual([]);
    expect(askRules(memoryOf(pages, ZONE), { conditions: 'next(T, N)' }, at('2027-01-01T12:00Z'))).toMatchObject({ found: 0, notice: expect.stringContaining('a day and no time') });
  });
});

describe('a timetable, workouts and plans', () => {
  const TRAINING: Pages = [
    subject('тренування', ['день | + понеділок | 2026-12-01', 'день | + пт | 2026-12-01', 'година | 18:30 | 2026-12-01', 'ціль | 20 км | 2026-12-01']),
    subject('біг', [], ['пробіжка | парк | 5 км | 2026-12-28 | ', 'пробіжка | парк | 7,5 км | 2026-12-31 | ', 'пробіжка | стадіон | 3 км | 2026-12-20 | ']),
    rules('тренування', `remind("тренування") on time(today, C) :- value("тренування", "день", W), W = weekday(today), value("тренування", "година", C).
week(S) :- S = sum{A : пробіжка(_, _, A) on D, D > today - 7}.
left(G - S) :- week(S), value("тренування", "ціль", G), S < G.
alarm("завтра тренування") on time(today, 21:00) :- value("тренування", "день", W), W = weekday(today + 1).`)];
  test('days of the week in the words of the person, sums with a unit, and what is left of a goal', () => {
    const friday = work(TRAINING, '2027-01-01T10:00+02:00');
    expect([friday.faults, reminders(friday), said(friday, 'week'), said(friday, 'left')]).toEqual([[], ['2027-01-01T16:30Z тренування'], ['12.5 км'], ['7.5 км']]);
    const sunday = work(TRAINING, '2027-01-03T10:00+02:00');
    expect([reminders(sunday), sunday.reminders[0]!.alarm]).toEqual([['2027-01-03T19:00Z завтра тренування'], true]);
  });
  test('an hour of the day stays that hour over a change of the clocks', () => {
    const pages = [subject('план', [], ['зустріч | лікар | | 2027-03-29T10:00+03:00 | ']), rules('плани', 'remind(X) on time(day(D) - 1, 09:00) :- зустріч(_, X) on D.\nremind(X, "за 2 години") on D - 2h :- зустріч(_, X) on D.')];
    // The clocks go forward on 28 March 2027, at 3:00.
    expect(reminders(work(pages, '2027-03-27T12:00Z'))).toEqual(['2027-03-28T06:00Z лікар', '2027-03-29T05:00Z лікар, за 2 години']);
    const night = [subject('план', ['година | 03:30 | 2026-12-01']), rules('плани', 'remind("ніч") on time(today, C) :- value("план", "година", C).')];
    expect(reminders(work(night, '2027-03-28T10:00Z'))).toHaveLength(1);
  });
  test('a rule uses what a rule on another page concludes', () => {
    const c = work([...TRAINING, rules('звіт', 'enough :- week(S), S >= "12 км".'.replace('enough :-', 'enough(S) :-'))], '2027-01-01T10:00+02:00');
    expect(said(c, 'enough')).toEqual(['12.5 км']);
  });
});

describe('a name with a slip is an error that names the right one', () => {
  const fault = (rule: string): string => work([...MEDICINES.slice(0, 4), rules('слип', rule)], '2027-01-01T07:00+02:00').faults.map(one => one.fault).join('; ');
  test('an event, a property, a subject, a conclusion, and a variable that stands once', () => {
    expect(fault('a(T) :- приймаеє(T).')).toContain('did you mean "приймає"?');
    expect(fault('a(V) :- value("краплі", "кожнi", V).')).toContain('did you mean "кожні"?');
    expect(fault('a(V) :- value("крапли", "кожні", V).')).toContain('did you mean "краплі"?');
    expect(fault('a(T) :- activ(T).')).toContain('did you mean "active"?');
    expect(fault('a(D) :- приймає("крапіл") on D.')).toContain('did you mean "краплі"?');
    expect(fault('a(T, M) :- active(T), value(T, "доза", N).')).toContain('M, N stands only once');
    expect(fault('a(T) :- active(T, _).')).toContain('has only 1 arguments');
    expect(fault('remind("x") :- active(_).')).toContain('needs its time');
    expect(fault('a(T) :- remind(T).')).toContain('told by the host');
  });
  test('what is expected is no slip, and an event that nobody knows a word like is asked about too', () => {
    expect(fault('a(T) :- зупинено(T).')).toContain('expects зупинено(...)');
    expect(fault('expects зупинено(препарат).\na(T) :- зупинено(T).')).toBe('');
    expect(fault('expects value("таблетки", "запас").\na(V) :- value("таблетки", "запас", V).')).toBe('');
    expect(fault('a(D) :- приймає("мазь") on D.')).toBe('');
  });
  test('a length of time is not compared with a plain number, which could be hours or days', () => {
    expect(fault('last(T, L) :- active(T), L = max{D : прийнято(T) on D}.\na(T) :- last(T, L), now - L > 8.')).toContain('write 8h or 8min');
  });
  test('a bad reminder takes no other with it, and is among those that will never come', () => {
    const c = work([...MEDICINES, rules('ще', 'remind("вода", T) on time(today, 12:00) :- актив(T).')], '2027-01-01T07:00+02:00');
    expect(reminders(c)).toHaveLength(2);
    expect(c.silent).toEqual([{ rule: expect.objectContaining({ text: expect.stringContaining('вода') }), why: expect.stringContaining('актив') }]);
    expect(askRules(memoryOf([...MEDICINES, rules('ще', 'remind("вода", T) on time(today, 12:00) :- актив(T).')], ZONE), {}, at('2027-01-01T07:00+02:00'))).toMatchObject({ never_told: [expect.stringContaining('вода')] });
  });
});

describe('the pages as people and viewers have them', () => {
  test('any text stands between the blocks; other blocks and other languages are no rules', () => {
    const text = `---\ntype: rules\ntitle: Розклад\ndescription: D.\n---\n# Розклад\nПояснення. З крапками.\n\n\`\`\`prolog\n% коментар. З крапкою.\na(X) :- b(X). % ще один\n\`\`\`\nТекст.\n\`\`\`text\nc(X) :- d(X).\n\`\`\`\n~~~Prolog\ne(X) :- b(X), X > 10%.\n~~~\n`;
    const { rules: read, faults } = readRules('p', text, ZONE);
    expect([read.map(rule => rule.text), faults]).toEqual([['a(X) :- b(X).', 'e(X) :- b(X), X > 10%.'], []]);
    expect(readRules('p', text.replace(/\n/g, '\r\n'), ZONE).rules).toHaveLength(2);
  });
  test('values as people write them', () => {
    const key = (text: string) => readValue(text, ZONE).key;
    expect([key('8 годин'), key('8h'), key('480 хв'), key('480min')]).toEqual(Array(4).fill('n480min'));
    expect([key('1,5 год'), key('90 min')]).toEqual(['n90min', 'n90min']);
    expect([key('2,5 км'), key('2.5 км'), key('1,000 км'), key('1 000 км')]).toEqual(['n2.5км', 'n2.5км', 'n1000км', 'n1000км']);
    expect([key('8:05'), key('08:05'), key('25:00')]).toEqual(['c485', 'c485', 's25:00']);
    expect([key('Понеділок'), key('monday'), key('пн')]).toEqual(['w1', 'w1', 'w1']);
    expect([key('$1,999.50'), key('100 грн'), key('10%')]).toEqual(['n1999.5$', 'n100₴', 'n10%']);
  });
});
