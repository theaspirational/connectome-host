/**
 * What a data directory whose sessions.json is missing holds, when it holds
 * one session's store. Nothing calls this yet: it classifies, and selects,
 * publishes, repairs and starts nothing.
 *
 * Opening a Chronicle can truncate its log or create missing files, after
 * which the next open looks clean. So the original is only ever read: a
 * private copy is opened, once, and compared with what it was before.
 *
 * The caller vouches that the Host is stopped and nothing else writes to the
 * data directory. The checks for `busy` can disprove that, but not prove it.
 *
 * Limits: only the one-session layout is known. The store's blobs aren't
 * read, nor records matched to them. Chronicle itself passes over damage to
 * what it can do without: state-indexes.bin, and the list counts that end
 * state.bin. Access times may change.
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';
import { dlopen } from 'bun:ffi';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import { STORE_FILES } from './session-layout.js';
import { PRIVATE_DIR_MODE } from './update/data-swap.js';

type Recovery = ReturnType<JsStore['recovery']>;

/** Work that may be waiting, for an operator to settle before a start. None
 *  found doesn't prove that every outside action was settled. */
export interface PendingInput {
  /** Rows on the current branch that some resident was never shown. Null
   *  when the store doesn't say. */
  unpresented: number | null;
  /** Names in the store's recovery directory, not read. */
  recoveryFiles: string[];
}

/** What the first open of the copy did to it. */
interface FirstOpenEffects {
  /** The open cut bytes off records.log. */
  truncated: boolean;
  /** Entries the open created, changed or removed. */
  changed: string[];
}

export type StoreFinding =
  /** Opened with nothing to recover. Not a permission to select or run it. */
  | {
    kind: 'complete'; id: string; records: number; messages: number;
    branch: string; branches: number; pending: PendingInput;
  }
  /** A whole store with no records. It doesn't show that anyone asked for a
   *  new resident here: that takes the operator's word. */
  | { kind: 'empty'; id: string; pending: PendingInput }
  // The next three are evidence of loss or of an interrupted write.
  | { kind: 'incomplete'; id: string; missing: string[] }
  | { kind: 'recovered'; id: string; recovery: Recovery } & FirstOpenEffects
  | { kind: 'damaged'; id: string; reason: string } & FirstOpenEffects
  // The rest say nothing about whether history was lost.
  | { kind: 'indexed' | 'absent' | 'ambiguous' | 'unreadable' | 'busy' | 'unsupported'; reason: string };

export type SoleStoreProbe = StoreFinding & {
  /** Reserved stages of interrupted creations, left alone and not looked
   *  into. Given once the layout is known. */
  orphans?: string[];
  /** What interrupted index saves left, likewise. */
  indexRemnants?: string[];
};

class Stop extends Error {
  constructor(readonly finding: StoreFinding) { super(finding.kind); }
}

function stop(kind: 'indexed' | 'absent' | 'ambiguous' | 'unreadable' | 'busy' | 'unsupported', reason: string): never {
  throw new Stop({ kind, reason });
}

// Failures of the original only. A failure of the scratch directory is
// thrown as it is, so that it can't be taken for a finding.
function reading<T>(path: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') stop('busy', `${path} changed while it was read (${code})`);
    stop('unreadable', `${path} can't be read (${code ?? error})`);
  }
}

const list = (path: string) => reading(path, () => fs.readdirSync(path)).sort();

interface Survey {
  id: string;
  store: string;
  orphans: string[];
  indexRemnants: string[];
  recoveryFiles: string[];
  /** Chronicle's own entries, by path in the store: what the copy holds. */
  entries: Map<string, fs.BigIntStats>;
  /** Everything looked at, to tell whether it changed since. */
  identity: string;
}

const storeId = /^[a-f0-9]{8}$/;
const reserved = /^\.new-[a-f0-9]{8}$/;
const importSource = /^[a-f0-9]{8}\.import-source\.json$/;
// What a killed process can leave of a checkpoint or blob it was saving.
const unsaved = /^\.chronicle-(checkpoint|blob)-/;
// What the Host and agent-framework keep beside Chronicle's own files.
const companionDirs = ['config', 'mcpl-stderr', 'recovery'];
const companionFiles = ['operator-actions.jsonl', 'watchdog-wedge.jsonl'];

