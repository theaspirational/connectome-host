import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { JsStore } from '@animalabs/chronicle';
import { SessionIndexSaveError, SessionManager, type SessionIndex } from '../src/session-manager.js';
import { connectWhenAccepting } from './ipc-connect.js';

let root: string;
let data: string;
let index: string;
let sessions: SessionManager;
const recipe = {
  name: 'Fictional', description: 'Index fixture',
  agent: { name: 'agent', provider: 'mock', systemPrompt: 'No inference.' },
  modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false },
};
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'index-'));
  data = join(root, 'explicit path');
  index = join(data, 'sessions.json');
  sessions = new SessionManager(data);
  fs.writeFileSync(join(root, 'recipe.json'), JSON.stringify(recipe));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function host(input: string, fault?: string) {
  return run([join(import.meta.dir, '../src/index.ts'), join(root, 'recipe.json'), '--no-tui'], input, fault);
}

function fixture(command: string[], fault?: string) {
  const preload = join(import.meta.dir, 'fixtures/session-index-preload.ts');
  const args = fault ? ['--preload', preload] : [];
  return {
    cmd: [process.execPath, '--no-install', '--no-env-file', ...args, ...command],
    cwd: root,
    env: {
      HOME: root, TMPDIR: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root,
      XDG_STATE_HOME: root, XDG_RUNTIME_DIR: root, DATA_DIR: data, MODEL_FACTS: 'off', CONNECTOME_UPDATE_CHECK: '0',
      CONNECTOME_IDLE_STOP: '1', INDEX_FAULT: fault,
    },
    timeout: 10_000, killSignal: 'SIGKILL' as const,
  };
}

function start(command: string[], input: string, fault?: string) {
  return Bun.spawn({
    ...fixture(command, fault), stdin: Buffer.from(input + '\n'), stdout: 'pipe', stderr: 'pipe',
  });
}

async function run(command: string[], input: string, fault?: string) {
  const child = start(command, input, fault);
  const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { code, out, err, signal: child.signalCode };
}

const steps = ['open', 'partial', 'write', 'mode', 'sync', 'close', 'rename', 'parent-open', 'parent-sync', 'parent-close'];
const points = steps.flatMap(name => ['before:' + name, 'after:' + name]);
const encoded = (value: SessionIndex) => JSON.stringify(value, null, 2) + '\n';
const read = () => fs.readFileSync(index, 'utf8');

function seed() {
  const next = sessions.createSession('Next 👋');
  const old = sessions.createSession('Old');
  JsStore.openOrCreate({ path: sessions.getStorePath(next.id) }).close();
  JsStore.openOrCreate({ path: sessions.getStorePath(old.id) }).close();
  const original = sessions.load();
  original.sessions[next.id]!.lastAccessedAt = '2000-01-01T00:00:00.000Z';
  original.sessions[old.id]!.messageCount = 42;
  sessions.save(original);
  fs.chmodSync(index, 0o640);
  fs.writeFileSync(index + '.tmp', 'unrelated');
  return { next, old, original, command: '/session switch ' + next.id };
}

function checkIndex(original: SessionIndex, expectedId: string) {
  const expected = structuredClone(original);
  if (expectedId !== original.activeSessionId) {
    expected.activeSessionId = expectedId;
    const accessed = JSON.parse(read()).sessions[expectedId].lastAccessedAt;
    expect(accessed).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(accessed).not.toBe(expected.sessions[expectedId]!.lastAccessedAt);
    expected.sessions[expectedId]!.lastAccessedAt = accessed;
  }
  expect(read()).toBe(encoded(expected));
  expect(fs.statSync(index).mode & 0o777).toBe(0o640);
  expect(fs.readFileSync(index + '.tmp', 'utf8')).toBe('unrelated');
  expect(fs.existsSync(join(root, 'data'))).toBe(false);
}

