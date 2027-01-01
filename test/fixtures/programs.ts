/** Where the programs of a test are, for an environment that has nothing else of the machine's: on Windows wherever they were installed, and what any program there needs to start. */
export const PROGRAMS: Record<string, string> = process.platform !== 'win32' ? { PATH: '/usr/bin:/bin' }
  : Object.fromEntries(['PATH', 'SystemRoot', 'SystemDrive', 'TEMP', 'TMP', 'PATHEXT', 'ComSpec'].map(name => [name, process.env[name] ?? '']));
/** The machine's Python, whose standard library is all that the stand-ins for OKFy need. */
export const PYTHON = process.platform !== 'win32' ? '/usr/bin/python3' : Bun.which('python') ?? 'python';
