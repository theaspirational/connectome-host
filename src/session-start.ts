import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { dlopen } from 'bun:ffi';
import { JsStore } from '@animalabs/chronicle';
import { SessionManager, noStoreRefusal, type SessionIndex, type SessionMeta } from './session-manager.js';
import { PRIVATE_DIR_MODE } from './update/data-swap.js';
import { StartRefusal } from './update/host.js';

const stageName = /^\.new-[a-f0-9]{8}$/;
const entryAt = (path: string) => fs.lstatSync(path, { throwIfNoEntry: false });

function refuse(reason: string): never {
  throw new StartRefusal(`Session startup refused: ${reason}`);
}

// An installed or supervised Host expects a provisioned directory. A
// standalone first run can make its leaf, not reconstruct missing parents.
export function prepareDataDirectory(path: string, provisioned: boolean): void {
  if (entryAt(path)) {
    if (!fs.statSync(path).isDirectory()) refuse(`${path} isn't a directory`);
  } else if (provisioned) {
    refuse(`expected data directory ${path} is missing; check the mount`);
  } else {
    fs.mkdirSync(path, { mode: PRIVATE_DIR_MODE });
  }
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

function checkRemnants(dir: string, installed?: string): void {
  for (const name of fs.readdirSync(dir)) {
    if (name === installed) continue;
    const path = join(dir, name);
    // Never descend into, remove or reuse an orphan, even a complete one.
    if (!stageName.test(name) || !fs.lstatSync(path).isDirectory()) refuse(`unexpected entry ${path}`);
  }
}

function checkFresh(data: string): void {
  // Files the Host itself can make before selection; don't assume an
  // arbitrary directory whose session roots disappeared is a first install.
  for (const name of fs.readdirSync(data)) {
    if (name === 'sessions') continue;
    const path = join(data, name);
    const file = fs.lstatSync(path);
    if (['.recipe.json', 'model-facts.json', 'readline-error.log'].includes(name)
      || /^sessions\.json\.[a-f0-9]{32}\.tmp$/.test(name)) {
      if (file.isFile() && file.nlink === 1) continue;
    }
    if (name === 'own-settings' && file.isDirectory() && !fs.readdirSync(path).length) continue;
    refuse(`can't identify a first install with ${path} present`);
  }
}

function first(id: string, now: string): SessionMeta {
  return { id, name: 'Session 1', manuallyNamed: false, createdAt: now, lastAccessedAt: now };
}

type Check = (path: string) => void;

function begin(manager: SessionManager, data: string, check: Check): void {
  const dir = join(data, 'sessions');
  checkFresh(data);
  const index = manager.load();
  const id = manager.unusedId(index);
  const stage = join(dir, '.new-' + id);
  check(stage);
  check(manager.getStorePath(id));
  if (!entryAt(dir)) fs.mkdirSync(dir, { mode: PRIVATE_DIR_MODE });
  fs.mkdirSync(stage, { mode: PRIVATE_DIR_MODE });
  const session = first(id, new Date().toISOString());
  const store = JsStore.create({ path: stage });
  try { store.sync(); } finally { store.close(); }
  session.pendingCreation = { kind, sha256: fingerprint(stage, session, true) };
  syncDirectory(dir);
  syncDirectory(data);
  syncDirectory(dirname(fs.realpathSync(data)));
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

// A store audit can itself write a store. It must not be the first opener
// while an installation is pending (even if the final name is visible).
export function checkAuditLayout(data: string, index: SessionIndex, indexed: boolean): void {
  checkLayout(data, indexed);
  if (!indexed) return;
  const names = new Set(fs.readdirSync(join(data, 'sessions')));
  for (const [key, meta] of Object.entries(index.sessions)) {
    if (meta.pendingCreation !== undefined || [key, meta.id].some(id =>
      id.split('/').some(part => part.startsWith('.new-')) || names.has('.new-' + id))) {
      refuse('pending or conflicting first session; start this Host before auditing');
    }
  }
}

function checkLayout(data: string, indexed: boolean): 'legacy' | 'fresh' | 'indexed' {
  const dir = join(data, 'sessions');
  const root = entryAt(dir);
  if (root && !root.isDirectory()) refuse(`${dir} isn't a plain directory`);
  const legacy = entryAt(join(data, 'store'));
  if (legacy) {
    if (indexed || (root && fs.readdirSync(dir).length)) refuse('legacy store alongside session data');
    if (legacy.isSymbolicLink() && fs.existsSync(join(data, 'store'))) refuse('legacy store cannot be a symbolic link');
    return 'legacy';
  }
  if (!indexed) {
    if (root) checkRemnants(dir);
    return 'fresh';
  }
  if (!root) refuse(`expected sessions directory ${dir} is missing; check the mount`);
  return 'indexed';
}

export function startSession(data: string, check: Check): { manager: SessionManager; session: SessionMeta } {
  const manager = new SessionManager(data);
  const dir = join(data, 'sessions');
  const layout = checkLayout(data, !!entryAt(join(data, 'sessions.json')));
  if (layout === 'legacy') {
    check(join(data, 'store'));
    manager.migrateIfNeeded();
  } else if (layout === 'fresh') {
    begin(manager, data, check);
  }
  const index = manager.load();
  const id = index.activeSessionId;
  if (index.version !== 1 || typeof id !== 'string' || !id || !index.sessions
    || !Object.hasOwn(index.sessions, id) || Array.isArray(index.sessions)) {
    refuse('sessions.json does not select a session');
  }
  for (const [key, meta] of Object.entries(index.sessions)) {
    if (!/^[a-zA-Z0-9_-]+$/.test(key) || meta?.id !== key || (key !== id && meta.pendingCreation !== undefined)) {
      refuse('invalid session identity in sessions.json');
    }
    if (meta.pendingCreation === undefined && entryAt(join(dir, '.new-' + key))) {
      refuse(`reserved stage collides with session ${key}`);
    }
  }
  const session = index.sessions[id]!;
  const path = manager.getStorePath(id);
  check(path);
  if (session.pendingCreation !== undefined) finish(manager, data, index, session, check);
  else syncDirectory(data); // a previous start may have died just after retiring
  const store = entryAt(path);
  if (!store) refuse(`selected store ${path} is missing; check the mount and restore the store`);
  if (store.isSymbolicLink() && fs.existsSync(path)) refuse(`selected store ${path} cannot be a symbolic link`);
  const reason = noStoreRefusal(path, { kind: 'start', session });
  if (reason !== null) throw new StartRefusal(reason);
  return { manager, session };
}
