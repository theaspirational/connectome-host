import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { SessionManager } from '../src/session-manager.js';
import { installExclusive, prepareDataDirectory, startSession } from '../src/session-start.js';

let root: string;
let data: string;
let dir: string;
let index: string;
let manager: SessionManager;

function target(path: string) {
  data = path;
  dir = join(data, 'sessions');
  index = join(data, 'sessions.json');
  manager = new SessionManager(data);
}
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'first-'));
  target(join(root, 'fictional data'));
  fs.writeFileSync(join(root, 'recipe.json'), JSON.stringify({
    name: 'Fictional', description: 'First session fixture',
    agent: { name: 'agent', provider: 'mock', systemPrompt: 'No inference.' },
    modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false },
  }));
});
afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

async function host(cut?: string, audit = false, input = '/session') {
  const recipe = join(root, 'recipe.json');
  const child = Bun.spawn({
    cmd: [process.execPath, '--no-install', '--no-env-file',
      '--preload', join(import.meta.dir, 'fixtures/session-start-preload.ts'), join(import.meta.dir, '../src/index.ts'),
      ...audit ? ['--audit-stores', '--recipe', recipe, data] : [recipe, '--no-tui']],
    cwd: root,
    env: {
      HOME: root, TMPDIR: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root,
      XDG_STATE_HOME: root, XDG_RUNTIME_DIR: root, MODEL_FACTS: 'off', CONNECTOME_UPDATE_CHECK: '0',
      START_CUT: cut, ...(data === join(root, 'data') ? {} : { DATA_DIR: data }),
    },
    stdin: Buffer.from(input + '\n'), stdout: 'pipe', stderr: 'pipe', timeout: 15_000, killSignal: 'SIGKILL',
  });
  const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { code, out, err, signal: child.signalCode, steps: [...err.matchAll(/^startup (.+)$/gm)].map(m => m[1]) };
}

const syncFiles = ['LOCK', 'MANIFEST', 'branches.bin', 'records.log', 'state-indexes.bin', 'state.bin', 'blobs'];
const before = ['sessions', 'stage', 'closing', 'closed', ...syncFiles.map(name => 'sync-' + name),
  'sync-stage', 'sync-sessions', 'sync-data', 'sync-parent'];
const after = ['selected', 'sync-selected', 'sync-data', 'renamed', 'installed', 'retired', 'sync-retired', 'framework'];

test('default ./data: the closed store and its parents precede selection, installation and retirement precede framework', async () => {
  target(join(root, 'data'));
  const result = await host();
  expect(result.code, result.err).toBe(0);
  expect(result.steps).toEqual([...before, ...after]);
  const active = manager.getActiveSession()!;
  expect(active.pendingCreation).toBeUndefined();
  expect(fs.readdirSync(dir)).toEqual([active.id]);
  expect(fs.statSync(manager.getStorePath(active.id)).mode & 0o777).toBe(0o700);
}, 20_000);

async function interrupt(cut: string) {
  const result = await host(cut);
  expect(result.signal, result.err).toBe('SIGKILL');
  expect(result.steps.at(-1)).toBe(cut);
  if (cut !== 'framework') expect(result.steps).not.toContain('framework');
}

