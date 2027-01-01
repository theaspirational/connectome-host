import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { askSupervisor, retryDelay, withEnv } from '../src/cli/windows-supervisor.js';
import { readWindowsUnit, type WindowsUnit } from '../src/cli/windows-unit.js';

const SUPERVISOR = resolve(import.meta.dir, '..', 'src', 'cli', 'windows-supervisor.ts');
const running: Bun.Subprocess[] = [];
const made: string[] = [];

afterEach(async () => {
  for (const each of running.splice(0)) {
    each.kill('SIGKILL');
    await each.exited;
  }
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in host: it notes each start, then ends as `exits` says, or serves ipc.sock until it's asked to shut down. */
const HOST = `
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
const data = process.env.DATA_DIR;
appendFileSync(join(data, 'starts'), JSON.stringify({ pid: process.pid, args: process.argv.slice(2), cwd: process.cwd(),
  supervised: process.env.CONNECTOME_SUPERVISED, extra: process.env.ONLY_HERE ?? null }) + '\\n');
const exits = JSON.parse(readFileSync(join(data, 'exits'), 'utf8'));
const now = exits[readFileSync(join(data, 'starts'), 'utf8').trim().split('\\n').length - 1];
console.log('host says ' + now);
if (typeof now === 'number') process.exit(now);
const path = join(data, 'ipc.sock');
rmSync(path, { force: true });
createServer((socket) => {
  socket.write(JSON.stringify({ type: 'lifecycle', phase: 'ready', pid: process.pid, recipe: 'r' }) + '\\n');
  socket.on('error', () => {});
  socket.on('data', (text) => { if (String(text).includes('shutdown') && now !== 'deaf') process.exit(0); });
}).listen(path);
`;

function service(exits: Array<number | 'serve' | 'deaf'>): { unit: string; data: string; log: string } {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'sup-')));
  made.push(top);
  const work = join(top, 'Мій агент');
  const data = join(work, 'data');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(work, 'host.mjs'), HOST);
  writeFileSync(join(data, 'exits'), JSON.stringify(exits));
  const log = join(work, 'logs', 'agent.log');
  const unit = join(top, 'connectome-x.json');
  writeFileSync(unit, JSON.stringify({
    v: 1, name: 'connectome-x', argv: [process.execPath, join(work, 'host.mjs'), 'resident.json', '--headless'],
    workingDirectory: work, dataDir: data, log,
  } satisfies WindowsUnit));
  return { unit, data, log };
}

function run(unit: string, stopWaitMs = 30_000): Bun.Subprocess {
  const code = `const { supervise } = await import(${JSON.stringify(SUPERVISOR)});
    await supervise(${JSON.stringify(unit)}, { stopWaitMs: ${stopWaitMs}, retry: (exit, ran, failures) => ({ waitMs: exit === 75 ? 0 : 50, failures: failures + 1 }) });`;
  const child = Bun.spawn([process.execPath, '--no-env-file', '-e', code], { stdout: 'ignore', stderr: 'inherit' });
  running.push(child);
  return child;
}

async function until<T>(get: () => T | Promise<T>, good: (value: T) => boolean): Promise<T> {
  for (const end = Date.now() + 15_000; ;) {
    const value = await get();
    if (good(value)) return value;
    if (Date.now() > end) throw new Error(`waited in vain; the last value was ${JSON.stringify(value)}`);
    await Bun.sleep(50);
  }
}

const starts = (data: string): Array<Record<string, unknown>> => existsSync(join(data, 'starts'))
  ? readFileSync(join(data, 'starts'), 'utf-8').trim().split('\n').map((line) => JSON.parse(line)) : [];
const serving = (data: string) => existsSync(join(data, 'ipc.sock'));

describe('the supervisor of a Windows service', () => {
  test('starts the host as its unit says, again after a failure and after a restart it asks for, and stops it when asked', async () => {
    const { unit, data, log } = service([1, 75, 'serve']);
    const child = run(unit);
    await until(() => serving(data), Boolean);
    expect(starts(data)).toHaveLength(3);
    expect(starts(data)[2]).toMatchObject({ args: ['resident.json', '--headless'], supervised: '1' });
    const asked = await askSupervisor(unit, 'state');
    expect(asked).toEqual({ state: { supervisor: child.pid, host: starts(data)[2]!.pid as number, starts: 3, lastExit: 75 } });
    expect(await askSupervisor(unit, 'stop', 20_000)).toEqual({ stopped: 'asked' });
    expect(await child.exited).toBe(0);
    expect(await askSupervisor(unit, 'state')).toBeNull();
    const said = readFileSync(log, 'utf-8');
    expect(said).toContain('host says serve');
    expect(said).toContain('The host ended (exit 1). It starts again in 0.05 s.');
    expect(said).toContain('The host ended (exit 75). It starts again.');
  }, 30_000);

  test('a host that ends with 0 stays down, and its supervisor ends', async () => {
    const { unit, data } = service([0, 'serve']);
    expect(await run(unit).exited).toBe(0);
    expect(starts(data)).toHaveLength(1);
  }, 30_000);

  test('a host that doesn\'t stop in time is ended', async () => {
    const { unit, data } = service(['deaf']);
    const child = run(unit, 1_000);
    await until(() => serving(data), Boolean);
    expect(await askSupervisor(unit, 'stop', 20_000)).toEqual({ stopped: 'ended' });
    expect(await child.exited).toBe(0);
  }, 30_000);

  test('a stop between two starts ends the wait, and starts no host', async () => {
    const { unit, data } = service([1, 'serve']);
    const code = `const { supervise } = await import(${JSON.stringify(SUPERVISOR)});
      await supervise(${JSON.stringify(unit)}, { stopWaitMs: 1000, retry: () => ({ waitMs: 60_000, failures: 1 }) });`;
    const child = Bun.spawn([process.execPath, '-e', code], { stdout: 'ignore', stderr: 'inherit' });
    running.push(child);
    await until(() => askSupervisor(unit, 'state'), (asked) => asked !== null && 'state' in asked && asked.state.lastExit === 1);
    expect(await askSupervisor(unit, 'stop', 5_000)).toEqual({ stopped: 'asked' });
    expect(await child.exited).toBe(0);
    expect(starts(data)).toHaveLength(1);
  }, 30_000);
});

describe('retryDelay', () => {
  test('waits longer each time a host fails soon after its start, and starts over once one has run a while', () => {
    const waits: number[] = [];
    for (let failures = 0; waits.length < 8;) {
      const next = retryDelay(1, 500, failures);
      waits.push(next.waitMs);
      failures = next.failures;
    }
    expect(waits).toEqual([1_000, 2_000, 5_000, 10_000, 30_000, 60_000, 60_000, 60_000]);
    expect(retryDelay(1, 3_600_000, 7)).toEqual({ waitMs: 1_000, failures: 1 });
    expect(retryDelay(75, 500, 7)).toEqual({ waitMs: 0, failures: 0 });
  });
});

test('withEnv puts a name in place of the same name in another case, as Windows reads them', () => {
  expect(withEnv({ Path: 'a', HOME: 'h', GONE: undefined }, { PATH: 'b' })).toEqual({ HOME: 'h', PATH: 'b' });
});

test('a unit that service install didn\'t write is refused, saying why', () => {
  expect(readWindowsUnit('{')).toEqual({ why: 'it isn\'t JSON' });
  expect(readWindowsUnit('{"v":2}')).toEqual({ why: 'it has a version this release doesn\'t know' });
  expect(readWindowsUnit('{"v":1,"argv":["a","b"]}')).toMatchObject({ why: expect.stringContaining('a field') });
});
