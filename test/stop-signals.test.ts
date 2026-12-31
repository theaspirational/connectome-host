/** Signals and lost terminals sent to real hosts, each with a module that records its stop. */
import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const INDEX_PATH = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'src', 'index.ts');
const MODULES_OFF = { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false };
// Its timer outlives its stop, as a careless extension's can. A session switch makes a second generation of the module.
const PROBE = `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let made = 0;
export function register(api, config) {
  if (config.timer) setInterval(() => {}, 1000);
  const mark = (name) => { writeFileSync(join(config.marks, name), ''); };
  const until = async (name) => { while (!existsSync(join(config.marks, name))) await new Promise((r) => setTimeout(r, 10)); };
  api.registerModule(() => { const generation = ++made; return {
    name: 'stop-probe',
    getTools() { return []; },
    async start() {
      if (generation !== config.holdStart) return;
      mark('starting');
      await until('start-go');
    },
    async stop() {
      mark('stopping');
      if (config.hold) await until('stop-go');
      // Bun tells of a closed pipe at the second write to it.
      for (let i = 0; i < 2; i++) {
        process.stdout.write('the probe stops\\n');
        await new Promise((r) => setTimeout(r, 50));
      }
      if (generation === config.failStop) throw new Error('the probe fails to stop');
      mark('stopped');
    },
    async handleToolCall() { return { success: false, error: 'no tools' }; },
    async onProcess() { return {}; },
  }; });
}
`;

interface Options {
  /** `fastReply` streams without a pause, which keeps the host writing while a signal waits to be heard. */
  fastReply?: boolean;
  hold?: boolean; timer?: boolean; webui?: boolean; fleet?: boolean; slowReply?: boolean; nohup?: boolean;
  /** The generation of the module whose stop throws, and the one whose start waits. */
  failStop?: number; holdStart?: number;
  /** Signals the host is started with ignored, as a shell does for a background job. */
  ignoring?: string;
  input?: string | 'fifo';
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean(); });

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** A batch given `input` reads it from a file, or from a named pipe, and prints to a terminal; any other reads and
 *  prints to pipes. */
