/** Terminal-only entry point. Never run index.ts or construct a second framework. */
import { lstatSync, realpathSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isOwn, modeAllows } from './file-owner.js';
import { runTui, type AttachedTerminal } from './tui.js';

type Envelope = Record<string, unknown>;

/** How long a Host that is still starting may take to accept on its socket. */
export const SOCKET_WAIT_MS = 60_000;
const POLL_MS = 100;

/** Throws unless `pid` names a live process of this user: the Host being waited for. */
function expectHostRunning(pid: number): void {
  try { process.kill(pid, 0); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') throw new Error('The selected Host process is not running.');
    if (code === 'EPERM') throw new Error('The selected Host process belongs to another user.');
    throw error;
  }
}

/** One connect; resolves the connected socket, or the error it failed with. Nothing is written. */
function connectOnce(file: string): Promise<Socket | NodeJS.ErrnoException> {
  return new Promise(resolve => {
    const socket = createConnection(file);
    socket.setEncoding('utf8');
    const connected = () => { socket.off('error', failed); resolve(socket); };
    const failed = (error: Error) => { socket.off('connect', connected); socket.destroy(); resolve(error); };
    socket.once('connect', connected);
    socket.once('error', failed);
  });
}

/**
 * Initial readiness only. A Host still starting has no socket yet, and Bun can
 * create the socket's path a moment before it accepts there, so a missing path
 * or a refused or vanished connect is waited out, at most `waitMs`, and only
 * while `pid` lives. The path's type and owner are checked on every attempt;
 * any other failure rejects at once. Once connected this is never re-entered.
 */
async function connectWhenReady(file: string, pid: number, waitMs: number): Promise<Socket> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    // Windows refuses to stat a socket's file. The greeting says there, as everywhere, whose socket it is.
    const stat = process.platform === 'win32' ? null : lstatSync(file, { throwIfNoEntry: false });
    let refused: NodeJS.ErrnoException | undefined;
    if (stat !== undefined) {
      if (stat !== null && (!stat.isSocket() || !isOwn(stat))) throw new Error('The Host socket is unavailable.');
      const result = await connectOnce(file);
      if (!(result instanceof Error)) return result;
      if (result.code !== 'ECONNREFUSED' && result.code !== 'ENOENT') throw result;
      refused = result;
    }
    expectHostRunning(pid);
    const left = deadline - performance.now();
    if (left <= 0) {
      const waited = `${Math.round(waitMs / 1000)} s`;
      throw refused
        ? new Error(`The Host socket still refused connections after ${waited}: ${refused.message}`, { cause: refused })
        : new Error(`The Host socket did not appear within ${waited} while the Host process ran.`);
    }
    await sleep(Math.min(POLL_MS, left));
  }
}

export async function attach(
  dir: string, pid: number, render = runTui, { socketWaitMs = SOCKET_WAIT_MS }: { socketWaitMs?: number } = {},
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Expected the PID of the running Host.');
  const file = join(dir, 'ipc.sock');
  const parent = lstatSync(dir);
  if (!parent.isDirectory() || !isOwn(parent) || modeAllows(parent, 0o022) || realpathSync(dir) !== dir)
    throw new Error('Expected the private data directory of the running Host.');
  const socket = await connectWhenReady(file, pid, socketWaitMs);

  const send: AttachedTerminal['send'] = command => {
    if (!socket.destroyed && !socket.writableEnded) socket.write(JSON.stringify(command) + '\n');
  };
  let detached = false;
  const timer = setTimeout(() => socket.destroy(), 10000);
  let stop: (() => void) | undefined;
  let renderDone: Promise<void> | undefined;
  try {
    let pending = '', greeted = false;
    let receive: ((event: Envelope) => void) | undefined;
    const queued: Envelope[] = [];
    for await (const chunk of socket) {
      pending += String(chunk);
      for (;;) {
        const end = pending.indexOf('\n');
        if (end < 0) break;
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        const event = JSON.parse(line);
        if (!event || event.replay) continue;
        if (!greeted) {
          if (event.type !== 'lifecycle' || event.phase !== 'ready' || event.pid !== pid || event.dataDir !== dir)
            throw new Error('This socket does not belong to the selected Host process.');
          greeted = true;
          send({type: 'tui-attach'});
        } else if (!renderDone) {
          if (event.type !== 'tui-ready') continue;
          if (event.pid !== pid || event.version !== 1 || typeof event.agent !== 'string' || !Array.isArray(event.history))
            throw new Error('Incompatible terminal protocol.');
          clearTimeout(timer);
          renderDone = render({
            ready: event, send,
            listen(handler, close) {
              receive = handler;
              stop = close;
              if (socket.destroyed) return close();
              for (const trace of queued.splice(0)) handler(trace);
            },
            detach() { detached = true; socket.destroy(); },
          });
          void renderDone.catch(() => socket.destroy());
        } else if (receive) receive(event);
        else if (queued.length < 4096) queued.push(event);
        else throw new Error('Terminal startup queue overflow.');
      }
      if (pending.length > 16 * 1024 * 1024) throw new Error('Host event exceeds the terminal limit.');
    }
  } catch (error) {
    if (!detached) throw error;
  } finally {
    clearTimeout(timer);
    socket.destroy();
    stop?.();
    await renderDone;
  }
  if (!renderDone) throw new Error('The running Host did not accept a native terminal.');
}

if (import.meta.main) {
  const pid = Number(process.argv[2]);
  if (!process.stdin.isTTY || !process.stdout.isTTY || !Number.isSafeInteger(pid) || pid <= 0 || !process.env.DATA_DIR) {
    console.error('Use a terminal with DATA_DIR set and pass the running Host PID.');
    process.exitCode = 1;
  } else {
    try { await attach(process.env.DATA_DIR, pid); }
    catch (error) {
      console.error('Connectome TUI: ' + (error instanceof Error ? error.message : 'connection failed'));
      process.exitCode = 1;
    }
  }
}
