/**
 * Stands beside a host that runs a build the agent has not confirmed yet:  watch.ts <own-code folder> <build> <pid of the host>
 *
 * It runs from the released program. Where the agent hasn't called `keep` in CONFIRM_MS, it asks for the released program and,
 * if the host doesn't stop for that, ends it; the service starts it again, and start.ts goes back. So a build that starts and
 * then can't think, call a tool or stop is left too. The time is counted while the computer is awake.
 */
import { setTimeout as wait } from 'node:timers/promises';
import { installPaths, readRecord, type LockRecord } from '../update/contract.js';
import { bootId } from '../update/launcher.js';
import { askBack, isKeptBuild, readBack } from './store.js';

export const CONFIRM_MS = 15 * 60_000;
const STOP_MS = 60_000;
const STEP_MS = 1_000;

/** Whether the host that holds this install is still the process `pid`. The lock outlives its host, so one of another boot says nothing. */
export function runs(root: string, pid: number): boolean {
  try {
    process.kill(pid, 0);
    const lock = readRecord<LockRecord>(installPaths(root).lock, 'lock');
    return lock?.pid === pid && lock.bootId === bootId();
  } catch {
    return false;
  }
}

/** Whether `pid` runs a program of this folder, as far as the system says. Its number may belong to another program by now. */
function isItsHost(root: string, pid: number): boolean {
  const run = Bun.spawnSync(['/bin/ps', '-ww', '-o', 'args=', '-p', String(pid)], { env: { LC_ALL: 'C' }, stdout: 'pipe', stderr: 'ignore' });
  return run.exitCode !== 0 || run.stdout.toString().includes(root);
}

/** Waits for the host to stop, as back.json asks it to, and ends it where it doesn't. Whether it had to. */
export async function endHost(root: string, pid: number, patience: number): Promise<boolean> {
  for (let waited = 0; waited < patience; waited += STEP_MS) {
    if (!runs(root, pid)) return false;
    await wait(STEP_MS);
  }
  if (!runs(root, pid) || !isItsHost(root, pid)) return false;
  process.kill(pid, 'SIGKILL');
  return true;
}

export async function watch(root: string, build: string, pid: number, times = { confirm: CONFIRM_MS, stop: STOP_MS }): Promise<'kept' | 'gone' | 'stopped' | 'ended'> {
  // The agent's own way back waits for the end of its turn, and has the whole time for that.
  const asked = (): boolean => { const back = readBack(root); return back !== null && back.by !== 'agent'; };
  for (let waited = 0; waited < times.confirm && !asked(); waited += STEP_MS) {
    if (isKeptBuild(root, build)) return 'kept';
    if (!runs(root, pid)) return 'gone';
    await wait(STEP_MS);
  }
  if (isKeptBuild(root, build)) return 'kept';
  if (!runs(root, pid)) return 'gone';
  if (readBack(root) === null) askBack(root, `it was not confirmed within ${Math.round(times.confirm / 60_000)} minutes`, 'host');
  return await endHost(root, pid, times.stop) ? 'ended' : 'stopped';
}

if (import.meta.main) {
  const [root, build, pid] = process.argv.slice(2);
  await watch(root!, build!, Number(pid));
}
