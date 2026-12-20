// src/attach.ts against a Host that is still starting: the socket appears
// late (or not at all), the Host dies while waited for, the path is no socket,
// a stale socket refuses until the Host replaces it, and once connected a
// closed connection is never retried. Synthetic sockets only, no provider.
import { expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { attach } from '../src/attach.ts';

type AttachedRender = NonNullable<Parameters<typeof attach>[2]>;

function privateDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'attach-late-')));
}

/** A fake Host on dir/ipc.sock answering as `pid`; it counts connections and records every command. */
function fakeHost(dir: string, pid: number, { acceptTerminal = true } = {}) {
  const commands: string[] = [];
  let connections = 0;
  const open = new Set<Socket>();
  const server: Server = createServer(socket => {
    connections++;
    open.add(socket);
    socket.once('close', () => open.delete(socket));
    const emit = (value: object) => socket.write(JSON.stringify(value) + '\n');
    emit({ type: 'lifecycle', phase: 'ready', pid, dataDir: dir });
    createInterface({ input: socket }).on('line', line => {
      const command = JSON.parse(line);
      commands.push(command.type === 'text' ? `text:${command.content}` : command.type);
      if (command.type !== 'tui-attach') return;
      if (!acceptTerminal) return void socket.end();
      emit({ type: 'tui-ready', version: 1, pid, agent: 'Resident', history: [] });
    });
  });
  return {
    commands,
    get connections() { return connections; },
    listen: () => new Promise<void>(resolve => server.listen(join(dir, 'ipc.sock'), resolve)),
    /** Ends every connection from the Host's side. */
    drop: () => { for (const socket of open) socket.destroy(); },
    close: () => server.listening ? new Promise<void>(resolve => server.close(() => resolve())) : Promise.resolve(),
  };
}

/** Sends one line, then detaches as /detach does. */
const sendAndDetach: AttachedRender = async context => {
  if (!('ready' in context)) throw new Error('expected an attached terminal');
  context.send({ type: 'text', terminal: true, content: 'hello' });
  context.detach();
};

function sleeper(): { child: ChildProcess; exited: Promise<unknown> } {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  return { child, exited: new Promise(resolve => child.once('exit', resolve)) };
}

test('a socket that appears after the old 10 s limit is attached on the default deadline, once', async () => {
  const dir = privateDir();
  const host = fakeHost(dir, process.pid);
  const timer = setTimeout(() => void host.listen(), 11_000);
  const started = performance.now();
  try {
    await attach(dir, process.pid, sendAndDetach);
    expect(performance.now() - started).toBeGreaterThanOrEqual(11_000);
    expect(host.connections).toBe(1);
    // Give a stray retry room to show up before counting again.
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(host.connections).toBe(1);
    expect(host.commands).toEqual(['tui-attach', 'text:hello']);
  } finally {
    clearTimeout(timer);
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('a socket that never appears rejects at the deadline while the Host lives', async () => {
  const dir = privateDir();
  const started = performance.now();
  try {
    await expect(attach(dir, process.pid, sendAndDetach, { socketWaitMs: 400 }))
      .rejects.toThrow('did not appear within');
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(400);
    expect(elapsed).toBeLessThan(2_000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a dead Host is refused at once, and one that dies while waited for ends the wait', async () => {
  const dir = privateDir();
  const { child, exited } = sleeper();
  try {
    const dead = spawn('true', [], { stdio: 'ignore' });
    await new Promise(resolve => dead.once('exit', resolve));
    let started = performance.now();
    await expect(attach(dir, dead.pid!, sendAndDetach)).rejects.toThrow('not running');
    expect(performance.now() - started).toBeLessThan(1_000);

    const waiting = attach(dir, child.pid!, sendAndDetach);
    const outcome = waiting.then(() => 'attached', (error: Error) => error.message);
    await new Promise(resolve => setTimeout(resolve, 500));
    started = performance.now();
    child.kill('SIGKILL');
    expect(await outcome).toContain('not running');
    expect(performance.now() - started).toBeLessThan(1_000);
  } finally {
    child.kill('SIGKILL');
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a path that is no socket is refused at once, with time left to wait', async () => {
  const dir = privateDir();
  try {
    writeFileSync(join(dir, 'ipc.sock'), '');
    let started = performance.now();
    await expect(attach(dir, process.pid, sendAndDetach)).rejects.toThrow('The Host socket is unavailable.');
    expect(performance.now() - started).toBeLessThan(1_000);
    unlinkSync(join(dir, 'ipc.sock'));
    mkdirSync(join(dir, 'ipc.sock'));
    started = performance.now();
    await expect(attach(dir, process.pid, sendAndDetach)).rejects.toThrow('The Host socket is unavailable.');
    expect(performance.now() - started).toBeLessThan(1_000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a stale socket that refuses is waited out until the Host replaces it, and rejects for a dead Host', async () => {
  const dir = privateDir();
  const path = join(dir, 'ipc.sock');
  // A Host killed outright leaves its socket behind, and connects to it are refused.
  const stale = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise(resolve => stale.stdout!.once('data', resolve));
  const staleExit = new Promise(resolve => stale.once('exit', resolve));
  stale.kill('SIGKILL');
  await staleExit;
  expect(lstatSync(path).isSocket()).toBe(true);

  const host = fakeHost(dir, process.pid);
  try {
    // A dead PID with that socket: refused, then rejected without waiting.
    const started = performance.now();
    await expect(attach(dir, stale.pid!, sendAndDetach)).rejects.toThrow('not running');
    expect(performance.now() - started).toBeLessThan(1_000);

    // The live Host clears the stale socket as it starts and listens a little later.
    const timer = setTimeout(() => { unlinkSync(path); void host.listen(); }, 600);
    try { await attach(dir, process.pid, sendAndDetach); } finally { clearTimeout(timer); }
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(host.connections).toBe(1);
    expect(host.commands).toEqual(['tui-attach', 'text:hello']);
  } finally {
    await host.close();
    if (existsSync(path)) unlinkSync(path);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a connection closed during the handshake or after attaching is never retried', async () => {
  const dir = privateDir();
  const refusing = fakeHost(dir, process.pid, { acceptTerminal: false });
  await refusing.listen();
  try {
    await expect(attach(dir, process.pid, sendAndDetach)).rejects.toThrow('did not accept a native terminal');
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(refusing.connections).toBe(1);
    expect(refusing.commands).toEqual(['tui-attach']);
  } finally { await refusing.close(); }

  // The Host ends an attached terminal's connection: the renderer is closed and attach returns, once.
  const host = fakeHost(dir, process.pid);
  await host.listen();
  try {
    let closedByHost = false;
    await attach(dir, process.pid, async context => {
      if (!('ready' in context)) throw new Error('expected an attached terminal');
      await new Promise<void>(done => {
        context.listen(() => {}, () => { closedByHost = true; done(); });
        context.send({ type: 'text', terminal: true, content: 'last' });
        setTimeout(() => host.drop(), 100);
      });
    });
    expect(closedByHost).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(host.connections).toBe(1);
    expect(host.commands).toEqual(['tui-attach', 'text:last']);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
