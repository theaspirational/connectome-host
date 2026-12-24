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
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'first-')));
  target(join(root, 'fictional data'));
  fs.writeFileSync(join(root, 'recipe.json'), JSON.stringify({
    name: 'Fictional', description: 'First session fixture',
    agent: { name: 'agent', provider: 'mock', systemPrompt: 'No inference.' },
    modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false },
  }));
});
afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

async function host(cut?: string, audit = false, input = '/session') {
  const recipe = data === root ? './recipe.json' : join(root, 'recipe.json');
  const child = Bun.spawn({
    cmd: [process.execPath, '--no-install', '--no-env-file',
      '--preload', join(import.meta.dir, 'fixtures/session-start-preload.ts'), join(import.meta.dir, '../src/index.ts'),
      ...audit ? ['--audit-stores', '--recipe', recipe, data] : [recipe, '--no-tui']],
    cwd: root,
    env: {
      HOME: root, TMPDIR: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root,
      XDG_STATE_HOME: root, XDG_RUNTIME_DIR: root, MODEL_FACTS: 'off', CONNECTOME_UPDATE_CHECK: '0',
      START_CUT: cut, ...(data === join(root, 'data') ? {} : { DATA_DIR: data === root ? '.' : data }),
    },
    stdin: Buffer.from(input + '\n'), stdout: 'pipe', stderr: 'pipe', timeout: 15_000, killSignal: 'SIGKILL',
  });
  const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { code, out, err, signal: child.signalCode, steps: [...err.matchAll(/^startup (.+)$/gm)].map(m => m[1]) };
}

const syncFiles = ['LOCK', 'MANIFEST', 'branches.bin', 'records.log', 'state-indexes.bin', 'state.bin', 'blobs'];
const staging = ['stage', 'closing', 'closed', ...syncFiles.map(name => 'sync-' + name),
  'sync-stage', 'sync-sessions', 'sync-data'];
const parentSync = ['open-parent', 'sync-parent'];
const before = ['mkdir-data', ...parentSync, ...parentSync, 'sessions', ...staging];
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

