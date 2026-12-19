/**
 * The operator's route, whole: a headless host on the pinned agent-framework
 * whose agents a provider's four-day retry-after holds, asked over its real
 * Unix socket by scripts/provider-wait-ipc.mjs as docs/fleet-protocol.md
 * gives the invocation.
 */
import { test, expect } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Socket } from 'node:net';
import { connectWhenAccepting } from './ipc-connect.js';
import { MODEL } from './fixtures/provider-wait-real.js';

const SCRIPT = fileURLToPath(new URL('../scripts/provider-wait-ipc.mjs', import.meta.url));

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  while (!check()) { if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`); await Bun.sleep(20); }
}

test('real Unix ingress: list, refusals, one exact release by the operator script, takeover, and no other route', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'provider-wait-ipc-'));
  const sock = join(dir, 'ipc.sock');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./real-framework-provider-wait-child.ts', import.meta.url))], {
    env: { ...process.env, DATA_DIR: dir }, stdio: 'ignore',
  });
  const sockets: Socket[] = [];
  async function open() {
    const socket = await connectWhenAccepting(sock);
    sockets.push(socket); socket.on('error', () => {});
    const events: any[] = []; let buffer = ''; let sequence = 0; let ended = false;
    socket.setEncoding('utf8');
    socket.on('end', () => { ended = true; });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let at: number;
      while ((at = buffer.indexOf('\n')) >= 0) { events.push(JSON.parse(buffer.slice(0, at))); buffer = buffer.slice(at + 1); }
    });
    await until(() => events.some(e => e.type === 'lifecycle' && e.phase === 'ready'), 'ready');
    socket.write(JSON.stringify({ type: 'subscribe', events: [] }) + '\n');
    async function ask(q: object, done = (e: any) => true) {
      const corrId = `test-${++sequence}`;
      socket.write(JSON.stringify({ ...q, corrId }) + '\n');
      await until(() => events.some(e => e.corrId === corrId && done(e)), `an answer to ${JSON.stringify(q)}`);
      return events.filter(e => e.corrId === corrId);
    }
    return { socket, ask, events, ended: () => ended };
  }
  const operator = (...args: string[]) => {
    const run = spawnSync(process.execPath, [SCRIPT, sock, ...args], { encoding: 'utf8', timeout: 20_000 });
    return { status: run.status, stderr: run.stderr, answer: run.stdout.trim() ? JSON.parse(run.stdout) : null };
  };
  try {
    await until(() => existsSync(sock), 'the socket');
    const raw = await open();
    let listed: any;
    // The raw client asks here, so waiting for both holds takes no socket from it.
    for (const deadline = Date.now() + 10_000; ;) {
      [listed] = await raw.ask({ type: 'provider-wait-request', action: 'list' });
      if (listed.waits.length === 2) break;
      if (Date.now() > deadline) throw new Error(`timed out waiting for both agents to be held: ${JSON.stringify(listed)}`);
      await Bun.sleep(50);
    }
    expect(listed.type).toBe('provider-wait-response');
    expect(listed.outcome).toBe('listed');
    const mine = listed.waits.find((w: any) => w.agent === 'resident');
    const theirs = listed.waits.find((w: any) => w.agent === 'neighbour');
    expect(mine.model).toBe(MODEL);

    // The answer comes with an empty subscription: it is exempt from the filter.
    // No other route reaches it: not the shared panel dispatcher (the Web UI's and a fleet parent's), not a slash command.
    for (const op of ['provider-wait-request', 'provider-wait', 'release-provider-wait']) {
      const [panel] = await raw.ask({ type: 'panel-request', op, params: { action: 'release', agent: 'resident', model: MODEL, until: mine.until } });
      expect(panel.type).toBe('panel-response'); expect(panel.ok).toBe(false);
    }
    // This host's command answers carry no corrId and no command-done: read its command-output lines.
    // The typed command exists, but is refused on a headless host's socket: only the console or a full Web UI may release.
    raw.socket.write(JSON.stringify({ type: 'command', command: `/release-provider-wait resident ${MODEL}` }) + '\n');
    await until(() => raw.events.some(e => e.type === 'command-output'), 'the command answer');
    expect(raw.events.filter(e => e.type === 'command-output').map(e => e.text).join('\n')).toContain('/release-provider-wait is refused here (headless)');
    const [same] = await raw.ask({ type: 'provider-wait-request', action: 'list' });
    expect(same.waits).toEqual(listed.waits);

    // A corrId present but unusable is refused before the release runs, even with an exact target.
    const seen = raw.events.length;
    raw.socket.write(JSON.stringify({ type: 'provider-wait-request', action: 'release', agent: 'resident', model: MODEL, until: mine.until, corrId: 123 }) + '\n');
    await until(() => raw.events.slice(seen).some(e => e.type === 'provider-wait-response'), 'the refusal of a numeric corrId');
    const refusal = raw.events.slice(seen).find(e => e.type === 'provider-wait-response');
    expect(refusal).toMatchObject({ outcome: 'refused', reason: 'invalid-corrid' });
    expect('corrId' in refusal).toBe(false);
    const [kept] = await raw.ask({ type: 'provider-wait-request', action: 'list' });
    expect(kept.waits).toEqual(listed.waits);

    // The operator script takes the socket from the client that held it.
    const first = operator('list');
    expect(first.status).toBe(0);
    expect(first.answer).toMatchObject({ type: 'provider-wait-response', outcome: 'listed', waits: listed.waits });
    await until(() => raw.ended(), 'the earlier client to be closed by the takeover');

    expect(operator('release', 'nobody', MODEL, mine.until)).toMatchObject({ status: 1, answer: { outcome: 'absent', reason: 'unknown-agent' } });
    expect(operator('release', 'resident', 'mock-sonnet', mine.until)).toMatchObject({ status: 1, answer: { outcome: 'absent', reason: 'no-such-wait' } });
    expect(operator('release', 'resident', '*', mine.until)).toMatchObject({ status: 1, answer: { outcome: 'refused', reason: 'invalid-target' } });
    expect(operator('release', 'resident', MODEL, 'null')).toMatchObject({ status: 1, answer: { outcome: 'stale', wait: mine } });
    expect(operator('release', 'resident', MODEL).status).toBe(64);
    expect(operator('list').answer.waits).toEqual(listed.waits);
    expect(existsSync(join(dir, 'completed-resident'))).toBe(false);

    writeFileSync(join(dir, 'quota-restored'), '');
    const released = operator('release', 'resident', MODEL, mine.until);
    expect(released.status).toBe(0);
    expect(released.answer).toMatchObject({
      type: 'provider-wait-response', outcome: 'released', agent: 'resident',
      released: [{ model: MODEL, until: mine.until, release: 'recorded' }],
      waits: [theirs],
    });
    await until(() => existsSync(join(dir, 'completed-resident')), "the released agent's held turn to complete");
    expect(operator('release', 'resident', MODEL, mine.until)).toMatchObject({ status: 1, answer: { outcome: 'absent', reason: 'no-such-wait', waits: [theirs] } });
    expect(existsSync(join(dir, 'completed-neighbour'))).toBe(false);

    const log = readFileSync(join(dir, 'headless.log'), 'utf8');
    expect(log).toContain(`provider-wait release: agent="resident" model="${MODEL}" released`);
    expect(log).toContain('provider-wait release: agent="nobody" model="mock-opus" absent (unknown-agent)');
    expect(log).toContain('provider-wait release: refused (invalid-target)');
    expect(log).toContain('provider-wait release: refused (invalid-corrid)');
    expect(log).not.toContain('SECRET');
    expect(JSON.stringify([listed, first, released])).not.toContain('SECRET');

    const last = await open();
    await last.ask({ type: 'describe' }); // ordinary commands still work
    last.socket.write('{"type":"shutdown"}\n');
    await until(() => child.exitCode !== null, 'the host to exit');
    expect(child.exitCode).toBe(0);
    // With no host, the script says no answer came.
    expect(operator('list').status).toBe(2);
  } finally {
    for (const s of sockets) s.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM'); await until(() => child.exitCode !== null || child.signalCode !== null, 'the host to stop');
    }
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
