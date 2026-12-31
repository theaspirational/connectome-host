/** Signals, lost terminals and /quit in real readline hosts, each with a module that records its stop. */
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
      mark('stopping-' + generation);
      if (config.hold) await until('stop-go');
      // Bun tells of a closed terminal at the second write to it.
      for (let i = 0; i < 2; i++) {
        process.stdout.write('the probe stops\\n');
        await new Promise((r) => setTimeout(r, 50));
      }
      if (config.failStop) throw new Error('the probe fails to stop');
      mark('stopped-' + generation);
    },
    async handleToolCall() { return { success: false, error: 'no tools' }; },
    async onProcess() { return {}; },
  }; });
}
`;
const FAKE_SERVER = `
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) return;
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0.0.0' } }
    : method === 'tools/list' ? { tools: [] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
`;

interface Options {
  /** A timer that outlives the module's stop. */
  timer?: boolean;
  /** The module's stop waits for `release`, or throws. */
  hold?: boolean; failStop?: boolean;
  /** The generation of the module whose start waits for `releaseStart`. */
  holdStart?: number;
  fleet?: boolean; webui?: boolean; slowReply?: boolean; mcpl?: boolean;
  /** Starts the host with SIGHUP ignored, as `nohup` does. */
  nohup?: boolean;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean(); });

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function startHost(options: Options = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stop-signals-')));
  const childDir = join(dir, 'child');
  mkdirSync(childDir);
  writeFileSync(join(dir, 'probe.ts'), PROBE);
  writeFileSync(join(dir, 'fake-mcpl.mjs'), FAKE_SERVER);
  const agent = {
    name: 'agent', provider: 'mock', systemPrompt: 'You are a mock agent for offline host testing.',
    mock: { echoMode: false, defaultResponse: 'word '.repeat(2_000), streamChunkSize: 5, streamChunkDelayMs: options.slowReply ? 50 : 0 },
  };
  const childRecipe = join(dir, 'child.json');
  writeFileSync(childRecipe, JSON.stringify({ name: 'Child', agent, modules: MODULES_OFF }));
  const recipe = join(dir, 'recipe.json');
  const { timer, hold, failStop, holdStart } = options;
  writeFileSync(recipe, JSON.stringify({
    name: 'Stop signals test', agent,
    modules: {
      ...MODULES_OFF,
      ...(options.webui ? { webui: { host: '127.0.0.1', port: 0 } } : {}),
      ...(options.fleet ? { fleet: { children: [{ name: 'child', recipe: childRecipe, dataDir: childDir, autoStart: true }] } } : {}),
    },
    ...(options.mcpl ? { mcpServers: { fake: { command: process.execPath, args: [join(dir, 'fake-mcpl.mjs')] } } } : {}),
    extensions: { probe: { kind: 'module', path: join(dir, 'probe.ts'), config: { marks: dir, timer, hold, failStop, holdStart } } },
  }));

  let shown = '';
  const decoder = new TextDecoder();
  const terminal = new Bun.Terminal({ cols: 160, rows: 50, data: (_terminal, data) => { shown += decoder.decode(data, { stream: true }); } });
  const host = Bun.spawn([
    ...(options.nohup ? ['sh', '-c', `trap '' HUP; exec "$0" "$@"`] : []),
    process.execPath, INDEX_PATH, recipe, '--no-tui',
  ], { cwd: dir, env: { ...process.env, DATA_DIR: dir, TERM: 'xterm-256color' }, terminal });

  const childPid = (): number | null => {
    const pid = existsSync(join(childDir, 'headless.pid')) ? Number(readFileSync(join(childDir, 'headless.pid'), 'utf8')) : 0;
    return pid > 0 ? pid : null;
  };
  const has = (mark: string): boolean => existsSync(join(dir, mark));
  const file = (name: string): string => readFileSync(join(dir, name), 'utf8');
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
    if (!terminal.closed) terminal.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await until(() => shown.includes('Type /help'), 'start');
  // Stopping a child that hasn't connected yet waits out its graceful stop.
  const childLog = join('child', 'headless.log');
  if (options.fleet) await until(() => has(childLog) && file(childLog).includes('client connected'), 'fleet child');
  return {
    dir, has, file, until, childPid, terminal,
    shown: () => shown,
    release: () => { writeFileSync(join(dir, 'stop-go'), ''); },
    releaseStart: () => { writeFileSync(join(dir, 'start-go'), ''); },
    type: (text: string) => { terminal.write(text); },
    signal: (name: NodeJS.Signals) => { host.kill(name); },
    /** The exit code or signal the host ended with, or 'running'. */
    end: async (withinMs = 20_000) => {
      await Promise.race([host.exited, Bun.sleep(withinMs)]);
      return host.signalCode ?? host.exitCode ?? 'running';
    },
  };
}

// Only Linux tells a host whether it was started with a signal ignored, and elsewhere it hears none.
const onLinux = test.skipIf(process.platform !== 'linux');

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  onLinux(`a readline host stops cleanly on ${signal}, its fleet child with it, and then ends by it`, async () => {
    const host = await startHost({ fleet: true, webui: true, timer: true });
    const child = host.childPid()!;
    host.signal(signal);
    expect(await host.end()).toBe(signal);
    expect(host.has('stopped-1')).toBe(true);
    expect(alive(child)).toBe(false);
  }, 90_000);
}

onLinux('a readline host whose terminal goes away mid-reply stops cleanly, as on SIGHUP', async () => {
  const host = await startHost({ slowReply: true });
  host.type('hello\r');
  await host.until(() => host.shown().includes('word word'), 'reply');
  host.terminal.close();
  expect(await host.end()).toBe('SIGHUP');
  expect(host.has('stopped-1')).toBe(true);
}, 90_000);

onLinux('signals during the stop that /quit began join it', async () => {
  const host = await startHost({ hold: true });
  host.type('/quit\r');
  await host.until(() => host.has('stopping-1'), 'stop');
  for (const signal of ['SIGINT', 'SIGHUP', 'SIGTERM'] as const) {
    host.signal(signal);
    await Bun.sleep(100);
  }
  expect(host.has('stopped-1')).toBe(false);
  host.release();
  expect(await host.end()).toBe('SIGINT');
  expect(host.has('stopped-1')).toBe(true);
}, 90_000);

onLinux('a stop that hangs is cut off 30 s after the signal', async () => {
  const host = await startHost({ hold: true });
  host.signal('SIGTERM');
  await host.until(() => host.has('stopping-1'), 'stop');
  expect(await host.end(25_000)).toBe('running');
  expect(await host.end(10_000)).toBe('SIGTERM');
  expect(host.file('readline-error.log')).toContain("the stop hadn't finished 30 s after SIGTERM");
}, 90_000);

onLinux('a readline host whose stop fails after a signal says so and still ends by it', async () => {
  const host = await startHost({ failStop: true });
  host.signal('SIGTERM');
  expect(await host.end()).toBe('SIGTERM');
  expect(host.has('stopping-1')).toBe(true);
  expect(host.shown()).toContain('the probe fails to stop');
}, 90_000);

test('a readline host with the Web UI whose stop fails after /quit exits 1', async () => {
  const host = await startHost({ failStop: true, webui: true });
  host.type('/quit\r');
  expect(await host.end()).toBe(1);
  expect(host.shown()).toContain('the probe fails to stop');
}, 90_000);

onLinux('a readline host signalled during a session switch also stops what the switch made', async () => {
  const host = await startHost({ holdStart: 2 });
  host.type('/session new other\r');
  await host.until(() => host.has('starting'), 'second framework');
  host.signal('SIGTERM');
  await host.until(() => host.shown().includes('Shutting down'), 'stop');
  host.releaseStart();
  expect(await host.end()).toBe('SIGTERM');
  expect(host.has('stopped-2')).toBe(true);
}, 90_000);

onLinux("a signalled readline host logs its MCPL servers' close", async () => {
  const host = await startHost({ mcpl: true });
  host.signal('SIGTERM');
  expect(await host.end()).toBe('SIGTERM');
  const [log] = [...new Bun.Glob('sessions/**/mcpl-stderr/fake.log').scanSync(host.dir)];
  expect(host.file(log!)).toContain('connection closed');
}, 90_000);

onLinux('a readline host started with SIGHUP ignored goes on ignoring it', async () => {
  const host = await startHost({ nohup: true });
  host.signal('SIGHUP');
  await Bun.sleep(500);
  expect(host.has('stopping-1')).toBe(false);
  host.signal('SIGTERM');
  expect(await host.end()).toBe('SIGTERM');
  expect(host.has('stopped-1')).toBe(true);
}, 90_000);

test('/quit ends a readline host with a Web UI client connected', async () => {
  const host = await startHost({ webui: true });
  const port = /\[webui\] listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(host.shown())![1];
  const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((done, fail) => { client.onmessage = done; client.onerror = fail; });
  const closed = new Promise((done) => { client.onclose = done; });
  host.type('/quit\r');
  expect(await host.end()).toBe(0);
  expect(host.has('stopped-1')).toBe(true);
  await closed;
}, 90_000);

for (const typed of ['hello\r/quit\r', 'hello\rhello\r/quit\r']) {
  test(`${JSON.stringify(typed)} typed at once ends a readline host without waiting out the turn's cap`, async () => {
    const host = await startHost({ slowReply: true });
    host.type(typed);
    expect(await host.end()).toBe(0);
    expect(host.has('stopped-1')).toBe(true);
  }, 90_000);
}

test('a line pasted after /quit is not run', async () => {
  const host = await startHost();
  host.type('/quit\r/session new pasted\r');
  expect(await host.end()).toBe(0);
  expect(host.shown()).not.toContain('Switching to new session');
  expect(host.file('sessions.json')).not.toContain('pasted');
}, 90_000);
