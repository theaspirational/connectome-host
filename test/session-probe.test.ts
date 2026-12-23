import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asOwnRow, withAudience } from '@animalabs/agent-framework';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import { firstOpen, probeSoleStore } from '../src/session-probe.js';

const ID = 'aaaaaaaa';
const ORPHAN = '.new-bbbbbbbb';
let root: string;
let data: string;
let scratch: string;
let store: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'probe-')));
  data = join(root, 'fictional data');
  scratch = join(root, 'scratch');
  store = join(data, 'sessions', ID);
  fs.mkdirSync(join(data, 'sessions'), { recursive: true });
  fs.mkdirSync(scratch);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** Everything but access times, so any write to the original shows. */
function tree(dir: string, found: Record<string, string> = {}, at = ''): Record<string, string> {
  const info = fs.lstatSync(join(dir, at), { bigint: true });
  const same = [info.dev, info.ino, info.mode, info.nlink, info.uid, info.gid, info.size, info.mtimeNs, info.ctimeNs].join(' ');
  const readable = (info.mode & 0o400n) !== 0n;
  if (info.isDirectory()) {
    if (readable) for (const name of fs.readdirSync(join(dir, at))) tree(dir, found, join(at, name));
    found[at] = same;
  } else {
    found[at] = `${same} ${info.isFile() && readable ? createHash('sha256').update(fs.readFileSync(join(dir, at))).digest('hex') : ''}`;
  }
  return found;
}

/** Probe, and hold it to its promises whatever it finds. */
async function probe() {
  const before = fs.existsSync(data) ? tree(data) : undefined;
  const open = spyOn(JsStore, 'open');
  const others = [spyOn(JsStore, 'create'), spyOn(JsStore, 'openOrCreate')];
  try {
    const result = await probeSoleStore(data, { writer: 'stopped', scratch });
    expect(open.mock.calls.length).toBeLessThanOrEqual(1);
    for (const [config] of open.mock.calls) expect(config.path.startsWith(scratch + '/')).toBe(true);
    for (const other of others) expect(other).not.toHaveBeenCalled();
    expect(before && tree(data)).toEqual(before);
    expect(fs.readdirSync(scratch)).toEqual([]);
    return { ...result, opens: open.mock.calls.length };
  } finally {
    open.mockRestore();
    for (const other of others) other.mockRestore();
  }
}

const say = (text: string) => [{ type: 'text' as const, text }];

/** A resident that was shown one row, with `unshown` more stored after it. */
async function resident(unshown = 0, path = store) {
  const manager = await ContextManager.open({ path, namespace: 'agents/agent' });
  manager.addMessage('user', say('Amber kite at Luma Pier.'));
  manager.presentRows([]);
  for (let i = 0; i < unshown; i++) manager.addMessage('user', say(`Unshown ${i}`));
  manager.close();
}

/** Plain records alone: no state head tells a later open that one is gone. */
function plain(path = store) {
  const made = JsStore.create({ path });
  for (const text of ['one', 'two', 'three']) made.append('note', Buffer.from(`Fictional ${text}`));
  made.close();
}

const log = () => join(store, 'records.log');
const cut = (path: string, bytes: number) => fs.truncateSync(path, fs.statSync(path).size - bytes);

for (const orphan of [false, true]) {
  test(`a clean returning store${orphan ? ' beside a reserved orphan' : ''} is complete`, async () => {
    await resident();
    if (orphan) {
      // Neither its content nor its completeness matters: it isn't looked into.
      fs.mkdirSync(join(data, 'sessions', ORPHAN));
      fs.writeFileSync(join(data, 'sessions', ORPHAN, 'MANIFEST'), 'partial');
      fs.chmodSync(join(data, 'sessions', ORPHAN), 0);
    }
    fs.writeFileSync(join(data, 'heartbeat.json'), '{}');
    try {
      expect(await probe()).toEqual({
        kind: 'complete', id: ID, records: 2, messages: 1, branch: 'main', branches: 1,
        pending: { unpresented: 0, recoveryFiles: [] }, orphans: orphan ? [ORPHAN] : [], indexRemnants: [], opens: 1,
      });
    } finally { if (orphan) fs.chmodSync(join(data, 'sessions', ORPHAN), 0o700); }
  });
}