for (const mode of ['TUI', 'readline']) {
  test(mode + ' restores the terminal and shows a failed switch before exiting', async () => {
    const { command, old, original } = seed();
    const args = [join(import.meta.dir, '../src/index.ts'), join(root, 'recipe.json')];
    if (mode === 'readline') args.push('--no-tui');
    const options = fixture(args, 'fail:rename');
    let screen = '';
    let sent = false;
    const decoder = new TextDecoder();
    const terminal = new Bun.Terminal({
      cols: 160, rows: 40,
      data(tty, bytes) {
        screen += decoder.decode(bytes, { stream: true });
        if (!sent && screen.includes('Type /help')) {
          sent = true;
          tty.write(command + '\r');
        }
      },
    });
    const child = Bun.spawn({ ...options, env: { ...options.env, TERM: 'xterm-256color' }, terminal });
    try {
      expect(await child.exited, screen.slice(-1000)).toBe(1);
      expect(child.signalCode).toBeNull();
      expect(screen).toContain('Session switch failed: sessions.json was not replaced: injected rename');
      expect(screen).not.toContain('Session switched.');
      if (mode === 'TUI') {
        // Alternate screen and mouse reporting must be off before the diagnostic.
        for (const code of ['1049', '1000', '1002', '1003', '1006']) {
          const enabled = screen.lastIndexOf('\x1b[?' + code + 'h');
          const disabled = screen.lastIndexOf('\x1b[?' + code + 'l');
          expect(enabled).toBeGreaterThanOrEqual(0);
          expect(disabled).toBeGreaterThan(enabled);
          expect(screen.indexOf('Session switch failed:')).toBeGreaterThan(disabled);
        }
      }
      checkIndex(original, old.id);
    } finally {
      if (!terminal.closed) terminal.close();
    }
  }, 15_000);
}

// The process timeout bounds the socket read too, including a live but stopped Host.
async function headless(command: string, fault?: string, reply?: string, corrId?: string) {
  const child = start([join(import.meta.dir, '../src/index.ts'), join(root, 'recipe.json'), '--headless'], '', fault);
  const stderr = child.stderr.text();
  const stdout = child.stdout.text();
  const output: string[] = [];
  const done: { corrId: string; error?: string }[] = [];
  let session: string | undefined;
  let answered = false;
  try {
    const socket = await connectWhenAccepting(join(data, 'ipc.sock'), { timeoutMs: 5000 });
    const lines = createInterface({ input: socket });
    const send = (frame: object) => socket.write(JSON.stringify(frame) + '\n');
    try {
      let attached = false;
      if (corrId) send({ type: 'command', command, corrId });
      else send({ type: 'tui-attach' });
      for await (const line of lines) {
        const event = JSON.parse(line);
        if (event.type === 'command-done') {
          done.push({ corrId: event.corrId, error: event.error });
        } else if (event.type === 'tui-ready' && !attached) {
          attached = true;
          send({ type: 'command', command });
        } else if (event.type === 'command-output') {
          output.push(event.text);
          if (reply && event.text.includes(reply)) send({ type: 'tui-attach' });
        } else if (event.type === 'tui-ready') {
          session = event.session;
          send({ type: 'text', terminal: true, content: 'hello fixture' });
        } else if (event.type === 'inference:completed') {
          answered = true;
          send({ type: 'shutdown' });
        }
      }
    } finally {
      lines.close();
      socket.destroy();
    }
    const code = await child.exited;
    return { code, signal: child.signalCode, err: await stderr, output, session, answered, done };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all([child.exited, stdout, stderr]);
  }
}

async function successfulHeadlessSwitch(fault?: string) {
  const { command, next, original } = seed();
  const result = await headless(command, fault, 'Session switched.');
  expect(result.code, result.err).toBe(0);
  expect(result.output.filter(line => line === 'Session switched.')).toHaveLength(1);
  expect(result.session).toBe(next.name);
  expect(result.answered).toBe(true);
  checkIndex(original, next.id);
  return result;
}

