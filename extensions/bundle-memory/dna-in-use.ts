/**
 * gitPublication: whose DNA a window runs with. The bundle's last commit says what the DNA is, as it does of the core, the
 * notes, the facts and the rules. A commit that changes dna/ is taken up by the next window; until then the window keeps
 * the DNA it began with, whose text is in the memory state, so the cached prefix stays the same over a restart too.
 *
 * Files that are not committed are not read, and a commit whose dna/ can't be used leaves the last good DNA in use: the
 * agent goes on, and its person is told what is wrong and where. Without gitPublication the recipe pins the DNA instead
 * (BundleStore.loadVerifiedDna).
 */
import type { BundleStore } from './bundle-store.js';
import { digest } from './digests.js';
import { dnaManifestOf, sortDnaFiles, strayDnaName, type DnaFileBytes } from './dna-manifest.js';
import type { DnaInUse, DnaVerificationResult } from './types.js';

export const NO_DNA: DnaInUse = inUse([], null);

function inUse(files: readonly DnaFileBytes[], commit: string | null): DnaInUse {
  const manifest = dnaManifestOf(files);
  const bytes = new Map(files.map(file => [file.path, file.bytes]));
  return { sha256: manifest.sha256, commit, files: manifest.files.map(({ path, body }) => ({ path, sha256: digest(bytes.get(path)!), body })) };
}

/** The DNA as the pack and the Review read it. */
export function verifiedDna(dna: DnaInUse): Extract<DnaVerificationResult, { ok: true }> {
  return { ok: true, sha256: dna.sha256, text: dna.files.map(file => file.body).join('\n\n'),
    files: dna.files.map(({ path, body }) => ({ path, body })) };
}

export function validDnaInUse(value: unknown): value is DnaInUse {
  if (!value || typeof value !== 'object') return false;
  const { sha256, commit, files } = value as Partial<DnaInUse>;
  return typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) &&
    (commit === null || (typeof commit === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))) &&
    Array.isArray(files) && files.every(file => !!file && typeof file.path === 'string' && typeof file.sha256 === 'string' && typeof file.body === 'string');
}

export interface CommittedDna {
  /** The commit's DNA, or null where something is wrong with it. */
  dna: DnaInUse | null;
  /** What of it can be used: for a first start, which has no last good DNA. */
  usable: DnaInUse;
  /** What is wrong, each with its file. */
  faults: string[];
  /** sha256 of each file's bytes, whatever is wrong with it. */
  digests: ReadonlyMap<string, string>;
}

/**
 * The DNA that `commit` holds. `room`: the agent's context limit in tokens, and the most bytes that the DNA may have, which
 * is about a quarter of it; a DNA no larger than `before`, the one in use, is not refused for its size. Throws where Git does not answer.
 */
export function committedDna(store: BundleStore, commit: string, room: number | null, before: DnaInUse | null): CommittedDna {
  const { entries, top } = store.committedDnaEntries(commit);
  const faults = top.filter(strayDnaName).map(name => `${JSON.stringify(name)}: DNA is read from the files in dna/ only`);
  const regular: DnaFileBytes[] = [];
  for (const { path, bytes } of entries) {
    if (bytes === null) faults.push(`${path}: it is a link or a submodule, not a file`);
    else regular.push({ path, bytes });
  }
  const { good, faults: bad } = sortDnaFiles(regular);
  faults.push(...bad.map(({ path, why }) => `${path}: ${why}`));
  const size = (files: readonly DnaFileBytes[]) => files.reduce((sum, file) => sum + file.bytes.length, 0);
  const most = room === null ? Number.POSITIVE_INFINITY
    : Math.max(room, before === null ? 0 : before.files.reduce((sum, file) => sum + Buffer.byteLength(file.body), 0));
  let usable = good;
  if (size(good) > most) {
    faults.push(`dna/: its files have ${size(good)} bytes, and at most ${most} fit beside the conversation`);
    usable = [];
    for (const file of good) if (size(usable) + file.bytes.length <= most) usable.push(file);
  }
  return { dna: faults.length === 0 ? inUse(good, commit) : null, usable: inUse(usable, commit), faults,
    digests: new Map(regular.map(({ path, bytes }) => [path, digest(bytes)])) };
}

/** The first file of dna/ on disk that is not as it is committed, or null. */
export function dnaDraft(store: BundleStore, { digests }: CommittedDna): string | null {
  const shown = (path: string) => !path.split('/').some(part => part.startsWith('.'));
  const disk = store.rawInventory('dna');
  for (const [path, sha] of digests) if (disk.get(path) !== sha) return `${path} ${disk.has(path) ? 'differs' : 'is missing'}`;
  for (const path of disk.keys()) if (shown(path) && !digests.has(path)) return `${path} is not committed`;
  return null;
}

/** The DNA on disk, or null where it can't be used: for a state of an earlier Host whose commit is not to be found. */
export function diskDna(store: BundleStore): DnaInUse | null {
  try {
    return inUse(store.diskDnaFiles(), null);
  } catch {
    return null;
  }
}

/** The ops alerts about the DNA under gitPublication. */
export const DNA_TAKEN_KIND = 'bundle-dna-taken';
export const DNA_UNUSABLE_KIND = 'bundle-dna-unusable';
export const DNA_UNCOMMITTED_KIND = 'bundle-dna-uncommitted';

export interface DnaTaken {
  commit: string;
  authors: string[];
  commits: number;
  files: Array<{ path: string; change: 'new' | 'changed' | 'removed' }>;
}

/** What the change from one DNA to the other was: the commits that made it, who wrote them, and the files. */
export function dnaTaken(store: BundleStore, from: DnaInUse, to: DnaInUse): DnaTaken {
  const was = new Map(from.files.map(file => [file.path, file.sha256]));
  const files: DnaTaken['files'] = to.files.filter(file => was.get(file.path) !== file.sha256)
    .map(file => ({ path: file.path, change: was.has(file.path) ? 'changed' as const : 'new' as const }));
  const is = new Set(to.files.map(file => file.path));
  files.push(...from.files.filter(file => !is.has(file.path)).map(file => ({ path: file.path, change: 'removed' as const })));
  const made = to.commit === null ? [] : store.dnaCommits(from.commit, to.commit);
  return { commit: made[0]?.commit ?? to.commit ?? '', commits: made.length,
    authors: [...new Set(made.map(({ author }) => author))], files: files.sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

export function dnaTakenText({ commit, authors, commits, files }: DnaTaken): string {
  const shown = files.slice(0, 10).map(({ path, change }) => `${path} ${change}`).join(', ') + (files.length > 10 ? `, and ${files.length - 10} more` : '');
  const by = authors.length === 0 ? '' : ` by ${authors.slice(0, 3).join(', ')}${authors.length > 3 ? ' and others' : ''}`;
  return `New DNA is in use: ${commits > 1 ? `${commits} commits, the last ` : 'commit '}${commit.slice(0, 12)}${by} (${shown || 'no file changed'})`;
}