function startHost(mode: 'readline' | 'batch' | 'headless', options: Options = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stop-signals-')));
  const childDir = join(dir, 'child');
  mkdirSync(childDir);
  writeFileSync(join(dir, 'probe.ts'), PROBE);
  const agent = {
    name: 'agent', provider: 'mock', systemPrompt: 'You are a mock agent for offline host testing.',
    mock: { echoMode: false, defaultResponse: 'word '.repeat(options.fastReply ? 200_000 : 2_000), streamChunkSize: 5, streamChunkDelayMs: options.slowReply ? 50 : 0 },
  };
  const childRecipe = join(dir, 'child.json');
  writeFileSync(childRecipe, JSON.stringify({ name: 'Child', agent, modules: MODULES_OFF }));
  const recipe = join(dir, 'recipe.json');
  writeFileSync(recipe, JSON.stringify({
    name: 'Stop signals test', agent,
    modules: {
      ...MODULES_OFF,
      ...(options.webui ? { webui: { host: '127.0.0.1', port: 0 } } : {}),
      ...(options.fleet ? { fleet: { children: [{ name: 'child', recipe: childRecipe, dataDir: childDir, autoStart: true }] } } : {}),
    },
    extensions: { probe: { kind: 'module', path: join(dir, 'probe.ts'), config: { marks: dir, hold: options.hold === true, timer: options.timer === true, failStop: options.failStop, holdStart: options.holdStart } } },
  }));

  let shown = '';
  const decoder = new TextDecoder();
  const take = (data: Uint8Array): void => { shown += decoder.decode(data, { stream: true }); };
  const fifo = options.input === 'fifo' ? join(dir, 'input') : null;
  if (fifo) Bun.spawnSync(['mkfifo', fifo]);
  else if (options.input !== undefined) writeFileSync(join(dir, 'input'), options.input);
  // Open for reading and writing, so that neither this nor the host's open waits for the other end.
  const fifoEnd = fifo ? openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK) : null;
  const terminal = mode === 'readline' || options.input !== undefined ? new Bun.Terminal({ cols: 160, rows: 50, data: (_terminal, data) => { take(data); } }) : null;
  const command = [
    ...(options.nohup ? ['nohup'] : []), ...(options.ignoring ? ['sh', '-c', `trap '' ${options.ignoring}; exec "$0" "$@"`] : []),
    ...(options.input !== undefined ? ['sh', '-c', 'exec "$0" "$@" < input'] : []), process.execPath, INDEX_PATH, recipe,
    ...(mode === 'readline' ? ['--no-tui'] : mode === 'headless' ? ['--headless'] : []),
  ];
  const settings = { cwd: dir, env: { ...process.env, DATA_DIR: dir, TERM: 'xterm-256color' } };
  const piped = terminal ? null : spawn(command[0]!, command.slice(1), settings);
  piped?.stdout.on('data', take);
  piped?.stderr.resume();
  const host = piped ?? Bun.spawn(command, { ...settings, terminal: terminal! });
  const exited = piped ? new Promise<void>((done) => { piped.on('close', () => { done(); }); }) : (host as Bun.Subprocess).exited;

  const childPid = (): number | null => {
    const pid = existsSync(join(childDir, 'headless.pid')) ? Number(readFileSync(join(childDir, 'headless.pid'), 'utf8')) : 0;
    return pid > 0 ? pid : null;
  };
  const has = (mark: string): boolean => existsSync(join(dir, mark));
  const until = async (ready: () => boolean, what: string): Promise<void> => {
    const deadline = performance.now() + 30_000;
    while (!ready()) {
      if (performance.now() > deadline) throw new Error(`no ${what} within 30 s; the host printed: ${shown.slice(-2_000)}`);
      await Bun.sleep(20);
    }
  };
  cleanups.push(async () => {
    if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
    await exited;
    const child = childPid();
    if (child !== null && alive(child)) process.kill(child, 'SIGKILL');
    if (terminal && !terminal.closed) terminal.close();
    if (fifoEnd !== null) closeSync(fifoEnd);
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    has, until, childPid, terminal,
    shown: () => shown,
    file: (name: string) => readFileSync(join(dir, name), 'utf8'),
    release: () => { writeFileSync(join(dir, 'stop-go'), ''); },
    releaseStart: () => { writeFileSync(join(dir, 'start-go'), ''); },
    closeOutput: () => { piped!.stdout.destroy(); },
    /** What the host left unread in its named pipe. */
    unread: () => {
      const buffer = Buffer.alloc(1_000);
      try { return buffer.toString('utf8', 0, readSync(fifoEnd!, buffer)); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EAGAIN') return '';
        throw error;
      }
    },
    /** The exit code of a batch with no input, started again on the same data. */
    startAgain: () => Bun.spawnSync([process.execPath, INDEX_PATH, recipe], { ...settings, stdin: 'ignore' }).exitCode,
    type: (text: string) => { if (fifoEnd !== null) writeFileSync(fifoEnd, text); else if (terminal) terminal.write(text); else piped!.stdin.write(text); },
    endInput: () => { piped!.stdin.end(); },
    signal: (name: NodeJS.Signals) => { host.kill(name); },
    async ready() {
      await until(() => mode === 'readline' ? shown.includes('Type /help') : mode === 'batch' ? shown.includes('[batch]') : has('ipc.sock'), 'start');
      // Stopping a child that hasn't connected yet waits out its graceful stop.
      const childLog = join(childDir, 'headless.log');
      if (options.fleet) await until(() => existsSync(childLog) && readFileSync(childLog, 'utf8').includes('client connected'), 'fleet child');
      if (mode === 'headless') await until(() => this.file('headless.log').includes('socket listening'), 'socket');
    },
    /** How the host ended, or that it hadn't within 20 s, and whether its framework had stopped. */
    async end() {
      const ended = await Promise.race([exited.then(() => true), Bun.sleep(20_000).then(() => false)]);
      return { ended, code: host.exitCode, signal: host.signalCode, stopped: has('stopped') };
    },
  };
}

const CLEAN = { ended: true, code: 0, signal: null, stopped: true };
/** As a batch ends: a shell's loop stops only for a command that the signal ended. */
const cleanBy = (signal: string) => ({ ended: true, code: null, signal, stopped: true });

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  test(`a readline host stops cleanly on ${signal}, its fleet child with it`, async () => {
    const host = startHost('readline', { fleet: true, webui: true, timer: true });
    await host.ready();
    const child = host.childPid()!;
    host.signal(signal);
    expect(await host.end()).toEqual(CLEAN);
    expect(alive(child)).toBe(false);
  }, 90_000);
}