function survey(data: string): Survey {
  const seen: unknown[] = [];
  const look = (path: string): fs.BigIntStats => {
    const info = reading(path, () => fs.lstatSync(path, { bigint: true }));
    const { dev, ino, mode, nlink, uid, gid, size, mtimeNs, ctimeNs } = info;
    seen.push([path, ...[dev, ino, mode, nlink, uid, gid, size, mtimeNs, ctimeNs].map(String)]);
    return info;
  };
  const directory = (path: string): fs.BigIntStats => {
    const info = look(path);
    if (!info.isDirectory()) stop('unsupported', `${path} isn't a plain directory`);
    return info;
  };
  const file = (path: string): fs.BigIntStats => {
    const info = look(path);
    if (!info.isFile() || info.nlink !== 1n) stop('unsupported', `${path} isn't a regular file without links`);
    return info;
  };

  directory(data);
  const top = list(data);
  if (top.includes('sessions.json')) stop('indexed', 'sessions.json is there, whatever it holds');
  for (const name of top) {
    if (name === 'store' || (name !== 'LOCK' && STORE_FILES.includes(name)) || reserved.test(name) || importSource.test(name)) {
      stop('ambiguous', `${join(data, name)} belongs to another layout`);
    }
  }
  const indexRemnants = top.filter(name => name.startsWith('sessions.json.'));
  seen.push(indexRemnants);
  const dir = join(data, 'sessions');
  if (!top.includes('sessions')) stop('absent', `${dir} is missing; check the mount`);
  directory(dir);

  const orphans: string[] = [];
  const ids: string[] = [];
  const sources: string[] = [];
  for (const name of list(dir)) {
    if (reserved.test(name)) {
      directory(join(dir, name));
      orphans.push(name);
    } else if (importSource.test(name)) {
      file(join(dir, name));
      sources.push(name);
    } else if (storeId.test(name)) ids.push(name);
    else stop('ambiguous', `unexpected entry ${join(dir, name)}`);
  }
  if (ids.length > 1) stop('ambiguous', `more than one store in ${dir}: ${ids.join(', ')}`);
  const id = ids[0];
  const stray = sources.find(name => name !== `${id}.import-source.json`);
  if (stray) stop('ambiguous', `${join(dir, stray)} names a session with no store`);
  if (id === undefined) stop('absent', `no store in ${dir}; check the mount`);
  if (orphans.includes('.new-' + id)) stop('ambiguous', `reserved stage collides with session ${id}`);

  const store = join(dir, id);
  const root = directory(store);
  const entries = new Map<string, fs.BigIntStats>();
  const recoveryFiles: string[] = [];
  const add = (name: string, info: fs.BigIntStats) => {
    if (info.dev !== root.dev) stop('unsupported', `${join(store, name)} is on another filesystem`);
    entries.set(name, info);
  };
  const names = list(store);
  for (const name of names) {
    const path = join(store, name);
    if (STORE_FILES.includes(name) || unsaved.test(name)) add(name, file(path));
    else if (name === 'blobs') add(name, directory(path));
    else if (companionFiles.includes(name)) file(path);
    else if (companionDirs.includes(name)) {
      directory(path);
      if (name === 'recovery') recoveryFiles.push(...list(path));
    } else stop('unsupported', `${path} isn't part of a known store`);
  }
  const missing = [...STORE_FILES, 'blobs'].filter(name => !names.includes(name));
  if (missing.length) throw new Stop({ kind: 'incomplete', id, missing });
  for (const shard of list(join(store, 'blobs'))) {
    const path = join(store, 'blobs', shard);
    if (unsaved.test(shard)) {
      add(join('blobs', shard), file(path));
      continue;
    }
    if (!/^[a-f0-9]{2}$/.test(shard)) stop('unsupported', `${path} isn't part of a known store`);
    add(join('blobs', shard), directory(path));
    for (const name of list(path)) {
      if (!unsaved.test(name) && !(/^[a-f0-9]{64}$/.test(name) && name.startsWith(shard))) {
        stop('unsupported', `${join(path, name)} isn't part of a known store`);
      }
      add(join('blobs', shard, name), file(join(path, name)));
    }
  }
  seen.push(recoveryFiles);
  return { id, store, orphans, indexRemnants, recoveryFiles, entries, identity: JSON.stringify(seen) };
}

function openPlain(path: string): number {
  return reading(path, () => fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK));
}

// Chronicle holds an exclusive flock on LOCK while a store is open. A shared
// one writes nothing, fails if a store is open after all, and until it is
// released keeps any from being opened under the copy.
function holdLock(path: string): () => void {
  const library = process.platform === 'linux' ? 'libc.so.6'
    : process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : undefined;
  if (!library) stop('unsupported', 'a store lock can\'t be checked on this system');
  const libc = dlopen(library, { flock: { args: ['i32', 'i32'], returns: 'i32' } });
  try {
    const fd = openPlain(path);
    if (libc.symbols.flock(fd, 1 | 4) !== 0) { // LOCK_SH | LOCK_NB
      fs.closeSync(fd);
      stop('busy', `${path} is held, or can't be locked`);
    }
    return () => fs.closeSync(fd);
  } finally { libc.close(); }
}