test('an orphan alone is neither a store nor a fresh install', async () => {
  fs.mkdirSync(join(data, 'sessions', ORPHAN));
  expect(await probe()).toMatchObject({ kind: 'absent', opens: 0 });
});

test('unpresented input is counted, and recovery files are named, apart from the finding', async () => {
  await resident(2);
  fs.mkdirSync(join(store, 'recovery'));
  fs.writeFileSync(join(store, 'recovery', 'deferred-writes.json'), 'not read');
  fs.writeFileSync(join(data, 'sessions.json.0123.tmp'), 'not read');
  expect(await probe()).toMatchObject({
    kind: 'complete', messages: 3, pending: { unpresented: 2, recoveryFiles: ['deferred-writes.json'] },
    indexRemnants: ['sessions.json.0123.tmp'],
  });
});

test('rows whose presentation was never written down are unknown, not zero', async () => {
  const manager = await ContextManager.open({ path: store, namespace: 'agents/agent' });
  manager.addMessage('user', say('Before windows'));
  manager.close();
  expect(await probe()).toMatchObject({ kind: 'complete', messages: 1, pending: { unpresented: null } });
});

test('a whole store with no records is empty, or holds blobs only, which is no sign of loss', async () => {
  JsStore.create({ path: store }).close();
  expect(await probe()).toEqual({
    kind: 'empty', id: ID, pending: { unpresented: 0, recoveryFiles: [] }, orphans: [], indexRemnants: [], opens: 1,
  });
  const made = JsStore.open({ path: store });
  made.storeBlob(Buffer.from('Fictional picture'), 'text/plain');
  made.close();
  expect(await probe()).toEqual({
    kind: 'blobs-only', id: ID, blobs: 1, pending: { unpresented: 0, recoveryFiles: [] }, orphans: [], indexRemnants: [], opens: 1,
  });
});

type Metadata = Parameters<ContextManager['addMessage']>[2];

/** Two residents of one store, whose windows are written down before the
 *  rows are stored; `shown` are the residents each row is presented to. */
async function residents(rows: Array<{ metadata?: Metadata; shown?: string[] }>) {
  const made = JsStore.create({ path: store });
  const managers = new Map<string, ContextManager>();
  for (const name of ['amber', 'birch']) {
    const manager = await ContextManager.open({ store: made, namespace: `agents/${name}` });
    if (!managers.size) manager.addMessage('user', say('Before windows'));
    managers.set(name, manager);
  }
  for (const manager of managers.values()) manager.presentRows([]);
  for (const { metadata, shown = [] } of rows) {
    const id = managers.get('amber')!.addMessage('user', say('Fictional row'), metadata);
    for (const name of shown) managers.get(name)!.presentRows([id]);
  }
  for (const manager of managers.values()) manager.close();
  made.close();
}

const injection = (agent: string) => asOwnRow({
  system: true, kind: 'context-injection',
  contextInjection: { agent, namespace: 'fictional', contentHash: '0', part: 0, parts: 1 },
}, agent);
const held = { tuneOut: { epochId: 'fictional' } };
for (const [what, rows, unpresented] of [
  ['context injections each shown to its owner', [
    { metadata: injection('amber'), shown: ['amber'] }, { metadata: injection('birch'), shown: ['birch'] },
  ], 0],
  ['a resident\'s own injection that it was never shown', [{ metadata: injection('amber') }], 1],
  ['mail shown to the one it names', [{ metadata: withAudience({}, ['birch']), shown: ['birch'] }], 0],
  ['mail not shown to the one it names', [{ metadata: withAudience({}, ['birch']), shown: ['amber'] }], 1],
  ['a row for both that one was shown', [{ metadata: withAudience({}, ['amber', 'birch']), shown: ['amber'] }], 1],
  ['a row without a stamp that neither was shown', [{}], 1],
  ['a row that a tune-out holds back', [{ metadata: withAudience(held, []) }, { metadata: held }], 0],
  // Amber's turn is Birch's to see only if Birch is configured to observe it.
  ['another resident\'s own turn', [{ metadata: asOwnRow({}, 'amber'), shown: ['amber'] }], null],
] as Array<[string, Parameters<typeof residents>[0], number | null]>) {
  test(`with two residents, ${what}: ${unpresented ?? 'unknown'} unpresented`, async () => {
    await residents(rows);
    expect(await probe()).toMatchObject({ kind: 'complete', messages: 1 + rows.length, pending: { unpresented } });
  });
}

