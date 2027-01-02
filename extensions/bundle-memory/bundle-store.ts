import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { programEnv, samePath } from './files.js';
import { okfyAddedBytes } from './note-size.js';
import { spawnSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { digest, SHA256_RE } from './digests.js';
import { REVIEW_ACTOR } from './write-origin.js';
import { DnaLayoutError, readDnaFiles, readDnaManifest, type DnaFileBytes } from './dna-manifest.js';
import { frontmatterEnd } from './timeline-file.js';
import type {
  CoreSnapshot,
  DnaVerificationResult,
  ResolvedBundleMemoryConfig,
} from './types.js';

function isWithinRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function normalizeRelativePath(p: string): string {
  return normalize(p).replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Check every path segment from bundleRoot down to targetPath to reject
 * symlinks and path traversal escapes.
 */
function checkNoSymlinkEscape(
  bundleRootReal: string,
  targetAbs: string,
): { ok: true; realPath: string } | { ok: false; code: 'missing' | 'symlink' | 'escape'; reason: string } {
  const rel = relative(bundleRootReal, targetAbs);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, code: 'escape', reason: `path "${targetAbs}" escapes bundle root "${bundleRootReal}"` };
  }
  const segments = rel ? rel.split(sep).filter(Boolean) : [];
  let cursor = bundleRootReal;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    if (!existsSync(cursor)) {
      return { ok: false, code: 'missing', reason: `path "${rel}" does not exist in bundle` };
    }
    const lst = lstatSync(cursor);
    if (lst.isSymbolicLink()) {
      return { ok: false, code: 'symlink', reason: `path "${rel}" traverses a symbolic link at "${seg}"` };
    }
  }
  const realPath = realpathSync(targetAbs);
  if (!isWithinRoot(bundleRootReal, realPath)) {
    return { ok: false, code: 'escape', reason: `resolved path "${realPath}" escapes bundle root` };
  }
  return { ok: true, realPath };
}

function collectFilesSorted(
  bundleRootReal: string,
  dirAbs: string,
): Array<{ absPath: string; relativePath: string }> {
  const out: Array<{ absPath: string; relativePath: string }> = [];
  if (!existsSync(dirAbs)) return out;
  const check = checkNoSymlinkEscape(bundleRootReal, dirAbs);
  if (!check.ok) {
    throw new Error(`Unsafe directory in bundle: ${check.reason}`);
  }
  const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name.startsWith('.')) continue;
    const childAbs = join(dirAbs, entry.name);
    const lst = lstatSync(childAbs);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link inside bundle: ${relative(bundleRootReal, childAbs)}`);
    }
    if (lst.isDirectory()) {
      out.push(...collectFilesSorted(bundleRootReal, childAbs));
    } else if (lst.isFile()) {
      const real = realpathSync(childAbs);
      if (!isWithinRoot(bundleRootReal, real)) {
        throw new Error(`File escapes bundle root: ${childAbs}`);
      }
      out.push({
        absPath: childAbs,
        relativePath: normalizeRelativePath(relative(bundleRootReal, childAbs)),
      });
    }
  }
  return out;
}

/**
 * Order core files as `loadCoreSnapshot` reads them from disk (each directory
 * level by name), so a snapshot rebuilt from a file list has the digest the
 * same files have when read from the bundle.
 */
export function orderCoreFiles<T extends { relativePath: string }>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => {
    const left = a.relativePath.split('/');
    const right = b.relativePath.split('/');
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
      const order = left[i]!.localeCompare(right[i]!);
      if (order !== 0) return order;
    }
    return left.length - right.length;
  });
}

/**
 * The Markdown body of a concept file, split exactly where pinned OKFy's
 * `frontmatter.parse` splits it: a file that starts with `---\n` ends its
 * frontmatter at the first `\n---\n` (or a final `\n---`). A file without
 * that shape is returned whole, so nothing is dropped that OKFy would not
 * read as metadata. The YAML itself is not parsed or judged here.
 */
export function conceptBody(content: string): string {
  if (!content.startsWith('---\n')) return content;
  const end = content.indexOf('\n---\n', 4);
  if (end !== -1) return content.slice(end + 5);
  return content.replace(/\n+$/, '').endsWith('\n---') ? '' : content;
}

/**
 * Bind paths and untrimmed contents, not just the lossy prompt rendering:
 * the digest is over every file's full bytes (frontmatter included), while
 * the prompt text carries each concept's heading and Markdown body only.
 * OKFy's frontmatter (type, title, description, identity, generated,
 * evidence) stays on disk and in the digest, and is read in full by an
 * exact-ID show; it is not repeated into every ordinary request.
 */
export function snapshot(files: CoreSnapshot['files']): CoreSnapshot {
  const text = files.map(f => `## ${f.relativePath}\n${conceptBody(f.content).replace(/^\n+/, '').trimEnd()}`).join('\n\n');
  const sha256 = digest(JSON.stringify(files.map(f => [f.relativePath, f.content])));
  return { text, sha256, files };
}

/** The snapshot without the page `id`, to be shown; it is the same snapshot where there is none. */
export const withoutCorePage = (core: CoreSnapshot, id: string): CoreSnapshot => {
  const files = core.files.filter(({ relativePath }) => relativePath !== `${id}.md`);
  return files.length === core.files.length ? core : { ...snapshot(files), sha256: core.sha256 };
};

/**
 * The size of a core snapshot's assembled text in UTF-8 bytes: what renderPack puts after the core heading, so each
 * file's `## core/...` heading and the separators count, and frontmatter, DNA and the pack's own headings do not. Not
 * the size of the files on disk and not a token count. Taken from the text in memory; nothing is read.
 */
export function coreTextBytes(core: Pick<CoreSnapshot, 'text'>): number {
  return Buffer.byteLength(core.text, 'utf8');
}

/** One file under the core directory as raw bytes (path relative to the bundle root). */
export interface CoreFileBytes {
  relativePath: string;
  bytes: Buffer;
}

/** Git gave no usable answer about the bundle repository (not started, timed out, or an error exit). */
export class BundleGitError extends Error {}

/**
 * The first difference between a commit's files and the raw on-disk
 * inventory, or null when they are exactly the same paths and bytes.
 */
export function inventoryDifference(committed: readonly CoreFileBytes[], disk: ReadonlyMap<string, string>): string | null {
  const want = new Map(committed.map(f => [f.relativePath, digest(f.bytes)]));
  for (const [path, sha] of want) {
    const have = disk.get(path);
    if (have === undefined) return `${path} is missing`;
    if (have !== sha) return `${path} differs`;
  }
  for (const path of disk.keys()) if (!want.has(path)) return `${path} is not committed`;
  return null;
}