const CHUNK = 1 << 20;

function eachChunk(fd: number, use: (chunk: Buffer) => void, read = (buffer: Buffer) => fs.readSync(fd, buffer)): void {
  const buffer = Buffer.allocUnsafe(CHUNK);
  for (let n = read(buffer); n > 0; n = read(buffer)) use(buffer.subarray(0, n));
}

const described = (size: number | bigint, hash: string) => `${size} ${hash}`;

/** Copy Chronicle's entries by their bytes, and give what contents() is to
 *  say of the files at the copy's top. */
function copyStore(from: Survey, to: string): Map<string, string> {
  const total = [...from.entries.values()].reduce((sum, info) => sum + info.size, 0n);
  const space = fs.statfsSync(join(to, '..'), { bigint: true });
  if (space.bavail * space.bsize < total) throw new Error(`Not enough space in ${join(to, '..')} for a ${total}-byte copy`);
  const copied = new Map<string, string>();
  fs.mkdirSync(to, { mode: PRIVATE_DIR_MODE });
  for (const [name, info] of from.entries) {
    if (info.isDirectory()) {
      fs.mkdirSync(join(to, name), { mode: PRIVATE_DIR_MODE });
      continue;
    }
    const path = join(from.store, name);
    const source = openPlain(path);
    try {
      const opened = reading(path, () => fs.fstatSync(source, { bigint: true }));
      if (opened.dev !== info.dev || opened.ino !== info.ino) stop('busy', `${path} was replaced while the store was read`);
      const target = fs.openSync(join(to, name), 'wx', 0o600);
      try {
        const hash = createHash('sha256');
        let size = 0;
        eachChunk(source, chunk => {
          hash.update(chunk);
          size += chunk.length;
          fs.writeFileSync(target, chunk);
        }, buffer => reading(path, () => fs.readSync(source, buffer)));
        if (fs.fstatSync(target).size !== size) throw new Error(`The copy of ${name} in ${to} is cut short`);
        if (!name.includes(sep)) copied.set(name, described(size, hash.digest('hex')));
      } finally { fs.closeSync(target); }
    } finally { fs.closeSync(source); }
  }
  return copied;
}

/** Every entry of a copy: its top files by content, blobs by identity. */
function contents(copy: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const name of fs.readdirSync(copy, { recursive: true }) as string[]) {
    const path = join(copy, name);
    const info = fs.lstatSync(path, { bigint: true });
    if (info.isDirectory()) found.set(name, 'directory');
    else if (name.includes(sep)) found.set(name, `${info.size} ${info.ino} ${info.mtimeNs}`);
    else {
      const hash = createHash('sha256');
      const fd = fs.openSync(path, 'r');
      try { eachChunk(fd, chunk => hash.update(chunk)); } finally { fs.closeSync(fd); }
      found.set(name, described(info.size, hash.digest('hex')));
    }
  }
  return found;
}

/**
 * Open a store that can be thrown away, and say what that open did to it. A
 * later open of the same copy can't: it finds what this one left. Exported
 * for tests. Never give it an original. The caller closes the store.
 */
export function firstOpen(copy: string): FirstOpenEffects & { store?: JsStore; error?: unknown; recovery: Recovery } {
  const before = contents(copy);
  let store: JsStore | undefined;
  let error: unknown;
  try { store = JsStore.open({ path: copy }); } catch (thrown) { error = thrown; }
  try {
    const recovery = store?.recovery() ?? null;
    const after = contents(copy);
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter(name => before.get(name) !== after.get(name)).sort();
    const size = (from: Map<string, string>) => Number(from.get('records.log')?.split(' ')[0] ?? 0);
    return { store, error, recovery, changed, truncated: size(after) < size(before) };
  } catch (thrown) {
    store?.close();
    throw thrown;
  }
}

// A MANIFEST is a magic, a version and, from version 2, a word of features.
function newerFormat(copy: string): boolean {
  const manifest = fs.readFileSync(join(copy, 'MANIFEST'));
  if (manifest.length < 5 || manifest.toString('latin1', 0, 4) !== 'RST\0') return false;
  const version = manifest[4]!;
  return version > 2 || (version === 2 && manifest.length >= 13 && manifest.readBigUInt64LE(5) !== 1n);
}

const damage = new Set([
  'Corruption', 'ChecksumMismatch', 'HashMismatch', 'InvalidFormat', 'Deserialization', 'RecordNotFound', 'BlobNotFound',
]);