test('a torn tail that the next open no longer reports is still found, every time', async () => {
  plain();
  const whole = fs.statSync(log()).size;
  cut(log(), 7);
  const copy = join(root, 'control');
  fs.cpSync(store, copy, { recursive: true });
  const first = firstOpen(copy);
  first.store!.close();
  expect(first.recovery).toMatchObject({ validRecords: 2 });
  expect(first).toMatchObject({ truncated: true, changed: ['records.log'] });
  const second = firstOpen(copy);
  second.store!.close();
  expect(second).toMatchObject({ recovery: null, truncated: false, changed: [] });

  for (let run = 0; run < 2; run++) {
    const found = await probe();
    expect(found).toMatchObject({ kind: 'recovered', truncated: true, changed: ['records.log'], recovery: { validRecords: 2 } });
    expect(fs.statSync(log()).size).toBe(whole - 7);
  }
});

test('a store whose process was killed between records is complete', async () => {
  const child = Bun.spawn({
    cmd: [process.execPath, '--no-install', '--no-env-file', '-e', `
      const { JsStore } = require('@animalabs/chronicle');
      const store = JsStore.create({ path: process.argv.at(-1) });
      store.registerState({ id: 'messages', strategy: 'append_log' });
      for (const text of ['one', 'two']) store.appendToStateJson('messages', { text });
      process.kill(process.pid, 'SIGKILL');`, store],
    cwd: import.meta.dir, env: { HOME: root, TMPDIR: root }, stdout: 'ignore', stderr: 'pipe', timeout: 10_000, killSignal: 'SIGTERM',
  });
  const [, err] = await Promise.all([child.exited, child.stderr.text()]);
  expect(child.signalCode, err).toBe('SIGKILL');
  // The state index on disk is older than the log. Nothing is lost, and no
  // resident is known to have been shown these rows.
  expect(await probe()).toMatchObject({ kind: 'complete', records: 2, messages: 2, pending: { unpresented: null } });
}, 15_000);

test('a torn tail that Chronicle cuts off and then refuses is damage', async () => {
  await resident(1);
  cut(log(), 7);
  expect(await probe()).toMatchObject({ kind: 'damaged', truncated: true, changed: ['records.log'], opens: 1 });
});

test('MANIFEST alone is incomplete before any open, though Chronicle would fill it in', async () => {
  JsStore.create({ path: store }).close();
  for (const name of fs.readdirSync(store)) if (name !== 'MANIFEST') fs.rmSync(join(store, name), { recursive: true });
  const missing = ['LOCK', 'branches.bin', 'records.log', 'state-indexes.bin', 'state.bin', 'blobs'];
  expect(await probe()).toMatchObject({ kind: 'incomplete', missing, opens: 0 });

  const first = firstOpen(store);
  first.store!.close();
  expect(first).toMatchObject({ recovery: null, truncated: false, changed: ['LOCK', 'blobs', 'records.log'] });
  const second = firstOpen(store);
  second.store!.close();
  expect(second.changed).toEqual([]);
});

for (const name of ['LOCK', 'MANIFEST', 'branches.bin', 'records.log', 'state-indexes.bin', 'state.bin', 'blobs']) {
  test(`a store without ${name} is incomplete`, async () => {
    await resident();
    fs.rmSync(join(store, name), { recursive: true });
    expect(await probe()).toMatchObject({ kind: 'incomplete', missing: [name], opens: 0 });
  });
}

