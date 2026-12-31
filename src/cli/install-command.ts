import { homedir } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import { realOrResolved, writeTextAtomic } from '../update/contract.js';
import { INSTALL_COMMAND, INSTALL_COMMAND_FILE, shellWord } from '../update/install-command-name.js';
import { serviceBun } from '../update/service-bun.js';

export const CLI_IN_RELEASE = ['node_modules', '@animalabs', 'connectome-host', 'src', 'cli', 'connectome.ts'];

/** `current` as an entry file reaches it: the link, or, on Windows, the release that the file `current` names
 *  (contract.ts). */
export function currentLines(platform: NodeJS.Platform = process.platform): string[] {
  return platform !== 'win32' ? ["const current = join(root, 'current');"] : [
    "let current = join(root, 'current');",
    'try {',
    "  current = join(root, readFileSync(current, 'utf-8').trim());",
    '} catch {',
    '}',
  ];
}

/** What cmd.exe and PowerShell run when `connectome` is typed on Windows: the install's command, with the Bun that setup
 *  ran in. cmd.exe reads the file in the machine's old code page, so the user's own directory, whose name may hold other
 *  letters, is written as the variable that names it. */
export function windowsCommandText(bun: string, home: string = homedir()): string {
  const at = bun.toLowerCase().startsWith(home.toLowerCase() + sep) ? bun.slice(home.length) : null;
  const word = (path: string): string => path.replace(/%/g, '%%');
  const run = at !== null ? `%USERPROFILE%${word(at)}` : word(bun);
  return `@"${/^[\x20-\x7e]+$/.test(run) ? run : 'bun.exe'}" "%~dp0${INSTALL_COMMAND_FILE}" %*\r\n`;
}

export function installCommandText(): string {
  return [
    '#!/usr/bin/env bun',
    '// Written by this install\'s setup. Link to it rather than move it: it runs the install it sits in.',
    `import { existsSync,${process.platform === 'win32' ? ' readFileSync,' : ''} realpathSync } from 'node:fs';`,
    "import { dirname, join } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    '',
    'const root = dirname(realpathSync(fileURLToPath(import.meta.url)));',
    ...(process.platform === 'win32' ? ['const word = (path) => `"${path}"`;'] : ["const word = (path) => /^[\\w@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\\\''`)}'`;"]),
    ...currentLines(),
    `const cli = join(current, ${CLI_IN_RELEASE.map((part) => `'${part}'`).join(', ')});`,
    'if (!existsSync(current)) {',
    "  console.error(`connectome: ${root} has no current release: run setup again in ${dirname(root)}, which says how ` +",
    "    'to put it right.');",
    '  process.exit(1);',
    '}',
    'let main;',
    'try {',
    '  ({ main } = await import(cli));',
    "  if (typeof main !== 'function') throw new Error('it has no main to call');",
    '} catch (error) {',
    "  console.error(`connectome: the release this install runs has no connectome command that loads (${cli}): ` +",
    "    `${error instanceof Error ? error.message : error}. If its host still starts, its /update, in the TUI or ` +",
    "    `the Web UI, updates it. If this release is broken, \\`bun ${word(join(root, 'start.js'))} --go-back\\` asks ` +",
    "    'the next start to go back, when a Go back is offered.');",
    '  process.exit(1);',
    '}',
    'process.exit(await main(root, process.argv.slice(2)));',
    '',
  ].join('\n');
}

export function writeInstallCommand(root: string, path: string | undefined = process.env.PATH):
  { path: string; pathLine: string | null } {
  const at = join(root, INSTALL_COMMAND);
  writeTextAtomic(join(root, INSTALL_COMMAND_FILE), installCommandText(), 0o755);
  if (process.platform === 'win32') writeTextAtomic(`${at}.cmd`, windowsCommandText(serviceBun(process.execPath, path ?? '')));
  const real = (dir: string) => {
    try {
      return realOrResolved(dir);
    } catch {
      return resolve(dir);
    }
  };
  const here = real(root);
  const onPath = (path ?? '').split(delimiter).some((dir) => dir !== '' && real(dir) === here);
  const pathLine = process.platform === 'win32' ? `$env:PATH = "${root};$env:PATH"` : `export PATH=${shellWord(root)}:"$PATH"`;
  return { path: at, pathLine: onPath ? null : pathLine };
}
