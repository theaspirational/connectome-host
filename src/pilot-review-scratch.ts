import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, realpathSync, statfsSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

const TMPFS_MAGIC = 0x01021994;
const MAX_BYTES = 16 * 1024;
const MAX_BLOCKS = 64;
const fdPath = (fd: number) => `/proc/self/fd/${fd}`;

function field(value: unknown, key: string | number): unknown {
  return value !== null && typeof value === 'object'
    ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

/** Walk without following user-selected symlinks. Address the final child of
 * the checked directory via its FD, not via a second pathname traversal. */
function openScratchDirectory(path: string): number {
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let fd = openSync('/', flags);
  try {
    for (const part of path.split('/').slice(1).filter(Boolean)) {
      const next = openSync(`${fdPath(fd)}/${part}`, flags);
      closeSync(fd);
      fd = next;
    }
    const stat = fstatSync(fd);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700 ||
        realpathSync(fdPath(fd)) !== path || statfsSync(fdPath(fd)).type !== TMPFS_MAGIC) throw new Error();
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function requireAbsent(path: string): void {
  try { lstatSync(path); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  throw new Error();
}

function save(path: string, text: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 ||
        (stat.mode & 0o7777) !== 0o600 || statfsSync(fdPath(fd)).type !== TMPFS_MAGIC) throw new Error();
    writeFileSync(fd, text, 'utf8');
    closeSync(fd);
  } catch (err) {
    try { closeSync(fd); } catch { }
    try { unlinkSync(path); } catch { }
    throw err;
  }
}

/** Prepare a fresh output on a verified private tmpfs. Recheck the directory
 * identity and create exclusively at write time. Never log the path/content. */
export function preparePilotTmpfsFile(path: string): (text: string) => void {
  if (process.platform !== 'linux' || !path.startsWith('/') || path === '/' ||
      path !== resolve(path) || path.includes('\0')) throw new Error();
  const directory = dirname(path);
  const child = (fd: number) => `${fdPath(fd)}/${basename(path)}`;
  const initial = openScratchDirectory(directory);
  let identity;
  try {
    requireAbsent(child(initial));
    identity = fstatSync(initial, { bigint: true });
  } finally { closeSync(initial); }
  return text => {
    const dir = openScratchDirectory(directory);
    try {
      const current = fstatSync(dir, { bigint: true });
      if (current.dev !== identity.dev || current.ino !== identity.ino) throw new Error();
      save(child(dir), text);
    } finally { closeSync(dir); }
  };
}

/**
 * Best-effort, independent of the screened renderer. Only the normal Pilot's
 * already terminal-matched Native Review branch may call the returned sink.
 * This projects structure, not meaning: echoed secrets in a text string
 * cannot be recognized here. Human screening is mandatory.
 */
export function attachPilotReviewScratch(path: string, htmlPath: string): ((content: unknown) => void) | undefined {
  try {
    if (path === resolve(htmlPath) ||
        path === `${realpathSync(dirname(htmlPath))}/${basename(htmlPath)}`) throw new Error();
    const saveText = preparePilotTmpfsFile(path);

    const strings: string[] = [];
    let bytes = 3; // brackets and trailing newline
    let hasText = false;
    let full = false;
    process.once('exit', code => {
      if (code !== 0 || !hasText) return;
      try {
        saveText(JSON.stringify(strings) + '\n');
      } catch {
        console.error('Pilot Review text could not be saved to a new private tmpfs file.');
      }
    });
    return blocks => {
      if (full) return;
      if (!Array.isArray(blocks)) return;
      if (blocks.length > MAX_BLOCKS) { full = true; return; }
      const round: string[] = [];
      let total = bytes;
      for (let i = 0; i < blocks.length; i++) {
        const block = field(blocks, i);
        if (field(block, 'type') !== 'text') continue;
        const text = field(block, 'text');
        if (typeof text !== 'string') continue;
        // Reject an oversized round whole, without stringifying unbounded
        // input or staging a clipped string that could be mistaken for a reply.
        if (text.length > MAX_BYTES - total) { full = true; return; }
        total += Buffer.byteLength(JSON.stringify(text)) + (strings.length || round.length ? 1 : 0);
        if (total > MAX_BYTES) { full = true; return; }
        round.push(text);
      }
      if (!round.some(text => text.length > 0)) return;
      strings.push(...round);
      hasText = true;
      bytes = total;
    };
  } catch {
    console.error('Pilot Review text disabled: requires a separate new absolute path in an owned 0700 Linux tmpfs directory.');
    return undefined;
  }
}
