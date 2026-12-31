import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import {
  appendFileSync, chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync,
  symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { gatherBugReportFacts } from '../src/bug-report.js';
import { LOG_MAX_BYTES, createLogStream, liveRollover, rollOverIfLarge } from '../src/log-rollover.js';
import { openReadlineTerminal } from '../src/readline-terminal.js';

const MIB = 1024 * 1024;
const dirs: string[] = [];
const fds: number[] = [];
afterEach(() => {
  for (const fd of fds.splice(0)) closeSync(fd);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'log-rollover-'));
  dirs.push(dir);
  return dir;
}

/** Open a log as its writers do; closed after the test. */
function openLog(path: string): number {
  const fd = openSync(path, 'a');
  fds.push(fd);
  return fd;
}

const written = (stream: Writable, text: string) => new Promise<void>((resolve, reject) => {
  stream.write(text, (err) => { if (err) reject(err); else resolve(); });
});
const ended = (stream: Writable) => new Promise<void>((resolve) => { stream.end(() => resolve()); });

const ROLLED = (name: string) =>
  new RegExp(`^\\n--- session \\S+ ---\\n${name} rolled over at \\d+ bytes; the lines before this are in ${name}\\.1\\n`);

describe('a log at the cap', () => {
  test('has its bytes moved to .1, replacing the one before, and is left alone below it', () => {
    const log = join(tempDir(), 'x.log');
    const fd = openLog(log);
    expect(rollOverIfLarge(log, fd)).toBeNull();
    const bytes = randomBytes(LOG_MAX_BYTES + 12_345);
    writeFileSync(log, bytes.subarray(0, LOG_MAX_BYTES - 1));
    expect(rollOverIfLarge(log, fd)).toBeNull();
    expect(existsSync(`${log}.1`)).toBe(false);
    writeFileSync(`${log}.1`, 'older');
    writeFileSync(log, bytes);
    expect(rollOverIfLarge(log, fd)).toEqual({
      done: true, said: `x.log rolled over at ${bytes.length} bytes; the lines before this are in x.log.1\n`,
    });
    expect(statSync(log).size).toBe(0);
    const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
    expect(sha(readFileSync(`${log}.1`))).toBe(sha(bytes));
    expect(readdirSync(join(log, '..')).sort()).toEqual(['x.log', 'x.log.1']);
    if (process.platform === 'linux') {
      const open = readdirSync('/proc/self/fd').filter((n) => { try { return readlinkSync(`/proc/self/fd/${n}`).startsWith(log); } catch { return false; } });
      expect(open).toEqual([String(fd)]);
    }
  });

  test('stays the same file, with its mode and links, and its .1 is its owner\'s alone', () => {
    const log = join(tempDir(), 'x.log');
    const target = join(tempDir(), 'target.log');
    writeFileSync(target, '');
    linkSync(target, `${target}.hard`);
    symlinkSync(target, log);
    const umask = process.umask(0);
    try {
      chmodSync(target, 0o664);
      const before = statSync(target);
      truncateSync(target, LOG_MAX_BYTES);
      expect(rollOverIfLarge(log, openLog(log))?.done).toBe(true);
      const after = statSync(target);
      expect(lstatSync(log).isSymbolicLink()).toBe(true);
      expect([after.size, after.ino, after.mode, after.nlink]).toEqual([0, before.ino, before.mode, 2]);
      expect(statSync(`${log}.1`).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(umask);
    }
  });

  test('takes the next lines of every descriptor open on it at its new end', () => {
    const log = join(tempDir(), 'x.log');
    const fd = openLog(log), other = openLog(log);
    truncateSync(log, LOG_MAX_BYTES);
    fs.writeSync(other, 'before\n');
    expect(rollOverIfLarge(log, fd)?.done).toBe(true);
    fs.writeSync(other, 'other\n');
    fs.writeSync(fd, 'own\n');
    expect(readFileSync(log, 'utf8')).toBe('other\nown\n');
    expect(readFileSync(`${log}.1`).subarray(-8).toString()).toBe('\0before\n');
  });

  test('that can\'t be copied keeps its lines and its older .1, says why once, and is tried again a MiB on', () => {
    const log = join(tempDir(), 'x.log');
    const fd = openLog(log);
    const rollOver = liveRollover(log);
    truncateSync(log, LOG_MAX_BYTES);
    writeFileSync(`${log}.1`, 'older');
    // What a crash in the middle of a copy leaves.
    writeFileSync(`${log}.1.tmp`, 'half');
    const real = fs.writeFileSync;
    let chunks = 0;
    const full = spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
      if (++chunks === 3) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      real(...args);
    });
    try { rollOver(fd); } finally { full.mockRestore(); }
    expect(chunks).toBe(3);
    const said = `x.log is past ${LOG_MAX_BYTES} bytes and couldn't be rolled over to x.log.1 (ENOSPC: no space left on device)\n`;
    expect(statSync(log).size).toBe(LOG_MAX_BYTES + said.length);
    expect(readFileSync(log).subarray(-said.length).toString()).toBe(said);
    expect(readFileSync(`${log}.1`, 'utf8')).toBe('older');
    expect(existsSync(`${log}.1.tmp`)).toBe(false);
    rollOver(fd);
    expect(statSync(log).size).toBe(LOG_MAX_BYTES + said.length);
    truncateSync(log, LOG_MAX_BYTES + MIB);
    rollOver(fd);
    expect(readFileSync(log, 'utf8')).toMatch(ROLLED('x.log'));
    expect(statSync(`${log}.1`).size).toBe(LOG_MAX_BYTES + MIB);
  });

  test('that was emptied after a failed try is rolled over at the cap again', () => {
    const log = join(tempDir(), 'x.log');
    const fd = openLog(log);
    const rollOver = liveRollover(log);
    mkdirSync(join(`${log}.1`, 'in-the-way'), { recursive: true });
    truncateSync(log, LOG_MAX_BYTES + 5 * MIB);
    rollOver(fd);
    rmSync(`${log}.1`, { recursive: true });
    truncateSync(log, 0);
    rollOver(fd);
    truncateSync(log, LOG_MAX_BYTES);
    rollOver(fd);
    expect(statSync(`${log}.1`).size).toBe(LOG_MAX_BYTES);
  });

  test('whose .1 can\'t be replaced is left as it is, with no copy left behind', () => {
    const log = join(tempDir(), 'x.log');
    const fd = openLog(log);
    truncateSync(log, LOG_MAX_BYTES);
    mkdirSync(join(`${log}.1`, 'in-the-way'), { recursive: true });
    const rolled = rollOverIfLarge(log, fd);
    expect(rolled?.done).toBe(false);
    expect(rolled?.said).toStartWith(`x.log is past ${LOG_MAX_BYTES} bytes and couldn't be rolled over to x.log.1 (`);
    expect(statSync(log).size).toBe(LOG_MAX_BYTES);
    expect(existsSync(`${log}.1.tmp`)).toBe(false);
  });

  test('that was moved or deleted under its writer isn\'t emptied, nor is the file now at its path', () => {
    for (const other of [undefined, 'another file\n']) {
      const log = join(tempDir(), 'x.log');
      const fd = openLog(log);
      truncateSync(log, LOG_MAX_BYTES);
      renameSync(log, `${log}.moved`);
      if (other !== undefined) writeFileSync(log, other);
      expect(rollOverIfLarge(log, fd)?.done).toBe(false);
      expect(statSync(`${log}.moved`).size).toBe(LOG_MAX_BYTES);
      expect(existsSync(log) ? readFileSync(log, 'utf8') : undefined).toBe(other);
      expect(existsSync(`${log}.1`)).toBe(false);
    }
  });
});

