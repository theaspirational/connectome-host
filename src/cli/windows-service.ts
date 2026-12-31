/**
 * An install's service on Windows. An account that isn't an administrator can't make a Windows service, nor a scheduled
 * task that starts at sign-in, but may have programs of its own started then: the values under its Run key. This install's
 * starts the supervisor (windows-supervisor.ts), which runs the host. So the resident runs while its user is signed in.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SUPERVISED_ENV, writeTextAtomic } from '../update/contract.js';
import { SUPERVISE_FLAG } from '../update/launcher.js';
import type { Ran } from './service-manager.js';
import { Refusal, plain, type ServiceUnit } from './service-unit.js';
import { STOP_ANSWER_WAIT_MS, askSupervisor, type Asked, type SupervisorState } from './windows-supervisor.js';
import type { WindowsUnit } from './windows-unit.js';

const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
/** Where Windows keeps what a person turned off under Startup apps: an odd first byte is off. */
const APPROVED = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
/** The longest command Windows runs from the Run key. */
const RUN_LIMIT = 260;

export interface WindowsOps {
  run(command: string, args: string[]): Ran;
  /** Start a program that outlives this one, in a signed-in user's own environment. */
  start(command: string, args: string[], env: Record<string, string>): string | null;
  ask(unitFile: string, ask: 'state' | 'stop', waitMs?: number): Promise<Asked | null>;
  env: Record<string, string | undefined>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export function windowsOps(): WindowsOps {
  return {
    run: (command, args) => {
      const ran = spawnSync(command, args, { encoding: 'utf-8', windowsHide: true });
      return { status: ran.status, stdout: ran.stdout ?? '', stderr: ran.error?.message ?? ran.stderr ?? '' };
    },
    start: (command, args, env) => {
      const ran = spawnSync(command, args, { env, stdio: 'ignore', windowsHide: true });
      return ran.error !== undefined ? ran.error.message : ran.status === 0 ? null : `exit ${ran.status}`;
    },
    ask: askSupervisor,
    env: process.env,
    sleep: (ms) => Bun.sleep(ms),
    now: () => performance.now(),
  };
}

function starterOf(unit: ServiceUnit): string {
  return unit.file.replace(/\.json$/, '.js');
}

/** What Windows runs at sign-in: a script for its own script host, which opens no window for itself, and none for what it
 *  starts. It is all ASCII, so the script host reads it the same in any code page. */
export function starterText(bun: string, entry: string, unitFile: string): string {
  const command = `"${bun}" --no-env-file "${entry}" ${SUPERVISE_FLAG} "${unitFile}"`;
  if (command.includes('%')) {
    throw new Refusal(`${command} has a % in it, which Windows would read as the name of a variable. Nothing was written. ` +
      'Set this resident up again in a directory whose path has none.');
  }
  const ascii = JSON.stringify(command).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return '// Written by `connectome service install`. Windows runs it when this user signs in.\r\n' +
    `new ActiveXObject("WScript.Shell").Run(${ascii}, 0, false);\r\n`;
}

function scriptHost(env: Record<string, string | undefined>): string {
  return join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'wscript.exe');
}

/** The variables a program has that Windows starts at sign-in, from this one's: those a shell or a program added, such as
 *  a key set in this window alone, would be gone after the next sign-in, so the first start goes without them too. */
export function signInEnv(ops: WindowsOps): Record<string, string> {
  const own = ['ALLUSERSPROFILE', 'APPDATA', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'COMPUTERNAME',
    'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'LOGONSERVER', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
    'PUBLIC', 'SYSTEMDRIVE', 'SYSTEMROOT', 'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'USERNAME', 'USERPROFILE'];
  const names = new Set(own);
  for (const key of ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']) {
    for (const line of ops.run('reg.exe', ['query', key]).stdout.split(/\r?\n/)) {
      const name = /^ {4}(.+?) {4}REG_/.exec(line)?.[1];
      if (name !== undefined) names.add(name.toUpperCase());
    }
  }
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(ops.env)) if (value !== undefined && names.has(name.toUpperCase())) env[name] = value;
  return env;
}

export interface WindowsInstall {
  unit: ServiceUnit;
  bun: string;
  entry: string;
  recipe: string;
  work: string;
  dataDir: string;
  log: string;
}

/** Write the unit, have Windows start it at sign-in, and start it now, in place of the one that runs. */
export async function installWindowsUnit(given: WindowsInstall, say: (line: string) => void, ops: WindowsOps = windowsOps()): Promise<void> {
  const { unit } = given;
  const text: WindowsUnit = {
    v: 1, name: unit.name, argv: [given.bun, given.entry, given.recipe, '--headless'], workingDirectory: given.work,
    dataDir: given.dataDir, log: given.log,
  };
  for (const word of [...text.argv, text.workingDirectory]) plain(word, JSON.stringify(word));
  const starter = starterOf(unit);
  const script = starterText(given.bun, given.entry, unit.file);
  const command = `"${scriptHost(ops.env)}" //B //Nologo //E:JScript "${starter}"`;
  if (command.length > RUN_LIMIT) {
    throw new Refusal(`Windows runs a command of at most ${RUN_LIMIT} characters at sign-in, and this service's would have ` +
      `${command.length}: ${command}. Nothing was written. Set this resident up again in a directory with a shorter name.`);
  }
  const before = await stateOf(unit, ops);
  mkdirSync(dirname(unit.file), { recursive: true });
  writeTextAtomic(unit.file, `${JSON.stringify(text, null, 2)}\n`, 0o600);
  writeTextAtomic(starter, script, 0o600);
  const added = ops.run('reg.exe', ['add', RUN, '/v', unit.name, '/t', 'REG_SZ', '/d', command, '/f']);
  if (added.status !== 0) {
    throw new Refusal(`Windows didn't take this service among the programs it starts at sign-in (reg add ${RUN}): ` +
      `${added.stderr.trim() || `exit ${added.status}`}. ${unit.file} is written, and nothing was started or restarted.`);
  }
  ops.run('reg.exe', ['delete', APPROVED, '/v', unit.name, '/f']);
  say(`Wrote ${unit.file}. Windows starts it each time this user signs in, and it starts the host again whenever that ` +
    `exits with a status other than 0, so the host runs with ${SUPERVISED_ENV}=1.`);
  if (before !== null) await stopWindowsUnit(unit, ops);
  await startWindowsUnit(unit, ops);
  say(before === null ? `Started ${unit.name}.` : `Restarted ${unit.name}.`);
}