test('a readline host whose terminal goes away mid-reply stops cleanly, before any signal', async () => {
  const host = startHost('readline', { slowReply: true });
  await host.ready();
  host.type('hello\r');
  await host.until(() => host.shown().includes('word word'), 'reply');
  host.terminal!.close();
  expect(await host.end()).toEqual(CLEAN);
}, 90_000);

test('/quit ends a readline host with the Web UI', async () => {
  const host = startHost('readline', { webui: true });
  await host.ready();
  host.type('/quit\r');
  expect(await host.end()).toEqual(CLEAN);
}, 90_000);

test('signals during a readline host\'s stop join it', async () => {
  const host = startHost('readline', { hold: true });
  await host.ready();
  host.type('/quit\r');
  await host.until(() => host.has('stopping'), 'stop');
  for (const signal of ['SIGINT', 'SIGHUP', 'SIGTERM'] as const) {
    host.signal(signal);
    await Bun.sleep(100);
  }
  expect(host.has('stopped')).toBe(false);
  host.release();
  expect(await host.end()).toEqual(CLEAN);
}, 90_000);

for (const line of ['hello\r/quit\r', 'hello\rhello\r/quit\r']) {
  test(`${JSON.stringify(line)} typed at once ends a readline host without waiting out the turn's cap`, async () => {
    const host = startHost('readline', { slowReply: true });
    await host.ready();
    host.type(line);
    expect(await host.end()).toEqual(CLEAN);
  }, 90_000);
}

test('a readline host whose stop fails after a signal exits 1', async () => {
  const host = startHost('readline', { failStop: 1, timer: true });
  await host.ready();
  host.signal('SIGTERM');
  expect(await host.end()).toEqual({ ended: true, code: 1, signal: null, stopped: false });
  expect(host.shown()).toContain('the probe fails to stop');
}, 90_000);

test('a readline host signalled during a session switch exits 1 where stopping what the switch made fails', async () => {
  const host = startHost('readline', { holdStart: 2, failStop: 2 });
  await host.ready();
  host.type('/session new other\r');
  await host.until(() => host.has('starting'), 'second framework');
  host.signal('SIGTERM');
  await host.until(() => host.shown().includes('Shutting down'), 'stop');
  host.releaseStart();
  expect(await host.end()).toMatchObject({ ended: true, code: 1, signal: null });
}, 90_000);

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  test.skipIf(signal === 'SIGHUP' && process.platform !== 'linux')(`a batch still reading its input stops cleanly on ${signal}, its fleet child with it, and then ends by it`, async () => {
    const host = startHost('batch', { fleet: true, webui: true, timer: true });
    await host.ready();
    const child = host.childPid()!;
    host.signal(signal);
    expect(await host.end()).toEqual(cleanBy(signal));
    expect(host.shown()).toContain(`batch run cut short by ${signal}`);
    expect(host.shown()).not.toContain('Done.');
    expect(alive(child)).toBe(false);
  }, 90_000);
}

test('a batch stopped during a turn runs no further line', async () => {
  const host = startHost('batch', { slowReply: true });
  await host.ready();
  host.type('hello\n/help\n');
  host.endInput();
  await host.until(() => host.shown().includes('word word'), 'reply');
  host.signal('SIGTERM');
  expect(await host.end()).toEqual(cleanBy('SIGTERM'));
  expect(host.shown()).not.toContain('> /help');
}, 90_000);

test('a batch still ends by the signal where its stop fails', async () => {
  const host = startHost('batch', { failStop: 1 });
  await host.ready();
  host.signal('SIGINT');
  expect(await host.end()).toEqual({ ...cleanBy('SIGINT'), stopped: false });
}, 90_000);

test('a batch signalled during a session switch starts again on the same data', async () => {
  const host = startHost('batch', { hold: true });
  await host.ready();
  host.type('/session new other\n');
  host.endInput();
  await host.until(() => host.has('stopping'), 'the switch\'s stop');
  host.signal('SIGTERM');
  await host.until(() => host.shown().includes('cut short by SIGTERM'), 'stop');
  host.release();
  expect(await host.end()).toEqual(cleanBy('SIGTERM'));
  expect(host.startAgain()).toBe(0);
}, 90_000);