for (const cut of ['sessions', 'stage', 'closing', 'closed', 'sync-MANIFEST', 'sync-stage', 'sync-parent',
  'selected', 'sync-selected', 'renamed', 'installed', 'retired', 'sync-retired', 'framework']) {
  test('cold start after ' + cut + ' and two reopens without intervention', async () => {
    await interrupt(cut);
    const selected = manager.getActiveSession();
    expect(!!selected).toBe(!before.includes(cut));
    const stages = fs.readdirSync(dir).filter(name => name.startsWith('.new-'));
    const stage = stages[0] && join(dir, stages[0]);
    const inode = stage ? fs.statSync(stage).ino : undefined;
    if (selected) {
      expect(!!selected.pendingCreation).toBe(['selected', 'sync-selected', 'renamed', 'installed'].includes(cut));
      if (stage) {
        expect(stages).toEqual(['.new-' + selected.id]);
        expect(fs.readdirSync(stage).sort()).toEqual([...syncFiles].sort());
      }
    }
    const orphan = !selected && stage ? fs.readdirSync(stage).sort() : null;
    let id = selected?.id;
    let bytes: string | undefined;
    for (let run = 0; run < 3; run++) {
      const note = 'Fictional orchard ' + cut;
      const result = await host(undefined, false, '/session\n' + (run === 0 ? note : '/history'));
      expect(result.code, result.err).toBe(0);
      if (run > 0) expect(result.out).toContain(note);
      expect(result.steps.at(-1)).toBe('framework');
      const active = manager.getActiveSession()!;
      id ??= active.id;
      expect(active.id).toBe(id);
      expect(active.pendingCreation).toBeUndefined();
      expect(result.out).toContain('ID: ' + id);
      expect(manager.listSessions()).toHaveLength(1);
      const installed = manager.getStorePath(id);
      expect(fs.existsSync(join(installed, 'MANIFEST'))).toBe(true);
      if (selected && stage) expect(fs.statSync(installed).ino).toBe(inode);
      if (stage && orphan) {
        expect(id).not.toBe(stages[0]!.slice(5));
        expect(fs.statSync(stage).ino).toBe(inode);
        expect(fs.readdirSync(stage).sort()).toEqual(orphan);
      } else expect(fs.readdirSync(dir)).toEqual([id]);
      bytes ??= fs.readFileSync(index, 'utf8');
      expect(fs.readFileSync(index, 'utf8')).toBe(bytes);
    }
  }, 65_000);
}

test('after activation an exact old stage cannot replace a missing final store', async () => {
  await interrupt('selected');
  const id = manager.getActiveSession()!.id;
  const stage = join(dir, '.new-' + id);
  const old = join(root, 'old');
  fs.cpSync(stage, old, { recursive: true });
  const activated = await host();
  expect(activated.code, activated.err).toBe(0);
  expect(manager.getActiveSession()!.pendingCreation).toBeUndefined();
  const bytes = fs.readFileSync(index);
  const final = manager.getStorePath(id);
  fs.renameSync(final, join(root, 'aside'));
  for (const replay of [false, true]) {
    if (replay) fs.renameSync(old, stage);
    const start = await host();
    expect(start.code, start.err).toBe(1);
    expect(start.steps).not.toContain('framework');
    expect(fs.existsSync(final)).toBe(false);
    expect(fs.existsSync(stage)).toBe(replay);
    expect(fs.readFileSync(index)).toEqual(bytes);
  }
}, 65_000);

test('rejects altered, foreign, linked, mixed and ambiguous stages before any open', async () => {
  await interrupt('selected');
  const id = manager.getActiveSession()!.id;
  const stage = join(dir, '.new-' + id);
  const final = manager.getStorePath(id);
  const bytes = fs.readFileSync(index);
  const refused = () => {
    expect(() => startSession(data, () => {})).toThrow();
    expect(fs.readFileSync(index)).toEqual(bytes);
  };
  const manifest = join(stage, 'MANIFEST');
  const original = fs.readFileSync(manifest);
  fs.writeFileSync(manifest, 'wrong');
  refused();
  expect(fs.readFileSync(manifest, 'utf8')).toBe('wrong');
  fs.writeFileSync(manifest, original);
  fs.linkSync(manifest, join(root, 'link'));
  refused();
  fs.unlinkSync(join(root, 'link'));
  fs.renameSync(manifest, join(root, 'moved'));
  fs.symlinkSync(join(root, 'moved'), manifest);
  refused();
  fs.renameSync(join(root, 'moved'), manifest);
  for (const conflict of [final, join(data, 'store'), join(dir, 'other'), join(stage, 'extra'), join(stage, 'blobs', 'extra')]) {
    fs.mkdirSync(conflict);
    refused();
    fs.rmdirSync(conflict);
  }
  fs.renameSync(stage, join(root, 'aside'));
  refused();
  JsStore.create({ path: stage }).close();
  refused();
  const bad = await host();
  expect(bad.code, bad.err).toBe(1);
  expect(bad.steps).not.toContain('framework');
  expect(fs.existsSync(final)).toBe(false);
}, 35_000);

for (const cut of ['selected', 'renamed']) {
  test('an audit cannot open a pending creation after ' + cut, async () => {
    await interrupt(cut);
    const audit = await host(undefined, true);
    expect(audit.code, audit.err).toBe(1);
    expect(audit.err).toContain('pending or conflicting');
    const restart = await host();
    expect(restart.code, restart.err).toBe(0);
  }, 50_000);
}