test('headless switch without faults keeps serving the new session until shutdown', async () => {
  await successfulHeadlessSwitch();
}, 15_000);

test('headless switch recovers one parent sync failure and the new agent answers', async () => {
  const result = await successfulHeadlessSwitch('once:parent-sync:1');
  const sequence = Array.from(result.err.matchAll(/^index-step (.+)$/gm), m => m[1]);
  expect(sequence).toEqual([...points.filter(p => p !== 'after:parent-sync'), ...points]);
}, 15_000);

test('headless switch with persistent uncertainty exits rather than staying up inert', async () => {
  const { command, next, original } = seed();
  const result = await headless(command, 'fail:parent-sync');
  expect(result.code, result.err).toBe(1);
  expect(result.err).toContain('durability is uncertain');
  expect(result.output.join('\n')).toContain('Session switch failed: sessions.json was replaced, but durability is uncertain');
  expect(result.output).not.toContain('Session switched.');
  checkIndex(original, next.id);
}, 15_000);

for (const [step, fault, reason] of [
  ['rename', 'fail:rename', 'sessions.json was not replaced: injected rename'],
  ['rename before the listen callback', 'early:rename', 'sessions.json was not replaced: injected rename'],
  ['parent-sync', 'fail:parent-sync', 'sessions.json was replaced, but durability is uncertain: injected parent-sync'],
] as const) {
  test('headless failed switch at ' + step + ' answers the correlated command before nonzero exit', async () => {
    const { command, old, next, original } = seed();
    const result = await headless(command, fault, undefined, 'switch-1');
    if (fault === 'early:rename') expect(result.err).toContain('index-step before:rename\nlisten callback after rename');
    expect(result.done).toEqual([{ corrId: 'switch-1', error: reason }]);
    expect(result.output).not.toContain('Session switched.');
    checkIndex(original, step === 'parent-sync' ? next.id : old.id);
    expect(result.signal, result.err).toBeNull();
    expect(result.code, result.err).toBe(1);
    expect(fs.readFileSync(join(data, 'headless.log'), 'utf8')).toContain('Session switch failed: ' + reason);
    expect(fs.readFileSync(join(data, 'headless.log'), 'utf8')).toContain('idle-stop socket listening at');
    expect(fs.existsSync(join(data, 'idle-stop.sock'))).toBe(false);
    expect(fs.existsSync(join(data, 'ipc.sock'))).toBe(false);
    expect(fs.existsSync(join(data, 'quarantine.sock'))).toBe(false);
    expect(fs.existsSync(join(data, 'headless.pid'))).toBe(false);
  }, 15_000);
}

test('attached terminal sees a delete failure and can still use the agent', async () => {
  const { next, old } = seed();
  const result = await headless('/session delete ' + next.id + ' --confirm', 'fail:rename', 'Delete failed:');
  expect(result.code, result.err).toBe(0);
  expect(result.session).toBe(old.name);
  expect(result.answered).toBe(true);
}, 15_000);

test('a recovered rename allows another terminal attach with the new name', async () => {
  seed();
  const result = await headless('/session rename Later', 'once:parent-sync:1', 'Session renamed');
  expect(result.code, result.err).toBe(0);
  expect(result.session).toBe('Later');
  expect(result.answered).toBe(true);
}, 15_000);

for (const fault of ['foreign-owner', 'foreign-group']) {
  test('refuses ' + fault + ' before stopping the running agent', async () => {
    const { command, old, original } = seed();
    const result = await headless(command, fault, 'Cannot preserve sessions.json owner and group');
    expect(result.code, result.err).toBe(0);
    expect(result.session).toBe(old.name);
    expect(result.answered).toBe(true);
    expect(result.err).not.toContain('index-step');
    expect(fs.readdirSync(data).some(name => name.endsWith('.probe'))).toBe(false);
    checkIndex(original, old.id);
  }, 15_000);
}