describe('the TUI\'s log stream', () => {
  test('appends, and rolls over between two lines, with none lost', async () => {
    const log = join(tempDir(), 'tui-error.log');
    writeFileSync(log, 'earlier\n');
    const stream = createLogStream(log);
    await written(stream, 'one\n');
    // An empty write is no failure.
    await written(stream, '');
    await written(stream, 'two\n');
    expect(readFileSync(log, 'utf8')).toBe('earlier\none\ntwo\n');
    truncateSync(log, LOG_MAX_BYTES - 4);
    // Queued together: the first reaches the cap, the rest go to the emptied log.
    for (const line of ['abc\n', 'three\n', 'four\n']) stream.write(line);
    await ended(stream);
    expect(readFileSync(`${log}.1`).subarray(-5).toString()).toBe('\0abc\n');
    expect(readFileSync(log, 'utf8')).toMatch(ROLLED('tui-error.log'));
    expect(readFileSync(log, 'utf8')).toEndWith('in tui-error.log.1\nthree\nfour\n');
  });

  test('reports a log it can\'t open as an error event, not a throw', async () => {
    const log = join(tempDir(), 'tui-error.log');
    mkdirSync(log);
    const stream = createLogStream(log);
    const error = await new Promise<NodeJS.ErrnoException>((resolve) => { stream.on('error', resolve); });
    expect(error.code).toBe('EISDIR');
  });
});

test('readline-error.log rolls over at a start and live', () => {
  const dir = tempDir();
  const log = join(dir, 'readline-error.log');
  writeFileSync(log, '');
  truncateSync(log, LOG_MAX_BYTES);
  const terminal = openReadlineTerminal(dir, { showing: () => false, redraw: () => {} });
  let atStart = '', live = '';
  try {
    atStart = readFileSync(log, 'utf8');
    console.error('[mcpl] before');
    truncateSync(log, LOG_MAX_BYTES);
    console.error('[gate] after');
    live = readFileSync(log, 'utf8');
  } finally {
    terminal.end();
  }
  expect(atStart).toMatch(ROLLED('readline-error.log'));
  expect(atStart).toMatch(/\n--- session \S+ ---\n$/);
  expect(live).toMatch(ROLLED('readline-error.log'));
  expect(live).toEndWith('in readline-error.log.1\n[gate] after\n');
  expect(readFileSync(`${log}.1`).subarray(0, 1024).toString()).toContain('[mcpl] before\n');
});

for (const [mode, name] of [['tui', 'tui-error.log'], ['readline', 'readline-error.log']] as const) {
  test(`/bug reads ${name}.1 too after ${name} rolled over live, back to the run's marker, and not after a rollover at the run's start`, () => {
    const dir = tempDir();
    const log = join(dir, name);
    const fd = openLog(log);
    const facts = () => gatherBugReportFacts({ mode, dataDir: dir, recipe: {}, liveServers: [], serverConfig: () => undefined }).hostErrors;
    writeFileSync(log, '\n--- session 2026-10-11T22:00:00.000Z ---\n[mcpl] older run\n');
    truncateSync(log, LOG_MAX_BYTES);
    appendFileSync(log, '\n--- session 2026-10-11T23:30:00.000Z ---\n[mcpl] a\n[gate] b\n');
    liveRollover(log)(fd);
    appendFileSync(log, '[mcpl] c\n');
    expect(facts()).toMatchObject({ log: `${name}.1 + ${name}`, tags: [['mcpl', 2], ['gate', 1]], truncated: false });
    // A next run's own marker follows the notice, so the .1 isn't that run's.
    appendFileSync(log, '\n--- session 2026-10-12T23:30:00.000Z ---\n[mcpl] d\n');
    expect(facts()).toMatchObject({ log: name, tags: [['mcpl', 1]], truncated: false });
  });
}
