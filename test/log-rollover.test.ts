import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import {
  appendFileSync, chmodSync, chownSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync,
  symlinkSync, truncateSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Writable } from 'node:stream';
import { gatherBugReportFacts } from '../src/bug-report.js';
import { LOG_MAX_BYTES, createLogStream, rollOverAtOpen } from '../src/log-rollover.js';
import { openReadlineTerminal } from '../src/readline-terminal.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'log-rollover-'));
  dirs.push(dir);
  return dir;
}

/** Grow a log to `size` with a hole, which takes no disk. */
function growTo(path: string, size: number): void {
  if (!existsSync(path)) writeFileSync(path, '');
  truncateSync(path, size);
}

const modeOf = (path: string): number => statSync(path).mode & 0o777;

const written = (stream: Writable, text: string) => new Promise<void>((resolve, reject) => {
  stream.write(text, (err) => { if (err) reject(err); else resolve(); });
});
const ended = (stream: Writable) => new Promise<void>((resolve) => { stream.end(() => resolve()); });

const MOVED = (name: string) => `${name} was over ${LOG_MAX_BYTES} bytes and was moved to ${name}.1\n`;
const ROLLED = (name: string) =>
  new RegExp(`^\\n--- session \\S+ ---\\n${name} rolled over at \\d+ bytes; the lines before this are in ${name}\\.1\\n`);

describe('a log about to be opened', () => {
  test('is moved to .1 at the cap, replacing the one before, and left alone below it or when there is none', () => {
    const log = join(tempDir(), 'x.log');
    expect(rollOverAtOpen(log).said).toBe('');
    growTo(log, LOG_MAX_BYTES - 1);
    expect(rollOverAtOpen(log).said).toBe('');
    expect(existsSync(`${log}.1`)).toBe(false);
    writeFileSync(`${log}.1`, 'older');
    growTo(log, LOG_MAX_BYTES);
    expect(rollOverAtOpen(log).said).toBe(MOVED('x.log'));
    expect(statSync(log).size).toBe(0);
    expect(statSync(`${log}.1`).size).toBe(LOG_MAX_BYTES);
  });

  test('that can\'t be moved stays, and the line says why', () => {
    const log = join(tempDir(), 'x.log');
    growTo(log, LOG_MAX_BYTES);
    mkdirSync(join(`${log}.1`, 'in-the-way'), { recursive: true });
    expect(rollOverAtOpen(log).said).toStartWith(`x.log is over ${LOG_MAX_BYTES} bytes and couldn't be moved to x.log.1: `);
    expect(statSync(log).size).toBe(LOG_MAX_BYTES);
    // Said once: the log isn't tried again at its first line, only a MiB on.
    const { live } = rollOverAtOpen(log);
    const fd = openSync(log, 'a');
    try {
      expect(live(fd)).toBe(fd);
      expect(statSync(log).size).toBe(LOG_MAX_BYTES);
    } finally {
      closeSync(fd);
    }
  });
});

