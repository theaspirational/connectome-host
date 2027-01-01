// Read-only layout checks shared by startup, audit and bundle preflight.
// In particular, never open a Chronicle just to identify a pending install.
import fs from 'node:fs';
import { hasMode, isOwn } from './file-owner.js';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { PRIVATE_DIR_MODE } from './update/data-swap.js';
import type { SessionIndex, SessionMeta } from './session-manager.js';
import { StartRefusal } from './update/host.js';

export const entryAt = (path: string) => fs.lstatSync(path, { throwIfNoEntry: false });

/** The store a first start or /session new prepares: left behind if it is cut. */
export const INTERRUPTED_STAGE = /^\.new-[a-f0-9]{8}$/;

export function refuse(reason: string): never {
  throw new StartRefusal(`Session startup refused: ${reason}`);
}

export function checkRemnants(dir: string, installed?: string): void {
  for (const name of fs.readdirSync(dir)) {
    if (name === installed) continue;
    const path = join(dir, name);
    // Never descend into, remove or reuse an orphan, even a complete one.
    if (!INTERRUPTED_STAGE.test(name) || !fs.lstatSync(path).isDirectory()) refuse(`unexpected entry ${path}`);
  }
}

// DATA_DIR can be the service working directory, a fleet child's launch
// directory or the setup conversation's .setup. Unrelated files are not
// evidence of a resident. Refuse known state without its session roots.
const residentState = new Set([
  'lessons.json', 'heartbeat.json', 'thinking-binding.json', 'notice-home',
  'self-restart.json', 'self-restart.last.json', 'headless.pid',
  'fleet-children.json', 'MANIFEST', 'records.log', 'branches.bin', 'state-indexes.bin', 'state.bin',
]);

function checkFresh(data: string): void {
  for (const name of fs.readdirSync(data)) {
    const path = join(data, name);
    if (name === 'own-settings') {
      // Settings may be supplied before the first start. Their contents
      // and the availability of the readline diagnostic log say nothing
      // about whether this resident has a history.
      if (fs.lstatSync(path).isDirectory()) continue;
    } else if (['.recipe.json', 'model-facts.json'].includes(name)
      || /^sessions\.json\.[a-f0-9]{32}\.tmp$/.test(name)) {
      const file = fs.lstatSync(path);
      if (file.isFile() && file.nlink === 1) continue;
    } else if (!residentState.has(name) && !/^llm-calls\..*\.jsonl$/.test(name)
      && !INTERRUPTED_STAGE.test(name) && !/^[a-f0-9]{8}\.import-source\.json$/.test(name)) continue;
    refuse(`can't identify a first install with ${path} present; check the mount and session data`);
  }
}

export function checkLayout(data: string, indexed: boolean): 'legacy' | 'fresh' | 'indexed' {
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
    const stores = root ? fs.readdirSync(dir).filter(name => STORE_ID.test(name)) : [];
    if (stores.length) {
      refuse(`sessions.json is missing from ${data}, and ${dir} holds ${stores.join(', ')}. This check selects none. ` +
        'Restore sessions.json, or, for one store, start the Host once: it selects that store again if its own checks pass');
    }
    if (root) checkRemnants(dir);
    checkFresh(data);
    return 'fresh';
  }
  if (!root) refuse(`expected sessions directory ${dir} is missing; check the mount`);
  return 'indexed';
}

export const plainSessionId = (id: string) => /^[a-zA-Z0-9_-]+$/.test(id);

export function selectedSession(data: string, index: SessionIndex, purpose: 'start' | 'audit' | 'settled'): SessionMeta {
  const id = index.activeSessionId;
  if (![1, 2].includes(index.version) || typeof id !== 'string' || !id || !index.sessions
    || !Object.hasOwn(index.sessions, id) || Array.isArray(index.sessions)) {
    refuse('sessions.json does not select a session');
  }
  const dir = join(data, 'sessions');
  for (const [key, meta] of Object.entries(index.sessions)) {
    if (meta?.id !== key) refuse('invalid session identity in sessions.json: key and entry id disagree');
    // The audit also diagnoses unreachable and out-of-tree inactive paths.
    if (!plainSessionId(key) && (purpose !== 'audit' || key === id || key.split('/').some(part => part.startsWith('.new-')))) {
      refuse('invalid session identity in sessions.json');
    }
    if (meta.pendingCreation !== undefined) {
      if (purpose !== 'start' || key !== id) refuse('pending or conflicting first session; restart the same Host bundle first');
    } else if (plainSessionId(key) && entryAt(join(dir, '.new-' + key))) {
      refuse(`reserved stage collides with session ${key}`);
    }
  }
  return index.sessions[id]!;
}

