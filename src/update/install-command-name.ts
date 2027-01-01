import { join } from 'node:path';

export const INSTALL_COMMAND = 'connectome';

/** The file that holds the command: itself, or, on Windows, the script that `connectome.cmd` runs. Windows' shells find the
 *  .cmd by the bare name only where no file has that name. */
export const INSTALL_COMMAND_FILE = process.platform === 'win32' ? `${INSTALL_COMMAND}.mjs` : INSTALL_COMMAND;

/** A word as a shell takes it: a POSIX shell, or, on Windows, both PowerShell and cmd.exe, neither of which ends a word
 *  at a backslash. No path there holds a `"`. PowerShell runs a quoted command only after `&`, which installCommandAt writes, since
 *  it's the shell a Windows terminal opens. */
export function shellWord(word: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return /^[\w@%+=:,./\\~-]+$/.test(word) ? word : `"${word}"`;
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** This install's command as it's typed. */
export function installCommandAt(root: string): string {
  const word = shellWord(join(root, INSTALL_COMMAND));
  return word.startsWith('"') ? `& ${word}` : word;
}

/** A command as it's typed to run with a data directory given. */
export function withDataDir(dataDir: string, command: string): string {
  return process.platform === 'win32' ? `$env:DATA_DIR = "${dataDir}"; ${command}`
    : `DATA_DIR=${shellWord(dataDir)} ${command}`;
}
