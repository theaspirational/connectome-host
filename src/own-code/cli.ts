/**
 * The person's side of an agent's own code, for the installer's command. Runs from the released program:
 *
 *   cli.ts <own-code folder> show              what runs and what waits, as JSON
 *   cli.ts <own-code folder> approve <build>   the yes to that build; the host takes it from there
 *   cli.ts <own-code folder> refuse <build>    takes the build out of the wait, also after a yes that hasn't come to a restart
 *   cli.ts <own-code folder> back              the released program again, now; waits until the host has stopped for it
 *
 * What the agent wrote reaches the terminal with its control characters spelled out (store.ts, visible).
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { installPaths, readCurrent, readRecord, type LockRecord } from '../update/contract.js';
import { approve, askBack, diffOf, dropRequest, forget, isApproved, isKeptBuild, isOwnBuild, OwnCodeRefusal, readLast, readRequest, readSeal, sealProblem, visible } from './store.js';
import { endHost, runs } from './watch.js';

/** How long a host gets to stop by itself: it looks for the request every 2 seconds, and a turn may be under way. */
const STOP_MS = 30_000;

/** What a build changes; nothing where that can't be shown any more. */
interface Change { changed: string[]; diff: string }
export interface Shown {
  running: 'release' | { build: string; why: string; kept: boolean } & Change;
  /** `problem` says why this build can't run any more. */
  waiting: { build: string; at: string; why: string; problem: string | null } & Change | null;
  /** The build that has a yes, and that the host is about to start. */
  starting: string | null;
  last: { build: string; at: string; why: string } | null;
}

export function show(root: string): Shown {
  const current = existsSync(installPaths(root).install) ? readCurrent(root) : null, request = readRequest(root), last = readLast(root);
  const approved = request !== null && isApproved(root, request.build), why = (build: string): string => visible(readSeal(root, build)?.why ?? '');
  const problem = request === null ? null : sealProblem(root, request.build);
  const change = (build: string, wrong = sealProblem(root, build)): Change => wrong === null ? diffOf(root, build) : { changed: [], diff: '' };
  return {
    running: current !== null && isOwnBuild(current) ? { build: current, why: why(current), kept: isKeptBuild(root, current), ...change(current) } : 'release',
    waiting: request === null || approved ? null : {
      build: request.build, at: request.at, why: why(request.build), problem, ...change(request.build, problem),
    },
    starting: approved ? request.build : null,
    last: last === null ? null : { build: last.build, at: last.at, why: visible(last.why) },
  };
}

const waiting = (root: string, build: string | undefined): string => {
  if (build === undefined || readRequest(root)?.build !== build) throw new OwnCodeRefusal('That build doesn\'t wait any more. Look again at what does.');
  return build;
};

/** Takes the build that waits out, with a yes that it may have. Its name, or null. */
function drop(root: string): string | null {
  const build = readRequest(root)?.build ?? null;
  dropRequest(root);
  if (build !== null) forget(root, build);
  return build;
}

/** What `back` did: how the host got there, and the build that waited and doesn't any more. */
export interface Returned { how: 'released already' | 'went back' | 'at the next start'; dropped: string | null }

/** Asks for the released program, and waits for the host to stop for it. A host that is about to switch into a build leaves that. */
export async function back(root: string, patience = STOP_MS): Promise<Returned> {
  const dropped = drop(root);
  askBack(root, 'the person asked for it', 'person');
  const current = readCurrent(root);
  if (current === null || !isOwnBuild(current)) return { how: 'released already', dropped };
  const pid = readRecord<LockRecord>(installPaths(root).lock, 'lock')?.pid;
  if (pid === undefined || !runs(root, pid)) return { how: 'at the next start', dropped };
  await endHost(root, pid, patience);
  return { how: 'went back', dropped };
}

if (import.meta.main) {
  const [folder, action, build] = process.argv.slice(2);
  try {
    if (folder === undefined) throw new OwnCodeRefusal('usage: cli.ts <own-code folder> <show|approve|refuse|back> [build]');
    const root = resolve(folder);
    switch (action) {
      case 'show': console.log(JSON.stringify(show(root))); break;
      case 'approve': approve(root, waiting(root, build), 'person'); break;
      case 'refuse': waiting(root, build); drop(root); break;
      case 'back': console.log(JSON.stringify(await back(root))); break;
      default: throw new OwnCodeRefusal(`There is no ${action}.`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