test('exclusive install never replaces even an empty directory', () => {
  fs.mkdirSync(dir, { recursive: true });
  const stage = join(dir, '.new-12345678');
  const final = join(dir, '12345678');
  fs.mkdirSync(stage);
  fs.mkdirSync(final);
  const inode = fs.statSync(final).ino;
  expect(() => installExclusive(stage, final)).toThrow('exclusively rename');
  expect(fs.statSync(final).ino).toBe(inode);
  expect(fs.existsSync(stage)).toBe(true);
});

test('missing expected roots, foreign unindexed layouts and invalid selections do not bootstrap', () => {
  expect(() => prepareDataDirectory(data, true)).toThrow('check the mount');
  expect(() => prepareDataDirectory(join(data, 'nested'), false)).toThrow();
  expect(fs.existsSync(data)).toBe(false);
  fs.mkdirSync(data);
  const refused = () => expect(() => startSession(data, () => {})).toThrow();
  fs.writeFileSync(join(data, 'lessons.json'), '[]');
  refused();
  fs.unlinkSync(join(data, 'lessons.json'));
  fs.symlinkSync(root, dir);
  refused();
  fs.unlinkSync(dir);
  fs.mkdirSync(dir);
  for (const name of ['deadbeef', '.new-other', 'deadbeef.import-source.json']) {
    fs.mkdirSync(join(dir, name));
    refused();
    fs.rmdirSync(join(dir, name));
  }
  fs.symlinkSync(join(root, 'missing'), join(dir, '.new-deadbeef'));
  refused();
  fs.unlinkSync(join(dir, '.new-deadbeef'));
  expect(fs.existsSync(index)).toBe(false);
  manager.save({ version: 1, activeSessionId: '', sessions: {} });
  refused();
  const session = manager.createSession();
  fs.rmdirSync(dir);
  refused();
  expect(fs.existsSync(dir)).toBe(false);
  expect(manager.getActiveSession()).toEqual(session);
});

test('legacy migration still opens the original Chronicle, rejects mixed layouts, and observes trial checks', async () => {
  const legacy = join(data, 'store');
  JsStore.create({ path: legacy }).close();
  const inode = fs.statSync(legacy).ino;
  const blocked = () => { throw new Error('trial refused'); };
  expect(() => startSession(data, blocked)).toThrow('trial refused');
  fs.mkdirSync(dir);
  fs.mkdirSync(join(dir, '.new-12345678'));
  expect(() => startSession(data, () => {})).toThrow('legacy store alongside');
  expect(fs.existsSync(index)).toBe(false);
  expect(fs.statSync(legacy).ino).toBe(inode);
  fs.rmdirSync(join(dir, '.new-12345678'));
  const start = await host();
  expect(start.code, start.err).toBe(0);
  const session = manager.getActiveSession()!;
  expect(session.name).toBe('Initial Session');
  expect(fs.statSync(manager.getStorePath(session.id)).ino).toBe(inode);
}, 20_000);

test('trial refusal precedes staging, and a failed stage barrier publishes nothing', async () => {
  fs.mkdirSync(data);
  expect(() => startSession(data, path => { throw new Error('trial refused ' + path); })).toThrow('trial refused');
  expect(fs.readdirSync(data)).toEqual([]);
  const failed = await host('fail:sync-stage');
  expect(failed.code, failed.err).toBe(1);
  expect(failed.err).toContain('injected sync-stage');
  expect(fs.existsSync(index)).toBe(false);
  expect(failed.steps).not.toContain('framework');
}, 20_000);

test('allocation skips reserved, final, sidecar and indexed names even on repeated random collisions', () => {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(join(dir, '.new-11111111'));
  fs.mkdirSync(join(dir, '22222222'));
  fs.symlinkSync(join(root, 'absent'), join(dir, '33333333.import-source.json'));
  const ids = ['44444444', '11111111', '22222222', '33333333', '44444444', '55555555'];
  const generate = spyOn(manager as unknown as { generateId(): string }, 'generateId')
    .mockImplementation(() => ids.shift() ?? '11111111');
  try {
    expect(manager.createSession().id).toBe('44444444');
    expect(manager.createSession().id).toBe('55555555');
    expect(() => manager.createSession()).toThrow('unused session ID');
    expect(manager.listSessions()).toHaveLength(2);
  } finally { generate.mockRestore(); }
});
