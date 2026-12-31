/** /quit in real readline hosts, each with a module that records its stop. */
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const INDEX_PATH = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'src', 'index.ts');
const MODULES_OFF = { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false };
// A session switch makes a second generation of the module.
const PROBE = `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
let made = 0;
export function register(api, config) {
  const mark = (name) => { writeFileSync(join(config.marks, name), ''); };
  // Neither wait keeps the process up by itself.
  const hang = () => new Promise(() => {});
  const wait = (ms) => new Promise((done) => { AbortSignal.timeout(ms).addEventListener('abort', done); });
  api.registerModule(() => { const generation = ++made; return {
    name: 'stop-probe',
    getTools() { return []; },
    async start() {
      if (generation !== config.hangStart) return;
      mark('starting');
      await hang();
    },
    async stop() {
      mark('stopping-' + generation);
      if (config.hangStop) await hang();
      if (config.failStop) { await wait(700); mark('failed-' + generation); throw new Error('the probe failed to stop'); }
      mark('stopped-' + generation);
    },
    async handleToolCall() { return { success: false, error: 'no tools' }; },
    async onProcess() { return {}; },
  }; });
}
`;

interface Options {
  /** The module's stop hangs. */
  hangStop?: boolean;
  /** The module's stop fails after a while. */
  failStop?: boolean;
  /** The generation of the module whose start hangs. */
  hangStart?: number;
  webui?: boolean;
  /** Starts a fleet child. */
  child?: boolean;
  gracefulShutdownMs?: number;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean(); });

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function startHost(options: Options = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'readline-quit-')));
  const childDir = join(dir, 'child');
  mkdirSync(childDir);
  writeFileSync(join(dir, 'probe.ts'), PROBE);
  const agent = {
    name: 'agent', provider: 'mock', systemPrompt: 'You are a mock agent for offline host testing.',
    mock: { echoMode: false, defaultResponse: 'word '.repeat(2_000), streamChunkSize: 5, streamChunkDelayMs: 50 },
  };
  const childRecipe = join(dir, 'child.json');
  writeFileSync(childRecipe, JSON.stringify({ name: 'Child', agent, modules: MODULES_OFF }));
  const recipe = join(dir, 'recipe.json');
  const { hangStop, failStop, hangStart, gracefulShutdownMs } = options;
  writeFileSync(recipe, JSON.stringify({
    name: 'Readline quit test', agent,
    modules: {
      ...MODULES_OFF,
      ...(options.webui ? { webui: { host: '127.0.0.1', port: 0 } } : {}),
      fleet: {
        children: options.child ? [{ name: 'child', recipe: childRecipe, dataDir: childDir, autoStart: true }] : [],
        ...(gracefulShutdownMs === undefined ? {} : { gracefulShutdownMs }),
      },
    },
    extensions: { probe: { kind: 'module', path: join(dir, 'probe.ts'), config: { marks: dir, hangStop, failStop, hangStart } } },
  }));

  let shown = '';
  const decoder = new TextDecoder();
  const terminal = new Bun.Terminal({ cols: 160, rows: 50, data: (_terminal, data) => { shown += decoder.decode(data, { stream: true }); } });
  const host = Bun.spawn([process.execPath, INDEX_PATH, recipe, '--no-tui'],
    { cwd: dir, env: { ...process.env, DATA_DIR: dir, TERM: 'xterm-256color' }, terminal });

  const has = (mark: string): boolean => existsSync(join(dir, mark));
  const file = (name: string): string => readFileSync(join(dir, name), 'utf8');
  const childPid = (): number | null => {
    const pid = has(join('child', 'headless.pid')) ? Number(file(join('child', 'headless.pid'))) : 0;
    return pid > 0 ? pid : null;
  };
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
  if (options.child) await until(() => has(childLog) && file(childLog).includes('client connected'), 'fleet child');
  return {
    has, file, until, childPid,
    shown: () => shown,
    type: (text: string) => { terminal.write(text); },
    /** The exit code or signal the host ended with, or 'running'. */
    end: async (withinMs = 20_000) => {
      await Promise.race([host.exited, Bun.sleep(withinMs)]);
      return host.signalCode ?? host.exitCode ?? 'running';
    },
  };
}

test('/quit ends a host with a Web UI client connected, and stops its fleet child', async () => {
  const host = await startHost({ webui: true, child: true });
  const child = host.childPid()!;
  const port = /\[webui\] listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(host.shown())![1];
  const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((done, fail) => { client.onmessage = done; client.onerror = fail; });
  const closed = new Promise((done) => { client.onclose = done; });
  host.type('/quit\r');
  expect(await host.end()).toBe(0);
  expect(host.has('stopped-1')).toBe(true);
  expect(alive(child)).toBe(false);
  await closed;
}, 90_000);

for (const typed of ['hello\r/quit\r', 'hello\rhello\r/quit\r']) {
  test(`${JSON.stringify(typed)} typed at once ends a host without waiting out the turn's cap`, async () => {
    const host = await startHost();
    host.type(typed);
    expect(await host.end()).toBe(0);
    expect(host.has('stopped-1')).toBe(true);
  }, 90_000);
}

test('a stop that fails late, right after a message, still ends the host with code 1', async () => {
  const host = await startHost({ failStop: true });
  host.type('hello\r/quit\r');
  expect(await host.end()).toBe(1);
  expect(host.has('failed-1')).toBe(true);
}, 90_000);

test('a line pasted after /quit is not run', async () => {
  const host = await startHost();
  host.type('/quit\r/session new pasted\r');
  expect(await host.end()).toBe(0);
  expect(host.shown()).not.toContain('Switching to new session');
  expect(host.file('sessions.json')).not.toContain('pasted');
}, 90_000);

test("a stop or a session switch that hangs after /quit is cut off, later where the recipe gives the fleet's children longer", async () => {
  const stopping = await startHost({ hangStop: true });
  const switching = await startHost({ hangStart: 2, gracefulShutdownMs: 12_000 });
  switching.type('/session new other\r');
  await switching.until(() => switching.has('starting'), 'second framework');
  for (const host of [stopping, switching]) host.type('/quit\r');
  const early = await Promise.all([stopping.end(25_000), switching.end(25_000)]);
  expect(early).toEqual(['running', 'running']);
  expect(await Promise.all([stopping.end(12_000), switching.end(12_000)])).toEqual([1, 1]);
  expect(stopping.shown()).toContain("the stop hadn't finished after 30 s");
  expect(switching.shown()).toContain("the stop hadn't finished after 32 s");
}, 90_000);
