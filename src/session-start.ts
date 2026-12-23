import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { dlopen } from 'bun:ffi';
import { JsStore } from '@animalabs/chronicle';
import { SessionManager, noStoreRefusal, type SessionIndex, type SessionMeta } from './session-manager.js';
import { PRIVATE_DIR_MODE } from './update/data-swap.js';
import { StartRefusal } from './update/host.js';
import { checkLayout, checkRemnants, entryAt, refuse, selectedSession } from './session-layout.js';

// A supervised or installed Host must find its provisioned data directory.
// Standalone runs may also bootstrap a private tree under their working
// directory. Don't reconstruct missing external parents (e.g. a mount).
export function prepareDataDirectory(path: string, provisioned: boolean): void {
  if (entryAt(path)) {
    if (!fs.statSync(path).isDirectory()) throw new Error(`ENOTDIR: ${path} isn't a directory`);
    return;
  }
  if (provisioned) refuse(`expected data directory ${path} is missing; check the mount`);
  const parent = dirname(resolve(path));
  if (!entryAt(parent)) {
    const local = relative(process.cwd(), parent);
    if (local === '..' || local.startsWith('..' + sep)) refuse(`missing parent ${parent}; check the mount`);
    let dir = process.cwd();
    for (const part of local.split(sep)) {
      const child = join(dir, part);
      const existing = entryAt(child);
      if (!existing) {
        fs.mkdirSync(child, { mode: PRIVATE_DIR_MODE });
        syncDirectory(dir);
      } else if (!existing.isDirectory()) refuse(`${child} isn't a plain directory`);
      dir = child;
    }
  }
  fs.mkdirSync(path, { mode: PRIVATE_DIR_MODE });
}

// rename(2) can silently replace an empty directory. Never emulate exclusive
// rename with a check followed by rename, even under the single-writer rule.
export function installExclusive(stage: string, final: string): void {
  const from = Buffer.from(stage + '\0');
  const to = Buffer.from(final + '\0');
  let result: number;
  if (process.platform === 'linux') {
    const libc = dlopen('libc.so.6', {
      renameat2: { args: ['i32', 'ptr', 'i32', 'ptr', 'u32'], returns: 'i32' },
    });
    try {
      result = libc.symbols.renameat2(-100, from, -100, to, 1); // AT_FDCWD, RENAME_NOREPLACE
    } finally { libc.close(); }
  } else if (process.platform === 'darwin') {
    const libc = dlopen('/usr/lib/libSystem.B.dylib', {
      renamex_np: { args: ['ptr', 'ptr', 'u32'], returns: 'i32' },
    });
    try {
      result = libc.symbols.renamex_np(from, to, 4); // RENAME_EXCL
    } finally { libc.close(); }
  } else {
    refuse('exclusive session installation is unsupported on this system');
  }
  if (result !== 0) refuse(`could not exclusively rename ${stage} to ${final}`);
}