test('a store with a part missing is incomplete only if the rest is known and held still', async () => {
  await resident();
  fs.renameSync(join(store, 'branches.bin'), join(root, 'branches.bin'));
  const manifest = fs.readFileSync(join(store, 'MANIFEST'));
  for (const newer of ['5253540003', '52535400020300000000000000']) {
    fs.writeFileSync(join(store, 'MANIFEST'), Buffer.from(newer, 'hex'));
    expect(await probe(), newer).toMatchObject({ kind: 'unsupported', opens: 0 });
  }
  fs.writeFileSync(join(store, 'MANIFEST'), manifest);
  for (const foreign of ['foreign-format', 'ab/foreign']) {
    fs.mkdirSync(join(store, 'blobs', foreign), { recursive: true });
    expect(await probe(), foreign).toMatchObject({ kind: 'unsupported', opens: 0 });
    fs.rmSync(join(store, 'blobs', foreign.split('/')[0]!), { recursive: true });
  }
  expect(await probe()).toMatchObject({ kind: 'incomplete', missing: ['branches.bin'], opens: 0 });

  // What is missing turns up between the two looks.
  const read = fs.readSync;
  const during = spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof read>) => {
    if (fs.existsSync(join(root, 'branches.bin'))) fs.renameSync(join(root, 'branches.bin'), join(store, 'branches.bin'));
    return read(...args);
  }) as typeof read);
  try {
    expect(await probeSoleStore(data, { writer: 'stopped', scratch })).toMatchObject({ kind: 'busy' });
  } finally { during.mockRestore(); }

  // Held by a process, though a part is missing.
  const running = JsStore.open({ path: store });
  try {
    fs.rmSync(join(store, 'branches.bin'));
    expect(await probe()).toMatchObject({ kind: 'busy', opens: 0 });
  } finally { running.close(); }
});

test('damaged records and checkpoints are damage', async () => {
  await resident(3);
  const good = join(root, 'good');
  fs.cpSync(store, good, { recursive: true });
  const cases: Array<[string, (path: string) => void]> = [
    ['records.log', path => fs.truncateSync(path, 0)],
    ['records.log', path => {
      const bytes = fs.readFileSync(path);
      bytes[bytes.length >> 1]! ^= 255;
      fs.writeFileSync(path, bytes);
    }],
    ['state.bin', path => fs.truncateSync(path, fs.statSync(path).size >> 1)],
    ['branches.bin', path => fs.truncateSync(path, 0)],
    ['MANIFEST', path => fs.writeFileSync(path, 'XXX\0\x01')],
  ];
  for (const [name, harm] of cases) {
    fs.rmSync(store, { recursive: true });
    fs.cpSync(good, store, { recursive: true });
    harm(join(store, name));
    expect(await probe(), name).toMatchObject({ kind: 'damaged', opens: 1 });
  }
});

test('an unfinished blob that the first open removes is reported', async () => {
  await resident();
  fs.writeFileSync(join(store, 'blobs', '.chronicle-blob-abc123'), 'cut off');
  expect(await probe()).toMatchObject({ kind: 'recovered', recovery: null, truncated: false, changed: ['blobs/.chronicle-blob-abc123'] });
});

test('a newer format is unsupported, not damaged', async () => {
  await resident();
  for (const manifest of ['5253540003', '52535400020300000000000000']) {
    fs.writeFileSync(join(store, 'MANIFEST'), Buffer.from(manifest, 'hex'));
    expect(await probe()).toMatchObject({ kind: 'unsupported', opens: 0 });
  }
});