describe('a log held open', () => {
  test('that can\'t be moved keeps its lines, says so once, and is tried again a MiB on', () => {
    const log = join(tempDir(), 'tui-error.log');
    const rollOver = rollOverAtOpen(log).live;
    let fd = openSync(log, 'a');
    try {
      growTo(log, LOG_MAX_BYTES);
      mkdirSync(join(`${log}.1`, 'in-the-way'), { recursive: true });
      expect(rollOver(fd)).toBe(fd);
      const said = statSync(log).size;
      expect(said).toBeGreaterThan(LOG_MAX_BYTES);
      expect(rollOver(fd)).toBe(fd);
      expect(statSync(log).size).toBe(said);
      rmSync(`${log}.1`, { recursive: true });
      growTo(log, LOG_MAX_BYTES + 2 * 1024 * 1024);
      fd = rollOver(fd);
      expect(readFileSync(log, 'utf8')).toMatch(ROLLED('tui-error.log'));
      expect(statSync(`${log}.1`).size).toBe(LOG_MAX_BYTES + 2 * 1024 * 1024);
    } finally {
      closeSync(fd);
    }
  });

  test('whose next file can\'t be opened gets its name back, and is rolled over a MiB on', () => {
    const log = join(tempDir(), 'tui-error.log');
    const rollOver = rollOverAtOpen(log).live;
    const fd = openSync(log, 'a');
    let next = fd;
    try {
      growTo(log, LOG_MAX_BYTES);
      const noOpen = spyOn(fs, 'openSync').mockImplementation(() => { throw Object.assign(new Error('no inode'), { code: 'ENOSPC' }); });
      try { next = rollOver(fd); } finally { noOpen.mockRestore(); }
      expect(next).toBe(fd);
      expect(statSync(log).ino).toBe(fstatSync(fd).ino);
      expect(existsSync(`${log}.1`)).toBe(false);
      expect(readFileSync(log).subarray(-200).toString()).toContain('(no inode); trying again in ');
      growTo(log, LOG_MAX_BYTES + 2 * 1024 * 1024);
      next = rollOver(fd);
      expect(readFileSync(log, 'utf8')).toMatch(ROLLED('tui-error.log'));
      expect(() => fstatSync(fd)).toThrow('EBADF');
    } finally {
      closeSync(next);
    }
  });

  test('whose path was deleted, or given to another file, is opened anew, and no file is renamed', () => {
    for (const other of [undefined, 'another file\n']) {
      const log = join(tempDir(), 'tui-error.log');
      const rollOver = rollOverAtOpen(log).live;
      let fd = openSync(log, 'a');
      try {
        growTo(log, LOG_MAX_BYTES);
        chmodSync(log, 0o600);
        if (other === undefined) unlinkSync(log);
        else { renameSync(log, `${log}.moved`); writeFileSync(log, other); chmodSync(log, 0o640); }
        fd = rollOver(fd);
        expect(modeOf(log)).toBe(other === undefined ? 0o600 : 0o640);
        const text = readFileSync(log, 'utf8');
        expect(text).toStartWith(`${other ?? ''}\n--- session `);
        expect(text).toEndWith(' ---\ntui-error.log was gone (deleted, or moved by something other than the host) and was opened anew\n');
        expect(existsSync(`${log}.1`)).toBe(false);
        // The run's earlier lines aren't in this file, and /bug says so.
        const facts = gatherBugReportFacts({ mode: 'tui', dataDir: dirname(log), recipe: {}, liveServers: [], serverConfig: () => undefined });
        expect(facts.hostErrors?.truncated).toBe(true);
      } finally {
        closeSync(fd);
      }
    }
  });
});

test('the TUI\'s log stream appends, and past the cap goes on in a new file, with no line lost', async () => {
  const log = join(tempDir(), 'tui-error.log');
  writeFileSync(log, 'earlier\n');
  const stream = createLogStream(log, rollOverAtOpen(log).live);
  await written(stream, 'one\n');
  expect(readFileSync(log, 'utf8')).toBe('earlier\none\n');
  growTo(log, LOG_MAX_BYTES - 4);
  // Queued together: the first crosses the cap, the rest go to the new file.
  stream.write('two\n');
  stream.write('three\n');
  stream.write('four\n');
  await ended(stream);
  expect(readFileSync(`${log}.1`).subarray(-4).toString()).toBe('two\n');
  expect(readFileSync(log, 'utf8')).toMatch(ROLLED('tui-error.log'));
  expect(readFileSync(log, 'utf8')).toEndWith('in tui-error.log.1\nthree\nfour\n');
});

test('an empty write to the TUI\'s log stream is no failure, and the lines after it are kept', async () => {
  const log = join(tempDir(), 'tui-error.log');
  const stream = createLogStream(log, rollOverAtOpen(log).live);
  await written(stream, 'one\n');
  await written(stream, '');
  await written(stream, 'two\n');
  await ended(stream);
  expect(readFileSync(log, 'utf8')).toBe('one\ntwo\n');
});

