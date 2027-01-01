/** The starts of an agent's own builds, and how they ended: a build that keeps ending by itself gives way to the released program. */
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { installRootFromEnv, writeTextAtomic } from '../update/contract.js';
import { releaseHere } from '../update/host.js';
import { bootId } from '../update/launcher.js';
import { isOwnBuild } from './store.js';

interface Run { build: string; pid: number; boot: string | null; at: string; ended?: boolean }

const runsPath = (root: string): string => join(root, 'runs.jsonl');
const KEPT_LINES = 50;
/** A build that the agent has confirmed goes after this many ends of its own within this time. */
export const CRASHES = 3;
export const CRASHES_WITHIN_MS = 30 * 60_000;

function read(root: string): Run[] {
  let text: string;
  try { text = readFileSync(runsPath(root), 'utf-8'); } catch { return []; }
  return text.split('\n').flatMap((line) => {
    try {
      const run = JSON.parse(line) as Run | null;
      return run !== null && typeof run === 'object' && typeof run.build === 'string' ? [run] : [];
    } catch { return []; }
  });
}

export function noteStart(root: string, build: string, now = new Date()): void {
  const lines = [...read(root), { build, pid: process.pid, boot: bootId(), at: now.toISOString() }].slice(-KEPT_LINES);
  writeTextAtomic(runsPath(root), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
}

/** The host's own proper stop. A kill or a crash leaves the start without it. */
export function noteEnd(root: string, build: string, now = new Date()): void {
  appendFileSync(runsPath(root), JSON.stringify({ build, pid: process.pid, boot: bootId(), at: now.toISOString(), ended: true }) + '\n');
}

/** noteEnd for this process, where it runs such a build. */
export function noteProperEnd(): void {
  const root = installRootFromEnv();
  if (root === null) return;
  try {
    const release = releaseHere()?.release;
    if (release !== undefined && isOwnBuild(release)) noteEnd(root, release);
  } catch (error) {
    console.error(`[own-code] The proper end of this host could not be noted: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Whether an error, or what caused it, says that no program would have started here (`notTheProgram`): the agent's own build is not to blame for it. */
export function isNotTheProgram(error: unknown): boolean {
  for (let each = error, left = 5; each !== null && typeof each === 'object' && left > 0; each = (each as { cause?: unknown }).cause, left--) {
    if ((each as { notTheProgram?: unknown }).notTheProgram === true) return true;
  }
  return false;
}

/** How many of the last starts of `build` in this boot ended by themselves, one right after the other, within CRASHES_WITHIN_MS. A proper end begins the count again. */
export function crashes(root: string, build: string, now = new Date()): number {
  const boot = bootId();
  let count = 0;
  for (const run of read(root).reverse()) {
    if (run.ended || run.build !== build || run.boot !== boot || now.getTime() - Date.parse(run.at) > CRASHES_WITHIN_MS) break;
    count++;
  }
  return count;
}