test('ordinary /session switch publishes all bytes in order, even after a short write', async () => {
  const { next, original, command } = seed();
  const result = await host(command, 'observe');
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain('Session switched.');
  expect(Array.from(result.err.matchAll(/^index-step (.+)$/gm), m => m[1])).toEqual(points);
  checkIndex(original, next.id);
}, 15_000);

test('new files stay private under a permissive umask; existing readers keep the old snapshot', () => {
  const mask = process.umask(0);
  try {
    const first = sessions.createSession();
    expect(fs.statSync(data).mode & 0o777).toBe(0o700);
    expect(fs.statSync(index).mode & 0o777).toBe(0o600);
    const old = read();
    const fd = fs.openSync(index, 'r');
    try {
      sessions.renameSession(first.id, 'Renamed');
      expect(fs.readFileSync(fd, 'utf8')).toBe(old);
      expect(sessions.getActiveSession()?.name).toBe('Renamed');
      expect(fs.statSync(index).mode & 0o777).toBe(0o600);
    } finally { fs.closeSync(fd); }
  } finally { process.umask(mask); }
});

for (const [i, point] of points.entries()) {
  test('/session switch killed ' + point + ': complete selection on disk and at next start', async () => {
    const { old, next, original, command } = seed();
    const result = await host(command, point);
    expect(result.signal, result.err).toBe('SIGKILL');
    expect(result.err.trimEnd()).toEndWith('index-step ' + point);
    expect(result.out).not.toContain('Session switched.');
    const expected = i < points.indexOf('after:rename') ? old : next;
    checkIndex(original, expected.id);
    const restart = await host('/session');
    expect(restart.code, restart.err).toBe(0);
    expect(restart.out).toContain('ID: ' + expected.id);
    checkIndex(original, expected.id);
  }, 25_000);
}

const remnants = () => fs.readdirSync(data).filter(name => /^sessions\.json\..+\.tmp$/.test(name));

for (const step of [...steps, 'zero', 'collision']) {
  test('/session switch fails at ' + step + ' without success or rollback', async () => {
    const { old, next, original, command } = seed();
    const fault = steps.includes(step) ? 'fail:' + step : step;
    const result = await host(command, fault);
    expect(result.code, result.err).toBe(1);
    expect(result.out).not.toContain('Session switched.');
    const published = step.startsWith('parent-');
    expect(result.err).toContain(published ? 'sessions.json was replaced, but durability is uncertain' : 'sessions.json was not replaced');
    if (steps.includes(step)) expect(result.err).toContain('injected ' + step);
    if (step === 'zero') expect(result.err).toContain('No progress');
    checkIndex(original, published ? next.id : old.id);
    const left = remnants();
    if (step === 'collision') {
      expect(left).toHaveLength(1);
      expect(fs.readFileSync(join(data, left[0]!), 'utf8')).toBe('not ours');
    } else {
      expect(left).toEqual([]);
    }
  }, 15_000);
}

test('fresh allocation: a partial sibling is private, ignored and never cleaned up by a later start', async () => {
  const interrupted = await host('/session', 'after:partial');
  expect(interrupted.signal).toBe('SIGKILL');
  expect(interrupted.err).toContain('index-step after:partial');
  expect(fs.existsSync(index)).toBe(false);
  const left = remnants();
  expect(left).toHaveLength(1);
  const partial = join(data, left[0]!);
  expect(fs.statSync(partial).mode & 0o777).toBe(0o600);
  expect(fs.statSync(partial).size).toBe(7);
  const restart = await host('/session');
  expect(restart.code, restart.err).toBe(0);
  expect(sessions.listSessions()).toHaveLength(1);
  expect(restart.out).toContain('ID: ' + sessions.getActiveSession()!.id);
  expect(fs.statSync(index).mode & 0o777).toBe(0o600);
  expect(remnants()).toEqual(left);
  expect(fs.statSync(partial).size).toBe(7);
}, 25_000);

