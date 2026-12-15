/** Terminal-only entry point. Never run index.ts or construct a second framework. */
import { lstatSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runTui, type AttachedTerminal } from './tui.js';

type Envelope = Record<string, unknown>;

export async function attach(dir: string, pid: number, render = runTui): Promise<void> {
  const file = join(dir, 'ipc.sock');
  const uid = process.getuid!();
  const parent = lstatSync(dir);
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) || realpathSync(dir) !== dir)
    throw new Error('Expected the private data directory of the running Host.');
  for (let i = 0; i < 100 && !lstatSync(file, { throwIfNoEntry: false }); ++i) await sleep(100);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isSocket() || stat.uid !== uid) throw new Error('The Host socket is unavailable.');

  const socket = createConnection(file);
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
    socket.setEncoding('utf8');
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
