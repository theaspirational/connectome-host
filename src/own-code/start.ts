/**
 * The start of a host whose agent may change its own code:
 *
 *   bun <released app>/src/own-code/start.ts <on|off> <own-code folder> [host arguments…]
 *
 * The installer runs it from the released program, in place of src/index.ts; in an install that updates itself, the launcher does
 * (update/launcher.ts), once it has decided which release starts, and the folder is in that install. It decides which program starts, the released one
 * or a build of the agent's, and becomes it. It goes back to the released program, with the conversation as it is now, when the
 * agent's build can't be trusted or used any more: a new release is installed, its files changed after the approval, it ended
 * by itself before the agent confirmed it or CRASHES times after, the person or the agent asked, or the setting is off.
 * A switch that was cut off is finished first, by the updater (update/launcher.ts), whatever this decides.
 */
import { existsSync, readdirSync, rmdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  appendJournal, INSTALL_ROOT_ENV, installPaths, installRootFromEnv, ITEM_UPDATE_DIR, itemSetAsideDir, OUTER_ROOT_ENV, OWN_CODE_ROOT_ENV, lastCopy, moveCurrent, readCurrent, readJournal, readMark, readRecord, SUPERVISED_ENV, unfinishedTrial, type Mark,
} from '../update/contract.js';
import { removeFile, removeTree } from '../update/data-swap.js';
import { decide, itemStagingDir, launch, machineOps, takeLock, type LauncherOps } from '../update/launcher.js';
import { readTrialLog } from '../update/trial-log.js';
import { crashes, CRASHES, noteStart } from './runs.js';
import { dropBack, dropRequest, forget, isKeptBuild, isOwnBuild, NEW_RELEASE, ownBuildProblem, prepareRoot, prune, readBack, readRequest, RELEASED, visible, writeLast, type Back } from './store.js';

/** Why `build` gives way to the released program at this start, or null. */
export function givesWay(root: string, build: string, on: boolean, now = new Date()): Omit<Back, 'v' | 'at'> | null {
  const asked = readBack(root);
  if (!on) return { why: 'the person turned this ability off', by: 'person' };
  if (asked !== null) return { why: asked.why, by: asked.by };
  const problem = ownBuildProblem(root, build);
  if (problem !== null) return { why: problem, by: 'host' };
  const ended = crashes(root, build, now);
  if (isKeptBuild(root, build) ? ended >= CRASHES : ended > 0) {
    return { why: ended === 1 ? 'it ended by itself before you confirmed it' : `it ended by itself ${ended} times in a row`, by: 'host' };
  }
  return null;
}

