/**
 * What keeps a resident running on Windows, where nothing that starts a user's programs at sign-in also restarts them.
 * `connectome service install` (windows-service.ts) has Windows start it at sign-in, without a window; it runs the host
 * as systemd's Restart=on-failure and launchd's KeepAlive would: the host's exit with anything but 0 starts it again.
 *
 * It holds a named pipe for as long as it runs, so a service has one supervisor at a time, and answers `connectome
 * service` there. When it ends, however it ends, Windows ends the host with it: Bun puts the processes it starts in a job
 * that ends with it.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { renamePath } from '../update/rename-path.js';
import { RESTART_EXIT_CODE, SUPERVISED_ENV } from '../update/contract.js';
import { readWindowsUnit } from './windows-unit.js';
import { openSocket, type HostClient, type NoHost } from './host-socket.js';

export interface SupervisorState {
  supervisor: number;
  /** The host that runs now, or null between a host's exit and the next start. */
  host: number | null;
  starts: number;
  lastExit: number | null;
}

export type Asked = { state: SupervisorState } | { stopped: 'asked' | 'ended' } | { error: string };

/** How long a host may take over a stop before it's ended: what systemd gives a unit. */
const STOP_WAIT_MS = 90_000;
/** A host that ran this long before it failed is started again as after its first failure. */
const STEADY_MS = 60_000;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];
/** The log's size at which a start of the host sets it aside, in place of the one set aside before. */
const LOG_LIMIT = 32 * 2 ** 20;

export function pipeOf(unitFile: string): string {
  const id = createHash('sha256').update(unitFile.toLowerCase()).digest('hex').slice(0, 32);
  return process.platform === 'win32' ? `\\\\.\\pipe\\connectome-${id}` : join(dirname(unitFile), `${id.slice(0, 12)}.sock`);
}

/** How long to wait before the host's next start: none after a restart it asked for, and longer each time it fails soon
 *  after its start. */
export function retryDelay(exit: number | null, ranMs: number, failures: number): { waitMs: number; failures: number } {
  if (exit === RESTART_EXIT_CODE) return { waitMs: 0, failures: 0 };
  const now = ranMs >= STEADY_MS ? 0 : failures;
  return { waitMs: RETRY_MS[Math.min(now, RETRY_MS.length - 1)]!, failures: now + 1 };
}

/** The environment with `add` in it. Windows reads names in any case, so a Path that's there is the PATH that's added. */
export function withEnv(env: Record<string, string | undefined>, add: Record<string, string>): Record<string, string> {
  const names = new Set(Object.keys(add).map((name) => name.toUpperCase()));
  return {
    ...Object.fromEntries(Object.entries(env).filter(([name, value]) => value !== undefined && !names.has(name.toUpperCase()))) as Record<string, string>,
    ...add,
  };
}

