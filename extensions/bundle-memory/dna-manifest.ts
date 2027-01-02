import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DnaManifest, DnaVerificationResult } from './types.js';

const filename = /^[0-9]{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const domain = 'connectome.bundle-memory.dna.manifest.v1\0';

export class DnaLayoutError extends Error {
  constructor(readonly code: Extract<DnaVerificationResult, { ok: false }>['code'], message: string) {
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
    throw new DnaLayoutError('layout', `Unsupported BOM at ${path}`);
  if (!/^[ \t]*---(?:\s|$)/.test(raw)) return raw;

  // This pilot accepts only a subset of pinned OKFy's duplicate-rejecting
  // PyYAML mapping, not arbitrary YAML. Bun.YAML accepts duplicate keys and
  // unknown tags. Strip only the sample's explicit, flat metadata fields.
  const opener = /^---\r?\n/.exec(raw);
  const unsupported = () => new DnaLayoutError('layout', `Unsupported DNA frontmatter at ${path}`);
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

/** The operator helper and the Host use the same layout and versioned byte encoder.
 * A bundle may have no DNA: with no dna/, or nothing in it, the manifest holds no file and has a digest of its own.
 * No metadata or line-ending normalization takes place before hashing. */
export function readDnaManifest(bundlePath: string): DnaManifest {
  const root = resolve(bundlePath);
  if (realpathSync(root) !== root)
    throw new DnaLayoutError('link', 'DNA requires a canonical, non-symlink bundle root');
  for (const name of readdirSync(root)) {
    const canonical = name.normalize('NFKC').toLowerCase().replace(/[. ]+$/, '');
    if (canonical === 'dna.md' || (canonical === 'dna' && name !== 'dna'))
      throw new DnaLayoutError('layout', `Refusing legacy or ambiguous DNA entry ${JSON.stringify(name)}`);
  }
  const dir = join(root, 'dna');
  const entry = lstatSync(dir, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) throw new DnaLayoutError('link', 'Refusing linked dna/ directory');
  if (entry && !entry.isDirectory()) throw new DnaLayoutError('layout', 'Expected a real dna/ directory');
  const names = entry ? readdirSync(dir).sort() : []; // Canonical ASCII names: byte order, not locale.

  const ordinals = new Set<string>();
  const sha = createHash('sha256').update(domain).update(u32(names.length));
  const files = names.map(name => {
    const order = name.slice(0, 2);
    if (!filename.test(name) || ordinals.has(order))
      throw new DnaLayoutError('layout', `Expected a unique NN-slug.md in dna/, got ${JSON.stringify(name)}`);
    ordinals.add(order);
    const path = 'dna/' + name;
    const bytes = readPlainFile(join(dir, name), path);
    const pathBytes = Buffer.from(path, 'ascii');
    sha.update(u32(pathBytes.length)).update(pathBytes).update(u32(bytes.length)).update(bytes);
    if (!isUtf8(bytes) || bytes.includes(0))
      throw new DnaLayoutError('layout', `Expected UTF-8 Markdown at ${path}`);
    const body = dnaBody(bytes.toString('utf8'), path);
    if (!body.trim()) throw new DnaLayoutError('empty', `Protected DNA at ${path} is empty`);
    return { path, body };
  });
  return { files, text: files.map(file => file.body).join('\n\n'), sha256: sha.digest('hex') };
}