/** Settles which program `current` names, before the updater's own decision. The caller holds the lock. */
export async function settle(root: string, on: boolean, ops: LauncherOps): Promise<void> {
  const paths = installPaths(root), now = ops.now();
  if (!existsSync(paths.current) && readCurrent(root) === null) moveCurrent(root, RELEASED);
  let mark: Mark | null = null;
  try { mark = readRecord<Mark>(paths.mark, 'mark'); } catch { /* the updater says what is wrong with it */ }
  if (mark !== null && isOwnBuild(mark.to) && mark.to !== readCurrent(root)) {
    const asked = readBack(root), why = !on ? 'the person turned this ability off' : asked?.why ?? ownBuildProblem(root, mark.to);
    if (why !== null) {
      removeFile(paths.mark);
      writeLast(root, { v: 1, build: mark.to, why, at: now.toISOString(), by: !on ? 'person' : asked?.by ?? 'host' });
      ops.report(`[own-code] ${mark.to} doesn't start: ${why}.`);
    }
  }
  const request = readRequest(root);
  // Once the switch is marked, its outcome is the updater's. Before that, a yes outlives a cut.
  if (request !== null && (!on || request.build === mark?.to || ownBuildProblem(root, request.build) === NEW_RELEASE)) dropRequest(root);
  const current = readCurrent(root)!;
  if (isOwnBuild(current)) {
    const way = givesWay(root, current, on, now);
    if (way !== null) {
      // What a cut left half done with the data is finished before anything else starts on it, and no other switch is begun.
      if (mark !== null && mark.to !== current) removeFile(paths.mark);
      await decide(root, ops);
      const from = readCurrent(root)!;
      if (from !== RELEASED) {
        // The line first: it ends a trial whose own line got lost, so that no later start takes the data back to its copy.
        appendJournal(root, { at: now.toISOString(), step: 'commit', from, to: RELEASED, outcome: 'ok', reason: way.why });
        moveCurrent(root, RELEASED);
      }
      forget(root, current);
      writeLast(root, { v: 1, build: current, at: now.toISOString(), ...way });
      ops.report(`[own-code] Back to the released program from ${current}: ${way.why}. The conversation stays as it is now.`);
    }
  }
  dropBack(root);
  try {
    prune(root, mark?.to ?? null);
    sweep(root);
  } catch (error) {
    ops.report(`[own-code] What earlier builds left stays for now: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The copy of the data and what a fallback set aside serve a switch until it has ended. The updater keeps them for a way back by hand, which an own build never needs, and they are as large as the conversation. */
function sweep(root: string): void {
  const paths = installPaths(root), lines = readJournal(root);
  if (unfinishedTrial(lines, readCurrent(root)) !== null || readMark(root) !== null) return;
  const label = lastCopy(root);
  // By the marks of this folder's own switches: the data holds what those of the install set aside too.
  const marks = new Set(lines.flatMap(({ mark }) => mark === undefined ? [] : [mark]));
  for (const { path } of label?.items ?? []) {
    for (const mark of marks) for (const area of [itemSetAsideDir(path, mark), itemStagingDir(path, mark)]) for (const suffix of ['', '.tmp', '.filling', '.emptying']) removeTree(area + suffix);
    for (const dir of [join(path, ITEM_UPDATE_DIR, 'set-aside'), join(path, ITEM_UPDATE_DIR, 'staging'), join(path, ITEM_UPDATE_DIR)]) if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
  }
  removeTree(paths.setAside);
  removeTree(paths.copy);
}

/** The switch into a build that this start carries on or ends. */
function standing(root: string): Mark | null {
  try {
    const mark = readRecord<Mark>(installPaths(root).mark, 'mark');
    return mark !== null && isOwnBuild(mark.to) && mark.to !== readCurrent(root) ? mark : null;
  } catch {
    return null;
  }
}

/** Why the switch under `mark` came to nothing, from the updater's journal, with the last lines of a build that ended on trial. */
function whyNot(root: string, mark: Mark): string {
  const line = readJournal(root).filter((each) => each.mark === mark.id && (each.step === 'fallback' || each.outcome !== 'ok')).at(-1);
  if (line === undefined) return 'the switch to it did not go ahead';
  if (line.step !== 'fallback') return `the switch to it did not go ahead: ${line.reason ?? 'it gave no reason'}`;
  let log: string[] | null = null;
  try { log = readTrialLog(root, line); } catch { /* the service's log has them */ }
  return `it ended before it was ready${log === null || log.length === 0 ? ', and what it printed is only in the log of the service' : `. Its last lines:\n${visible(log.slice(-15).join('\n')).slice(-2_000)}`}`;
}

async function main(): Promise<void> {
  const [setting, folder, ...argv] = process.argv.slice(2), on = setting === 'on';
  if (!folder || (!on && setting !== 'off')) throw new Error('usage: start.ts <on|off> <own-code folder> [host arguments]');
  const app = resolve(import.meta.dir, '..', '..'), root = resolve(folder), ops = machineOps(), outer = installRootFromEnv();
  prepareRoot(root, app, ops.dataDir());
  takeLock(root, ops);
  await settle(root, on, ops);
  const wanted = standing(root);
  // The installer's service starts the host again after any end but a proper stop, which a switch needs.
  if (argv.includes('--headless')) process.env[SUPERVISED_ENV] = '1';
  await launch(root, argv, ({ release }) => {
    if (wanted !== null && release !== wanted.to) writeLast(root, { v: 1, build: wanted.to, at: ops.now().toISOString(), by: 'host', why: whyNot(root, wanted) });
    // The released program commits in the install that it is a release of, and a build of the agent's here.
    if (!isOwnBuild(release)) return outer === null ? undefined : { [INSTALL_ROOT_ENV]: outer, [OWN_CODE_ROOT_ENV]: root };
    const env = outer === null ? undefined : { [OUTER_ROOT_ENV]: outer };
    noteStart(root, release);
    if (isKeptBuild(root, release)) return env;
    // Beside the host, in the released program: whatever the build does, this one goes back unless the agent confirms it.
    Bun.spawn([process.execPath, ...process.execArgv, join(dirname(import.meta.path), 'watch.ts'), root, release, String(process.pid)],
      { cwd: root, env: { PATH: '/usr/bin:/bin' }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref();
    return env;
  });
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(`[own-code] Nothing started: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