describe('the file that takes a log\'s place', () => {
  /** Roll a log over at a start, then live, and give each new file to `check`. */
  function rollTwice(log: string, check: () => void): void {
    truncateSync(log, LOG_MAX_BYTES);
    const { said, live } = rollOverAtOpen(log);
    expect(said).not.toBe('');
    let fd = openSync(log, 'a');
    try {
      check();
      truncateSync(log, LOG_MAX_BYTES);
      fd = live(fd);
      expect(statSync(log).size).toBeLessThan(1024);
      check();
    } finally {
      closeSync(fd);
    }
  }

  test('has the old one\'s mode, narrower or wider than the umask gives', () => {
    const umask = process.umask(0o022);
    try {
      for (const mode of [0o600, 0o640, 0o664]) {
        const log = join(tempDir(), 'tui-error.log');
        writeFileSync(log, '');
        chmodSync(log, mode);
        rollTwice(log, () => { expect(modeOf(log)).toBe(mode); });
      }
    } finally {
      process.umask(umask);
    }
  });

  // Needs a second group this user is in, to give the log to.
  const group = process.getgroups?.().find((gid) => gid !== process.getgid?.());
  test.skipIf(group === undefined)('has the old one\'s group, or no group\'s bits where it can\'t be given', () => {
    const log = join(tempDir(), 'tui-error.log');
    writeFileSync(log, '');
    chownSync(log, process.getuid!(), group!);
    chmodSync(log, 0o640);
    rollTwice(log, () => {
      expect(statSync(log).gid).toBe(group!);
      expect(modeOf(log)).toBe(0o640);
    });
    const noChown = spyOn(fs, 'fchownSync').mockImplementation(() => { throw new Error('EPERM'); });
    try {
      rollTwice(log, () => {
        expect(modeOf(log)).toBe(0o600);
        // As it was, for the live rollover to take the group from again.
        chownSync(log, process.getuid!(), group!);
        chmodSync(log, 0o640);
      });
    } finally {
      noChown.mockRestore();
    }
  });

  test('is the target\'s when the log is a link, which stays', () => {
    const log = join(tempDir(), 'tui-error.log');
    const target = join(tempDir(), 'linked.log');
    writeFileSync(target, '');
    symlinkSync(target, log);
    rollTwice(log, () => {
      expect(lstatSync(log).isSymbolicLink()).toBe(true);
      expect(statSync(`${target}.1`).size).toBe(LOG_MAX_BYTES);
      expect(existsSync(`${log}.1`)).toBe(false);
    });
  });
});

test('the TUI\'s log stream reports a log it can\'t open as an error event, not a throw', async () => {
  const log = join(tempDir(), 'tui-error.log');
  mkdirSync(log);
  const stream = createLogStream(log, rollOverAtOpen(log).live);
  const error = await new Promise<NodeJS.ErrnoException>((resolve) => { stream.on('error', resolve); });
  expect(error.code).toBe('EISDIR');
});

test('readline-error.log rolls over at a start and live, and stays its owner\'s alone', () => {
  const dir = tempDir();
  const log = join(dir, 'readline-error.log');
  writeFileSync(log, '', { mode: 0o600 });
  growTo(log, LOG_MAX_BYTES);
  const terminal = openReadlineTerminal(dir, { showing: () => false, redraw: () => {} });
  let atStart = '', live = '';
  try {
    atStart = readFileSync(log, 'utf8');
    console.error('[mcpl] before');
    growTo(log, LOG_MAX_BYTES);
    console.error('[gate] after');
    live = readFileSync(log, 'utf8');
  } finally {
    terminal.end();
  }
  expect(atStart).toMatch(/^\n--- session \S+ ---\n/);
  expect(atStart).toEndWith(MOVED('readline-error.log'));
  expect(live).toMatch(ROLLED('readline-error.log'));
  expect(live).toEndWith('[gate] after\n');
  expect(modeOf(log)).toBe(0o600);
  expect(readFileSync(`${log}.1`).subarray(0, 1024).toString()).toContain('[mcpl] before\n');
});

for (const [mode, name, linked] of [
  ['tui', 'tui-error.log', false], ['readline', 'readline-error.log', false], ['tui', 'tui-error.log', true],
] as const) {
  test(`/bug reads ${name}.1 too after ${name}${linked ? ', a link,' : ''} rolled over live, back to the run's marker`, () => {
    const dir = tempDir();
    const log = join(dir, name);
    if (linked) symlinkSync(join(tempDir(), 'linked.log'), log);
    const rollOver = rollOverAtOpen(log).live;
    writeFileSync(log, '\n--- session 2026-10-11T22:00:00.000Z ---\n[mcpl] older run\n');
    growTo(log, LOG_MAX_BYTES);
    appendFileSync(log, '\n--- session 2026-10-11T23:30:00.000Z ---\n[mcpl] a\n[gate] b\n');
    const fd = rollOver(openSync(log, 'a'));
    closeSync(fd);
    appendFileSync(log, '[mcpl] c\n');
    const facts = gatherBugReportFacts({ mode, dataDir: dir, recipe: {}, liveServers: [], serverConfig: () => undefined });
    expect(facts.hostErrors?.log).toBe(`${name}.1 + ${name}`);
    expect(facts.hostErrors?.tags).toEqual([['mcpl', 2], ['gate', 1]]);
    expect(facts.hostErrors?.truncated).toBe(false);
  });
}