test('a batch takes no more of its input once a signal stops it', async () => {
  const host = startHost('batch', { hold: true, input: 'fifo' });
  await host.ready();
  host.type('early\n');
  await host.until(() => host.unread() === '', 'read');
  host.signal('SIGTERM');
  await host.until(() => host.has('stopping'), 'stop');
  host.type('late\n');
  await Bun.sleep(300);
  expect(host.unread()).toBe('late\n');
  host.release();
  expect(await host.end()).toEqual(cleanBy('SIGTERM'));
}, 90_000);

test('a batch whose output is closed during its stop still stops cleanly', async () => {
  const host = startHost('batch', { hold: true });
  await host.ready();
  host.signal('SIGINT');
  await host.until(() => host.has('stopping'), 'stop');
  host.closeOutput();
  await Bun.sleep(100);
  host.release();
  expect(await host.end()).toEqual(cleanBy('SIGINT'));
}, 90_000);

test('a batch whose output closes just before the signal is heard stops cleanly, as at Ctrl+C with `| tee`', async () => {
  const host = startHost('batch', { fastReply: true });
  await host.ready();
  host.type('hello\n');
  host.endInput();
  await host.until(() => host.shown().includes('word word'), 'reply');
  host.closeOutput();
  host.signal('SIGINT');
  expect(await host.end()).toEqual(cleanBy('SIGINT'));
}, 90_000);

test('a batch whose terminal goes away mid-reply stops cleanly, before any signal', async () => {
  const host = startHost('batch', { slowReply: true, input: 'hello\n' });
  await host.ready();
  await host.until(() => host.shown().includes('word word'), 'reply');
  host.terminal!.close();
  expect(await host.end()).toEqual(cleanBy('SIGHUP'));
}, 90_000);

test('a batch with the Web UI that is signalled during its last stop ends rather than staying up', async () => {
  const host = startHost('batch', { hold: true, webui: true });
  await host.ready();
  host.endInput();
  await host.until(() => host.has('stopping'), 'stop');
  host.signal('SIGTERM');
  await Bun.sleep(100);
  host.release();
  expect(await host.end()).toEqual(cleanBy('SIGTERM'));
  expect(host.shown()).not.toContain('webui stays up');
}, 90_000);

test('a batch whose Web UI stays up still ends on a signal', async () => {
  const host = startHost('batch', { webui: true });
  await host.ready();
  host.endInput();
  await host.until(() => host.shown().includes('webui stays up'), 'stay-up notice');
  host.signal('SIGINT');
  expect(await host.end()).toEqual(cleanBy('SIGINT'));
}, 90_000);

test.skipIf(process.platform !== 'linux')('a headless host stops cleanly on SIGHUP, its fleet child with it', async () => {
  const host = startHost('headless', { fleet: true });
  await host.ready();
  const child = host.childPid()!;
  host.signal('SIGHUP');
  expect(await host.end()).toEqual(CLEAN);
  expect(host.file('headless.log')).toContain('shutdown: SIGHUP');
  expect(alive(child)).toBe(false);
}, 90_000);

for (const mode of ['headless', 'batch'] as const) {
  test.skipIf(process.platform !== 'linux')(`a ${mode} host under nohup outlives SIGHUP and still stops on SIGTERM`, async () => {
    const host = startHost(mode, { nohup: true });
    await host.ready();
    host.signal('SIGHUP');
    await Bun.sleep(500);
    expect(host.has('stopping')).toBe(false);
    host.signal('SIGTERM');
    expect(await host.end()).toEqual(mode === 'batch' ? cleanBy('SIGTERM') : CLEAN);
    if (mode === 'batch') expect(host.shown()).toContain('cut short by SIGTERM');
  }, 90_000);
}

test.skipIf(process.platform !== 'linux')('a batch started with SIGINT ignored, as a script\'s background job is, outlives it', async () => {
  const host = startHost('batch', { ignoring: 'INT' });
  await host.ready();
  host.signal('SIGINT');
  await Bun.sleep(500);
  expect(host.has('stopping')).toBe(false);
  host.signal('SIGTERM');
  expect(await host.end()).toEqual(cleanBy('SIGTERM'));
}, 90_000);
