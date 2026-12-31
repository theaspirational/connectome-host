import fs from 'node:fs';
import { renamePath } from './update/rename-path.js';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { dlopen } from 'bun:ffi';
import { JsStore } from '@animalabs/chronicle';
import { SessionManager, noStoreRefusal, type SessionIndex, type SessionMeta } from './session-manager.js';
import { PRIVATE_DIR_MODE } from './update/data-swap.js';
import { StartRefusal } from './update/host.js';
import {
  checkLayout, checkPending, checkRemnants, entryAt, fingerprint, firstSession, FIRST_STORE_KIND, refuse, selectedSession,
} from './session-layout.js';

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
  // Persist the new entry before the Host saves its recipe.
  syncDirectory(parent, { allowTraversalOnly: true });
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
  } else if (process.platform === 'win32') {
    // Windows never renames a directory over one that is there.
    renamePath(stage, final);
    return;
  } else {
    refuse('exclusive session installation is unsupported on this system');
  }
  if (result !== 0) refuse(`could not exclusively rename ${stage} to ${final}`);
}

function syncDirectory(path: string, { allowTraversalOnly = false } = {}): void {
  if (process.platform === 'win32') return; // Windows can't sync a directory (sync-path.ts).
  let fd: number;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (allowTraversalOnly && (code === 'EACCES' || code === 'EPERM')) return;
    throw error;
  }
  // Once open, even a permission error is a failed barrier.
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

type Check = (path: string) => void;

function stageStore(data: string, session: SessionMeta, check: Check, firstStart: boolean): string {
  const dir = join(data, 'sessions');
  const stage = join(dir, '.new-' + session.id);
  check(stage);
  check(join(dir, session.id));
  if (firstStart) {
    // Finding DATA_DIR doesn't prove its mkdir was synced. Repeat this on
    // every unselected start, including retries with an orphaned stage.
    syncDirectory(dirname(fs.realpathSync(data)), { allowTraversalOnly: true });
    if (!entryAt(dir)) fs.mkdirSync(dir, { mode: PRIVATE_DIR_MODE });
  }
  fs.mkdirSync(stage, { mode: PRIVATE_DIR_MODE });
  // mkdir inherits setgid from a shared parent. Normalize only our own
  // exclusive new directory, never a recovery candidate or its parent.
  fs.chmodSync(stage, PRIVATE_DIR_MODE);
  const store = JsStore.create({ path: stage });
  try { store.sync(); } finally { store.close(); }
  const digest = fingerprint(stage, session, (fd, mode) => {
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  });
  syncDirectory(stage);
  syncDirectory(dir);
  syncDirectory(data);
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
  const session = firstSession(id, new Date().toISOString());
  session.pendingCreation = { kind: FIRST_STORE_KIND, sha256: stageStore(data, session, check, true) };
  checkRemnants(dir);
  index.sessions[id] = session;
  index.activeSessionId = id;
  manager.save(index);
}

function finish(manager: SessionManager, data: string, index: SessionIndex, session: SessionMeta, check: Check): void {
  const { dir, stage, final, staged } = checkPending(data, session, fs.readFileSync(join(data, 'sessions.json'), 'utf8'), check);
  syncDirectory(data); // the selecting rename may have been the last operation
  if (staged) installExclusive(stage, final);
  syncDirectory(dir);
  manager.retireFirstSession(index); // retire the binding before any framework open
}

/** `mayBegin` throws where no first session may be made; it is asked before anything of one is. */
export function startSession(data: string, check: Check, mayBegin: () => void = () => {}): { manager: SessionManager; session: SessionMeta } {
  const manager = new SessionManager(data, (session, index) => installNew(data, index, session, check));
  const layout = checkLayout(data, !!entryAt(join(data, 'sessions.json')));
  if (layout === 'legacy') {
    check(join(data, 'store'));
    manager.migrateIfNeeded();
  } else if (layout === 'fresh') {
    mayBegin();
    begin(manager, data, check);
  }
  const index = manager.load();
  const session = selectedSession(data, index, 'start');
  const { id } = session;
  const path = manager.getStorePath(id);
  check(path);
  if (session.pendingCreation !== undefined && layout !== 'fresh') mayBegin();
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
