import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import {
  existsSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveIdleStopRequests } from '../src/idle-stop.js';
import { serveQuarantineRequests } from '../src/quarantine-operator.js';

// The lifecycle of connectome quarantine's own socket (docs/fleet-protocol.md §1.1): what it leaves at its
// path, who can connect, and the 64 KiB line cap.

const INDEX_PATH = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'src', 'index.ts');
// No agent is loaded, so an inspect is answered `refused` at once.
const APP = { framework: { getAgent: () => null }, stopping: false, switching: false } as never;
const READY = { pid: 1, recipe: 'quarantine socket test' };

let dir: string;
let path: string;
let lines: string[];
const closers: Array<() => void> = [];
const servers: Server[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'quarantine-socket-')));
  path = join(dir, 'quarantine.sock');
  lines = [];
});

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  rmSync(dir, { recursive: true, force: true });
});

async function waitFor(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Serves the quarantine socket at `path`, and waits until it says whether it listens there. */
async function serve(): Promise<void> {
  closers.push(serveQuarantineRequests(APP, path, READY, (line) => lines.push(line)));
  await waitFor(() => lines.some((l) => l.startsWith('quarantine socket listening at') || l.startsWith('quarantine socket unavailable')),
    'the quarantine socket listens or says why not');
}

/** A listener of another process's at `at`, which answers each connection with `hello <tag>`. */
async function listener(at: string, tag: string): Promise<Server> {
  const server = createServer((socket) => socket.end(`hello ${tag}\n`));
  servers.push(server);
  await new Promise<void>((done) => server.listen(at, done));
  return server;
}

/** The first thing whoever listens at `at` says. */
function hear(at: string): Promise<string> {
  return new Promise((done, fail) => {
    const socket = connect(at);
    let heard = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      heard += chunk;
      if (heard.includes('\n')) { socket.destroy(); done(heard.slice(0, heard.indexOf('\n'))); }
    });
    socket.on('error', fail);
  });
}

const inode = (at: string): bigint => lstatSync(at, { bigint: true }).ino;

test('a live listener already at the path is left listening there, and the host runs without its quarantine socket', async () => {
  await listener(path, 'interactive');
  const before = inode(path);
  await serve();
  expect(inode(path)).toBe(before);
  expect(await hear(path)).toBe('hello interactive');
  expect(lines.join('\n')).toContain('something listens on; it was left as it is');
});

test('a file that isn\'t a socket is left at the path', async () => {
  writeFileSync(path, 'operator notes');
  await serve();
  expect(readFileSync(path, 'utf8')).toBe('operator notes');
  expect(lines.join('\n')).toContain('isn\'t a socket; it was left as it is');
});

test('a leftover socket nothing listens on is replaced, and no private directory is left beside it', async () => {
  const leftover = await listener(path, 'gone');
  // Bun's close unlinks its own path, so the leftover is linked elsewhere first and moved back.
  linkSync(path, `${path}.keep`);
  await new Promise((done) => leftover.close(done));
  servers.splice(servers.indexOf(leftover), 1);
  linkSync(`${path}.keep`, path);
  unlinkSync(`${path}.keep`);
  await serve();
  expect(JSON.parse(await hear(path))).toMatchObject({ type: 'lifecycle', phase: 'ready' });
  expect(readdirSync(dir)).toEqual(['quarantine.sock']);
});

test('shutdown leaves a socket that replaced this host\'s, and removes its own', async () => {
  await serve();
  unlinkSync(path);
  await listener(path, 'replacement');
  closers.pop()!();
  expect(await hear(path)).toBe('hello replacement');

  rmSync(path);
  servers.splice(0).forEach((server) => server.close());
  await serve();
  closers.pop()!();
  expect(existsSync(path)).toBe(false);
});

test('only the owner can connect, even under umask 000', async () => {
  const umask = process.umask(0);
  try {
    await serve();
  } finally {
    process.umask(umask);
  }
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
});

/**
 * Serves `which` under `umask` where chmod on a socket fails with `code`, as virtiofs is reported to do (#834).
 * With `made`, the socket has that mode whatever the umask, as a directory's default permissions can give it.
 */
async function serveWithoutChmod(which: 'quarantine' | 'idle-stop', code: string, umask: number, made?: number): Promise<void> {
  const real = fs.chmodSync;
  const refusing = spyOn(fs, 'chmodSync').mockImplementation(((at: fs.PathLike, mode: fs.Mode) => {
    if (lstatSync(at).isSocket()) {
      if (made !== undefined) real(at, made);
      throw Object.assign(new Error(`${code}: chmod '${String(at)}'`), { code });
    }
    return real(at, mode);
  }) as typeof fs.chmodSync);
  const before = process.umask(umask);
  try {
    if (which === 'quarantine') {
      await serve();
    } else {
      const log = (line: string): void => { lines.push(line); };
      closers.push(serveIdleStopRequests(path, () => ({ result: 'busy', reason: 'turn' }), log).close);
      await waitFor(() => lines.some((l) => /^idle-stop socket (listening at|unavailable)/.test(l)), 'the idle-stop socket listens or says why not');
    }
  } finally {
    process.umask(before);
    refusing.mockRestore();
  }
}

