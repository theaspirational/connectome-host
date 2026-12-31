import { join } from 'node:path';

export const INSTALL_COMMAND = 'connectome';

/** A word as a shell takes it: a POSIX shell, or, on Windows, both PowerShell and cmd.exe, neither of which ends a word
 *  at a backslash. No path there holds a `"`. PowerShell runs a quoted command only after `&`. */
export function shellWord(word: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return /^[\w@%+=:,./\\~-]+$/.test(word) ? word : `"${word}"`;
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

export function installCommandAt(root: string): string {
  return shellWord(join(root, INSTALL_COMMAND));
}
