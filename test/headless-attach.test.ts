// A terminal attached to a real headless host (src/attach.ts over the host's
// ipc.sock): tui-ready, a typed line answered as the TUI's, a detach that
// leaves the host up.
import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { attach } from '../src/attach.ts';
import { connectWhenAccepting } from './ipc-connect.ts';

const CHILD = join(import.meta.dir, 'mock-headless-thinking-child.ts');

test('an attached terminal gets tui-ready, its text is answered as the TUI\'s, and detaching leaves the host running', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'headless-attach-')));
  const child = spawn(process.execPath, [CHILD], { cwd: dir, env: { ...process.env, DATA_DIR: dir }, stdio: 'ignore' });
  const closed = new Promise((resolve) => child.once('close', resolve));
  try {
    (await connectWhenAccepting(join(dir, 'ipc.sock'), { timeoutMs: 20_000 })).destroy();
    let ready: Record<string, unknown> | undefined;
    const events: Array<Record<string, unknown>> = [];
    await attach(dir, child.pid!, async (context) => {
      if (!('ready' in context)) throw new Error('expected an attached terminal');
      ready = context.ready as unknown as Record<string, unknown>;
      await new Promise<void>((done, fail) => {
        const timer = setTimeout(() => fail(new Error('the turn never ended')), 20_000);
        context.listen((event) => {
          events.push(event);
          if (event.type === 'inference:completed') {
            clearTimeout(timer);
            context.detach();
            done();
          }
        }, () => { clearTimeout(timer); done(); });
        context.send({ type: 'text', content: 'hello', terminal: true });
      });
    });
    expect(ready).toMatchObject({ type: 'tui-ready', version: 1, pid: child.pid, busy: false, history: [] });
    expect(typeof ready!.agent).toBe('string');
    const received = events.find((e) => e.type === 'process:received') as { processEvent?: { source?: unknown } } | undefined;
    expect(received?.processEvent?.source).toBe('tui');
    expect(events.filter((e) => e.type === 'inference:tokens' && e.blockType === 'text').map((e) => e.content).join(''))
      .toBe('Hello.World.');

    // The host is still up after the detach, and a new attach replays the line just answered.
    expect(child.exitCode).toBeNull();
    let history: unknown;
    await attach(dir, child.pid!, async (context) => {
      if (!('ready' in context)) throw new Error('expected an attached terminal');
      history = context.ready.history;
      context.detach();
    });
    expect(history).toEqual([{ role: 'you', text: 'You: hello' }, { role: 'assistant', text: 'Hello.\nWorld.' }]);
  } finally {
    child.kill('SIGTERM');
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
