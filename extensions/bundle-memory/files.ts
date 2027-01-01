/** What the files of the memory and the programs over them need on Windows beside POSIX. The Host has the same for its own (src/sync-path.ts, src/update/rename-path.ts, src/file-owner.ts); this extension imports nothing of it. */
import { chmodSync, closeSync, fsyncSync, openSync, realpathSync, renameSync, statSync, type Stats } from 'node:fs';

const WINDOWS = process.platform === 'win32';

/** On the disk when this returns. Windows syncs a file only through a handle that may write, and a directory not at all: NTFS keeps names in a journal of its own. */
export function syncPath(path: string): void {
  const info = WINDOWS ? statSync(path) : undefined;
  if (info?.isDirectory()) return;
  const readOnly = info !== undefined && !(info.mode & 0o200); // as Git leaves its objects
  if (readOnly) chmodSync(path, 0o600);
  try {
    const fd = openSync(path, WINDOWS ? 'r+' : 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } finally { if (readOnly) chmodSync(path, 0o400); }
}

/** Rename; on Windows again, for some seconds, while another program has a file of it open. */
export function renamePath(from: string, to: string, rename: typeof renameSync = renameSync): void {
  for (let left = WINDOWS ? 100 : 0; ; left--) {
    try {
      return rename(from, to);
    } catch (error) {
      if (!left || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
    Bun.sleepSync(50);
  }
}

/** Whether a directory is this user's alone, as its stat says. Windows' stat says neither: there OKFy, which makes its clones in it, closes it to everybody else itself or refuses it. */
export const isPrivateDirectory = (stat: Stats): boolean => stat.isDirectory() &&
  (WINDOWS || (stat.uid === process.getuid?.() && (stat.mode & 0o7777) === 0o700));

/** What a program needs of the Host's environment to start at all, where it gets one of its own. */
export function programEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
  if (WINDOWS) for (const name of ['SystemRoot', 'SystemDrive', 'TEMP', 'TMP', 'PATHEXT', 'ComSpec']) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return env;
}

/** Whether `top`, as git writes the name of a directory, is the real path `real`: on Windows git writes slashes, and perhaps the drive's letter in the other case. */
export function samePath(top: string, real: string): boolean {
  if (top === real || !WINDOWS) return top === real;
  const own = (path: string) => realpathSync.native(path).toLowerCase();
  return own(top) === own(real);
}