for (const cut of ['mkdir-data', 'sync-parent', 'sessions', 'stage', 'closing', 'closed', 'sync-MANIFEST', 'sync-stage',
  'selected', 'sync-selected', 'renamed', 'installed', 'retired', 'sync-retired', 'framework']) {
  test('cold start after ' + cut + ' and two reopens without intervention', async () => {
    await interrupt(cut);
    const selected = manager.getActiveSession();
    expect(!!selected).toBe(!before.includes(cut));
    expect(fs.existsSync(dir)).toBe(!['mkdir-data', 'sync-parent'].includes(cut));
    const stages = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter(name => name.startsWith('.new-'));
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
      if (!selected && run === 0) {
        expect(result.steps.slice(0, 2)).toEqual(parentSync);
        expect(result.steps).toContain('selected');
      } else expect(result.steps).not.toContain('open-parent');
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

for (const layout of ['Kitchen', 'fleet', 'setup']) {
  test(layout + ' launch files survive first start and a restart', async () => {
    let files: Record<string, string>;
    if (layout === 'Kitchen') {
      target(root); // DATA_DIR=. with the recipe beside it
      fs.mkdirSync(join(data, 'lost+found'));
      fs.mkdirSync(join(data, 'extension-state'));
      files = {
        'mcpl-servers.agent.json': '{"mcplServers":{}}', 'launchd-stdout.log': 'starting',
        'launchd-stderr.log': '', '.DS_Store': '', 'model-facts.json.tmp': 'partial', 'run.sh': '# service',
      };
    } else {
      target(join(root, layout === 'setup' ? '.setup' : 'child'));
      fs.mkdirSync(data);
      files = layout === 'fleet'
        ? { 'startup.log': '--- launch', 'mcpl-servers.agent.child.json': '{"mcplServers":{}}' }
        : { 'made-by-connectome-setup': '' };
    }
    for (const [file, value] of Object.entries(files)) fs.writeFileSync(join(data, file), value);
    const start = await host();
    expect(start.code, start.err).toBe(0);
    expect(start.steps).toEqual([...parentSync, 'sessions', ...staging, ...after]);
    const id = manager.getActiveSession()!.id;
    const restart = await host();
    expect(restart.code, restart.err).toBe(0);
    expect(restart.steps).not.toContain('open-parent');
    expect(restart.out).toContain('ID: ' + id);
    for (const [file, value] of Object.entries(files)) expect(fs.readFileSync(join(data, file), 'utf8')).toBe(value);
  }, 35_000);
}

test('a failed provisioning sync is repeated before first selection', async () => {
  const failed = await host('EIO:sync-parent');
  expect(failed.code, failed.err).toBe(1);
  expect(failed.err).toContain('injected EIO at sync-parent');
  expect(failed.steps).toEqual(['mkdir-data', 'open-parent']);
  expect(fs.readdirSync(data)).toEqual([]);
  const retry = await host();
  expect(retry.code, retry.err).toBe(0);
  expect(retry.steps).toEqual([...parentSync, 'sessions', ...staging, ...after]);
}, 35_000);

test('parent I/O and post-open permission failures stop before staging even if DATA_DIR exists', async () => {
  fs.mkdirSync(data);
  for (const fault of ['EIO:open-parent', 'EIO:sync-parent', 'EACCES:sync-parent', 'EACCES:close-parent']) {
    const result = await host(fault);
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain('injected ' + fault.replace(':', ' at '));
    expect(result.steps).not.toContain('sessions');
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(index)).toBe(false);
  }
}, 65_000);

test('a provisioned data directory needs only traversal of its parent on first start, /session new and restart', async () => {
  const parent = join(root, 'traverse');
  target(join(parent, 'data'));
  fs.mkdirSync(data, { recursive: true });
  fs.chmodSync(parent, 0o311);
  try {
    if (process.getuid?.() !== 0) expect(() => fs.readdirSync(parent)).toThrow('EACCES');
    const first = await host();
    expect(first.code, first.err).toBe(0);
    const barrier = process.getuid?.() === 0 ? parentSync : ['open-parent'];
    expect(first.steps).toEqual([...barrier, 'sessions', ...staging, ...after]);
    const old = manager.getActiveSession()!.id;
    const switched = await host(undefined, false, '/session new Garden');
    expect(switched.code, switched.err).toBe(0);
    expect(switched.out).toContain('Session switched.');
    expect(switched.steps).not.toContain('open-parent');
    const next = manager.getActiveSession()!;
    expect(next.name).toBe('Garden');
    expect(next.id).not.toBe(old);
    expect(fs.readdirSync(dir).sort()).toEqual([old, next.id].sort());
    const reopened = await host();
    expect(reopened.code, reopened.err).toBe(0);
    expect(reopened.steps).not.toContain('open-parent');
    expect(reopened.out).toContain('ID: ' + next.id);
  } finally { fs.chmodSync(parent, 0o700); }
}, 50_000);

test('standalone bootstrap under a writable, traversal-only parent succeeds on the first attempt', async () => {
  const parent = join(root, 'traverse');
  target(join(parent, 'data'));
  fs.mkdirSync(parent);
  fs.chmodSync(parent, 0o311);
  try {
    const first = await host();
    expect(first.code, first.err).toBe(0);
    expect(first.steps.slice(0, 2)).toEqual(['mkdir-data', 'open-parent']);
    if (process.getuid?.() !== 0) expect(first.steps).not.toContain('sync-parent');
    expect(first.steps).toContain('selected');
    expect(fs.statSync(data).mode & 0o777).toBe(0o700);
  } finally { fs.chmodSync(parent, 0o700); }
}, 20_000);

test('settings and an unusable diagnostic log do not mask evidence of a lost resident', () => {
  const settings = join(data, 'own-settings', 'own.json');
  fs.mkdirSync(join(data, 'own-settings'), { recursive: true });
  fs.writeFileSync(settings, '{}');
  fs.mkdirSync(join(data, 'readline-error.log'));
  for (const name of ['lessons.json', 'heartbeat.json', 'records.log', 'llm-calls.2026-01-01.jsonl']) {
    const marker = join(data, name);
    fs.writeFileSync(marker, 'fictional history');
    expect(() => startSession(data, () => {})).toThrow("can't identify a first install");
    expect(fs.existsSync(index)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.readFileSync(marker, 'utf8')).toBe('fictional history');
    fs.unlinkSync(marker);
  }
  const started = startSession(data, () => {});
  expect(manager.getActiveSession()).toEqual(started.session);
  expect(fs.readFileSync(settings, 'utf8')).toBe('{}');
});

test('setgid parent: private stage, unchanged parent, same pending binding after a cut', async () => {
  fs.mkdirSync(data);
  fs.chmodSync(data, 0o2770);
  await interrupt('selected');
  const id = manager.getActiveSession()!.id;
  expect(fs.statSync(data).mode & 0o7777).toBe(0o2770);
  expect(fs.statSync(join(dir, '.new-' + id)).mode & 0o7777).toBe(0o700);
  const started = await host();
  expect(started.code, started.err).toBe(0);
  expect(fs.readdirSync(dir)).toEqual([id]);
  expect(fs.statSync(manager.getStorePath(id)).mode & 0o7777).toBe(0o700);
}, 35_000);

for (const cut of ['stage', 'closed', 'sync-stage', 'renamed', 'installed',
  'new-listed', 'sync-new-listed', 'new-selected', 'sync-new-selected', 'replacement']) {
  test('/session new killed at ' + cut + ': keep the published choice and reopen twice', async () => {
    const start = await host(undefined, false, 'Fictional first garden');
    expect(start.code, start.err).toBe(0);
    const old = manager.getActiveSession()!.id;
    const reminders = join(data, 'heartbeat.json');
    fs.writeFileSync(reminders, '{"reminders":["fictional"]}');
    const result = await host(cut, false, '/session new Garden');
    expect(result.signal, result.err).toBe('SIGKILL');
    expect(result.steps).not.toContain('open-parent');
    expect(result.steps.at(-1)).toBe(cut);
    const next = manager.findSession('Garden');
    const selected = ['new-selected', 'sync-new-selected', 'replacement'].includes(cut);
    expect(!!next).toBe(selected || cut.endsWith('new-listed'));
    const active = selected ? next!.id : old;
    expect(manager.getActiveSession()!.id).toBe(active);
    const [entry] = fs.readdirSync(dir).filter(name => name !== old);
    expect(entry).toBeDefined();
    const path = join(dir, entry!);
    const inode = fs.statSync(path).ino;
    if (next) {
      expect(result.steps.slice(result.steps.indexOf('stage'), result.steps.indexOf('new-listed') + 1))
        .toEqual([...staging, 'renamed', 'installed', 'new-listed']);
      expect(next.pendingCreation).toBeUndefined();
      expect(entry).toBe(next.id);
      expect(fs.readdirSync(path).sort()).toEqual([...syncFiles].sort());
    }
    for (let run = 0; run < 3; run++) {
      const note = 'Fictional reopened garden';
      const reopened = await host(undefined, false, '/session\n/history' + (run === 0 ? '\n' + note : ''));
      expect(reopened.code, reopened.err).toBe(0);
      expect(reopened.out).toContain('ID: ' + active);
      if (run) expect(reopened.out).toContain(note);
      if (!selected) expect(reopened.out).toContain('Fictional first garden');
      expect(fs.statSync(path).ino).toBe(inode);
      expect(fs.readFileSync(reminders, 'utf8')).toBe('{"reminders":["fictional"]}');
    }
  }, 80_000);
}

test('failed ordinary installation leaves the running selection and reports no switch', async () => {
  expect((await host()).code).toBe(0);
  const previous = fs.readFileSync(index);
  const result = await host('fail:sync-stage', false, '/session new Garden\n/session');
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain('injected sync-stage');
  expect(result.out).toContain('ID: ' + manager.getActiveSession()!.id);
  expect(result.out).not.toContain('Session switched.');
  expect(result.steps).not.toContain('replacement');
  expect(fs.readFileSync(index)).toEqual(previous);
}, 35_000);

test('startup and audit reject the same ambiguous identity or missing resident roots', async () => {
  fs.mkdirSync(data);
  const marker = join(data, 'heartbeat.json');
  fs.writeFileSync(marker, '{}');
  const refused = async (why: string) => {
    for (const audit of [false, true]) {
      const result = await host(undefined, audit);
      expect(result.code, result.err).toBe(1);
      expect(result.err).toContain(why);
      expect(result.steps).not.toContain('framework');
    }
  };
  await refused("can't identify a first install");
  expect(fs.existsSync(index)).toBe(false);
  fs.unlinkSync(marker);
  expect((await host()).code).toBe(0);
  const selection = manager.load();
  const active = selection.sessions[selection.activeSessionId]!;
  active.id = 'different';
  manager.save(selection);
  await refused('key and entry id disagree');
  expect(manager.load()).toEqual(selection);
}, 80_000);

test('ordinary creation cannot reconstruct a missing index, sessions root or running store', () => {
  fs.mkdirSync(data);
  const started = startSession(data, () => {});
  for (const path of [index, dir, manager.getStorePath(started.session.id)]) {
    const aside = join(root, 'aside');
    fs.renameSync(path, aside);
    expect(() => started.manager.createSession('Garden', { select: false })).toThrow('sessions.json was not replaced');
    expect(fs.existsSync(path)).toBe(false);
    fs.renameSync(aside, path);
    expect(manager.listSessions()).toEqual([started.session]);
    expect(fs.readdirSync(dir)).toEqual([started.session.id]);
  }
});

test('an explicit switch can still start an absent inactive session; cold start never guesses one', async () => {
  expect((await host()).code).toBe(0);
  const inactive = manager.createSession('Other', { select: false });
  const result = await host(undefined, false, '/session switch Other\n/session');
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain('ID: ' + inactive.id);
  const reopened = await host();
  expect(reopened.code, reopened.err).toBe(0);
  expect(reopened.out).toContain('ID: ' + inactive.id);
  const missing = manager.createSession('Never opened');
  for (let attempt = 0; attempt < 3; attempt++) {
    // Even an import sidecar cannot stand in for the selected Chronicle.
    if (attempt === 2) fs.writeFileSync(join(dir, missing.id + '.import-source.json'), '{"agentName":"Fictional"}');
    const refused = await host();
    expect(refused.code, refused.err).toBe(1);
    expect(refused.err).toContain('may never have created it');
    expect(manager.getActiveSession()).toEqual(missing);
    expect(fs.existsSync(manager.getStorePath(missing.id))).toBe(false);
  }
}, 80_000);