function syncDirectory(path: string): void {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

const files = ['LOCK', 'MANIFEST', 'branches.bin', 'records.log', 'state-indexes.bin', 'state.bin'];
const kind = 'first-chronicle-v1';

// Chronicle 0.8's empty, closed inventory. Never ask Chronicle to open a
// candidate to validate it: even an open can repair or rewrite the store.
function fingerprint(path: string, session: SessionMeta, creating: boolean): string {
  const root = fs.lstatSync(path);
  const invalid = () => refuse(`not a pristine first store: ${path}`);
  if (!root.isDirectory() || (root.mode & 0o7777) !== PRIVATE_DIR_MODE || root.uid !== process.getuid!()
    || root.dev !== fs.statSync(dirname(path)).dev || fs.readdirSync(path).length !== files.length + 1) invalid();
  const hash = createHash('sha256').update(JSON.stringify([kind, session.id, session.createdAt]));
  for (const name of [...files, 'blobs']) {
    const entry = join(path, name);
    const info = fs.lstatSync(entry);
    const blobs = name === 'blobs';
    if (info.dev !== root.dev || info.uid !== root.uid) invalid();
    if (blobs) {
      if (!info.isDirectory() || fs.readdirSync(entry).length) invalid();
    } else if (!info.isFile() || info.nlink !== 1 || info.size > 65536
      || (info.size === 0) !== (name === 'records.log' || name === 'LOCK')) invalid();
    const mode = blobs ? PRIVATE_DIR_MODE : 0o600;
    const fd = fs.openSync(entry, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      if (creating) {
        fs.fchmodSync(fd, mode);
        fs.fsyncSync(fd);
      } else if ((info.mode & 0o7777) !== mode) invalid();
      hash.update(JSON.stringify([name, mode, blobs ? null : fs.readFileSync(fd).toString('hex')]));
    } finally { fs.closeSync(fd); }
  }
  if (creating) syncDirectory(path);
  return hash.digest('hex');
}

function first(id: string, now: string): SessionMeta {
  return { id, name: 'Session 1', manuallyNamed: false, createdAt: now, lastAccessedAt: now };
}

type Check = (path: string) => void;

function stageStore(data: string, session: SessionMeta, check: Check, firstStart: boolean): string {
  const dir = join(data, 'sessions');
  const stage = join(dir, '.new-' + session.id);
  check(stage);
  check(join(dir, session.id));
  if (firstStart && !entryAt(dir)) fs.mkdirSync(dir, { mode: PRIVATE_DIR_MODE });
  fs.mkdirSync(stage, { mode: PRIVATE_DIR_MODE });
  // mkdir inherits setgid from a shared parent. Normalize only our own
  // exclusive new directory, never a recovery candidate or its parent.
  fs.chmodSync(stage, PRIVATE_DIR_MODE);
  const store = JsStore.create({ path: stage });
  try { store.sync(); } finally { store.close(); }
  const digest = fingerprint(stage, session, true);
  syncDirectory(dir);
  syncDirectory(data);
  syncDirectory(dirname(fs.realpathSync(data)));
  return digest;
}

// An ordinary /session new already has a durable running selection. Install
// before even listing the inactive session: a cut can leave an unreferenced
// stage or final, never a reserved stage colliding with an indexed id.
function installNew(data: string, index: SessionIndex, session: SessionMeta, check: Check): void {
  const dir = join(data, 'sessions');
  checkLayout(data, true);
  const current = selectedSession(data, index, 'settled');
  if (!entryAt(join(dir, current.id))?.isDirectory()) refuse('expected running store is missing; check the mount');
  stageStore(data, session, check, false);
  installExclusive(join(dir, '.new-' + session.id), join(dir, session.id));
  syncDirectory(dir);
}

function begin(manager: SessionManager, data: string, check: Check): void {
  const dir = join(data, 'sessions');
  const index = manager.load();
  const id = manager.unusedId(index);
  const session = first(id, new Date().toISOString());
  session.pendingCreation = { kind, sha256: stageStore(data, session, check, true) };
  checkRemnants(dir);
  index.sessions[id] = session;
  index.activeSessionId = id;
  manager.save(index);
}

function finish(manager: SessionManager, data: string, index: SessionIndex, session: SessionMeta, check: Check): void {
  const { id, createdAt, pendingCreation } = session;
  if (!pendingCreation || !/^[a-f0-9]{8}$/.test(id) || !Number.isFinite(Date.parse(createdAt))
    || new Date(createdAt).toISOString() !== createdAt || !/^[a-f0-9]{64}$/.test(pendingCreation.sha256)) {
    refuse('invalid first session binding');
  }
  const dir = join(data, 'sessions');
  const stage = join(dir, '.new-' + id);
  const final = manager.getStorePath(id);
  const expected = {
    version: 1, activeSessionId: id,
    sessions: { [id]: { ...first(id, createdAt), pendingCreation: { kind, sha256: pendingCreation.sha256 } } },
  };
  if (fs.readFileSync(join(data, 'sessions.json'), 'utf8') !== JSON.stringify(expected, null, 2) + '\n') {
    refuse('invalid first session selection');
  }
  const staged = !!entryAt(stage);
  if (staged === !!entryAt(final)) refuse(`ambiguous or missing first store for ${id}`);
  checkRemnants(dir, id);
  if (staged) check(stage);
  // A cut just after the directory rename also has the pending binding.
  if (fingerprint(staged ? stage : final, session, false) !== pendingCreation.sha256) {
    refuse(`first store does not match sessions.json for ${id}`);
  }
  syncDirectory(data); // the selecting rename may have been the last operation
  if (staged) installExclusive(stage, final);
  syncDirectory(dir);
  delete session.pendingCreation;
  manager.save(index); // retire the binding before any framework open
}

export function startSession(data: string, check: Check): { manager: SessionManager; session: SessionMeta } {
  const manager = new SessionManager(data, (session, index) => installNew(data, index, session, check));
  const layout = checkLayout(data, !!entryAt(join(data, 'sessions.json')));
  if (layout === 'legacy') {
    check(join(data, 'store'));
    manager.migrateIfNeeded();
  } else if (layout === 'fresh') {
    begin(manager, data, check);
  }
  const index = manager.load();
  const session = selectedSession(data, index, 'start');
  const { id } = session;
  const path = manager.getStorePath(id);
  check(path);
  if (session.pendingCreation !== undefined) finish(manager, data, index, session, check);
  else syncDirectory(data); // a previous start may have died just after retiring
  const store = entryAt(path);
  if (!store) refuse(`selected store ${path} is missing; check the mount and restore the store if lost. ` +
    'An older Host may never have created it. This Host cannot safely tell the difference.');
  if (store.isSymbolicLink() && fs.existsSync(path)) refuse(`selected store ${path} cannot be a symbolic link`);
  const reason = noStoreRefusal(path, { kind: 'start', session });
  if (reason !== null) throw new StartRefusal(reason);
  return { manager, session };
}
