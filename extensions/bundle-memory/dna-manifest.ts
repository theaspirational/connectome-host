import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DnaManifest, DnaVerificationResult } from './types.js';

const filename = /^[0-9]{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const domain = 'connectome.bundle-memory.dna.manifest.v1\0';

export class DnaLayoutError extends Error {
  /** `plain`: what is wrong with the file, for its person, without its name. */
  constructor(readonly code: Extract<DnaVerificationResult, { ok: false }>['code'], message: string, readonly plain = message) {
    super(message);
  }
}

function u32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function readPlainFile(path: string, id: string): Buffer {
  const entry = lstatSync(path);
  if (entry.isSymbolicLink())
    throw new DnaLayoutError('link', `Refusing linked DNA file ${id}`);
  if (!entry.isFile())
    throw new DnaLayoutError('layout', `Expected a regular DNA file at ${id}`);
  if (entry.nlink !== 1)
    throw new DnaLayoutError('link', `Refusing hardlinked DNA file ${id}`);
  // Do not follow a replaced symlink or block opening a replaced FIFO.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const open = fstatSync(fd);
    if (!open.isFile() || open.nlink !== 1 || open.dev !== entry.dev || open.ino !== entry.ino)
      throw new DnaLayoutError('link', `DNA file changed while opening ${id}`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function dnaBody(raw: string, path: string): string {
  if (raw.startsWith('\uFEFF'))
    throw new DnaLayoutError('layout', `Unsupported BOM at ${path}`, 'it begins with a byte order mark');
  if (!/^[ \t]*---(?:\s|$)/.test(raw)) return raw;

  // This pilot accepts only a subset of pinned OKFy's duplicate-rejecting
  // PyYAML mapping, not arbitrary YAML. Bun.YAML accepts duplicate keys and
  // unknown tags. Strip only the sample's explicit, flat metadata fields.
  const opener = /^---\r?\n/.exec(raw);
  const unsupported = () => new DnaLayoutError('layout', `Unsupported DNA frontmatter at ${path}`,
    'between its --- lines it may have only type, title and description, each once, in plain words');
  if (!opener) throw unsupported();
  const seen = new Set<string>();
  let start = opener[0].length;
  for (;;) {
    const end = raw.indexOf('\n', start);
    if (end === -1) throw unsupported();
    const line = raw.slice(start, end).replace(/\r$/, '');
    if (line === '---' && seen.size) return raw.slice(end + 1);
    const field = /^(type|title|description): +([A-Za-z][A-Za-z0-9 .,/'_()-]*)$/.exec(line);
    if (!field || seen.has(field[1]!) || /^(?:yes|no|on|off|true|false|null)$/i.test(field[2]!.trimEnd()))
      throw unsupported();
    seen.add(field[1]!);
    start = end + 1;
  }
}

/** One file of dna/ with its exact bytes; no metadata or line-ending normalization takes place before hashing. */
export interface DnaFileBytes { path: string; bytes: Buffer }

/** The body of one file, as the pack has it. Throws for one that is not as the layout wants it. */
function checkedBody({ path, bytes }: DnaFileBytes, ordinals: Set<string>): string {
  const name = path.slice('dna/'.length);
  const order = name.slice(0, 2);
  if (!filename.test(name) || ordinals.has(order))
    throw new DnaLayoutError('layout', `Expected a unique NN-slug.md in dna/, got ${JSON.stringify(name)}`,
      ordinals.has(order) && filename.test(name) ? `another file begins with ${order} too`
        : 'its name has to be two digits, a dash and small Latin letters, as 10-voice.md, right in dna/');
  ordinals.add(order);
  if (!isUtf8(bytes) || bytes.includes(0))
    throw new DnaLayoutError('layout', `Expected UTF-8 Markdown at ${path}`, 'it is no UTF-8 text');
  const body = dnaBody(bytes.toString('utf8'), path);
  if (!body.trim()) throw new DnaLayoutError('empty', `Protected DNA at ${path} is empty`, 'it is empty');
  return body;
}

/** The manifest of these files, which are all of dna/. Canonical ASCII names: byte order, not locale. */
export function dnaManifestOf(all: readonly DnaFileBytes[]): DnaManifest {
  const ordinals = new Set<string>();
  const sorted = [...all].sort((a, b) => (a.path < b.path ? -1 : 1));
  const sha = createHash('sha256').update(domain).update(u32(sorted.length));
  const files = sorted.map(file => {
    const body = checkedBody(file, ordinals);
    const pathBytes = Buffer.from(file.path, 'ascii');
    sha.update(u32(pathBytes.length)).update(pathBytes).update(u32(file.bytes.length)).update(file.bytes);
    return { path: file.path, body };
  });
  return { files, text: files.map(file => file.body).join('\n\n'), sha256: sha.digest('hex') };
}

/** What is wrong with each of these files by itself, and the ones with which nothing is. */
export function sortDnaFiles(all: readonly DnaFileBytes[]): { good: DnaFileBytes[]; faults: Array<{ path: string; why: string }> } {
  const ordinals = new Set<string>();
  const good: DnaFileBytes[] = [];
  const faults: Array<{ path: string; why: string }> = [];
  for (const file of [...all].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    try {
      checkedBody(file, ordinals);
      good.push(file);
    } catch (err) {
      faults.push({ path: file.path, why: (err as DnaLayoutError).plain });
    }
  }
  return { good, faults };
}

/** A name at the top of a bundle that looks like its DNA and is not dna/. */
export function strayDnaName(name: string): boolean {
  const canonical = name.normalize('NFKC').toLowerCase().replace(/[. ]+$/, '');
  return canonical === 'dna.md' || (canonical === 'dna' && name !== 'dna');
}

/** The operator helper and the Host use the same layout and versioned byte encoder.
 * A bundle may have no DNA: with no dna/, or nothing in it, the manifest holds no file and has a digest of its own. */
export function readDnaManifest(bundlePath: string): DnaManifest {
  return dnaManifestOf(readDnaFiles(bundlePath));
}

/** The files of a bundle's dna/, each a plain file of its own. */
export function readDnaFiles(bundlePath: string): DnaFileBytes[] {
  const root = resolve(bundlePath);
  if (realpathSync(root) !== root)
    throw new DnaLayoutError('link', 'DNA requires a canonical, non-symlink bundle root');
  for (const name of readdirSync(root)) {
    if (strayDnaName(name)) throw new DnaLayoutError('layout', `Refusing legacy or ambiguous DNA entry ${JSON.stringify(name)}`);
  }
  const dir = join(root, 'dna');
  const entry = lstatSync(dir, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) throw new DnaLayoutError('link', 'Refusing linked dna/ directory');
  if (entry && !entry.isDirectory()) throw new DnaLayoutError('layout', 'Expected a real dna/ directory');
  const names = entry ? readdirSync(dir) : [];
  const bad = names.find(name => !filename.test(name));
  if (bad !== undefined) throw new DnaLayoutError('layout', `Expected a unique NN-slug.md in dna/, got ${JSON.stringify(bad)}`);
  return names.map(name => ({ path: 'dna/' + name, bytes: readPlainFile(join(dir, name), 'dna/' + name) }));
}