export const STORE_ID = /^[a-f0-9]{8}$/;
export const STORE_FILES = ['LOCK', 'MANIFEST', 'branches.bin', 'records.log', 'state-indexes.bin', 'state.bin'];
export const FIRST_STORE_KIND = 'first-chronicle-v1';

// Chronicle 0.8's empty, closed inventory. Never ask Chronicle to open a
// candidate to validate it: even an open can repair or rewrite the store.
export function fingerprint(path: string, session: SessionMeta, prepare?: (fd: number, mode: number) => void): string {
  const root = fs.lstatSync(path);
  const invalid = () => refuse(`not a pristine first store: ${path}`);
  if (!root.isDirectory() || !hasMode(root, PRIVATE_DIR_MODE) || !isOwn(root)
    || root.dev !== fs.statSync(dirname(path)).dev || fs.readdirSync(path).length !== STORE_FILES.length + 1) invalid();
  const hash = createHash('sha256').update(JSON.stringify([FIRST_STORE_KIND, session.id, session.createdAt]));
  for (const name of [...STORE_FILES, 'blobs']) {
    const entry = join(path, name);
    const info = fs.lstatSync(entry);
    const blobs = name === 'blobs';
    if (info.dev !== root.dev || info.uid !== root.uid) invalid();
    if (blobs) {
      if (!info.isDirectory() || fs.readdirSync(entry).length) invalid();
    } else if (!info.isFile() || info.nlink !== 1 || info.size > 65536
      || (info.size === 0) !== (name === 'records.log' || name === 'LOCK')) invalid();
    const mode = blobs ? PRIVATE_DIR_MODE : 0o600;
    if (blobs && process.platform === 'win32') { hash.update(JSON.stringify([name, mode, null])); continue; } // a directory has no descriptor there
    // Windows flushes only a file that is open for writing.
    const fd = fs.openSync(entry, (prepare && process.platform === 'win32' ? fs.constants.O_RDWR : fs.constants.O_RDONLY) | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd);
      if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size
        || opened.mode !== info.mode || opened.nlink !== info.nlink || opened.uid !== info.uid) invalid();
      if (prepare) prepare(fd, mode);
      else if (!hasMode(opened, mode)) invalid();
      hash.update(JSON.stringify([name, mode, blobs ? null : fs.readFileSync(fd).toString('hex')]));
    } finally { fs.closeSync(fd); }
  }
  return hash.digest('hex');
}

export function firstSession(id: string, now: string): SessionMeta {
  return { id, name: 'Session 1', manuallyNamed: false, createdAt: now, lastAccessedAt: now };
}

// Only startup supplies a trial boundary. Both callers must have the
// exact selecting bytes, not just equivalent parsed metadata.
export function checkPending(data: string, session: SessionMeta, indexText: string, check?: (path: string) => void) {
  const { id, createdAt, pendingCreation } = session;
  if (!pendingCreation || !STORE_ID.test(id) || createdAt === undefined || !Number.isFinite(Date.parse(createdAt))
    || new Date(createdAt).toISOString() !== createdAt || !/^[a-f0-9]{64}$/.test(pendingCreation.sha256)) {
    refuse('invalid first session binding');
  }
  const dir = join(data, 'sessions');
  const stage = join(dir, '.new-' + id);
  const final = join(dir, id);
  const expected = {
    version: 1, activeSessionId: id,
    sessions: {
      [id]: { ...firstSession(id, createdAt), pendingCreation: { kind: FIRST_STORE_KIND, sha256: pendingCreation.sha256 } },
    },
  };
  if (indexText !== JSON.stringify(expected, null, 2) + '\n') {
    refuse('invalid first session selection');
  }
  const staged = !!entryAt(stage);
  if (staged === !!entryAt(final)) refuse(`ambiguous or missing first store for ${id}`);
  checkRemnants(dir, id);
  if (staged) check?.(stage);
  // A cut just after the directory rename also has the pending binding.
  if (fingerprint(staged ? stage : final, session) !== pendingCreation.sha256) {
    refuse(`first store does not match sessions.json for ${id}`);
  }
  return { dir, stage, final, staged };
}

export function checkPreflightLayout(data: string, index: SessionIndex | undefined, indexText: string): void {
  const layout = checkLayout(data, !!index);
  if (layout === 'legacy') refuse('legacy store');
  if (!index) return;
  const session = selectedSession(data, index, 'start');
  if (session.pendingCreation !== undefined) {
    checkPending(data, session, indexText);
    return;
  }
  const { id } = session;
  const path = join(data, 'sessions', id);
  if (!entryAt(path)?.isDirectory() || !entryAt(join(path, 'MANIFEST'))?.isFile()) {
    refuse(`expected a selected store at ${path}; check the mount and session data`);
  }
}