// The copy holds the original's exact bytes, so what Chronicle finds wrong in
// it is wrong in the original, while a failure of the system is the copy's.
function refused(id: string, copy: string, error: unknown, effects: FirstOpenEffects): StoreFinding {
  const { code, message } = error as { code?: string; message?: string };
  const reason = `${code ?? 'Error'}: ${(message ?? String(error)).replaceAll(copy, 'the copy')}`;
  if (code === 'InvalidFormat' && newerFormat(copy)) return { kind: 'unsupported', reason };
  // An I/O error with no error number is a file that ends too soon.
  if (effects.changed.length || damage.has(code ?? '') || (code === 'Io' && !/\(os error \d+\)/.test(reason))) {
    return { kind: 'damaged', id, reason, truncated: effects.truncated, changed: effects.changed };
  }
  return { kind: 'unreadable', reason };
}

// Every resident reads the shared rows through its own window. A window not
// yet written down can't tell a row that arrived from one that was shown.
async function unpresentedRows(store: JsStore, states: string[], messages: number): Promise<number | null> {
  if (messages === 0) return 0;
  const residents = new Set(states.flatMap(state => /^(agents\/[^/]+)\/(?:context|window)$/.exec(state)?.[1] ?? []));
  if (!residents.size) return null;
  const rows = new Set<string>();
  try {
    for (const namespace of residents) {
      const manager = await ContextManager.open({ store, namespace });
      try {
        if (manager.windowMode() !== 'presented') return null;
        for (const row of manager.getUnpresentedMessages()) rows.add(row.id);
      } finally { manager.close(); }
    }
  } catch {
    return null;
  }
  return rows.size;
}

async function examine(copy: string, { id, recoveryFiles }: Survey): Promise<StoreFinding> {
  const { store, error, recovery, changed, truncated } = firstOpen(copy);
  if (!store) return refused(id, copy, error, { changed, truncated });
  try {
    if (recovery !== null || changed.length) return { kind: 'recovered', id, recovery, truncated, changed };
    const { recordCount: records, blobCount } = store.stats();
    if (records === 0) {
      if (blobCount) return { kind: 'damaged', id, reason: 'blobs are there, and no record is', truncated, changed };
      return { kind: 'empty', id, pending: { unpresented: 0, recoveryFiles } };
    }
    const states = store.listStates().map(state => state.id);
    const messages = states.includes('messages') ? store.getStateLen('messages') ?? 0 : 0;
    const branch = store.currentBranch().name;
    const branches = store.listBranches().length;
    const unpresented = await unpresentedRows(store, states, messages);
    return { kind: 'complete', id, records, messages, branch, branches, pending: { unpresented, recoveryFiles } };
  } catch (thrown) {
    return refused(id, copy, thrown, { changed, truncated });
  } finally {
    try { store.close(); } catch { /* The copy is thrown away either way. */ }
  }
}

function within(parent: string, path: string): boolean {
  const way = relative(parent, path);
  return way !== '..' && !way.startsWith('..' + sep);
}

/**
 * Classify the one store of a data directory with no sessions.json.
 *
 * @param options.writer The caller's word that nothing writes to `data`.
 * @param options.scratch A directory outside `data` with room for a copy of
 *   the store, which is private to this user and removed before returning.
 * @throws When the probe itself can't work, e.g. in `scratch`. That says
 *   nothing about the store.
 */
export async function probeSoleStore(data: string, options: { writer: 'stopped'; scratch: string }): Promise<SoleStoreProbe> {
  if (options?.writer !== 'stopped') throw new TypeError('Only a data directory whose writer is stopped can be probed');
  const scratch = fs.realpathSync(options.scratch);
  let found: Survey | undefined;
  let own: string | undefined;
  const result = (finding: StoreFinding): SoleStoreProbe =>
    found ? { ...finding, orphans: found.orphans, indexRemnants: found.indexRemnants } : finding;
  try {
    if (!reading(data, () => fs.lstatSync(data, { throwIfNoEntry: false }))) stop('absent', `${data} is missing; check the mount`);
    const root = reading(data, () => fs.realpathSync(data));
    if (within(root, scratch)) throw new Error(`The scratch directory ${scratch} is inside the data directory`);
    const before = found = survey(root);
    const release = holdLock(join(before.store, 'LOCK'));
    let copy: string;
    try {
      own = fs.mkdtempSync(join(scratch, 'store-probe-'));
      copy = join(own, 'store');
      const copied = copyStore(before, copy);
      if (survey(root).identity !== before.identity) stop('busy', `${before.store} or its surroundings changed while the store was read`);
      const held = contents(copy);
      for (const [name, expected] of copied) {
        if (held.get(name) !== expected) throw new Error(`The copy of ${name} in ${scratch} isn't what was written`);
      }
    } finally { release(); }
    return result(await examine(copy, before));
  } catch (error) {
    if (error instanceof Stop) return result(error.finding);
    throw error;
  } finally {
    if (own) fs.rmSync(own, { recursive: true, force: true });
  }
}
