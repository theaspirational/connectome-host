import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { SessionIndexSaveError, SessionManager, type SessionIndex } from '../src/session-manager.js';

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

async function run(command: string[], input: string, fault?: string) {
  const preload = join(import.meta.dir, 'fixtures/session-index-preload.ts');
  const args = fault ? ['--preload', preload] : [];
  const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', ...args, ...command], {
    cwd: root,
    env: {
      HOME: root, TMPDIR: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root,
      XDG_STATE_HOME: root, XDG_RUNTIME_DIR: root, DATA_DIR: data, MODEL_FACTS: 'off', CONNECTOME_UPDATE_CHECK: '0',
      INDEX_FAULT: fault,
    },
    stdin: Buffer.from(input + '\n'), stdout: 'pipe', stderr: 'pipe', timeout: 10_000, killSignal: 'SIGKILL',
  });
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
  const bytes = read();
  const active = sessions.getActiveSession()!;
  expect(active.name).toBe('Session 1');
  expect(sessions.listSessions()).toHaveLength(1);
  const restart = await host('/session');
  expect(restart.code, restart.err).toBe(0);
  expect(restart.out).toContain('ID: ' + active.id);
  expect(read()).toBe(bytes);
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

test('the uncertain manager refuses stale snapshots and further operations, even after the fault clears', () => {
  const { original, next, old } = seed();
  const sync = fs.fsyncSync;
  const fault = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error('injected');
    return sync(fd);
  });
  let error: unknown;
  try { sessions.setActiveSession(next.id); } catch (e) { error = e; } finally { fault.mockRestore(); }
  expect(error).toBeInstanceOf(SessionIndexSaveError);
  expect(error).toHaveProperty('published', true);
  expect(() => sessions.save(original)).toThrow('durability is uncertain');
  expect(() => sessions.setActiveSession(old.id)).toThrow('durability is uncertain');
  expect(() => sessions.getActiveSession()).toThrow('durability is uncertain');
  expect(new SessionManager(data).getActiveSession()?.id).toBe(next.id);
  checkIndex(original, next.id);
});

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

test('delete reports uncertainty and keeps the store when parent sync fails', async () => {
  const { next } = seed();
  const store = sessions.getStorePath(next.id);
  const result = await host('/session delete ' + next.id + ' --confirm', 'fail:parent-sync');
  expect(result.code, result.err).toBe(1);
  expect(result.err).toContain('durability is uncertain');
  expect(result.out).not.toContain('Deleted session');
  expect(sessions.findSession(next.id)).toBeNull();
  expect(fs.existsSync(store)).toBe(true);
}, 15_000);

test('the importer stops on uncertainty without continuing or restoring its old selection', async () => {
  seed();
  fs.writeFileSync(join(root, 'conversations.json'), JSON.stringify(['First', 'Second'].map(name => ({
    name, uuid: name,
    chat_messages: [{ uuid: 'm', parent_message_uuid: '00000000-0000-4000-8000-000000000000', sender: 'human', text: 'Hi' }],
  }))));
  const result = await run([join(import.meta.dir, '../scripts/import-claudeai-export.ts'), root,
    '--out', data, '--no-interactive'], '', 'fail:parent-sync');
  expect(result.code, result.err).toBe(1);
  expect(result.err).toContain('durability is uncertain');
  expect(sessions.getActiveSession()?.name).toBe('First');
  expect(sessions.findSession('Second')).toBeNull();
  expect(result.out).not.toContain('imported.');
}, 15_000);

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
