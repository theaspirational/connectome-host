import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  installWindowsUnit, removeWindowsUnit, signInEnv, starterText, startsAtSignIn, stopWindowsUnit, windowsUnitState,
  type WindowsOps,
} from '../src/cli/windows-service.js';
import { windowsCommandText } from '../src/cli/install-command.js';
import { INSTALL_COMMAND_FILE, shellWord } from '../src/update/install-command-name.js';
import type { SupervisorState } from '../src/cli/windows-supervisor.js';

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fake(options: { running?: boolean; refuseRun?: boolean; approved?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'win-'));
  made.push(dir);
  const unit = { name: 'connectome-x', file: join(dir, 'services', 'connectome-x.json') };
  const run = new Map<string, string>();
  const did: string[] = [];
  let state: SupervisorState | null = options.running ? { supervisor: 1, host: 2, starts: 1, lastExit: null } : null;
  let now = 0;
  const ops: WindowsOps = {
    env: { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\v', Path: 'p', ANTHROPIC_API_KEY: 'only in this window', MINE: 'kept' },
    run: (_command, args) => {
      const [verb, key, , name] = args;
      did.push(`${verb} ${key!.split('\\').at(-1)}`);
      if (verb === 'add') {
        if (options.refuseRun) return { status: 1, stdout: '', stderr: 'ERROR: Access is denied.\r\n' };
        run.set(name!, args[args.indexOf('/d') + 1]!);
      }
      if (verb === 'delete' && key!.endsWith('\\CurrentVersion\\Run')) return { status: run.delete(name!) ? 0 : 1, stdout: '', stderr: '' };
      if (key === 'HKCU\\Environment') return { status: 0, stdout: '\r\nHKEY\r\n    MINE    REG_SZ    kept\r\n    Path    REG_EXPAND_SZ    x\r\n', stderr: '' };
      if (verb === 'query' && key!.includes('StartupApproved')) return { status: 0, stdout: `    x    REG_BINARY    ${options.approved ?? '02'}0000\r\n`, stderr: '' };
      if (verb === 'query') return { status: run.has(name ?? '') ? 0 : 1, stdout: '', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
    start: (command, args, env) => {
      did.push('start');
      expect(command).toBe(join('C:\\Windows', 'System32', 'wscript.exe'));
      expect(args.at(-1)).toBe(unit.file.replace('.json', '.js'));
      expect(env).toEqual({ USERPROFILE: 'C:\\Users\\v', SystemRoot: 'C:\\Windows', Path: 'p', MINE: 'kept' });
      state = { supervisor: 3, host: 4, starts: 1, lastExit: null };
      return null;
    },
    ask: async (_file, ask) => {
      if (state === null) return null;
      if (ask === 'state') return { state };
      did.push('stop');
      state = null;
      return { stopped: 'asked' };
    },
    sleep: async (ms) => { now += ms; },
    now: () => now,
  };
  const given = { unit, bun: 'C:\\b\\bun.exe', entry: 'C:\\w\\connectome-host\\start.js', recipe: 'C:\\w\\r.json', work: 'C:\\w', dataDir: 'C:\\w\\data', log: 'C:\\w\\logs\\agent.log' };
  return { unit, run, did, ops, given };
}

test('install writes the unit, has Windows start it at sign-in, and starts it', async () => {
  const f = fake();
  await installWindowsUnit(f.given, () => {}, f.ops);
  expect(JSON.parse(readFileSync(f.unit.file, 'utf-8'))).toEqual({
    v: 1, name: 'connectome-x', argv: ['C:\\b\\bun.exe', 'C:\\w\\connectome-host\\start.js', 'C:\\w\\r.json', '--headless'],
    workingDirectory: 'C:\\w', dataDir: 'C:\\w\\data', log: 'C:\\w\\logs\\agent.log',
  });
  expect(f.run.get('connectome-x')).toBe(`"${join('C:\\Windows', 'System32', 'wscript.exe')}" //B //Nologo //E:JScript "${f.unit.file.replace('.json', '.js')}"`);
  expect(f.did).toEqual(['add Run', 'delete Run', 'query Environment', 'query Environment', 'start']);
  expect(await windowsUnitState(f.unit, f.ops)).toEqual({ runs: true, changing: false, state: 'running' });
});

test('install again stops the one that runs before it starts the new one', async () => {
  const f = fake({ running: true });
  await installWindowsUnit(f.given, () => {}, f.ops);
  expect(f.did.filter((each) => each === 'stop' || each === 'start')).toEqual(['stop', 'start']);
});

test('where Windows refuses the entry, install says so and starts nothing', async () => {
  const f = fake({ refuseRun: true });
  await expect(installWindowsUnit(f.given, () => {}, f.ops)).rejects.toThrow('Access is denied');
  expect(f.did).not.toContain('start');
});

test('remove stops the service and leaves nothing of it', async () => {
  const f = fake();
  await installWindowsUnit(f.given, () => {}, f.ops);
  await removeWindowsUnit(f.unit, f.ops);
  expect(f.run.size).toBe(0);
  expect(existsSync(f.unit.file) || existsSync(f.unit.file.replace('.json', '.js'))).toBe(false);
  expect(await stopWindowsUnit(f.unit, f.ops)).toBe('stopped');
});

test('a service that the person turned off under Startup apps is told apart from one that starts', async () => {
  for (const [approved, starts] of [['02', 'yes'], ['06', 'yes'], ['03', 'off']] as const) {
    const f = fake({ approved });
    expect(startsAtSignIn(f.unit, f.ops)).toBe('no');
    await installWindowsUnit(f.given, () => {}, f.ops);
    expect(startsAtSignIn(f.unit, f.ops)).toBe(starts);
  }
});

test('the first start has the variables of a sign-in, not those of this window alone', () => {
  expect(Object.keys(signInEnv(fake().ops)).sort()).toEqual(['MINE', 'Path', 'SystemRoot', 'USERPROFILE']);
});

test('the starter is ASCII whatever the paths hold, and a path with a % is refused', () => {
  const text = starterText('C:\\Users\\Василь\\bun.exe', 'C:\\w\\start.js', 'C:\\u.json');
  expect(text).toMatch(/^[\x00-\x7f]*$/);
  const command = JSON.parse(/Run\((".*"), 0, false\)/.exec(text)![1]!) as string;
  expect(command).toBe('"C:\\Users\\Василь\\bun.exe" --no-env-file "C:\\w\\start.js" --supervise "C:\\u.json"');
  expect(() => starterText('C:\\100%\\bun.exe', 'a', 'b')).toThrow('has a %');
});

test('words are quoted as Windows\' shells read them', () => {
  expect(shellWord('C:\\w\\connectome', 'win32')).toBe('C:\\w\\connectome');
  expect(shellWord('C:\\My Agent\\connectome', 'win32')).toBe('"C:\\My Agent\\connectome"');
  expect(shellWord('a b', 'linux')).toBe("'a b'");
});

test('the install\'s command names Bun without letters that cmd.exe would misread', () => {
  if (process.platform === 'win32') {
    expect(windowsCommandText('C:\\Users\\Василь\\.bun\\bin\\bun.exe', 'C:\\Users\\Василь')).toBe(`@"%USERPROFILE%\\.bun\\bin\\bun.exe" "%~dp0${INSTALL_COMMAND_FILE}" %*\r\n`);
  }
  expect(windowsCommandText('D:\\Програми\\bun.exe', 'C:\\Users\\v')).toBe(`@"bun.exe" "%~dp0${INSTALL_COMMAND_FILE}" %*\r\n`);
  expect(windowsCommandText('D:\\b\\bun.exe', 'C:\\Users\\v')).toBe(`@"D:\\b\\bun.exe" "%~dp0${INSTALL_COMMAND_FILE}" %*\r\n`);
});