export function askSupervisor(unitFile: string, ask: 'state' | 'stop', waitMs = 5_000): Promise<Asked | null> {
  return new Promise((done) => {
    const socket = connect({ path: pipeOf(unitFile) });
    let text = '';
    const timer = setTimeout(() => end({ error: `it didn't answer within ${waitMs / 1000} s` }), waitMs);
    const end = (answer: Asked | null) => {
      clearTimeout(timer);
      socket.destroy();
      done(answer);
    };
    socket.setEncoding('utf8');
    socket.on('connect', () => { socket.write(`${ask}\n`); });
    socket.on('data', (chunk: string) => {
      text += chunk;
      if (!text.includes('\n')) return;
      try {
        end(JSON.parse(text) as Asked);
      } catch {
        end({ error: 'its answer can\'t be read' });
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      end(['ENOENT', 'ECONNREFUSED'].includes(error.code ?? '') ? null : { error: error.message });
    });
    socket.on('close', () => { end({ error: 'it ended before it answered' }); });
  });
}

export const STOP_ANSWER_WAIT_MS = STOP_WAIT_MS + 15_000;

export interface SupervisorTiming {
  stopWaitMs: number;
  retry: typeof retryDelay;
}

export async function supervise(unitFile: string, timing: SupervisorTiming = { stopWaitMs: STOP_WAIT_MS, retry: retryDelay }):
  Promise<void> {
  const unit = readWindowsUnit(readFileSync(unitFile, 'utf-8'));
  if ('why' in unit) {
    console.error(`connectome: ${unitFile} can't be used: ${unit.why}. Run service install again.`);
    process.exit(1);
  }
  mkdirSync(dirname(unit.log), { recursive: true });
  const say = (text: string) => {
    const fd = openSync(unit.log, 'a');
    try {
      writeSync(fd, `${new Date().toISOString()} [service] ${text}\n`);
    } finally {
      closeSync(fd);
    }
  };
  const state: SupervisorState = { supervisor: process.pid, host: null, starts: 0, lastExit: null };
  let child: ChildProcess | null = null;
  let exited: Promise<void> = Promise.resolve();
  let stopping: Promise<'asked' | 'ended'> | null = null;
  let wake = () => {};

  const stopHost = async (): Promise<'asked' | 'ended'> => {
    wake();
    const running = child;
    if (running === null) return 'asked';
    let gone = false;
    void exited.then(() => { gone = true; });
    const until = Date.now() + timing.stopWaitMs;
    // A host that's still starting has no socket yet, so it's asked again until it answers.
    for (let asked = false; !gone && Date.now() < until;) {
      if (!asked) asked = await askHost(join(unit.dataDir, 'ipc.sock'), running.pid!);
      await Promise.race([exited, Bun.sleep(250)]);
    }
    if (gone) return 'asked';
    say(`The host (pid ${running.pid}) didn't stop within ${timing.stopWaitMs / 1000} s, so it's ended.`);
    endTree(running);
    await exited;
    return 'ended';
  };

  const server = await listen(pipeOf(unitFile), async (ask) => {
    if (ask === 'state') return { state };
    if (ask !== 'stop') return { error: `it doesn't know ${JSON.stringify(ask.slice(0, 40))}` };
    if (stopping === null) say('Asked to stop.');
    return { stopped: await (stopping ??= stopHost()) };
  });
  if (server === null) {
    say('Another supervisor of this service runs already, so this one ends.');
    process.exit(0);
  }

  const [command, ...args] = unit.argv;
  const env = withEnv(process.env, {
    PATH: [dirname(command!), process.env.PATH ?? ''].filter(Boolean).join(delimiter), DATA_DIR: unit.dataDir, [SUPERVISED_ENV]: '1',
  });
  say(`Started, as process ${process.pid}.`);
  for (let failures = 0; stopping === null;) {
    setAsideLog(unit.log);
    const log = openSync(unit.log, 'a');
    const since = performance.now();
    const running = spawn(command!, args, { cwd: unit.workingDirectory, env, stdio: ['ignore', log, log], windowsHide: true });
    closeSync(log);
    child = running;
    state.host = running.pid ?? null;
    state.starts += 1;
    let failed: string | null = null;
    exited = new Promise<void>((done) => {
      running.once('error', (error) => { failed = error.message; done(); });
      running.once('exit', () => done());
    });
    await exited;
    child = null;
    state.host = null;
    state.lastExit = running.exitCode;
    const how = failed ?? `exit ${running.exitCode}`;
    if (stopping !== null) break;
    if (running.exitCode === 0) {
      say('The host ended with exit 0, so it isn\'t started again until the next sign-in or `connectome service start`.');
      break;
    }
    const next = timing.retry(running.exitCode, performance.now() - since, failures);
    failures = next.failures;
    say(`The host ended (${how}). It starts again${next.waitMs === 0 ? '' : ` in ${next.waitMs / 1000} s`}.`);
    if (next.waitMs > 0) {
      await new Promise<void>((done) => {
        const timer = setTimeout(done, next.waitMs);
        wake = () => { clearTimeout(timer); done(); };
      });
      wake = () => {};
    }
  }
  await stopping;
  say('Ended.');
  // The answer to `stop` is on its way: a pipe's other end reads it only while this one is open.
  await Bun.sleep(200);
  server.close();
  process.exit(0);
}

async function askHost(socket: string, pid: number): Promise<boolean> {
  let host: HostClient | NoHost;
  try {
    host = await openSocket(socket, 2_000);
  } catch {
    return false;
  }
  if ('reason' in host) return false;
  const ours = host.ready.pid === pid;
  if (ours) {
    host.send({ type: 'shutdown', graceful: true });
    await Promise.race([host.closed, Bun.sleep(1_000)]);
  }
  host.close();
  return ours;
}

function endTree(child: ChildProcess): void {
  if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else child.kill('SIGKILL');
}

function setAsideLog(log: string): void {
  try {
    if ((statSync(log, { throwIfNoEntry: false })?.size ?? 0) > LOG_LIMIT) renamePath(log, `${log}.1`);
  } catch {
    // Something holds the log open: it goes on growing until a later start.
  }
}

/** Listen at the pipe, or null when another process does. */
function listen(path: string, answer: (ask: string) => Promise<Asked>): Promise<Server | null> {
  return new Promise((done, fail) => {
    const server = createServer((socket) => {
      let text = '';
      let asked = false;
      socket.setEncoding('utf8');
      socket.on('error', () => {});
      socket.on('data', (chunk: string) => {
        text += chunk;
        if (asked || !text.includes('\n')) return;
        asked = true;
        void answer(text.slice(0, text.indexOf('\n'))).then((said) => { socket.write(`${JSON.stringify(said)}\n`); });
      });
    });
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') done(null);
      else fail(error);
    });
    server.listen(path, () => done(server));
  });
}
