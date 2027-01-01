import { renameSync } from 'node:fs';

const TRIES_MS = [10, 20, 50, 100, 200, 400, 800, 1_600, 1_600];

/** Rename, as renameSync. Windows refuses a rename while another process, such as an antivirus reading a file that was
 *  just written, has the file open, or a file in the directory. That passes, so there it's tried again for some seconds. */
export function renamePath(from: string, to: string, rename: typeof renameSync = renameSync): void {
  if (process.platform !== 'win32') return rename(from, to);
  for (const wait of TRIES_MS) {
    try {
      return rename(from, to);
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
    Bun.sleepSync(wait);
  }
  rename(from, to);
}