for (const which of ['quarantine', 'idle-stop'] as const) {
  test(`the ${which} socket is placed where chmod isn't supported, when only the host's user can connect`, async () => {
    for (const code of ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP']) {
      lines = [];
      await serveWithoutChmod(which, code, 0o022);
      expect(lines).toEqual([
        `${which} socket keeps mode 0755, as chmod on it failed (${code}); only its owner can write to it, which connecting takes`,
        `${which} socket listening at ${path}`,
      ]);
      expect(lstatSync(path).mode & 0o777).toBe(0o755);
      await new Promise<void>((done, fail) => {
        const socket = connect(path, () => { socket.destroy(); done(); });
        socket.on('error', fail);
      });
      closers.pop()!();
      expect(readdirSync(dir)).toEqual([]);
    }
  });

  test(`the ${which} socket isn't placed where chmod isn't supported, unless the host's user alone could connect`, async () => {
    for (const [umask, made, mode] of [
      [0o002, undefined, '0775'], [0o020, undefined, '0757'], [0o222, undefined, '0555'],
      [0o022, 0o777, '0777'], [0o022, 0o555, '0555'],
    ] as const) {
      lines = [];
      await serveWithoutChmod(which, 'EINVAL', umask, made);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toStartWith(`${which} socket unavailable`);
      expect(lines[0]).toContain(`(EINVAL), and it was made with mode ${mode} and owner uid ${process.getuid!()}, which doesn't`);
      expect(readdirSync(dir)).toEqual([]);
    }
    // The mode it has decides, not the umask.
    lines = [];
    await serveWithoutChmod(which, 'EINVAL', 0o002, 0o700);
    expect(lines.at(-1)).toBe(`${which} socket listening at ${path}`);
  });
}

test('a socket the filesystem gives another owner isn\'t placed where chmod isn\'t supported', async () => {
  const uid = process.getuid!();
  const other = spyOn(process, 'getuid').mockReturnValue(uid + 1);
  try {
    await serveWithoutChmod('quarantine', 'EINVAL', 0o022);
  } finally {
    other.mockRestore();
  }
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith('quarantine socket unavailable');
  expect(lines[0]).toContain(`mode 0755 and owner uid ${uid}, which doesn't`);
  expect(readdirSync(dir)).toEqual([]);
});

test('any other chmod failure still leaves the host without the socket', async () => {
  await serveWithoutChmod('quarantine', 'EPERM', 0o077);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith('quarantine socket unavailable');
  expect(lines[0]).toContain('EPERM');
  expect(readdirSync(dir)).toEqual([]);
});

test('a line over 64 KiB closes the connection unanswered; one within it is answered', async () => {
  await serve();
  const ask = (note: string): Promise<{ answers: Array<Record<string, unknown>>; closed: boolean }> =>
    new Promise((done) => {
      const socket: Socket = connect(path);
      const answers: Array<Record<string, unknown>> = [];
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
          const event = JSON.parse(buffer.slice(0, i)) as Record<string, unknown>;
          buffer = buffer.slice(i + 1);
          if (event.type === 'lifecycle') {
            socket.write(JSON.stringify({ type: 'quarantine-request', request: { op: 'inspect', agent: 'commander' }, corrId: 'c', note }) + '\n');
          } else {
            answers.push(event);
            socket.destroy();
            done({ answers, closed: false });
          }
        }
      });
      socket.on('close', () => done({ answers, closed: true }));
    });
  // 65,645 bytes, in one write with its newline.
  const over = await ask('a'.repeat(65_536));
  expect(over).toEqual({ answers: [], closed: true });
  expect(lines).toContain('quarantine socket: a line over 64 KiB closed its connection');
  const within = await ask('a'.repeat(60_000));
  expect(within.answers[0]).toMatchObject({ type: 'quarantine-response', corrId: 'c', status: 'refused' });
});

test('a headless host whose --socket-path is DATA_DIR/quarantine.sock starts, and that socket is ipc.sock', async () => {
  writeFileSync(join(dir, 'recipe.json'), JSON.stringify({
    name: 'Quarantine Socket Path Test',
    agent: { name: 'commander', systemPrompt: 'never asked to infer in this test' },
    modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
  }));
  const child = spawn('bun', [INDEX_PATH, join(dir, 'recipe.json'), '--headless', '--socket-path', path], {
    cwd: dir, env: { ...process.env, ANTHROPIC_API_KEY: 'sk-test-quarantine', DATA_DIR: dir }, stdio: 'ignore',
  });
  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
  try {
    await waitFor(() => child.exitCode !== null || readFileSync(join(dir, 'headless.log'), { encoding: 'utf8', flag: 'a+' })
      .includes(`socket listening at ${path}`), 'the host listens or exits', 15_000);
    expect(child.exitCode).toBeNull();
    const ready = JSON.parse(await hear(path)) as Record<string, unknown>;
    // ipc.sock's ready carries the data directory; the quarantine socket's doesn't.
    expect(ready).toMatchObject({ type: 'lifecycle', phase: 'ready', dataDir: dir });
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
}, 30_000);