test('links, unknown entries and foreign shapes are unsupported', async () => {
  await resident();
  const undo: Array<() => void> = [];
  const cases: Array<() => void> = [
    () => {
      fs.renameSync(log(), join(root, 'log'));
      fs.symlinkSync(join(root, 'log'), log());
      undo.push(() => fs.renameSync(join(root, 'log'), log()));
    },
    () => {
      fs.linkSync(log(), join(root, 'second'));
      undo.push(() => fs.rmSync(join(root, 'second')));
    },
    () => {
      fs.writeFileSync(join(store, 'records.log.pre-compact'), '');
      undo.push(() => fs.rmSync(join(store, 'records.log.pre-compact')));
    },
    () => {
      fs.renameSync(store, join(root, 'moved'));
      fs.symlinkSync(join(root, 'moved'), store);
      undo.push(() => { fs.rmSync(store); fs.renameSync(join(root, 'moved'), store); });
    },
  ];
  for (const make of cases) {
    make();
    expect(await probe()).toMatchObject({ kind: 'unsupported', opens: 0 });
    undo.pop()!();
  }
  expect(await probe()).toMatchObject({ kind: 'complete' });
});

test('any sign of another session or layout is ambiguous', async () => {
  await resident();
  for (const extra of [
    'sessions/cccccccc/', 'sessions/.new-aaaaaaaa/', 'sessions/backup/', 'sessions/cccccccc.import-source.json',
    'store/', 'MANIFEST', '.new-bbbbbbbb/',
  ]) {
    const path = join(data, extra);
    if (extra.endsWith('/')) fs.mkdirSync(path); else fs.writeFileSync(path, '');
    expect(await probe(), extra).toMatchObject({ kind: 'ambiguous', opens: 0 });
    fs.rmSync(path, { recursive: true });
  }
  fs.writeFileSync(join(data, 'sessions', `${ID}.import-source.json`), '{}');
  expect(await probe()).toMatchObject({ kind: 'complete' });
});

test('an index, whole or not, is out of scope, and missing directories are absent', async () => {
  await resident();
  for (const index of ['', '{"version":1']) {
    fs.writeFileSync(join(data, 'sessions.json'), index);
    expect(await probe()).toMatchObject({ kind: 'indexed', opens: 0 });
  }
  fs.rmSync(join(data, 'sessions.json'));
  fs.renameSync(join(data, 'sessions'), join(root, 'elsewhere'));
  expect(await probe()).toMatchObject({ kind: 'absent' });
  fs.rmSync(data, { recursive: true });
  expect(await probe()).toMatchObject({ kind: 'absent' });
  fs.writeFileSync(data, '');
  expect(await probe()).toMatchObject({ kind: 'unsupported' });
});

test('what may not be read is unreadable, and its mode is left', async () => {
  await resident();
  for (const path of [log(), join(store, 'LOCK'), join(store, 'blobs'), store, join(data, 'sessions'), data]) {
    const mode = fs.statSync(path).mode;
    fs.chmodSync(path, 0);
    try {
      const result = await probeSoleStore(data, { writer: 'stopped', scratch });
      expect(result, path).toMatchObject({ kind: 'unreadable' });
      expect(fs.statSync(path).mode & 0o777).toBe(0);
      expect(fs.readdirSync(scratch)).toEqual([]);
    } finally { fs.chmodSync(path, mode); }
  }
  // Reading is all it needs.
  for (const name of fs.readdirSync(store)) fs.chmodSync(join(store, name), name === 'blobs' ? 0o500 : 0o400);
  for (const path of [store, join(data, 'sessions'), data]) fs.chmodSync(path, 0o500);
  try {
    expect(await probe()).toMatchObject({ kind: 'complete' });
  } finally { for (const path of [data, join(data, 'sessions'), store, join(store, 'blobs')]) fs.chmodSync(path, 0o700); }
});

test('an open store is busy, and the probe leaves no lock behind', async () => {
  await resident();
  const running = JsStore.open({ path: store });
  try { expect(await probe()).toMatchObject({ kind: 'busy', opens: 0 }); } finally { running.close(); }
  expect(await probe()).toMatchObject({ kind: 'complete' });
  JsStore.open({ path: store }).close();
});

