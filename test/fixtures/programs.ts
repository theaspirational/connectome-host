import { execFileSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';

/** Where the programs of a test are, for an environment that has nothing else of the machine's: on Windows wherever they were installed, and what any program there needs to start. */
export const PROGRAMS: Record<string, string> = process.platform !== 'win32' ? { PATH: '/usr/bin:/bin' }
  : Object.fromEntries(['PATH', 'SystemRoot', 'SystemDrive', 'TEMP', 'TMP', 'PATHEXT', 'ComSpec'].map(name => [name, process.env[name] ?? '']));
/** The machine's Python, whose standard library is all that the stand-ins for OKFy need. */
export const PYTHON = process.platform !== 'win32' ? '/usr/bin/python3' : Bun.which('python') ?? 'python';

/** What a process that was killed reports: Windows has no signals, and names none. */
export const KILLED = process.platform !== 'win32' ? 'SIGKILL' : null;

/** A program at `path` that is `command` with these arguments before its own. Windows runs no script by its first line: there it is a launcher as pip makes them, `path`.exe, which ends its Python with itself. */
export function program(path: string, command: string, ...args: string[]): void {
  if (process.platform !== 'win32') {
    writeFileSync(path, `#!/bin/sh\nexec ${[command, ...args].map(word => `'${word}'`).join(' ')} "$@"\n`, { mode: 0o755 });
    chmodSync(path, 0o755);
    return;
  }
  const python = /python[^\\/]*$/i.test(command), at = args.findIndex(word => word !== '-B');
  const run = !python ? `import subprocess; sys.exit(subprocess.call([*${JSON.stringify([command, ...args])}, *sys.argv[1:]]))`
    : args[at] === '-m' ? `import runpy; sys.argv[1:1] = ${JSON.stringify(args.slice(at + 2))}; runpy.run_module(${JSON.stringify(args[at + 1])}, run_name='__main__', alter_sys=True)`
      : `import runpy; sys.argv[1:1] = ${JSON.stringify(args.slice(at + 1))}; runpy.run_path(${JSON.stringify(args[at])}, run_name='__main__')`;
  execFileSync(python ? command : PYTHON, ['-c', `import io, platform, sys, zipfile
from pathlib import Path
import pip._vendor.distlib as distlib
code = io.BytesIO()
with zipfile.ZipFile(code, 'w') as archive: archive.writestr('__main__.py', sys.argv[2])
stub = Path(distlib.__file__).with_name('t64-arm.exe' if platform.machine() == 'ARM64' else 't64.exe').read_bytes()
Path(sys.argv[1]).write_bytes(stub + b'#!"' + sys.executable.encode() + b'" -B\\n' + code.getvalue())`, `${path}.exe`, `import sys; sys.dont_write_bytecode = True; ${run}`], { stdio: ['ignore', 'inherit', 'inherit'] });
}

/** A program at `path` that is this JavaScript, run by the Bun of the tests. */
export function script(path: string, source: string): void {
  if (process.platform !== 'win32') return writeFileSync(path, `#!${process.execPath}\n${source}`, { mode: 0o700 });
  writeFileSync(`${path}.mjs`, source);
  program(path, process.execPath, `${path}.mjs`);
}

/** A path as it stands between the quotes of a JSON text. */
export const inJson = (path: string): string => JSON.stringify(path).slice(1, -1);