async function stateOf(unit: ServiceUnit, ops: WindowsOps): Promise<SupervisorState | null> {
  const asked = await ops.ask(unit.file, 'state');
  if (asked === null) return null;
  if ('state' in asked) return asked.state;
  throw new Refusal(`${unit.name} runs, and this command can't ask it anything: ${'error' in asked ? asked.error : 'its answer isn\'t one'}. ` +
    'Sign out of Windows and in again, then repeat this command.');
}

export async function startWindowsUnit(unit: ServiceUnit, ops: WindowsOps = windowsOps()): Promise<'started' | 'running'> {
  if (await stateOf(unit, ops) !== null) return 'running';
  const failed = ops.start(scriptHost(ops.env), ['//B', '//Nologo', '//E:JScript', starterOf(unit)], signInEnv(ops));
  if (failed !== null) {
    throw new Refusal(`${unit.name} couldn't be started: Windows' script host, ${scriptHost(ops.env)}, didn't run ` +
      `${starterOf(unit)} (${failed}). Where a policy turns the script host off, this service can't run.`);
  }
  for (const until = ops.now() + 20_000; ops.now() < until;) {
    if (await stateOf(unit, ops) !== null) return 'started';
    await ops.sleep(200);
  }
  throw new Refusal(`${unit.name} didn't start within 20 s. Its log may say why. Windows' script host shows no error of its ` +
    `own here: run ${starterOf(unit)} with cscript to see one.`);
}

export async function stopWindowsUnit(unit: ServiceUnit, ops: WindowsOps = windowsOps()): Promise<'asked' | 'ended' | 'stopped'> {
  const asked = await ops.ask(unit.file, 'stop', STOP_ANSWER_WAIT_MS);
  if (asked === null) return 'stopped';
  if (!('stopped' in asked)) throw new Refusal(`${unit.name} couldn't be stopped: ${'error' in asked ? asked.error : 'its answer isn\'t one'}.`);
  // Its pipe is free a moment after it answers, and a start before that would take it for running.
  for (const until = ops.now() + 10_000; ops.now() < until;) {
    if (await ops.ask(unit.file, 'state') === null) return asked.stopped;
    await ops.sleep(100);
  }
  throw new Refusal(`${unit.name} said that it stopped, and still answers.`);
}

export async function removeWindowsUnit(unit: ServiceUnit, ops: WindowsOps = windowsOps()): Promise<void> {
  const removed = ops.run('reg.exe', ['delete', RUN, '/v', unit.name, '/f']);
  if (removed.status !== 0 && ops.run('reg.exe', ['query', RUN, '/v', unit.name]).status === 0) {
    throw new Refusal(`Windows still starts ${unit.name} at sign-in: ${removed.stderr.trim() || `reg delete ended with ${removed.status}`}.`);
  }
  ops.run('reg.exe', ['delete', APPROVED, '/v', unit.name, '/f']);
  await stopWindowsUnit(unit, ops);
  rmSync(starterOf(unit), { force: true });
  rmSync(unit.file, { force: true });
}

/** Whether Windows starts the unit at sign-in: `off` when the person turned it off under Startup apps. */
export function startsAtSignIn(unit: ServiceUnit, ops: WindowsOps = windowsOps()): 'yes' | 'no' | 'off' {
  if (ops.run('reg.exe', ['query', RUN, '/v', unit.name]).status !== 0) return 'no';
  const first = /REG_BINARY\s+([0-9A-F]{2})/i.exec(ops.run('reg.exe', ['query', APPROVED, '/v', unit.name]).stdout)?.[1];
  return first !== undefined && parseInt(first, 16) % 2 === 1 ? 'off' : 'yes';
}

export async function windowsUnitState(unit: ServiceUnit, ops: WindowsOps = windowsOps()):
  Promise<{ runs: boolean; changing: boolean; state: string } | { unasked: string }> {
  try {
    const state = await stateOf(unit, ops);
    if (state === null) return { runs: false, changing: false, state: 'not running' };
    const exit = state.lastExit === null ? '' : `, the host's last exit ${state.lastExit}`;
    return state.host !== null ? { runs: true, changing: false, state: 'running' }
      : { runs: false, changing: true, state: `waiting to start the host again${exit}` };
  } catch (error) {
    return { unasked: error instanceof Error ? error.message : String(error) };
  }
}

/** The pid of the host the unit runs, or null. */
export async function windowsHostPid(unit: ServiceUnit, ops: WindowsOps = windowsOps()): Promise<number | null> {
  return (await stateOf(unit, ops))?.host ?? null;
}