test('a store that changes while it is copied is busy', async () => {
  await resident();
  const read = fs.readSync;
  let changed = false;
  const during = spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof read>) => {
    if (!changed) {
      changed = true;
      fs.appendFileSync(log(), 'late');
    }
    return read(...args);
  }) as typeof read);
  const open = spyOn(JsStore, 'open');
  try {
    expect(await probeSoleStore(data, { writer: 'stopped', scratch })).toMatchObject({ kind: 'busy' });
    expect(open).not.toHaveBeenCalled();
    expect(fs.readdirSync(scratch)).toEqual([]);
  } finally { during.mockRestore(); open.mockRestore(); }
});

test('a store that loses a part, or gains a foreign one, once it is copied is busy', async () => {
  await resident();
  for (const change of [
    () => fs.rmSync(join(store, 'branches.bin')),
    () => fs.writeFileSync(join(store, 'foreign'), ''),
    () => fs.writeFileSync(join(data, 'sessions.json'), '{}'),
  ]) {
    const good = join(root, 'good');
    fs.cpSync(data, good, { recursive: true });
    // Every entry is in the copy by the time its size is checked.
    const stat = fs.fstatSync;
    const sizes = fs.readdirSync(store, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.parentPath.includes('recovery')).length;
    let checked = 0;
    const during = spyOn(fs, 'fstatSync').mockImplementation(((...args: Parameters<typeof stat>) => {
      const info = stat(...args);
      // Each file is looked at twice: the original, and then its copy.
      if (++checked === 2 * sizes) change();
      return info;
    }) as typeof stat);
    const open = spyOn(JsStore, 'open');
    try {
      expect(await probeSoleStore(data, { writer: 'stopped', scratch })).toMatchObject({ kind: 'busy' });
      expect(checked).toBe(2 * sizes);
      expect(open).not.toHaveBeenCalled();
      expect(fs.readdirSync(scratch)).toEqual([]);
    } finally { during.mockRestore(); open.mockRestore(); }
    fs.rmSync(data, { recursive: true });
    fs.renameSync(good, data);
  }
});

test('the copy is private, by bytes, and has no links to the original', async () => {
  const made = JsStore.create({ path: store });
  // Both longer than one chunk of the copy.
  made.append('note', Buffer.from('Fictional note '.repeat(200_000)));
  made.storeBlob(Buffer.from('Fictional picture '.repeat(200_000)), 'text/plain');
  made.close();
  const open = JsStore.open;
  let looked = 0;
  const during = spyOn(JsStore, 'open').mockImplementation(config => {
    expect(fs.statSync(join(config.path, '..')).mode & 0o777).toBe(0o700);
    for (const name of fs.readdirSync(config.path, { recursive: true }) as string[]) {
      const copied = fs.lstatSync(join(config.path, name));
      const original = fs.lstatSync(join(store, name));
      expect(copied.ino).not.toBe(original.ino);
      expect(copied.mode & 0o777).toBe(copied.isDirectory() ? 0o700 : 0o600);
      if (copied.isDirectory()) continue;
      expect(copied.nlink).toBe(1);
      expect(fs.readFileSync(join(config.path, name))).toEqual(fs.readFileSync(join(store, name)));
      looked++;
    }
    return open.call(JsStore, config);
  });
  try {
    expect(await probeSoleStore(data, { writer: 'stopped', scratch })).toMatchObject({ kind: 'complete', records: 1, messages: 0 });
    expect(looked).toBe(7);
  } finally { during.mockRestore(); }
});

test('a probe that can\'t work throws instead of finding anything', async () => {
  await resident();
  const probing = (options: object) => probeSoleStore(data, options as { writer: 'stopped'; scratch: string });
  await expect(probing({ scratch })).rejects.toThrow('writer is stopped');
  await expect(probing({ writer: 'stopped', scratch: join(root, 'none') })).rejects.toThrow('ENOENT');
  await expect(probing({ writer: 'stopped', scratch: store })).rejects.toThrow('inside the data directory');
  fs.chmodSync(scratch, 0o500);
  try { await expect(probing({ writer: 'stopped', scratch })).rejects.toThrow('EACCES'); } finally { fs.chmodSync(scratch, 0o700); }
});