test('fresh allocation: after rename a restart takes that exact session', async () => {
  const interrupted = await host('/session', 'after:rename');
  expect(interrupted.signal).toBe('SIGKILL');
  expect(interrupted.err).toContain('index-step after:rename');
  const pending = sessions.load();
  const active = sessions.getActiveSession()!;
  expect(active.pendingCreation?.kind).toBe('first-chronicle-v1');
  expect(active.name).toBe('Session 1');
  expect(sessions.listSessions()).toHaveLength(1);
  const restart = await host('/session');
  expect(restart.code, restart.err).toBe(0);
  expect(restart.out).toContain('ID: ' + active.id);
  delete pending.sessions[active.id]!.pendingCreation;
  expect(read()).toBe(encoded(pending));
}, 25_000);

test('explicit data path: new, rename, switch by name and delete leave only the selected session', async () => {
  const result = await host('/session new Temporary\n/session rename Spare\n/session switch Session 1\n/session delete Spare --confirm\n/session');
  expect(result.code, result.err).toBe(0);
  expect(result.out.match(/Session switched\./g)).toHaveLength(2);
  expect(result.out).toContain('Deleted session "Spare"');
  expect(sessions.listSessions().map(s => s.name)).toEqual(['Session 1']);
  expect(result.out).toContain('ID: ' + sessions.getActiveSession()!.id);
  expect(fs.existsSync(join(root, 'data'))).toBe(false);
}, 15_000);

test('a transient sync fault republishes identical bytes, not the creation action', () => {
  seed();
  const published: string[] = [];
  const sync = fs.fsyncSync;
  const fault = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (fs.fstatSync(fd).isDirectory()) {
      published.push(read());
      if (published.length === 1) throw new Error('injected');
    }
    sync(fd);
  });
  try {
    const created = sessions.createSession('Just once');
    expect(published).toEqual([read(), read()]);
    expect(sessions.listSessions()).toHaveLength(3);
    expect(sessions.getActiveSession()?.id).toBe(created.id);
  } finally { fault.mockRestore(); }
});

test('persistent uncertainty allows reads, refuses stale saves and recovers before the next change', () => {
  const { original, next, old } = seed();
  const stale = sessions.load();
  const sync = fs.fsyncSync;
  let attempts = 0;
  let uncertain: SessionIndex;
  const fault = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (fs.fstatSync(fd).isDirectory()) {
      attempts++;
      throw new Error('injected');
    }
    sync(fd);
  });
  try {
    let error: unknown;
    try { sessions.setActiveSession(next.id); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(SessionIndexSaveError);
    expect(error).toHaveProperty('published', true);
    expect(attempts).toBe(2);
    expect(sessions.getActiveSession()?.id).toBe(next.id);
    expect(sessions.listSessions()).toHaveLength(2);
    uncertain = sessions.load();
    expect(attempts).toBe(2);
    expect(() => sessions.setActiveSession(old.id)).toThrow('durability is uncertain');
    expect(attempts).toBe(3);
    checkIndex(original, next.id);
  } finally { fault.mockRestore(); }
  expect(() => sessions.save(stale)).toThrow('Stale');
  expect(() => sessions.save(uncertain)).toThrow('Stale');
  checkIndex(original, next.id);
  sessions.renameSession(next.id, 'Recovered');
  expect(sessions.getActiveSession()?.name).toBe('Recovered');
});

