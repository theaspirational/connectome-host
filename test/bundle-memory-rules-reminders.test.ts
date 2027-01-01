/** When a reminder of the rules is told (reminders.ts), from which version of the notes, and the tool over that version. An invented person. */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Facts } from '../extensions/bundle-memory/facts.js';
import { MainReads } from '../extensions/bundle-memory/main-reads.js';
import { MemoryToolsModule } from '../extensions/bundle-memory/memory-tools.js';
import { dueLines, lookAt, quietHours, RuleReminders, told, type ReminderState } from '../extensions/bundle-memory/reminders.js';
import { factsText, memoryOf, rulesText, world } from './fixtures/rules-memory.js';

const ZONE = 'Europe/Kyiv';
const at = (time: string): number => Date.parse(`${time}+02:00`);
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
function bundle(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'rules-reminders-'));
  roots.push(root);
  const write = (id: string, text: string): void => { mkdirSync(dirname(join(root, `${id}.md`)), { recursive: true }); writeFileSync(join(root, `${id}.md`), text); };
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' });
  const commit = (): void => { git('add', '-A'); git('commit', '-qm', 'x'); };
  for (const [id, text] of Object.entries(files)) write(id, text);
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  commit();
  return { root, write, commit };
}

const TAKES = '| takes | vitamin | | | 2026-12-01 | | said Ola |';
const DAILY = 'remind("take", T) on time(today, 08:00) :- takes(T).\nremind("take", T) on time(today, 20:00) :- takes(T).';
const day = (rules = DAILY, facts: string[] = [], events = [TAKES]): Facts => memoryOf(world(events, rules, facts), ZONE);
const QUIET = '| reminders | quiet hours | 22:00-08:00 | 2026-12-01 | | said Ola |';
/** One look, and the state after all that is due was told. */
const step = (facts: Facts, state: ReminderState | null, time: string) => {
  const look = lookAt(facts, state, at(time));
  const lines = dueLines(look.due, at(time), ZONE, quietHours(facts, at(time)).hours);
  return { lines: [lines.now, lines.late && `LATE\n${lines.late}`].filter(Boolean).join('\n'), state: told(look.state, look, at(time)), next: new Date(look.next).toISOString(), broken: look.broken };
};

