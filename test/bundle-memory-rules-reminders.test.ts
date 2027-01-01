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
  return { lines: look.due.length ? dueLines(look.due, at(time), ZONE) : '', state: told(look.state, look, at(time)), next: new Date(look.next).toISOString(), broken: look.broken };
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
    expect(step(facts, state, '2027-01-02T07:30').lines).toBe('- 2027-01-01 08:00 (late): take, vitamin\n- 2027-01-01 20:00 (late): take, vitamin');
    expect(step(facts, state, '2027-01-05T09:00').lines).toBe('- 2027-01-04 20:00 (late): take, vitamin\n- 08:00 (late): take, vitamin');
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
    expect(quietHours(facts, at('2027-01-01T12:00'))).toEqual({ from: 1320, to: 480 });
    const evening = step(facts, step(facts, null, '2027-01-01T22:00').state, '2027-01-01T23:00:10');
    expect(evening.lines).toBe('');
    const night = step(facts, evening.state, '2027-01-02T05:00:10');
    expect([night.lines, night.next]).toEqual(['- 05:00: train', new Date(at('2027-01-02T08:00')).toISOString()]);
    expect(step(facts, night.state, '2027-01-02T08:00:10').lines).toBe('- 2027-01-01 23:00 (late): tea');
  });
  test('quiet hours that cannot be read are none', () => {
    expect(quietHours(day(DAILY, ['| reminders | quiet hours | at night | 2026-12-01 | | said Ola |']), at('2027-01-01T12:00'))).toBeNull();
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
    const host = { time: at(time), asks: 0 };
    return { host, own: new RuleReminders({ root: () => root, facts: known => main.factsNow(known), ask: () => { host.asks++; }, now: () => host.time }) };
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
    expect(first.own.take()).toEqual({ due: '- 08:00: take, vitamin', broken: '', zone: ZONE });
    const again = clock(root, '2027-01-02T08:00:30');
    expect(again.own.take()).toBeNull();
    again.host.time = at('2027-01-02T21:00');
    expect(again.own.take()).toMatchObject({ due: '- 19:30 (late): take, vitamin' });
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