test('even equivalent JSON with different bytes blocks recovery and further mutations', () => {
  const { next } = seed();
  const sync = fs.fsyncSync;
  const fault = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (fs.fstatSync(fd).isDirectory()) {
      fs.appendFileSync(index, ' ');
      throw new Error('injected');
    }
    sync(fd);
  });
  try {
    expect(() => sessions.setActiveSession(next.id)).toThrow('no longer matches');
  } finally { fault.mockRestore(); }
  const changed = read();
  expect(changed).toEndWith(' ');
  expect(() => sessions.createSession('Not made')).toThrow('no longer matches');
  expect(read()).toBe(changed);
  expect(sessions.getActiveSession()?.id).toBe(next.id);
  fs.unlinkSync(index);
  expect(() => sessions.createSession('Still not made')).toThrow('no longer matches');
  expect(fs.existsSync(index)).toBe(false);
});

test('a failed republication is still uncertain; the next mutation recovers without replaying deletion', () => {
  const { next, old } = seed();
  const sync = fs.fsyncSync;
  let published = false;
  const fault = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (fs.fstatSync(fd).isDirectory()) published = true;
    if (published) throw new Error('injected');
    sync(fd);
  });
  try {
    expect(() => sessions.deleteSession(next.id)).toThrow('durability is uncertain');
  } finally { fault.mockRestore(); }
  const removed = read();
  const publications: string[] = [];
  const observe = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (fs.fstatSync(fd).isDirectory()) publications.push(read());
    sync(fd);
  });
  try {
    sessions.renameSession(old.id, 'Later');
  } finally { observe.mockRestore(); }
  expect(publications).toEqual([removed, read()]);
  expect(sessions.getActiveSession()?.name).toBe('Later');
  expect(sessions.findSession(next.id)).toBeNull();
  expect(fs.existsSync(sessions.getStorePath(next.id))).toBe(true);
});

test('new: a persistent error during creation leaves the running selection and reports no switch', async () => {
  const { old } = seed();
  const result = await host('/session new Added\n/session', 'fail:parent-sync');
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain('durability is uncertain');
  expect(result.out).not.toContain('Session switched.');
  expect(result.out).toContain('ID: ' + old.id);
  expect(sessions.findSession('Added')).not.toBeNull();
  expect(sessions.getActiveSession()?.id).toBe(old.id);
}, 15_000);

test('failed publication on delete leaves the store; ordinary metadata edits preserve the selected id', () => {
  const { original, next, old } = seed();
  const store = sessions.getStorePath(next.id);
  const fault = spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('injected'); });
  try {
    expect(() => sessions.deleteSession(next.id)).toThrow('sessions.json was not replaced');
  } finally { fault.mockRestore(); }
  checkIndex(original, old.id);
  expect(fs.existsSync(store)).toBe(true);
  sessions.updateMessageCount(next.id, 12);
  sessions.renameSession(next.id, 'Updated');
  expect(sessions.findSession('Updated')?.messageCount).toBe(12);
  expect(sessions.getActiveSession()?.id).toBe(old.id);
});

for (const step of ['rename', 'parent-sync']) {
  test('delete reports ' + step + ' failure, keeps the store and runs the next command', async () => {
    const { old, next } = seed();
    const result = await host('/session delete ' + next.id + ' --confirm\n/session', 'fail:' + step);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('Delete failed:');
    expect(result.out).toContain(step === 'rename' ? 'was not replaced' : 'durability is uncertain');
    expect(result.out).not.toContain('Deleted session');
    expect(result.out).toContain('ID: ' + old.id);
    expect(!!sessions.findSession(next.id)).toBe(step === 'rename');
    expect(fs.existsSync(sessions.getStorePath(next.id))).toBe(true);
  }, 15_000);
}

function importTwo(fault?: string) {
  fs.writeFileSync(join(root, 'conversations.json'), JSON.stringify(['First', 'Second'].map(name => ({
    name, uuid: name,
    chat_messages: [{ uuid: 'm', parent_message_uuid: '00000000-0000-4000-8000-000000000000', sender: 'human', text: 'Hi' }],
  }))));
  return run([join(import.meta.dir, '../scripts/import-claudeai-export.ts'), root,
    '--out', data, '--no-interactive'], '', fault);
}