describe('when a reminder is told', () => {
  test('at its time, once; what had passed before memory was first looked at is not told', () => {
    const facts = day();
    const first = step(facts, null, '2027-01-01T09:00');
    expect([first.lines, first.next]).toEqual(['', new Date(at('2027-01-01T20:00')).toISOString()]);
    const second = step(facts, first.state, '2027-01-01T20:00:05');
    expect(second.lines).toBe('- 20:00: take, vitamin');
    expect(step(facts, second.state, '2027-01-01T20:01').lines).toBe('');
    expect(step(facts, second.state, '2027-01-02T08:00:10').lines).toBe('- 08:00: take, vitamin');
  });
  test('what fell due while the Host was down is told once it is back, with its time; what is older than a day is not', () => {
    const facts = day();
    const { state } = step(facts, null, '2027-01-01T07:00');
    expect(step(facts, state, '2027-01-02T07:30').lines).toBe('LATE\n- 2027-01-01 08:00: take, vitamin\n- 2027-01-01 20:00: take, vitamin');
    expect(step(facts, state, '2027-01-05T09:00').lines).toBe('LATE\n- 2027-01-04 20:00: take, vitamin\n- 08:00: take, vitamin');
  });
  test('one just before midnight is not lost at midnight, nor told twice where the clock is put back', () => {
    const facts = day('remind("bed") on time(today, 23:59) :- takes(_).');
    const before = step(facts, null, '2027-01-01T23:58:50');
    const after = step(facts, before.state, '2027-01-02T00:00:20');
    expect(after.lines).toBe('- 2027-01-01 23:59: bed');
    expect(step(facts, step(facts, after.state, '2027-01-01T23:58').state, '2027-01-02T00:00:20').lines).toBe('');
  });
  test('quiet hours hold a reminder until they end, and an alarm comes through', () => {
    const facts = day('remind("tea") on time(today, 23:00) :- takes(_).\nalarm("train") on time(today, 05:00) :- takes(_).', [QUIET]);
    expect(quietHours(facts, at('2027-01-01T12:00'))).toEqual({ hours: { from: 1320, to: 480 } });
    const evening = step(facts, step(facts, null, '2027-01-01T22:00').state, '2027-01-01T23:00:10');
    expect(evening.lines).toBe('');
    const night = step(facts, evening.state, '2027-01-02T05:00:10');
    expect([night.lines, night.next]).toEqual(['- 05:00: train', new Date(at('2027-01-02T08:00')).toISOString()]);
    expect(step(facts, night.state, '2027-01-02T08:00:10').lines).toBe('- 2027-01-01 23:00 (waited for the end of the quiet hours): tea');
    expect(step(facts, night.state, '2027-01-02T10:00').lines).toBe('LATE\n- 2027-01-01 23:00 (waited for the end of the quiet hours): tea');
  });
  test('quiet hours are read in any words, and what is none is said once', () => {
    const quiet = (value: string) => day(DAILY, [`| reminders | quiet hours | ${value} | 2026-12-01 | | said Ola |`]);
    for (const [words, from, to] of [['22:00-24:00', 1320, 0], ['22-8', 1320, 480], ['22:00 to 08:00', 1320, 480], ['10pm-8am', 1320, 480], ['з 22.30 до 08:00', 1350, 480]] as const) expect(quietHours(quiet(words), at('2027-01-01T12:00'))).toEqual({ hours: { from, to } });
    expect(quietHours(quiet('none'), at('2027-01-01T12:00'))).toEqual({ hours: null });
    for (const words of ['not before 8, not after 22', '22:00-08:00, at weekends 9:00', 'after 22', '2 times, 3 hours']) expect(quietHours(quiet(words), at('2027-01-01T12:00'))).toEqual({ hours: null, unread: words });
    for (const words of ['22:00-08:00.', 'from 22:00 to 08:00 daily', '22:00 to 8:00 every day', '22:00-08:00 Europe/Kyiv', 'з 22:00 по 08:00 ранку', 'з 10 вечора до 8 ранку', 'after 22:00 and before 08:00', '23h-7h', '22 год - 8 год.'])
      expect([words, quietHours(quiet(words), at('2027-01-01T12:00'))]).toEqual([words, { hours: { from: words === '23h-7h' ? 1380 : 1320, to: words === '23h-7h' ? 420 : 480 } }]);
    const first = step(quiet('at night'), null, '2027-01-01T12:00');
    expect(first.broken).toEqual([expect.objectContaining({ text: expect.stringContaining('"at night"') })]);
    expect(step(quiet('at night'), first.state, '2027-01-01T12:01').broken).toEqual([]);
  });
  test('a time counted from an hour of today is told on the day it falls on, before or after midnight', () => {
    for (const [time, due] of [['time(today, 22:00) + 4h', '2027-01-02T02:00'], ['time(today, 00:30) - 1h', '2027-01-01T23:30']]) {
      const facts = day(`remind("second") on ${time} :- takes(_).`);
      let state: ReminderState | null = null;
      const told: string[] = [];
      for (let t = at('2027-01-01T12:00'); t < at('2027-01-03T12:00'); t += 5 * 60_000) { const one = step(facts, state, new Date(t + 2 * 3_600_000).toISOString().slice(0, 16)); state = one.state; if (one.lines) told.push(one.lines); }
      expect(told).toEqual([`- ${due!.slice(11)}: second`, `- ${due!.slice(11)}: second`]);
    }
  });
  test('one whose words are changed while it waits is told in the new words, once', () => {
    const rule = 'remind("tea") on time(today, 23:00) :- takes(_).';
    const evening = step(day(rule, [QUIET]), step(day(rule, [QUIET]), null, '2027-01-01T22:00').state, '2027-01-01T23:00:10');
    const morning = step(day(rule.replace('tea', 'green tea'), [QUIET]), evening.state, '2027-01-02T08:00:10');
    expect(morning.lines).toBe('- 2027-01-01 23:00 (waited for the end of the quiet hours): green tea');
    expect(step(day(rule.replace('tea', 'green tea'), [QUIET]), morning.state, '2027-01-02T08:01').lines).toBe('');
  });
  test('one that waited and no longer follows is dropped', () => {
    const evening = step(day('remind("tea") on time(today, 23:00) :- takes(_).', [QUIET]), step(day(DAILY, [QUIET]), null, '2027-01-01T22:00').state, '2027-01-01T23:00:10');
    expect(evening.state.waiting).toHaveLength(1);
    expect(step(day('never takes(_), takes("nothing").', [QUIET]), evening.state, '2027-01-02T08:00:10').lines).toBe('');
  });
  test('a reminder that cannot be worked out is told of once, and again when it breaks anew', () => {
    const bad = day('remind("take", T) on time(today, 08:00) :- taks(T).');
    const first = step(bad, null, '2027-01-01T09:00');
    expect(first.broken).toEqual([expect.objectContaining({ text: expect.stringContaining('did you mean "takes"?') })]);
    const second = step(bad, first.state, '2027-01-01T09:01');
    expect(second.broken).toEqual([]);
    expect(step(bad, step(day(), second.state, '2027-01-01T09:02').state, '2027-01-01T09:03').broken).toHaveLength(1);
  });
  test('quiet hours that cannot be read are said also on a day without a reminder', () => {
    const facts = day('remind("tea") on time(today, 09:00) :- takes(_), weekday(today) = "Monday".', ['| reminders | quiet hours | at night | 2026-12-01 | | said Ola |']);
    expect(step(facts, null, '2027-01-01T12:00').broken).toHaveLength(1);
  });
  test('a rule whose reminder spills over midnight on some days only is asked about the day before all the same', () => {
    const facts = day('remind("check") on time(today, 22:00) + 4h :- ran(_) on today.', [], [TAKES, '| ran | Ola | | | 2027-01-01 | | said Ola |']);
    const before = step(facts, null, '2027-01-02T01:00');
    expect(before.next).toBe(new Date(at('2027-01-02T02:00')).toISOString());
    expect(step(facts, before.state, '2027-01-02T02:00:05').lines).toBe('- 02:00: check');
  });
  test('what waits is not dropped because the rules took too long', () => {
    const many = Array.from({ length: 500 }, (_, i) => `| called | C${i} | | | 2026-12-10 | | seen |`);
    const tea = 'remind("tea") on time(today, 23:00) :- takes(_).';
    const evening = step(day(tea, [QUIET]), step(day(tea, [QUIET]), null, '2027-01-01T22:00').state, '2027-01-01T23:00:10');
    const slow = day(`${tea}\npairs(A, B) :- called(A), called(B), called(C), A != B, B != C.\nremind("x", A) on time(today, 09:00) :- pairs(A, _).`, [QUIET], [TAKES, ...many]);
    const soon = step(slow, evening.state, '2027-01-01T23:30');
    expect(soon.state.waiting).toHaveLength(1);
    expect(step(slow, soon.state, '2027-01-02T08:00:10').lines).toContain('tea');
  }, 30_000);
  test('without rules there is nothing to look for', () => {
    const none = { ...day(), rules: [] };
    expect(lookAt(none, null, at('2027-01-01T09:00'))).toMatchObject({ due: [], broken: [], next: Infinity });
  });
});