/**
 * The files on disk under core/ that `committed` lacks and that are no part of the memory: a dot-named file such as
 * `core/.DS_Store`, which the core snapshot never reads. Not one that could be Markdown, not one Git itself reads
 * (`.gitattributes`), and none in a dot-named directory. Any other name is read into the core, so it is never left out here.
 */
export function strayCoreFiles(committed: readonly CoreFileBytes[], disk: ReadonlyMap<string, string>): string[] {
  const known = new Set(committed.map(f => f.relativePath));
  return [...disk.keys()].filter(path => !known.has(path) &&
    /^core\/(?:[^./][^/]*\/)*\.(?!git)[^/]+$/i.test(path) && !/\.(?:md|markdown|mdown|mkdn?|mdx)$/i.test(path));
}

/**
 * A core file's text as the core snapshot holds it, or null when the file is
 * a copy of the verified DNA (never duplicated inside core injection).
 * Throws on invalid UTF-8.
 */
function coreFileText(relativePath: string, bytes: Buffer, normalizedDna: string | undefined): string | null {
  if (!isUtf8(bytes)) throw new Error(`Invalid UTF-8 in ${relativePath}`);
  const content = bytes.toString('utf8');
  return normalizedDna && content.includes(normalizedDna) ? null : content;
}

/** BundleStore.gapHistory. */
export type GapHistory = 'wrote' | 'unproven' | 'ahead' | 'unanchored' | 'labelled' | 'no-repository' | 'clean';

/**
 * The frontmatter block at the start of a file head (conceptFrontmatter): up to and including the closing `---`
 * line within the first `maxChars` characters, followed by a line end, or null.
 */
function frontmatterOfHead(bytes: Buffer, maxChars: number): string | null {
  const head = bytes.subarray(0, maxChars + 8);
  const text = head.toString('utf8');
  const end = frontmatterEnd(text, maxChars);
  if (end === null) return null;
  const front = text.slice(0, end + 4);
  // Bytes that are not UTF-8 decode as U+FFFD; the block itself must be whole UTF-8.
  if (front.includes('\uFFFD')) return null;
  return `${front}\n`;
}

export class BundleStore {
  readonly rootPath: string;
  /** The bundle's writable directories: always core/ and notes/. */
  readonly coreRelDir = 'core';
  readonly notesRelDir = 'notes';
  /** The recipe's pin of the DNA, or undefined under gitPublication: the DNA is then what the bundle has committed (dna-in-use.ts). */
  readonly dnaSha256: string | undefined;

  constructor(config: Pick<ResolvedBundleMemoryConfig, 'bundlePath' | 'dnaSha256'>) {
    this.rootPath = resolve(config.bundlePath);
    this.dnaSha256 = config.dnaSha256;
  }