test('a failure of the copy is thrown, and never a finding of the original', async () => {
  await resident(1);
  const before = tree(data);
  const probing = () => probeSoleStore(data, { writer: 'stopped', scratch });
  const open = JsStore.open;
  const failing = (message: string, code: string) => Object.assign(new Error(message), { code });
  const opens: Array<[string, (config: Parameters<typeof open>[0]) => JsStore]> = [
    // Chronicle's own error, from the file system.
    ['os error 13', config => {
      fs.chmodSync(join(config.path, 'LOCK'), 0o400);
      return open.call(JsStore, config);
    }],
    // Simulated: the disk fills up once the open has cut the log.
    ['os error 28', config => {
      fs.truncateSync(join(config.path, 'records.log'), 10);
      throw failing('IO error: No space left on device (os error 28)', 'Io');
    }],
    ['os error 5', () => { throw failing('IO error while reading data: Input/output error (os error 5)', 'Corruption'); }],
    ['whole buffer', () => { throw failing('IO error: failed to write whole buffer', 'Io'); }],
    ['Durability lost', () => { throw failing('Durability lost: fsync failed', 'DurabilityLost'); }],
  ];
  for (const [message, fail] of opens) {
    const during = spyOn(JsStore, 'open').mockImplementation(fail);
    try { await expect(probing(), message).rejects.toThrow(message); } finally { during.mockRestore(); }
    expect(fs.readdirSync(scratch)).toEqual([]);
  }

  // The same once the store is open, while its residents are read.
  const during = spyOn(ContextManager, 'open');
  try {
    during.mockRejectedValueOnce(new Error('Not opened', { cause: failing('IO error: No space left on device (os error 28)', 'Io') }));
    await expect(probing()).rejects.toThrow('Not opened');
    during.mockRejectedValueOnce(new Error('store topology rejected: fictional'));
    expect(await probing()).toMatchObject({ kind: 'complete', pending: { unpresented: null } });
  } finally { during.mockRestore(); }
  expect(tree(data)).toEqual(before);
  expect(fs.readdirSync(scratch)).toEqual([]);
});

async function host(input: string) {
  fs.writeFileSync(join(root, 'recipe.json'), JSON.stringify({
    name: 'Fictional', description: 'Probe fixture',
    agent: { name: 'agent', provider: 'mock', systemPrompt: 'No inference.' },
    modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false },
  }));
  const child = Bun.spawn({
    cmd: [process.execPath, '--no-install', '--no-env-file', join(import.meta.dir, '../src/index.ts'), 'recipe.json', '--no-tui'],
    cwd: root,
    env: {
      HOME: root, TMPDIR: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root,
      XDG_STATE_HOME: root, XDG_RUNTIME_DIR: root, MODEL_FACTS: 'off', CONNECTOME_UPDATE_CHECK: '0', DATA_DIR: data,
    },
    stdin: Buffer.from(input + '\n'), stdout: 'pipe', stderr: 'pipe', timeout: 15_000, killSignal: 'SIGKILL',
  });
  const [code, err] = await Promise.all([child.exited, child.stderr.text(), child.stdout.text()]);
  expect(code, err).toBe(0);
}

test('the store of a real mock Host is complete once its index is lost', async () => {
  fs.rmSync(data, { recursive: true });
  await host('Fictional orchard');
  const [id] = fs.readdirSync(join(data, 'sessions'));
  fs.rmSync(join(data, 'sessions.json'));
  const found = await probe();
  expect(found).toMatchObject({
    kind: 'complete', id, branch: 'main', branches: 1,
    pending: { unpresented: 0, recoveryFiles: ['dendrite-registry.json'] },
  });
  expect(fs.existsSync(join(data, 'sessions.json'))).toBe(false);
}, 20_000);
