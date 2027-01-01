import fs, { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { renamePath } from './update/rename-path.js';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { JsStore } from '@animalabs/chronicle';
import { PRIVATE_DIR_MODE } from './update/data-swap.js';
import { StartRefusal } from './update/host.js';
import type { SessionMemory } from './extensions.js';

export interface SessionMeta {
  id: string;
  name: string;
  manuallyNamed: boolean;
  /** Absent where sessions.json was lost, and with it when this was. */
  createdAt?: string;
  lastAccessedAt: string;
  /** When a start found the store with no sessions.json and listed it anew. */
  reselectedAt?: string;
  messageCount?: number;
  /** The memory that `/session new` made for this session (extensions.ts SessionMemory); absent for the recipe's own. */
  memory?: string;
  /** Only between first selection and installation, never a second selection. */
  pendingCreation?: { kind: 'first-chronicle-v1'; sha256: string };
}

export interface SessionIndex {
  /** 2 while the selected session has a memory of its own: a Host that doesn't know the field then refuses the index
   *  rather than open that conversation over the recipe's memory. */
  version: 1 | 2;
  activeSessionId: string;
  sessions: Record<string, SessionMeta>;
}

export interface ImportSource {
  conversationUuid?: string;
  name?: string;
  summary?: string | null;
  createdAt?: string;
  updatedAt?: string;
  agentName?: string;
  originalMessageCount?: number;
  importedMessageCount?: number;
  branched?: boolean;
  importedAt?: string;
}

export type StoreLook =
  | { kind: 'start' | 'switch'; session: Pick<SessionMeta, 'id' | 'name'> }
  | { kind: 'legacy' };

export function noStoreRefusal(dir: string, look: StoreLook): string | null {
  if (!isThere(dir) || existsSync(join(dir, 'MANIFEST'))) return null;
  let store: JsStore;
  try {
    store = JsStore.open({ path: dir });
  } catch (error) {
    return noStoreWords(dir, look, error instanceof Error ? error.message : String(error));
  }
  store.close();
  return null;
}

/** Why a session with a memory of its own can't be opened: its folder is gone. Another memory is never taken in its place. */
export function noMemoryRefusal(session: Pick<SessionMeta, 'id' | 'name' | 'memory'>, memories: SessionMemory | undefined): string | null {
  if (session.memory === undefined || !memories) return null;
  const folder = memories.folder(session.memory);
  return isThere(folder) ? null : `Session "${session.name}" [${session.id}] keeps its memory in ${folder}, which isn't there. ` +
    'If it is on a volume, check that the volume is mounted; otherwise restore that folder from a backup.';
}

function isThere(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

function noStoreWords(dir: string, look: StoreLook, reason: string): string {
  const found = `is there, and no store opened in it (${reason}). Nothing was written there.`;
  const ways = (again: string, empty: string, begins: string) =>
    `If that directory is on a volume, check that the volume is mounted, and ${again}. If no store is there and ` +
    `${empty}, remove that directory, and ${again}: the resident then ${begins}.`;
  switch (look.kind) {
    case 'start':
      return `Session "${look.session.name}" [${look.session.id}] wasn't started: its store directory, ${dir}, ` +
        `${found} Check the mount and restore the store before starting again.`;
    case 'switch':
      return `Session "${look.session.name}" [${look.session.id}] wasn't switched to, and the session that runs goes ` +
        `on: its store directory, ${dir}, ${found} ` +
        ways('switch again', 'the session is to begin empty', 'begins that session with no past');
    case 'legacy':
      return `The store from before sessions wasn't moved, and nothing was started: ${dir} ${found} ` +
        ways('start again', 'the resident is to begin empty', 'begins with no past');
    default: {
      const _exhaustive: never = look;
      return _exhaustive;
    }
  }
}

export class SessionIndexSaveError extends Error {
  constructor(readonly published: boolean, cause: unknown) {
    const outcome = published
      ? 'sessions.json was replaced, but durability is uncertain'
      : 'sessions.json was not replaced';
    super(`${outcome}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'SessionIndexSaveError';
  }
}

// Unlike the updater's fixed-name staging file, a sibling left by an
// interrupted save is never ours to remove. Only clean up after our own
// exclusive open, and only until rename succeeds.
// With no bytes, probe replaceability before a switch stops the framework.
// Use an actual sibling: the directory may determine the group.
function replaceIndex(path: string, previous: fs.Stats | undefined, bytes?: Buffer): void {
  if (previous) {
    fs.accessSync(path, fs.constants.W_OK);
    if (previous.mode & 0o7000) throw new Error('sessions.json has special permission bits');
  }
  const tmp = `${path}.${randomBytes(16).toString('hex')}.${bytes ? 'tmp' : 'probe'}`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      if (previous) {
        const created = fs.fstatSync(fd);
        if (created.uid !== previous.uid || created.gid !== previous.gid) {
          throw new Error('Cannot preserve sessions.json owner and group');
        }
      }
      if (!bytes) return;
      for (let offset = 0; offset < bytes.length;) {
        const n = fs.writeSync(fd, bytes, offset, bytes.length - offset);
        if (n === 0) throw new Error('No progress writing sessions.json');
        offset += n;
      }
      fs.fchmodSync(fd, previous ? previous.mode & 0o777 : 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renamePath(tmp, path, fs.renameSync);
    renamed = true;
  } finally {
    if (!renamed) {
      try { fs.unlinkSync(tmp); } catch { /* Leave a remnant rather than mask the failure. */ }
    }
  }
}

function syncParent(path: string): void {
  if (process.platform === 'win32') return; // Windows can't sync a directory (sync-path.ts).
  const parent = fs.openSync(dirname(path), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
}

/** The memory that the selected session's entry names, read before anything of a start is decided: an index that can't be
 *  used names none here, and the start refuses it later. */
export function selectedMemory(dataDir: string): string | undefined {
  try { return new SessionManager(dataDir).getActiveSession()?.memory; } catch { return undefined; }
}

export class SessionManager {
  private readonly dataDir: string;
  private readonly indexPath: string;
  private readonly sessionsDir: string;
  private uncertain?: Buffer;
  // An existing index can only be edited from a matching, settled snapshot.
  private snapshots = new WeakMap<SessionIndex, { bytes: Buffer; pending: boolean }>();

  constructor(dataDir: string, private readonly installStore?: (session: SessionMeta, index: SessionIndex) => void) {
    this.dataDir = dataDir;
    this.indexPath = join(dataDir, 'sessions.json');
    this.sessionsDir = join(dataDir, 'sessions');
  }

  private indexFile(): fs.Stats | undefined {
    const file = lstatSync(this.indexPath, { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1)) {
      throw new Error('sessions.json must be a regular file with no symbolic or hard links');
    }
    return file;
  }

  load(): SessionIndex {
    if (!this.indexFile()) return { version: 1, activeSessionId: '', sessions: {} };
    const bytes = readFileSync(this.indexPath);
    const index = JSON.parse(bytes.toString('utf8')) as SessionIndex;
    if (!this.uncertain) {
      // Remember the original state even if a caller edits the returned object.
      const pending = Object.values(index.sessions ?? {}).some(meta => meta?.pendingCreation !== undefined);
      this.snapshots.set(index, { bytes, pending });
    }
    return index;
  }

  // One writer per directory. Keep compare and full republication synchronous;
  // never replay a caller's action, even if the second rename also needs a sync.
  private reconcile(justPublished?: Buffer): void {
    if (justPublished) this.uncertain = justPublished;
    const bytes = this.uncertain;
    if (!bytes) return;
    try {
      const file = this.indexFile();
      if (!file || !readFileSync(this.indexPath).equals(bytes)) {
        throw new Error('sessions.json no longer matches the published bytes');
      }
      replaceIndex(this.indexPath, file, bytes);
      syncParent(this.indexPath);
      this.uncertain = undefined;
    } catch (error) {
      const failure = new SessionIndexSaveError(true, error);
      if (!justPublished) failure.message = `No new change made. Earlier save: ${failure.message}`;
      throw failure;
    }
  }

  private forChange(): SessionIndex {
    this.reconcile();
    const index = this.load();
    this.requireSettled(index);
    return index;
  }

  private requireSettled(index: SessionIndex): void {
    if (this.snapshots.get(index)?.pending) {
      throw new SessionIndexSaveError(false, new Error('pending first session; restart the same Host bundle first'));
    }
  }

  checkReplaceable(): void {
    this.forChange();
    replaceIndex(this.indexPath, this.indexFile());
  }

  save(index: SessionIndex): void {
    this.requireSettled(index);
    this.publish(index);
  }

  // Startup alone retires a checked binding, after installing and syncing.
  retireFirstSession(index: SessionIndex): void {
    const base = this.snapshots.get(index);
    if (!this.installStore || !base?.pending || base.bytes.toString('utf8') !== JSON.stringify(index, null, 2) + '\n') {
      throw new Error('Expected the unmodified pending first session at startup');
    }
    delete index.sessions[index.activeSessionId]!.pendingCreation;
    this.publish(index);
  }

  private publish(index: SessionIndex): void {
    this.reconcile();
    let bytes: Buffer;
    index.version = index.sessions[index.activeSessionId]?.memory === undefined ? 1 : 2;
    try {
      mkdirSync(this.dataDir, { recursive: true, mode: PRIVATE_DIR_MODE });
      const file = this.indexFile();
      const base = this.snapshots.get(index);
      if (file ? !base?.bytes.equals(readFileSync(this.indexPath)) : base !== undefined) {
        throw new Error('Stale session index; load a fresh snapshot');
      }
      bytes = Buffer.from(JSON.stringify(index, null, 2) + '\n');
      replaceIndex(this.indexPath, file, bytes);
    } catch (error) {
      throw new SessionIndexSaveError(false, error);
    }
    this.snapshots = new WeakMap();
    try {
      syncParent(this.indexPath);
    } catch {
      this.reconcile(bytes);
    }
  }

  private generateId(): string {
    return randomBytes(4).toString('hex');
  }

  // Reserve IDs even for interrupted, *unselected* creations. A sidecar
  // alone also owns its name: never inherit its import identity.
  unusedId(index: SessionIndex): string {
    for (let attempt = 0; attempt < 32; attempt++) {
      const id = this.generateId();
      if (!Object.hasOwn(index.sessions, id) && !Object.values(index.sessions).some(meta => meta.id === id)
        && [id, `.new-${id}`, `${id}.import-source.json`].every(name =>
          !lstatSync(join(this.sessionsDir, name), { throwIfNoEntry: false }))) return id;
    }
    throw new Error('Could not allocate an unused session ID');
  }

  /** `memory` makes the session's own memory (SessionMemory.make), before anything of the session is listed. */
  createSession(name?: string, { select = true, memory }: { select?: boolean; memory?: (id: string) => string } = {}): SessionMeta {
    const index = this.forChange();
    const id = this.unusedId(index);
    const now = new Date().toISOString();

    const session: SessionMeta = {
      id,
      name: name ?? `Session ${Object.keys(index.sessions).length + 1}`,
      manuallyNamed: !!name,
      createdAt: now,
      lastAccessedAt: now,
      ...(memory ? { memory: memory(id) } : {}),
    };

    // The running Host installs a closed store before publishing this
    // entry. Importers manage their own stores and only need the parent.
    if (this.installStore) {
      try { this.installStore(session, index); }
      catch (error) { throw new SessionIndexSaveError(false, error); }
    } else {
      mkdirSync(this.sessionsDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    }

    index.sessions[id] = session;
    if (select) index.activeSessionId = id;
    this.save(index);

    return session;
  }

  deleteSession(id: string): void {
    const index = this.forChange();
    if (!index.sessions[id]) {
      throw new Error(`Session "${id}" not found`);
    }
    if (index.activeSessionId === id) {
      throw new Error('Cannot delete the active session');
    }

    delete index.sessions[id];
    this.save(index);

    // A failed save must not leave the old index pointing to a removed store.
    const storePath = this.getStorePath(id);
    try {
      rmSync(storePath, { recursive: true, force: true });
    } catch (error) {
      throw new Error(`Session "${id}" removed from sessions.json, but store cleanup failed: ${error}`, { cause: error });
    }
  }

  renameSession(id: string, name: string, manual = true): void {
    const index = this.forChange();
    const session = index.sessions[id];
    if (!session) {
      throw new Error(`Session "${id}" not found`);
    }

    session.name = name;
    if (manual) session.manuallyNamed = true;
    this.save(index);
  }

  getStorePath(id: string): string {
    return join(this.sessionsDir, id);
  }

  getImportSource(id: string): ImportSource | null {
    const path = join(this.sessionsDir, `${id}.import-source.json`);
    if (!existsSync(path)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return null;
      }
      return parsed as ImportSource;
    } catch {
      return null;
    }
  }

  /** The memory a session's entry names, for the extensions loaded for it. */
  memoryOf(id: string): string | undefined {
    return this.load().sessions[id]?.memory;
  }

  getActiveSession(): SessionMeta | null {
    const index = this.load();
    if (!index.activeSessionId) return null;
    return index.sessions[index.activeSessionId] ?? null;
  }

  setActiveSession(id: string): void {
    const index = this.forChange();
    if (!index.sessions[id]) {
      throw new Error(`Session "${id}" not found`);
    }
    index.activeSessionId = id;
    index.sessions[id]!.lastAccessedAt = new Date().toISOString();
    this.save(index);
  }

  findSession(nameOrId: string): SessionMeta | null {
    const index = this.load();
    if (index.sessions[nameOrId]) return index.sessions[nameOrId]!;
    for (const session of Object.values(index.sessions)) {
      if (session.name.toLowerCase() === nameOrId.toLowerCase()) return session;
    }
    for (const session of Object.values(index.sessions)) {
      if (session.id.startsWith(nameOrId)) return session;
    }
    return null;
  }

  listSessions(): SessionMeta[] {
    const index = this.load();
    return Object.values(index.sessions)
      .sort((a, b) => b.lastAccessedAt.localeCompare(a.lastAccessedAt));
  }

  migrateIfNeeded(): void {
    this.reconcile();
    if (this.indexFile()) return;

    const legacyStorePath = join(this.dataDir, 'store');
    if (!isThere(legacyStorePath)) return;
    const refused = noStoreRefusal(legacyStorePath, { kind: 'legacy' });
    if (refused !== null) throw new StartRefusal(refused);

    const id = this.unusedId(this.load());
    const now = new Date().toISOString();

    mkdirSync(this.sessionsDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    const newPath = join(this.sessionsDir, id);
    renamePath(legacyStorePath, newPath);

    const index: SessionIndex = {
      version: 1,
      activeSessionId: id,
      sessions: {
        [id]: {
          id,
          name: 'Initial Session',
          manuallyNamed: false,
          createdAt: now,
          lastAccessedAt: now,
        },
      },
    };

    this.save(index);
    console.log(`Migrated legacy store to session "${id}" (Initial Session)`);
  }

  updateMessageCount(id: string, count: number): void {
    const index = this.forChange();
    const session = index.sessions[id];
    if (session) {
      session.messageCount = count;
      this.save(index);
    }
  }
}