describe('the clock over a bundle', () => {
  const files = { 'notes/facts/main': factsText([], [TAKES]), 'notes/rules/main': rulesText('Main', DAILY) };
  /** As the module has it, with a clock that the test sets. */
  const clock = (root: string, time: string) => {
    const main = new MainReads(root, { timeZone: ZONE, rules: true });
    const host = { time: at(time), asks: 0, message: 'read' as 'read' | 'unread' | 'none' | 'unknown' };
    return { host, own: new RuleReminders({ root: () => root, facts: known => main.factsNow(known), ask: () => { host.asks++; }, message: () => host.message, idle: () => true, now: () => host.time }) };
  };
  test('it is the commit that counts, told once, also after a restart', () => {
    const { root, write, commit } = bundle(files);
    const first = clock(root, '2027-01-01T19:00');
    expect(first.own.take()).toBeNull();
    write('notes/rules/main', rulesText('Main', DAILY.replace('20:00', '19:30')));
    first.host.time = at('2027-01-01T19:30:10');
    expect(first.own.take()).toBeNull();
    commit();
    first.host.time = at('2027-01-01T19:30:20');
    expect(first.own.take()).toBeNull();
    first.host.time = at('2027-01-02T08:00:01');
    expect(first.own.take()).toEqual({ id: expect.any(String), due: '- 08:00: take, vitamin', late: '', broken: '', zone: ZONE });
    const again = clock(root, '2027-01-02T08:00:30');
    expect(again.own.take()).toBeNull();
    again.host.time = at('2027-01-02T21:00');
    expect(again.own.take()).toMatchObject({ due: '', late: '- 19:30: take, vitamin' });
    expect(execFileSync('git', ['-C', root, 'status', '--porcelain']).toString()).toBe('');
  });
  test('it asks for a turn when something is due, and not before; a state that cannot be read starts anew', async () => {
    const { root } = bundle(files);
    const { host, own } = clock(root, '2027-01-01T19:59:59');
    own.start();
    await Bun.sleep(150);
    expect(host.asks).toBe(0);
    host.time = at('2027-01-01T20:00:01');
    await Bun.sleep(1300);
    expect(host.asks).toBe(1);
    expect(own.take()).toMatchObject({ due: '- 20:00: take, vitamin' });
    own.stop();
    writeFileSync(join(root, '.git', 'bundle-memory-reminders.json'), '{"version":1,"seen":"x"');
    expect(clock(root, '2027-01-01T20:10').own.take()).toBeNull();
    expect(JSON.parse(readFileSync(join(root, '.git', 'bundle-memory-reminders.json'), 'utf8'))).toMatchObject({ version: 1, waiting: [] });
  });
  test('one that no request carried is asked for again, and told anew where its message never arrived', async () => {
    const { root } = bundle(files);
    const { host, own } = clock(root, '2027-01-01T19:59:59');
    expect(own.take()).toBeNull();
    host.time = at('2027-01-01T20:00:01');
    expect(own.take()).toMatchObject({ due: '- 20:00: take, vitamin' });
    host.message = 'unread';
    own.start();
    await Bun.sleep(150);
    expect([host.asks, own.unread()]).toEqual([0, true]);
    own.stop();
    host.time = at('2027-01-01T20:01:10');
    own.start();
    await Bun.sleep(150);
    expect([host.asks, own.take()]).toEqual([1, null]);
    own.stop();
    // Another process, whose conversation does not hold it: it was seen before, so it was rolled back and not lost.
    const again = clock(root, '2027-01-01T20:10');
    again.host.message = 'none';
    again.own.start();
    await Bun.sleep(150);
    again.own.stop();
    expect(again.own.take()).toBeNull();
  });
  test('a message that never got into the conversation is told again', async () => {
    const { root } = bundle(files);
    const { host, own } = clock(root, '2027-01-01T19:59:59');
    own.take();
    host.time = at('2027-01-01T20:00:01');
    expect(own.take()).not.toBeNull();
    host.message = 'none';
    host.time = at('2027-01-01T20:03');
    own.start();
    await Bun.sleep(1300);
    own.stop();
    expect(host.asks).toBe(1);
    expect(own.take()).toMatchObject({ late: '- 20:00: take, vitamin' });
  });
  test('word of a broken rule that never got into the conversation is told again too', async () => {
    const { root } = bundle({ ...files, 'notes/rules/main': rulesText('Main', 'remind("take", T) on time(today, 08:00) :- taks(T).') });
    const { host, own } = clock(root, '2027-01-01T12:00');
    expect(own.take()).toMatchObject({ due: '', broken: expect.stringContaining('taks') });
    expect(own.take()).toBeNull();
    host.message = 'none';
    host.time = at('2027-01-01T12:03');
    own.start();
    await Bun.sleep(1300);
    own.stop();
    expect(host.asks).toBe(1);
    expect(own.take()).toMatchObject({ broken: expect.stringContaining('taks') });
  });
  test('memory--rules answers from the commit, is there with the option alone, and a search leaves pages of rules out', async () => {
    const { root, write } = bundle(files);
    const reads = { root, tools: ['okfy_query', 'okfy_show', 'okfy_overview'], readMain: true };
    const names = (facts: object) => new MemoryToolsModule({ ...reads, ...facts } as never).getTools().map(({ name }) => name);
    expect([names({ facts: { timeZone: ZONE, rules: true } }).includes('rules'), names({ facts: { timeZone: ZONE } }).includes('rules'), names({}).includes('rules')]).toEqual([true, false, false]);
    const main = new MainReads(root, { timeZone: ZONE, rules: true });
    const asked: object[] = [];
    const okfy = async (input: Record<string, unknown>) => { asked.push(input); return { prefix: input.prefix, commit: input.commit, results: [] }; };
    write('notes/rules/main', rulesText('Main', 'broken('));
    expect(JSON.parse((await main.call('rules', { conditions: 'takes(T)' }, okfy)).text)).toMatchObject({ found: 1, commit: expect.any(String) });
    expect(await main.call('rules', { conditions: 'taks(T)' }, okfy)).toMatchObject({ isError: true, text: expect.stringContaining('did you mean "takes"?') });
    await main.call('okfy_query', { text: 'vitamin' }, okfy);
    await new MainReads(root, { timeZone: ZONE }).call('okfy_query', { text: 'vitamin' }, okfy);
    expect(asked.map(one => (one as { exclude_type: string[] }).exclude_type)).toEqual([['facts', 'rules'], ['facts']]);
    expect(await new MainReads(root, { timeZone: ZONE }).call('rules', { conditions: 'takes(T)' }, okfy)).toMatchObject({ isError: true });
  });
});