test('pending first selection refuses imports and unrelated index writes until the Host finishes', async () => {
  const interrupted = await host('/session', 'after:rename');
  expect(interrupted.signal).toBe('SIGKILL');
  const bytes = read();
  const index = sessions.load();
  const id = index.activeSessionId;
  expect(index.sessions[id]!.pendingCreation).toBeDefined();
  const refused = await importTwo();
  expect(refused.code, refused.err).toBe(1);
  expect(refused.err).toContain('pending first session');
  expect(() => sessions.checkReplaceable()).toThrow('pending first session');
  expect(() => sessions.retireFirstSession(index)).toThrow('at startup');
  expect(() => sessions.createSession('Other')).toThrow('pending first session');
  expect(() => sessions.renameSession(id, 'Other')).toThrow('pending first session');
  expect(() => sessions.setActiveSession(id)).toThrow('pending first session');
  expect(() => sessions.updateMessageCount(id, 4)).toThrow('pending first session');
  delete index.sessions[id]!.pendingCreation;
  expect(() => sessions.save(index)).toThrow('pending first session');
  expect(read()).toBe(bytes);
  expect(fs.readdirSync(join(data, 'sessions'))).toEqual(['.new-' + id]);
  const restarted = await host('/session');
  expect(restarted.code, restarted.err).toBe(0);
  expect(restarted.out).toContain('ID: ' + id);
  const imported = await importTwo();
  expect(imported.code, imported.err).toBe(0);
  expect(imported.out).toContain('2/2 imported');
  expect(sessions.getActiveSession()?.id).toBe(id);
}, 45_000);

for (const fault of ['once:rename:2', 'once:rename:3', 'fail:parent-sync']) {
  test('importer stops with the resident still selected: ' + fault, async () => {
    const { old, original } = seed();
    const result = await importTwo(fault);
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain(fault.includes('rename') ? 'was not replaced' : 'durability is uncertain');
    expect(result.err).toContain('Selected session: Old [' + old.id + ']');
    expect(sessions.getActiveSession()).toEqual(original.sessions[old.id]);
    expect(sessions.findSession('First')).not.toBeNull();
    expect(sessions.findSession('Second')).toBeNull();
    expect(result.out).not.toContain('imported.');
  }, 15_000);
}

for (const resident of [true, false]) {
  test('import continues after a recovered sync error, existing resident: ' + resident, async () => {
    if (resident) seed();
    const result = await importTwo('once:parent-sync:1');
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('2/2 imported');
    expect(sessions.listSessions()).toHaveLength(resident ? 4 : 2);
    expect(sessions.getActiveSession()?.name).toBe(resident ? 'Old' : 'Second');
  }, 15_000);
}

for (const kind of ['symlink', 'dangling', 'hardlink', 'directory']) {
  test('refuses ' + kind + ' at the index without replacing it, writing through it or moving a legacy store', () => {
    fs.mkdirSync(join(data, 'store'), { recursive: true });
    const target = join(root, 'other');
    const empty: SessionIndex = { version: 1, activeSessionId: '', sessions: {} };
    if (kind !== 'dangling') fs.writeFileSync(target, encoded(empty));
    if (kind === 'directory') fs.mkdirSync(index);
    else if (kind === 'hardlink') fs.linkSync(target, index);
    else fs.symlinkSync(target, index);
    const inode = fs.lstatSync(index).ino;
    expect(() => sessions.load()).toThrow('regular file');
    expect(() => sessions.migrateIfNeeded()).toThrow('regular file');
    expect(() => sessions.save(empty)).toThrow('regular file');
    expect(fs.lstatSync(index).ino).toBe(inode);
    expect(fs.existsSync(join(data, 'store'))).toBe(true);
    if (kind === 'dangling') expect(fs.existsSync(target)).toBe(false);
    else expect(fs.readFileSync(target, 'utf8')).toBe(encoded(empty));
  });
}