  /** The DNA on disk against the recipe's pin. Not asked under gitPublication. */
  loadVerifiedDna(): DnaVerificationResult {
    if (this.dnaSha256 === undefined) throw new Error('the recipe pins no DNA');
    try {
      const manifest = readDnaManifest(this.rootPath);
      if (manifest.sha256 !== this.dnaSha256 && !manifest.files.length) {
        const code = existsSync(join(this.rootPath, 'dna')) ? 'empty' : 'missing';
        return { ok: false, code, reason: `protected DNA is ${code}, and the recipe pins ${this.dnaSha256}` };
      }
      if (manifest.sha256 !== this.dnaSha256) {
        return {
          ok: false,
          code: 'hash_mismatch',
          reason: `protected DNA manifest mismatch (expected ${this.dnaSha256}, got ${manifest.sha256})`,
        };
      }
      return { ok: true, ...manifest };
    } catch (err) {
      const code = err instanceof DnaLayoutError ? err.code
        : (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreadable';
      return { ok: false, code, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /** The DNA text whose copies are no part of the core, or undefined. */
  copiesLeftOut(dnaText: string | undefined): string | undefined {
    return this.dnaSha256 === undefined ? undefined : dnaText?.trim();
  }

  /** The files on disk in dna/, as they are. Throws on what is no file of a DNA. */
  diskDnaFiles(): DnaFileBytes[] {
    return readDnaFiles(this.rootPath);
  }

  /**
   * What the tree of `commit` holds in dna/ (`bytes` null: no regular file), names with a dot in front left out as in the
   * core, and the names at its top.
   */
  committedDnaEntries(commit: string): { entries: Array<{ path: string; bytes: Buffer | null }>; top: string[] } {
    if (!COMMIT_RE.test(commit)) throw new Error('Expected a full commit ID');
    const list = (...args: string[]) => this.git(['ls-tree', '-z', '--full-tree', ...args]).toString('utf8').split('\0').filter(Boolean);
    const rows = new Set([...list('-r', commit, '--', 'dna/'), ...list(commit, '--', 'dna').filter(row => !/^040000 tree /.test(row))]);
    return {
      entries: [...rows].flatMap(row => {
        const [, mode, id, path] = /^(\d+) \w+ ([0-9a-f]+)\t([^]+)$/.exec(row) ?? [];
        if (!path || path.split('/').some(part => part.startsWith('.'))) return [];
        return [{ path, bytes: mode === '100644' || mode === '100755' ? this.git(['cat-file', 'blob', id!]) : null }];
      }),
      top: list('--name-only', commit),
    };
  }

  /** What the top of `commit`'s tree has as the core and as the DNA, by Git's names of their contents: two commits with the same have the same. */
  committedTrees(commit: string): { core: string; dna: string } {
    if (!COMMIT_RE.test(commit)) throw new Error('Expected a full commit ID');
    const rows = this.git(['ls-tree', '-z', '--full-tree', commit]).toString('utf8').split('\0');
    const name = (row: string) => row.slice(row.indexOf('\t') + 1);
    return { core: rows.filter(row => name(row) === 'core').join(), dna: rows.filter(row => /^dna/i.test(name(row).normalize('NFKC'))).join() };
  }

  /** The commits up to `to` that changed dna/, newest first: those after `from` where it is in that history, otherwise the last one. */
  dnaCommits(from: string | null, to: string): Array<{ commit: string; author: string }> {
    const read = (...range: string[]) => {
      const { status, stdout } = this.gitAnswer(['log', '--no-show-signature', '--format=%H%x00%an', ...range, '--', 'dna/']);
      return status !== 0 ? [] : stdout.toString('utf8').split('\n').filter(Boolean).map(line => {
        const [commit = '', author = ''] = line.split('\0');
        return { commit, author: author.replace(/[\p{C}`]/gu, ' ').trim().slice(0, 80) };
      });
    };
    const since = from !== null && this.gitAnswer(['merge-base', '--is-ancestor', from, to]).status === 0 ? read(`${from}..${to}`) : [];
    return since.length > 0 ? since : read('-1', to);
  }

  /**
   * Load the current `core/` hierarchy deterministically.
   * Omit accidental copies of the full verified DNA text from the core pack (not under gitPublication, whose DNA changes
   * without the core: a page of the core must not come and go with it).
   */
  loadCoreSnapshot(verifiedDnaText?: string): CoreSnapshot {
    if (!existsSync(this.rootPath)) {
      return snapshot([]);
    }
    const rootReal = realpathSync(this.rootPath);
    const coreAbs = resolve(rootReal, this.coreRelDir);
    if (!existsSync(coreAbs)) {
      return snapshot([]);
    }
    const collected = collectFilesSorted(rootReal, coreAbs);
    const files: Array<{ relativePath: string; content: string }> = [];
    const normalizedDna = this.copiesLeftOut(verifiedDnaText);

    for (const f of collected) {
      const content = coreFileText(f.relativePath, readFileSync(f.absPath), normalizedDna);
      if (content !== null) files.push({ relativePath: f.relativePath, content });
    }
    return snapshot(files);
  }

  /**
   * sha256 of a writable concept's file bytes as they are on disk, or
   * `absent`. A digest only: reconciliation never reads a note's text into
   * the Host. Throws on a symlink, an escape or anything but a regular file.
   */
  conceptFileDigest(conceptId: string): string {
    if (!/^(?:core|notes)(?:\/[a-z0-9][a-z0-9_-]*)+$/.test(conceptId)) {
      throw new Error('Expected a canonical core/ or notes/ concept ID');
    }
    return this.worktreeFileDigest(`${conceptId}.md`);
  }

  /**
   * The whole text of a writable concept as it is on disk, only while its digest is `sha256` (the version a Review
   * read): what a "patch" of a page whose read was cut short is applied to. Null when the file is another version,
   * absent or not UTF-8.
   */
  conceptFileText(conceptId: string, sha256: string): string | null {
    if (!/^(?:core|notes)(?:\/[a-z0-9][a-z0-9_-]*)+$/.test(conceptId)) {
      throw new Error('Expected a canonical core/ or notes/ concept ID');
    }
    const bytes = this.regularFileBytes(`${conceptId}.md`);
    if (bytes === null || !isUtf8(bytes) || digest(bytes) !== sha256) return null;
    return bytes.toString('utf8');
  }

  /**
   * nativeReview.v1IdleReview.fold: the head of a notes/ concept's file as it is on disk, up to and including its
   * frontmatter's closing `---` line, for the idle pass's task list (which timeline pages are folded). Null when the
   * file is absent, not UTF-8, or has no frontmatter block within the first `maxChars` characters. The body is
   * never returned, and at most `maxChars + 8` bytes of the file are read (conceptHead). Throws on a symlink, an
   * escape or anything but a regular file.
   */
  conceptFrontmatter(conceptId: string, maxChars = 16_384): string | null {
    return this.conceptHead(conceptId, maxChars)?.frontmatter ?? null;
  }

  /**
   * nativeReview.v1IdleReview.fold: a notes/ concept's file as the idle task list needs it: its frontmatter as
   * conceptFrontmatter gives it, and its size in bytes on disk (from the open file's own metadata, never by reading
   * it). At most `maxChars + 8` bytes are read, however large the file is. Null when the file is absent. Throws on a
   * symlink, an escape or anything but a regular file.
   */
  conceptHead(conceptId: string, maxChars = 16_384): { frontmatter: string | null; bytes: number } | null {
    if (!/^notes(?:\/[a-z0-9][a-z0-9_-]*)+$/.test(conceptId)) throw new Error('Expected a canonical notes/ concept ID');
    const file = this.regularFileHead(`${conceptId}.md`, maxChars + 8);
    if (file === null) return null;
    return { frontmatter: frontmatterOfHead(file.head, maxChars), bytes: file.size };
  }

  /**
   * nativeReview.maxNoteBytes: the size in bytes of a notes/ concept's file on disk, from its metadata alone (no byte
   * of it is read), for the idle task list's oversized pages where the listing reports no size. Null when the file
   * is absent. Throws on a symlink, an escape or anything but a regular file.
   */
  conceptFileBytes(conceptId: string): number | null {
    if (!/^notes(?:\/[a-z0-9][a-z0-9_-]*)+$/.test(conceptId)) throw new Error('Expected a canonical notes/ concept ID');
    const real = this.regularFilePath(`${conceptId}.md`);
    if (real === null) return null;
    const stat = lstatSync(real);
    if (!stat.isFile()) throw new Error(`Bundle path is not a regular file: ${conceptId}.md`);
    return stat.size;
  }

  /**
   * nativeReview.maxNoteBytes: a notes/ concept's size as that limit counts it (note-size.ts). A file within `limit`
   * on disk gives its disk size, from metadata alone. A larger one has its head read (conceptHead's bound, never the
   * file) and the fields OKFy added taken off; a head with no whole frontmatter block takes nothing off. Null when the
   * file is absent. Throws as conceptHead does.
   */
  conceptNoteBytes(conceptId: string, limit: number): number | null {
    const size = this.conceptFileBytes(conceptId);
    if (size === null || size <= limit) return size;
    const head = this.conceptHead(conceptId);
    return head === null ? null : head.bytes - okfyAddedBytes(head.frontmatter ?? '');
  }

  /** The real path of a regular file inside the bundle, or null when it does not exist. Throws on a symlink, an escape or a non-file. */
  private regularFilePath(relativePath: string): string | null {
    if (!existsSync(this.rootPath)) return null;
    const rootReal = realpathSync(this.rootPath);
    const check = checkNoSymlinkEscape(rootReal, resolve(rootReal, relativePath));
    if (!check.ok) {
      if (check.code === 'missing') return null;
      throw new Error(`Unsafe path in bundle: ${check.reason}`);
    }
    if (!lstatSync(check.realPath).isFile()) throw new Error(`Bundle path is not a regular file: ${relativePath}`);
    return check.realPath;
  }

  /** Bytes of a regular file inside the bundle, or null when it does not exist. Throws on a symlink, an escape or a non-file. */
  private regularFileBytes(relativePath: string): Buffer | null {
    const real = this.regularFilePath(relativePath);
    return real === null ? null : readFileSync(real);
  }

  /**
   * The first `maxBytes` bytes of a regular file inside the bundle and its size (fstat of the same open file), or null
   * when it does not exist. Opened without following a symlink, so a file swapped for one after the path check is
   * refused rather than read. Throws on a symlink, an escape or a non-file.
   */
  private regularFileHead(relativePath: string, maxBytes: number): { head: Buffer; size: number } | null {
    const real = this.regularFilePath(relativePath);
    if (real === null) return null;
    const fd = openSync(real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error(`Bundle path is not a regular file: ${relativePath}`);
      const head = Buffer.alloc(Math.max(0, Math.min(maxBytes, stat.size)));
      let filled = 0;
      while (filled < head.length) {
        const n = readSync(fd, head, filled, head.length - filled, filled);
        if (n <= 0) break;
        filled += n;
      }
      return { head: head.subarray(0, filled), size: stat.size };
    } finally {
      closeSync(fd);
    }
  }

  /** sha256 of a bundle file's working-tree bytes, or `absent`. */
  worktreeFileDigest(relativePath: string): string {
    const bytes = this.regularFileBytes(relativePath);
    return bytes === null ? 'absent' : digest(bytes);
  }

  /**
   * The concept types the bundle declares (`types` in the frontmatter of
   * `meta/extraction-plan.md`, the declaration pinned OKFy enforces as
   * E_UNKNOWN_TYPE), or null when there is no such declaration or it is not
   * in the plain form read here. Read for Review guidance only; OKFy stays
   * the authority on every write. `committed`: as the last commit has it, which is what a publication is checked against.
   */
  declaredConceptTypes(committed = false): string[] | null {
    const bytes = committed ? this.git(['show', `HEAD:${EXTRACTION_PLAN}`]) : this.regularFileBytes(EXTRACTION_PLAN);
    if (bytes === null || bytes.length > 256 * 1024 || !isUtf8(bytes)) return null;
    return parseDeclaredConceptTypes(bytes.toString('utf8'));
  }

  /**
   * OKFy's direct-write receipt rows for the given operation IDs in the
   * WORKING-TREE ledger (`meta/memory.jsonl`). A row here is not proof of a
   * commit: reconciliation uses it only to detect an uncommitted effect.
   * An unreadable or malformed ledger throws, so that a caller never reads
   * "no receipt" from a ledger it could not read.
   */
  readDirectReceipts(operationIds: ReadonlySet<string>): DirectReceiptRow[] {
    const bytes = this.regularFileBytes(MEMORY_LEDGER);
    return bytes === null ? [] : parseDirectReceipts(bytes, operationIds);
  }

  /**
   * Read-only git plumbing in the bundle's own repository. No index or
   * working-tree command, no hooks, no external diff, no user or system
   * configuration, no optional locks. Any failure throws.
   */
  private git(args: readonly string[]): Buffer {
    const result = this.gitAnswer(args);
    if (result.status !== 0) throw new BundleGitError(`git ${args[0]} failed in the bundle repository`);
    return result.stdout;
  }

  /**
   * As `git`, for a read-only command whose exit status or stderr is part of
   * its answer (initial-baseline.ts). Throws when git did not run to an exit.
   * Only memory-branches.ts changes anything with it.
   */
  gitAnswer(args: readonly string[], input: string | Buffer = ''): { status: number; stdout: Buffer; stderr: string } {
    const rootReal = realpathSync(this.rootPath);
    const marker = lstatSync(join(rootReal, '.git'), { throwIfNoEntry: false });
    if (!marker || marker.isSymbolicLink() || !marker.isDirectory()) {
      throw new Error('The bundle is not a standalone git repository');
    }
    const result = spawnSync('git', [
      '--no-replace-objects', '--no-optional-locks',
      '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false',
      '-C', rootReal, ...args,
    ], {
      env: {
        ...programEnv(),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        // No transport: in a partial clone Git would ask a remote for an object that is not here.
        GIT_ALLOW_PROTOCOL: '',
        LC_ALL: 'C',
      },
      input,
      timeout: 15_000,
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error || result.status === null) {
      throw new BundleGitError(`git ${args[0]} failed in the bundle repository`);
    }
    return { status: result.status, stdout: result.stdout, stderr: result.stderr.toString('utf8') };
  }

  /** The bundle repository's committed HEAD (a full object ID). Throws when the bundle is not its own repository. */
  gitHead(): string {
    const rootReal = realpathSync(this.rootPath);
    const top = this.git(['rev-parse', '--show-toplevel']).toString('utf8').replace(/\n$/, '');
    if (!samePath(top, rootReal)) throw new Error('The bundle is not the top level of its own git repository');
    const head = this.git(['rev-parse', '--verify', 'HEAD^{commit}']).toString('ascii').trim();
    if (!COMMIT_RE.test(head)) throw new Error('The bundle repository has no readable HEAD commit');
    return head;
  }

  /**
   * Every file the tree of `commit` holds under the core directory, with its
   * blob bytes: the complete committed inventory, dot files and copies of the
   * DNA included (they are filtered only by `committedCoreSnapshot`). Read
   * from the immutable commit, never from the working tree. Throws on a
   * symlink, a submodule or anything but a regular-file blob.
   */
  committedCoreFiles(commit: string): CoreFileBytes[] {
    return this.committedFiles(commit, 'core');
  }

  /** As `committedCoreFiles`, for the core or the DNA directory. */
  committedFiles(commit: string, dir: 'core' | 'dna'): CoreFileBytes[] {
    if (!COMMIT_RE.test(commit)) throw new Error('Expected a full commit ID');
    const listed = this.git(['ls-tree', '-r', '-z', '--full-tree', commit, '--', `${dir}/`]).toString('utf8')
      .split('\0').filter(Boolean);
    return listed.map(line => {
      const match = /^(100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/.exec(line);
      if (!match || !match[3]!.startsWith(`${dir}/`)) throw new Error(`The committed ${dir} holds an entry that is not a regular file`);
      return { relativePath: match[3]!, bytes: this.git(['cat-file', 'blob', match[2]!]) };
    });
  }

  /**
   * The core snapshot the Host would read from disk if the working tree were
   * exactly `files` (as `committedCoreFiles` gives them): dot names below the
   * core directory left out, UTF-8 required, copies of the verified DNA left
   * out, in disk order.
   */
  coreSnapshotOfFiles(files: readonly CoreFileBytes[], verifiedDnaText?: string): CoreSnapshot {
    const dir = normalizeRelativePath(this.coreRelDir).replace(/\/+$/, '');
    const normalizedDna = this.copiesLeftOut(verifiedDnaText);
    const kept: Array<{ relativePath: string; content: string }> = [];
    for (const f of files) {
      if (!f.relativePath.startsWith(`${dir}/`)) throw new Error(`Not a core file: ${f.relativePath}`);
      // As collectFilesSorted: any dot name below the core directory is skipped.
      if (f.relativePath.slice(dir.length + 1).split('/').some(seg => seg.startsWith('.'))) continue;
      const content = coreFileText(f.relativePath, f.bytes, normalizedDna);
      if (content !== null) kept.push({ relativePath: f.relativePath, content });
    }
    return snapshot(orderCoreFiles(kept));
  }

  /**
   * sha256 of every regular file on disk under the core directory, keyed by
   * bundle-relative path: the complete raw inventory, including dot files,
   * untracked or ignored files and copies of the DNA that the core snapshot
   * leaves out. Empty when the directory does not exist. Throws on a
   * symlink, an escape or anything but a directory or regular file.
   */
  rawCoreInventory(): Map<string, string> {
    return this.rawInventory('core');
  }

  /** As `rawCoreInventory`, for the core or the DNA directory. */
  rawInventory(dir: 'core' | 'dna'): Map<string, string> {
    const out = new Map<string, string>();
    if (!existsSync(this.rootPath)) return out;
    const rootReal = realpathSync(this.rootPath);
    const topAbs = resolve(rootReal, dir);
    if (!existsSync(topAbs)) return out;
    const check = checkNoSymlinkEscape(rootReal, topAbs);
    if (!check.ok) throw new Error(`Unsafe ${dir} directory: ${check.reason}`);
    const walk = (dirAbs: string): void => {
      for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
        const childAbs = join(dirAbs, entry.name);
        const rel = normalizeRelativePath(relative(rootReal, childAbs));
        const lst = lstatSync(childAbs);
        if (lst.isSymbolicLink()) throw new Error(`Symbolic link in ${dir}: ${rel}`);
        if (lst.isDirectory()) walk(childAbs);
        else if (lst.isFile()) out.set(rel, digest(readFileSync(childAbs)));
        else throw new Error(`Not a regular file in ${dir}: ${rel}`);
      }
    };
    if (!lstatSync(topAbs).isDirectory()) throw new Error(`The ${dir} path is not a directory`);
    walk(topAbs);
    return out;
  }

  /** Bytes of a regular-file blob at a commit, or null when the tree has no such entry. */
  private committedBlob(commit: string, relativePath: string): Buffer | null {
    if (!COMMIT_RE.test(commit)) throw new Error('Expected a full commit ID');
    const entry = this.git(['ls-tree', '-z', commit, '--', relativePath]).toString('utf8');
    if (entry === '') return null;
    const match = /^(100644|100755) blob ([0-9a-f]{40,64})\t([^\0]+)\0$/.exec(entry);
    if (!match || match[3] !== relativePath) throw new Error(`Committed ${relativePath} is not a regular file`);
    return this.git(['cat-file', 'blob', match[2]!]);
  }

  /** sha256 of a file's bytes as committed at `commit`, or `absent`. */
  committedFileDigest(commit: string, relativePath: string): string {
    const bytes = this.committedBlob(commit, relativePath);
    return bytes === null ? 'absent' : digest(bytes);
  }

  /** UTF-8 text of a regular file as committed at `commit`, or null when the tree has no such entry. Throws on anything else. */
  committedFileText(commit: string, relativePath: string): string | null {
    const bytes = this.committedBlob(commit, relativePath);
    if (bytes === null) return null;
    if (!isUtf8(bytes)) throw new Error('A committed bundle file is not valid UTF-8');
    return bytes.toString('utf8');
  }

  /** The IDs of the timeline pages in the tree of `commit`. */
  committedTimelinePages(commit: string): string[] {
    if (!COMMIT_RE.test(commit)) throw new Error('Expected a full commit ID');
    return this.git(['ls-tree', '-r', '-z', '--name-only', '--full-tree', commit, '--', 'notes/timeline/']).toString('utf8')
      .split('\0').filter((path) => path.endsWith('.md')).map((path) => path.slice(0, -3));
  }

  /**
   * The commit that brought the page to `head`, and the pages that changed with it: a Review's whole plan is one commit.
   * Of a commit that is no plan (somebody rewrote the history) only the page itself is said.
   */
  pagePublication(head: string, conceptId: string): { commit: string; pages: Array<{ path: string; mode: 'create' | 'update' | 'delete' }> } {
    if (!COMMIT_RE.test(head)) throw new Error('Expected a full commit ID');
    const [commit = '', ...message] = this.git(['log', '--first-parent', '-1', '--diff-filter=A', '--no-renames', '--format=%H%n%B',
      head, '--', `${conceptId}.md`]).toString('utf8').split('\n');
    if (!COMMIT_RE.test(commit)) throw new Error('The committed page has no commit that added it');
    if (!message.some((line) => line.startsWith('Okfy-Operation:'))) return { commit, pages: [{ path: conceptId, mode: 'create' }] };
    const changed = this.git(['diff-tree', '-r', '--root', '--no-renames', '--no-commit-id', '--name-status', '-z', commit, '--', 'core/', 'notes/'])
      .toString('utf8').split('\0');
    const pages: Array<{ path: string; mode: 'create' | 'update' | 'delete' }> = [];
    for (let i = 0; i + 1 < changed.length; i += 2) {
      const [status, path] = [changed[i]!, changed[i + 1]!];
      if (path.endsWith('.md')) pages.push({ path: path.slice(0, -3), mode: status === 'A' ? 'create' : status === 'D' ? 'delete' : 'update' });
    }
    return { commit, pages };
  }

  /** The `Okfy-Operation` of the last commit before `head` that changed core/, or null: it has none, or Git does not say. */
  coreOperation(head: string): string | null {
    const { status, stdout } = this.gitAnswer(['log', '-1', '--format=%(trailers:key=Okfy-Operation,valueonly)', head, '--', 'core/']);
    return status === 0 ? stdout.toString('utf8').trim() || null : null;
  }

  /** When anything in the page's file last changed before `head`, a move or a rewritten link included: the author's date, in UTC. Null when Git does not say. */
  pageWrittenAt(head: string, conceptId: string): string | null {
    if (!COMMIT_RE.test(head)) return null;
    try {
      const at = Date.parse(this.git(['log', '-1', '--no-renames', '--format=%aI', head, '--', `${conceptId}.md`]).toString('utf8').trim());
      return Number.isNaN(at) ? null : new Date(at).toISOString();
    } catch {
      return null;
    }
  }

  /** Which of `commits` are not in the history of `head`. */
  commitsNotIn(head: string, commits: readonly string[]): Set<string> {
    const history = new Set(this.git(['rev-list', head]).toString('ascii').split('\n'));
    return new Set(commits.filter((commit) => !history.has(commit)));
  }

  /**
   * What the history reachable from HEAD (all of it, side branches included) says of the Reviews of one gap. A commit
   * is the gap's where OKFy's subject names it (`memory(gap #N):`, where the gap has a number) or its rows
   * (`Okfy-Span` of a Review's own commit, `Okfy-Review-Seq` before rc.7; both are meant below) overlap the gap's stretch.
   *  - `wrote`: a commit of the gap changed a path other than notes/timeline/, log.md and the receipt ledger;
   *  - `unproven`: the history is not whole (shallow, grafted) or carries a mark that cannot be read;
   *  - `ahead`: both a rollback signal (a commit's `Okfy-Review-Seq` ends after `knownThrough`, the last sequence of
   *    the Chronicle branch in use, as after a fork back) and, after the gap's anchor (below), a commit with
   *    `Okfy-Operation` and no `Okfy-Review-Seq`. Either one alone is not it. Sequences are used again after a fork,
   *    so the signal is gone once the branch has grown past those rows;
   *  - `unanchored`: neither of these, but it does not show that nothing else wrote: there is no commit of an ordinary
   *    Review whose rows end before the stretch, made before the gap was recorded (`recordedAt`), or a commit after it
   *    carries `Okfy-Operation` without `Okfy-Review-Seq`;
   *  - `labelled`: there is no such commit of an ordinary Review, as before the first one, but every `Okfy-Operation`
   *    of the whole history names its rows, and none is the gap's;
   *  - `no-repository`: the bundle keeps no history at all;
   *  - `clean`: none of these. A commit without `Okfy-Operation` (a person's) does not disqualify.
   * Throws when git does.
   */
  gapHistory(gap: number | undefined, fromSequence: number, throughSequence: number, recordedAt: number,
    knownThrough: number): GapHistory {
    const root = realpathSync(this.rootPath);
    if (!lstatSync(join(root, '.git'), { throwIfNoEntry: false })) return 'no-repository';
    const head = this.gitHead();
    if (this.git(['rev-parse', '--is-shallow-repository']).toString('ascii').trim() !== 'false') return 'unproven';
    if (lstatSync(join(root, '.git', 'info', 'grafts'), { throwIfNoEntry: false })) return 'unproven';
    const log = this.git(['log', '--topo-order', '--diff-merges=first-parent', '--no-renames', '--name-only',
      '--format=%x01%H%x02%ct%x02%B%x02', head]).toString('utf8');
    let anchor: string | undefined;
    let unreadable = false;
    let ahead = false;
    const unlabelled = new Set<string>();
    for (const commit of log.split('\x01').slice(1)) {
      const [hash = '', time = '', message = '', paths = ''] = commit.split('\x02');
      const operation = /^Okfy-Operation:/m.test(message);
      // A span means rows of this conversation only where a Review wrote it: OKFy gives it no meaning of its own.
      const trailer = message.split('\n').includes(`Okfy-Actor: ${REVIEW_ACTOR}`) ? 'Okfy-(?:Review-Seq|Span)' : 'Okfy-Review-Seq';
      const marks = message.match(new RegExp(`^${trailer}:.*$`, 'gm')) ?? [];
      const rows = marks.flatMap((line) => /^Okfy-[A-Za-z-]+: (\d+)-(\d+)$/.exec(line) ?? []);
      if (rows.length !== 3 * marks.length) unreadable = true;
      const spans = marks.map((line) => /(\d+)-(\d+)$/.exec(line)).filter((m) => m !== null);
      if (spans.some((m) => Number(m[2]) > knownThrough)) ahead = true;
      const ofGap = (gap !== undefined && message.startsWith(`memory(gap #${gap}):`)) ||
        spans.some((m) => Number(m[1]) <= throughSequence && Number(m[2]) >= fromSequence);
      if (ofGap && paths.split('\n').some((path) => path !== '' && !path.startsWith('notes/timeline/') &&
          path !== 'log.md' && path !== MEMORY_LEDGER)) return 'wrote';
      if (operation && marks.length === 0) unlabelled.add(hash);
      // A Review that could not be named (`memory(unknown)`, as for a gap with no number) is no ordinary one.
      if (anchor === undefined && operation && spans.length > 0 && message.startsWith('memory(') &&
          !message.startsWith('memory(gap') && !message.startsWith('memory(unknown)') &&
          spans.every((m) => Number(m[2]) < fromSequence) && Number(time) * 1000 < recordedAt) anchor = hash;
    }
    if (unreadable) return 'unproven';
    if (anchor === undefined) return unlabelled.size === 0 ? 'labelled' : 'unanchored';
    const wroteUnnamed = this.git(['rev-list', `${anchor}..${head}`]).toString('ascii').split('\n').some((hash) => unlabelled.has(hash));
    return !wroteUnnamed ? 'clean' : ahead ? 'ahead' : 'unanchored';
  }

  /**
   * Committed proof of one direct write, read from first-parent history of
   * `head` only (never from working-tree bytes). It is the proof the pinned
   * OKFy itself verifies (`evolution.Operation.verify`): exactly one commit
   * carrying `Okfy-Operation: <id>`, whose single parent's ledger is a prefix
   * of its own, whose appended rows hold exactly one accepted agent-direct
   * receipt for this operation and concept, whose concept blobs before and
   * after equal the receipt's base and version, and which changes only that
   * concept, `log.md` and the ledger. `alsoChanged`: the other pages the
   * same operation rewrote (an idle Review delete's backlinks), each with its
   * own receipt row and transition in that commit; a deleted page's version
   * is `absent`.
   *  - none: no commit and no committed receipt row names the operation;
   *  - committed: the proof holds;
   *  - invalid: anything else (never read as "not landed").
   */
  committedDirectWrite(head: string, operationId: string, conceptId: string,
                       alsoChanged: readonly string[] = []): CommittedOperationEvidence {
    if (!OPERATION_RE.test(operationId)) throw new Error('Expected a lowercase hyphenated operation UUID');
    if (!CONCEPT_RE.test(conceptId)) throw new Error('Expected a canonical core/ or notes/ concept ID');
    if (alsoChanged.some(id => !CONCEPT_RE.test(id) || id === conceptId) || new Set(alsoChanged).size !== alsoChanged.length) {
      throw new Error('Expected distinct canonical concept IDs beside the operation target');
    }
    const invalid = (reason: string): CommittedOperationEvidence => ({ kind: 'invalid', reason });
    const found = this.operationCommit(head, operationId);
    if (found.kind !== 'committed') return found;
    const { commit, parent, rows, headRows } = found;
    // One row for the target, and one for each page the same operation rewrote (a delete's backlinks).
    const targets = [conceptId, ...alsoChanged];
    if (rows.length !== targets.length || headRows !== targets.length) {
      return invalid('not exactly the expected committed receipt rows');
    }
    let row: DirectReceiptRow | undefined;
    for (const target of targets) {
      const own = rows.filter(r => r.target === target);
      if (own.length !== 1 || !own[0]!.accepted) return invalid('unexpected receipt target or origin');
      if (this.committedFileDigest(parent, `${target}.md`) !== own[0]!.baseSha256 ||
          this.committedFileDigest(commit, `${target}.md`) !== own[0]!.sha256) {
        return invalid('receipt does not match the committed concept transition');
      }
      if (target === conceptId) row = own[0]!;
    }
    if (!row) return invalid('unexpected receipt target or origin');
    if (!this.changesOnly(parent, commit, targets)) return invalid('operation commit changes other paths');
    return { kind: 'committed', commit, parent, baseSha256: row.baseSha256, sha256: row.sha256 };
  }

  /**
   * gitPublication: committed proof of one whole Review plan, read as `committedDirectWrite` reads one write. The plan
   * ID is the commit's one `Okfy-Operation`; its rows are the steps in order, consecutive rows with one
   * `receipt.request` being one step (a step's request names its exact bases, so none can take effect twice in a row).
   * Each page's rows must be one chain from its blob at the parent to its blob at the commit, and each step must be the
   * recorded one: its pages, at its base. A recorded create or update that has no row, whose page is at its base at that
   * point, is a step OKFy answered as "no-op"; that it is one is for the intent's request digest to prove
   * (`planRequestSha256` over `bases` and `requests`).
   */
  committedPlan(head: string, planId: string, steps: readonly PlanStep[]): CommittedPlanEvidence {
    if (!OPERATION_RE.test(planId)) throw new Error('Expected a lowercase hyphenated plan UUID');
    if (steps.some(step => !step.pages.includes(step.conceptId) || new Set(step.pages).size !== step.pages.length ||
        step.pages.some(id => !CONCEPT_RE.test(id)))) throw new Error('Expected the canonical concept IDs of each step');
    const invalid = (reason: string): CommittedPlanEvidence => ({ kind: 'invalid', reason });
    const found = this.operationCommit(head, planId);
    if (found.kind !== 'committed') return found;
    const { commit, parent, rows, headRows } = found;
    if (rows.length === 0 || headRows !== rows.length) return invalid('not exactly the expected committed receipt rows');
    const groups: DirectReceiptRow[][] = [];
    for (const row of rows) {
      if (!row.accepted || row.request === undefined || !CONCEPT_RE.test(row.target)) return invalid('unexpected receipt target or origin');
      if (groups.at(-1)?.[0]!.request === row.request) groups.at(-1)!.push(row);
      else groups.push([row]);
    }
    const bases = new Map<string, string>();
    const versions = new Map<string, string>();
    const at = (id: string) => versions.get(id) ?? this.committedFileDigest(parent, `${id}.md`);
    const landed: Array<string | null> = [];
    const requests: string[] = [];
    for (const step of steps) {
      const group = groups[requests.length];
      const own = group?.find(row => row.target === step.conceptId);
      if (!group || !own || group.length !== step.pages.length || !step.pages.every(id => group.some(row => row.target === id))) {
        if (!step.mayBeNoOp || at(step.conceptId) !== step.baseSha256) return invalid('a recorded step has no receipt');
        landed.push(null);
        continue;
      }
      if (own.baseSha256 !== step.baseSha256) return invalid('a receipt names another base than the recorded step');
      for (const row of group) {
        if (row.baseSha256 !== at(row.target)) return invalid('the receipts of a page are not one chain');
        if (!bases.has(row.target)) bases.set(row.target, row.baseSha256);
      }
      for (const row of group) versions.set(row.target, row.sha256);
      requests.push(group[0]!.request!);
      landed.push(own.sha256);
    }
    if (requests.length !== groups.length) return invalid('a receipt belongs to no recorded step');
    for (const [id, version] of versions) {
      if (this.committedFileDigest(commit, `${id}.md`) !== version) return invalid('receipt does not match the committed concept transition');
    }
    // A page that ends as it began has its rows, and no change in the tree.
    if (!this.changesOnly(parent, commit, [...versions.keys()].filter(id => versions.get(id) !== bases.get(id)))) {
      return invalid('operation commit changes other paths');
    }
    return { kind: 'committed', commit, parent, steps: landed, bases, versions, requests };
  }

  /** Whether a commit changes exactly these pages, `log.md` and the ledger. */
  private changesOnly(parent: string, commit: string, pages: readonly string[]): boolean {
    const changed = this.git(['diff-tree', '-r', '--no-renames', '--no-commit-id', '--name-only', '-z', parent, commit])
      .toString('utf8').split('\0').filter(Boolean).sort();
    const expected = [...pages.map(id => `${id}.md`), 'log.md', MEMORY_LEDGER].sort();
    return changed.length === expected.length && changed.every((path, i) => path === expected[i]);
  }

  /** The one first-parent commit that names an operation, with the receipt rows it appended and how many `head` has of it. */
  private operationCommit(head: string, operationId: string): { kind: 'none' } | { kind: 'invalid'; reason: string } |
    { kind: 'committed'; commit: string; parent: string; rows: DirectReceiptRow[]; headRows: number } {
    if (!COMMIT_RE.test(head)) throw new Error('Expected a full commit ID');
    const invalid = (reason: string) => ({ kind: 'invalid' as const, reason });
    const only = new Set([operationId]);
    const headLedger = this.committedBlob(head, MEMORY_LEDGER);
    const headRows = headLedger === null ? [] : parseDirectReceipts(headLedger, only);
    const commits = this.git(['rev-list', '--first-parent', '--fixed-strings',
      `--grep=Okfy-Operation: ${operationId}`, head]).toString('ascii').split('\n').filter(Boolean);
    if (commits.length === 0) {
      return headRows.length === 0 ? { kind: 'none' } : invalid('a committed receipt row has no operation commit');
    }
    if (commits.length !== 1 || !COMMIT_RE.test(commits[0]!)) return invalid('ambiguous operation commits');
    const commit = commits[0]!;
    const raw = this.git(['cat-file', 'commit', commit]).toString('utf8');
    const split = raw.indexOf('\n\n');
    if (split < 0) return invalid('unreadable operation commit');
    const parents = raw.slice(0, split).split('\n').filter(line => line.startsWith('parent '));
    if (parents.length !== 1) return invalid('operation commit does not have exactly one parent');
    const parent = parents[0]!.slice('parent '.length);
    if (!COMMIT_RE.test(parent)) return invalid('unreadable operation commit parent');
    const markers = raw.slice(split + 2).split('\n').filter(line => line.startsWith('Okfy-Operation:'));
    if (markers.length !== 1 || markers[0] !== `Okfy-Operation: ${operationId}`) {
      return invalid('operation marker does not identify a unique receipt');
    }
    const before = this.committedBlob(parent, MEMORY_LEDGER) ?? Buffer.alloc(0);
    const after = this.committedBlob(commit, MEMORY_LEDGER);
    if (after === null || after.length <= before.length || !after.subarray(0, before.length).equals(before)) {
      return invalid('receipt ledger is not append-only at the operation commit');
    }
    const rows = parseDirectReceipts(after.subarray(before.length), only);
    return { kind: 'committed', commit, parent, rows, headRows: headRows.length };
  }

}

export const MEMORY_LEDGER = 'meta/memory.jsonl';
const EXTRACTION_PLAN = 'meta/extraction-plan.md';
const CONCEPT_TYPE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MAX_DECLARED_TYPES = 32;

/**
 * `types` of a frontmatter block, in the two shapes OKFy accepts: a list
 * (flow `[A, B]` or block `- A`) or a mapping of type name to extraction
 * rule (its keys). Conservative: a value it cannot read exactly (another
 * YAML form, a repeated key, a name outside the plain type form, too many
 * names) gives null, never a guessed set.
 */
export function parseDeclaredConceptTypes(text: string): string[] | null {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0]?.trimEnd() !== '---') return null;
  const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  if (end < 0) return null;
  const front = lines.slice(1, end);
  const at = front.flatMap((line, i) => (/^types\s*:/.test(line) ? [i] : []));
  if (at.length !== 1) return null;
  const name = (raw: string): string | null => {
    const t = raw.trim().replace(/^(['"])(.*)\1$/, '$2');
    return CONCEPT_TYPE_RE.test(t) ? t : null;
  };
  const done = (names: Array<string | null>): string[] | null => {
    if (names.length === 0 || names.length > MAX_DECLARED_TYPES || names.some((n) => n === null)) return null;
    const unique = [...new Set(names as string[])];
    return unique.length === names.length ? unique : null;
  };
  const inline = front[at[0]!]!.replace(/^types\s*:/, '').replace(/\s+#.*$/, '').trim();
  if (inline !== '') {
    const flow = /^\[(.*)\]$/.exec(inline);
    return flow ? done(flow[1]!.split(',').filter((part, i, all) => part.trim() !== '' || i < all.length - 1).map(name)) : null;
  }
  const names: Array<string | null> = [];
  let indent = -1;
  let shape: 'list' | 'map' | null = null;
  for (const line of front.slice(at[0]! + 1)) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    const lead = /^ */.exec(line)![0].length;
    // A block sequence may sit at the key's own column (PyYAML, and so
    // OKFy's serializer, writes `types:` then `- Memory`); a mapping may not,
    // and one sequence does not change its column.
    if (lead === 0 && /^-\s/.test(line) && (shape === 'map' || indent > 0)) return null;
    if (lead === 0 && !/^-\s/.test(line)) break;
    if (indent < 0) indent = lead;
    if (lead < indent) return null;
    if (lead > indent) {
      if (shape === 'map') continue; // a rule body under a type name
      return null;
    }
    const item = line.slice(lead);
    const entry = /^-\s+(.+)$/.exec(item);
    const key = /^([^:#\s][^:#]*?)\s*:(?:\s.*)?$/.exec(item);
    if (entry && shape !== 'map') {
      shape = 'list';
      names.push(name(entry[1]!.replace(/\s+#.*$/, '')));
    } else if (key && shape !== 'list') {
      shape = 'map';
      names.push(name(key[1]!));
    } else {
      return null;
    }
  }
  return done(names);
}

const COMMIT_RE = /^[0-9a-f]{40,64}$/;
const OPERATION_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const CONCEPT_RE = /^(?:core|notes)(?:\/[a-z0-9][a-z0-9_-]*)+$/;

/**
 * Receipt rows of the given operations in ledger bytes. Strict: a line that
 * is not a JSON object, a non-object `receipt`, or a matching row whose
 * target, base or version is not of the exact expected type throws.
 */
function parseDirectReceipts(bytes: Buffer, operationIds: ReadonlySet<string>): DirectReceiptRow[] {
  if (!isUtf8(bytes)) throw new Error('Memory ledger is not valid UTF-8');
  const out: DirectReceiptRow[] = [];
  bytes.toString('utf8').split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      throw new Error(`Memory ledger line ${index + 1} is not valid JSON`);
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`Memory ledger line ${index + 1} is not an object`);
    }
    const r = row as Record<string, unknown>;
    const receipt = r.receipt;
    if (receipt === undefined || receipt === null) return;
    if (typeof receipt !== 'object' || Array.isArray(receipt)) {
      throw new Error(`Memory ledger line ${index + 1} has a malformed receipt`);
    }
    const { id, sha256, request } = receipt as Record<string, unknown>;
    if (typeof id !== 'string') throw new Error(`Memory ledger line ${index + 1} has a malformed receipt`);
    if (!operationIds.has(id)) return;
    const base = r.base_sha256;
    // `absent`: the row of a page the operation deleted (okfy_reorganize action "delete").
    if (typeof r.target !== 'string' || typeof sha256 !== 'string' || !(SHA256_RE.test(sha256) || sha256 === 'absent') ||
        !(base === null || base === undefined || (typeof base === 'string' && SHA256_RE.test(base)))) {
      throw new Error(`Memory ledger line ${index + 1} has a malformed receipt row`);
    }
    out.push({
      operationId: id,
      target: r.target,
      accepted: r.event === 'accept' && r.origin === 'agent-direct',
      baseSha256: typeof base === 'string' ? base : 'absent',
      sha256,
      ...(typeof request === 'string' && SHA256_RE.test(request) ? { request } : {}),
    });
  });
  return out;
}

export type CommittedOperationEvidence =
  | { kind: 'none' }
  /** `parent`: the operation commit's single parent, whose tree holds the concept's bytes before the write. */
  | { kind: 'committed'; commit: string; parent: string; baseSha256: string; sha256: string }
  | { kind: 'invalid'; reason: string };

/** One recorded step of a plan. `pages`: every page it changes, `conceptId` included. */
export interface PlanStep {
  conceptId: string;
  baseSha256: string;
  pages: readonly string[];
  /** A create or update, which OKFy may have answered as "no-op". */
  mayBeNoOp: boolean;
}

export type CommittedPlanEvidence =
  | { kind: 'none' }
  | {
      kind: 'committed'; commit: string; parent: string;
      /** For each recorded step the version it gave its page, or null: it has no row. */
      steps: Array<string | null>;
      /** Each changed page before the plan's first change of it, and after its last. */
      bases: Map<string, string>;
      versions: Map<string, string>;
      /** The request digest of each step that has rows, in order. */
      requests: string[];
    }
  | { kind: 'invalid'; reason: string };

export interface DirectReceiptRow {
  operationId: string;
  target: string;
  /** An `accept` row of origin `agent-direct` (the only shape a direct write records). */
  accepted: boolean;
  baseSha256: string;
  sha256: string;
  /** OKFy's digest of the request the row belongs to, when the row has one. */
  request?: string;
}
