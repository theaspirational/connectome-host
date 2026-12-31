/** Signals and lost terminals sent to real hosts, each with a module that records its stop. */
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const INDEX_PATH = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'src', 'index.ts');
const MODULES_OFF = { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false };
// Its timer outlives its stop, as a careless extension's can.
const PROBE = `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export function register(api, config) {
  if (config.timer) setInterval(() => {}, 1000);
  api.registerModule(() => ({
    name: 'stop-probe',
    getTools() { return []; },
    async start() {},
    async stop() {
      writeFileSync(join(config.marks, 'stopping'), '');
      while (config.hold && !existsSync(join(config.marks, 'stop-go'))) await new Promise((r) => setTimeout(r, 10));
      writeFileSync(join(config.marks, 'stopped'), '');
    },
    async handleToolCall() { return { success: false, error: 'no tools' }; },
    async onProcess() { return {}; },
  }));
}
`;

interface Options { hold?: boolean; timer?: boolean; webui?: boolean; fleet?: boolean; slowReply?: boolean; nohup?: boolean; input?: string }

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean(); });

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** A batch given `input` reads it from a file and prints to a terminal; any other reads and prints to pipes. */
function startHost(mode: 'readline' | 'batch' | 'headless', options: Options = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stop-signals-')));
  const childDir = join(dir, 'child');
  mkdirSync(childDir);
  writeFileSync(join(dir, 'probe.ts'), PROBE);
  const agent = {
    name: 'agent', provider: 'mock', systemPrompt: 'You are a mock agent for offline host testing.',
    mock: { echoMode: false, defaultResponse: 'word '.repeat(2_000), streamChunkSize: 5, streamChunkDelayMs: options.slowReply ? 50 : 0 },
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
    extensions: { probe: { kind: 'module', path: join(dir, 'probe.ts'), config: { marks: dir, hold: options.hold === true, timer: options.timer === true } } },
  }));

  let shown = '';
  const decoder = new TextDecoder();
  const take = (data: Uint8Array): void => { shown += decoder.decode(data, { stream: true }); };
  if (options.input !== undefined) writeFileSync(join(dir, 'input'), options.input);
  const terminal = mode === 'readline' || options.input !== undefined ? new Bun.Terminal({ cols: 160, rows: 50, data: (_terminal, data) => { take(data); } }) : null;
  const command = [
    ...(options.nohup ? ['nohup'] : []), ...(options.input !== undefined ? ['sh', '-c', 'exec "$0" "$@" < input'] : []), process.execPath, INDEX_PATH, recipe,
    ...(mode === 'readline' ? ['--no-tui'] : mode === 'headless' ? ['--headless'] : []),
  ];
  const settings = { cwd: dir, env: { ...process.env, DATA_DIR: dir, TERM: 'xterm-256color' } };
  const piped = terminal ? null : Bun.spawn(command, { ...settings, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const host = piped ?? Bun.spawn(command, { ...settings, terminal: terminal! });
  const read = piped ? (async () => { for await (const data of piped.stdout) take(data); })() : Promise.resolve();
  if (piped) void (async () => { for await (const _ of piped.stderr) { /* drained */ } })();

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
    await host.exited;
    const child = childPid();
    if (child !== null && alive(child)) process.kill(child, 'SIGKILL');
    if (terminal && !terminal.closed) terminal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    has, until, childPid, terminal,
    shown: () => shown,
    file: (name: string) => readFileSync(join(dir, name), 'utf8'),
    release: () => { writeFileSync(join(dir, 'stop-go'), ''); },
    type: (text: string) => { if (terminal) terminal.write(text); else { piped!.stdin.write(text); piped!.stdin.flush(); } },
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
      const ended = await Promise.race([host.exited.then(() => true), Bun.sleep(20_000).then(() => false)]);
      if (ended) await read;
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

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  test(`a batch still reading its input stops cleanly on ${signal}, its fleet child with it, and then ends by it`, async () => {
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

test('a headless host stops cleanly on SIGHUP, its fleet child with it', async () => {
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
