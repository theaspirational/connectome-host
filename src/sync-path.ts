import { closeSync, fsyncSync, openSync, statSync } from 'node:fs';

/** Sync a file's data, or the entries of a directory. Windows syncs a file
 *  only through a handle that may write, and can't sync a directory at all:
 *  both are refused with EPERM. There a directory is passed over, as
 *  agent-framework passes it over, and NTFS's own journal keeps its entries. */
export function syncPath(path: string): void {
  const windows = process.platform === 'win32';
  if (windows && statSync(path).isDirectory()) return;
  const fd = openSync(path, windows ? 'r+' : 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
