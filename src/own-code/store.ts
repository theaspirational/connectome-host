/**
 * An agent's own code: a copy of the Host, agent-framework and context-manager that the agent may change, and the sealed
 * builds made from it. The released program is never touched. Everything here is in one folder, `<root>/own-code`, which
 * is at the same time an install root of the Host's own updater (update/launcher.ts). Its releases are `release`, a
 * pointer to the released program, and `own-<digest>`, one per sealed build. So a switch to a build takes the updater's
 * copy of the data, its trial, its commit and its fallback, and is as safe against a cut as an update is.
 *
 *   source/            the working copy, the agent's to change (PARTS)
 *   releases/own-…/    sealed builds: app/ (the program), sealed.json, was/ (the released text of each changed file)
 *   request.json       the build that waits for the person's yes
 *   approved/, kept/   one file per build: the yes to it (the person's, or the agent's own where nobody has to be asked), and
 *                      the agent's word that it works
 *   back.json          asks the next start for the released program, and says why
 *   last.json          how the last return to the released program came about, for the agent and the person
 *   runs.jsonl         each start of an own build, and its proper end (runs.ts)
 *
 * What decides at a start (start.ts) runs from the released program, whose bytes its installer checks. Nothing that a build
 * holds takes part in leaving it.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ContractError, installPaths, installRootFromEnv, OWN_CODE_ROOT_ENV, readCurrent, releaseDir, writeJsonAtomic, writeTextAtomic } from '../update/contract.js';
import { makeDirs, removeTree, syncPath } from '../update/data-swap.js';
import { RELEASE_HOST_FILE, releaseHostDir } from '../update/launcher.js';

/** The released program's name among the releases. */
export const RELEASED = 'release';
const BUILD = /^own-[0-9a-f]{16}$/;
export const isOwnBuild = (release: string): boolean => BUILD.test(release);

/** What the agent may change: each folder of the working copy, and where the program has it. */
export const PARTS: ReadonlyArray<readonly [source: string, app: string]> = [
  ['host/src', 'src'],
  ['host/extensions', 'extensions'],
  ['agent-framework/src', join('node_modules', '@animalabs', 'agent-framework', 'src')],
  ['context-manager/src', join('node_modules', '@animalabs', 'context-manager', 'src')],
];

/**
 * What stays as released in every build: the approval, the switch and the way back, the stop that the service starts again, and
 * the checks of a start. The way back doesn't run from a build anyway; this keeps a build from telling the released program
 * something untrue about itself by accident. Paths of the working copy; one that ends in `/` is a folder.
 */
export const KEPT_PARTS: readonly string[] = [
  'host/src/own-code/', 'host/src/update/', 'host/src/backup/', 'host/src/cli/', 'host/src/modules/own-code-module.ts',
  'host/src/self-restart.ts', 'host/src/sync-path.ts', 'host/src/start-framework.ts', 'host/src/headless-stamp.ts', 'host/src/headless-console.ts', 'host/src/web/update-text.ts', 'host/src/bun-floor-check.ts', 'host/src/bun-floor.ts',
  'host/extensions/bundle-memory/scripts/',
];
const isKept = (path: string): boolean => KEPT_PARTS.some((kept) => kept.endsWith('/') ? path.startsWith(kept) : path === kept);

const MAX_FILES = 6_000;
const MAX_FILE_BYTES = 8 * 2 ** 20;
const MAX_BYTES = 96 * 2 ** 20;

/** Why something the agent or the person asked for wasn't done, in words for them. */
export class OwnCodeRefusal extends Error {}

export const sourceDir = (root: string): string => join(root, 'source');
/** The folder is there from the first start on, as a mount; `copy` fills it. */
const hasSource = (root: string): boolean => there(sourceDir(root)) && readdirSync(sourceDir(root)).length > 0;
const requestPath = (root: string): string => join(root, 'request.json');
const backPath = (root: string): string => join(root, 'back.json');
const lastPath = (root: string): string => join(root, 'last.json');
export const buildApp = (root: string, build: string): string => join(releaseDir(root, build), 'app');
const sealPath = (root: string, build: string): string => join(releaseDir(root, build), 'sealed.json');
const wasDir = (root: string, build: string): string => join(releaseDir(root, build), 'was');

/** The released program of this install. */
export const releasedApp = (root: string): string => releaseHostDir(root, RELEASED);

export interface Seal {
  v: 1;
  /** The digest of the released program that it was made from (programDigest). */
  base: string;
  /** What the change is for, in the agent's words. */
  why: string;
  at: string;
  /** The files that differ from the released ones, as paths of the working copy. */
  changed: string[];
}
export interface Request { v: 1; build: string; at: string }
export interface Back { v: 1; why: string; at: string; by: 'person' | 'agent' | 'host' }
export interface Last extends Back { build: string; told?: boolean }
interface Yes { v: 1; at: string; by: 'person' | 'agent' }

function readJson<T extends { v: 1 }>(path: string): T | null {
  try {
    const value = JSON.parse(readFileSync(path, 'utf-8')) as T | null;
    return value !== null && typeof value === 'object' && value.v === 1 ? value : null;
  } catch {
    return null;
  }
}
const remove = (path: string): void => rmSync(path, { force: true });
const there = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

export const readSeal = (root: string, build: string): Seal | null => readJson<Seal>(sealPath(root, build));
export const readRequest = (root: string): Request | null => readJson<Request>(requestPath(root));
export const dropRequest = (root: string): void => remove(requestPath(root));
export const readBack = (root: string): Back | null => readJson<Back>(backPath(root));
export const dropBack = (root: string): void => remove(backPath(root));
export const askBack = (root: string, why: string, by: Back['by'], now = new Date()): void =>
  writeJsonAtomic(backPath(root), { v: 1, why, at: now.toISOString(), by } satisfies Back);
export const readLast = (root: string): Last | null => readJson<Last>(lastPath(root));
export const writeLast = (root: string, last: Last): void => writeJsonAtomic(lastPath(root), last);

const yesPath = (root: string, kind: 'approved' | 'kept', build: string): string => join(root, kind, build);
export const isApproved = (root: string, build: string): boolean => readJson<Yes>(yesPath(root, 'approved', build)) !== null;
export const isKeptBuild = (root: string, build: string): boolean => readJson<Yes>(yesPath(root, 'kept', build)) !== null;
function sayYes(root: string, kind: 'approved' | 'kept', build: string, by: Yes['by'], now: Date): void {
  makeDirs(join(root, kind), 0o700);
  writeJsonAtomic(yesPath(root, kind, build), { v: 1, at: now.toISOString(), by } satisfies Yes);
}
export const approve = (root: string, build: string, by: Yes['by'], now = new Date()): void => sayYes(root, 'approved', build, by, now);
export const keep = (root: string, build: string, now = new Date()): void => sayYes(root, 'kept', build, 'agent', now);
/** A build that was left or is submitted again needs both words anew. */
export function forget(root: string, build: string): void {
  for (const kind of ['approved', 'kept'] as const) remove(yesPath(root, kind, build));
}

/** The own-code folder of the host that runs, where it was started through start.ts; and null in any other. */
export function ownCodeRoot(env: Record<string, string | undefined> = process.env): string | null {
  const given = env[OWN_CODE_ROOT_ENV], root = given ? resolve(given) : installRootFromEnv(env);
  return root !== null && there(join(releaseDir(root, RELEASED), RELEASE_HOST_FILE)) ? root : null;
}

/** An extension that the recipe names in the released program, in the program that runs. */
export function inRunningApp(path: string, running: string): string {
  const build = dirname(running);
  if (!isOwnBuild(basename(build)) || !there(join(build, 'sealed.json'))) return path;
  const inside = insideApp(releasedApp(dirname(dirname(build))), path);
  return inside === null ? path : join(running, inside);
}
/** Where `path` is in the program `app`, also where it is named through a link; null where it is outside. */
export function insideApp(app: string, path: string): string | null {
  let real = path;
  try { real = realpathSync(path); } catch { /* what loads it says that it isn't there */ }
  const inside = relative(app, real);
  return inside === '' || isAbsolute(inside) || inside.split(sep)[0] === '..' ? null : inside;
}

/** Every plain file below `dir`, sorted; anything but plain files and folders is refused. */
function filesOf(dir: string, named: string): string[] {
  const found: string[] = [];
  if (!there(dir)) return found;
  const walk = (at: string): void => {
    for (const entry of readdirSync(join(dir, at), { withFileTypes: true })) {
      const path = at === '' ? entry.name : `${at}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) found.push(path);
      else throw new OwnCodeRefusal(`${named}/${path} is neither a plain file nor a folder, and a build takes only those.`);
      if (found.length > MAX_FILES) throw new OwnCodeRefusal(`${named} has more than ${MAX_FILES} files.`);
    }
  };
  walk('');
  return found.sort();
}

function readPlain(path: string, named: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new OwnCodeRefusal(`${named} is not a plain file.`);
    if (stat.size > MAX_FILE_BYTES) throw new OwnCodeRefusal(`${named} is larger than ${MAX_FILE_BYTES / 2 ** 20} MB.`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** One digest of a program: each file's path and bytes, and each link's path. In a build a link names the same path of `released`; the released program has links of its own. */
function treeDigest(app: string, released?: string): string {
  const rows: string[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(join(app, at), { withFileTypes: true })) {
      const path = at === '' ? entry.name : `${at}/${entry.name}`, full = join(app, path);
      if (released === undefined && entry.name === '.DS_Store') continue; // the Finder's, where somebody looked into the folder
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) rows.push(`f ${path} ${createHash('sha256').update(readFileSync(full)).digest('hex')}`);
      else if (entry.isSymbolicLink() && released === undefined) rows.push(`l ${path} ${readlinkSync(full)}`);
      else if (entry.isSymbolicLink() && resolve(dirname(full), readlinkSync(full)) === join(released!, path)) rows.push(`l ${path}`);
      else throw new ContractError(`${full} is not what was sealed`);
    }
  };
  walk('');
  return createHash('sha256').update(rows.sort().join('\n')).digest('hex');
}
const digests = new Map<string, string>();
/** The digest of a released program, read once in a process. */
export function programDigest(app: string): string {
  let digest = digests.get(app);
  if (digest === undefined) digests.set(app, digest = treeDigest(app));
  return digest;
}

const linkTo = (target: string, path: string): void => symlinkSync(target, path, 'junction');

/** The links of a build into the released program: all but its own parts. They are made again where an update moved that. */
function linkReleased(released: string, app: string): void {
  const own = new Set(PARTS.map(([, path]) => path.split(sep).join('/')));
  const walk = (at: string): void => {
    for (const entry of readdirSync(join(released, at), { withFileTypes: true })) {
      const path = at === '' ? entry.name : `${at}/${entry.name}`, to = join(app, path);
      if (own.has(path)) continue;
      if (entry.isDirectory() && [...own].some((each) => each.startsWith(`${path}/`))) {
        mkdirSync(to, { recursive: true });
        walk(path);
      } else if (!entry.isFile()) {
        const old = lstatSync(to, { throwIfNoEntry: false });
        if (old?.isSymbolicLink() && resolve(dirname(to), readlinkSync(to)) === join(released, path)) continue;
        if (old) unlinkSync(to);
        linkTo(join(released, path), to);
      } else if (!there(to) && entry.name !== '.DS_Store') writeFileSync(to, readFileSync(join(released, path)), { mode: 0o444 });
    }
  };
  walk('');
}

/** Why the build can't run here whoever agrees, or null: it is gone, it was made from another release, or it isn't what was sealed. */
export function sealProblem(root: string, build: string): string | null {
  const seal = readSeal(root, build);
  if (!isOwnBuild(build) || seal === null) return 'it is not there any more';
  try {
    const released = releasedApp(root);
    if (seal.base !== programDigest(released)) return NEW_RELEASE;
    linkReleased(released, buildApp(root, build));
    if (`own-${treeDigest(buildApp(root, build), released).slice(0, 16)}` !== build) return 'its files are not the ones that were sealed';
  } catch (error) {
    return `its files can't be checked: ${error instanceof Error ? error.message : String(error)}`;
  }
  return null;
}
/** The same, and null only with a yes to it. */
export const ownBuildProblem = (root: string, build: string): string | null =>
  sealProblem(root, build) ?? (isApproved(root, build) ? null : 'nobody approved it');
export const NEW_RELEASE = 'a new release of the program is installed, and the change was made for the one before';

/** A fresh working copy of the released program. The one before is kept beside it, once. */
export function makeSource(root: string): void {
  const released = releasedApp(root), made = join(root, 'source.tmp'), source = sourceDir(root), before = join(root, 'source.before');
  removeTree(made);
  for (const [to, from] of PARTS) {
    for (const file of filesOf(join(released, from), to)) {
      mkdirSync(dirname(join(made, to, file)), { recursive: true });
      writeFileSync(join(made, to, file), readFileSync(join(released, from, file)));
    }
  }
  writeFileSync(join(made, 'README.md'), sourceReadme());
  if (hasSource(root)) {
    removeTree(before);
    renameSync(source, before);
  } else removeTree(source);
  renameSync(made, source);
}

const sourceReadme = (): string => `# Your own code

This is a copy of the program that runs you. Change files here; nothing here runs until you submit it.

${PARTS.map(([path]) => `- ${path}/`).join('\n')}

It is TypeScript that Bun runs as it is, with no compile step. Keep to small changes, and keep to the packages that are imported
already: no others can be added. These stay as released, and a build that changes them is refused:

${KEPT_PARTS.map((path) => `- ${path}`).join('\n')}
`;

/** The files of the working copy that differ from `app`'s, added and removed ones included. */
function changedFiles(app: string, at: (source: string, app: string) => string): string[] {
  const changed: string[] = [];
  for (const [source, inApp] of PARTS) {
    const own = new Set(filesOf(at(source, inApp), source)), released = new Set(filesOf(join(app, inApp), source));
    for (const file of new Set([...own, ...released])) {
      if (own.has(file) && released.has(file) &&
        readPlain(join(at(source, inApp), file), `${source}/${file}`).equals(readFileSync(join(app, inApp, file)))) continue;
      changed.push(`${source}/${file}`);
    }
  }
  return changed.sort();
}
export const sourceChanges = (root: string): string[] =>
  hasSource(root) ? changedFiles(releasedApp(root), (source) => join(sourceDir(root), source)) : [];

/** A path of the working copy, in a program. */
function inApp(path: string): string {
  const [source, app] = PARTS.find(([part]) => path.startsWith(`${part}/`))!;
  return join(app, path.slice(source.length + 1));
}
const textOf = (bytes: Buffer): string | null => {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
};

/** Seals the working copy as a build, and gives its name. What a person couldn't read in a diff is refused. */
export function seal(root: string, why: string, now = new Date()): { build: string; seal: Seal } {
  const released = releasedApp(root), source = sourceDir(root), { releases } = installPaths(root);
  if (!hasSource(root)) throw new OwnCodeRefusal('There is no copy of the code yet: `copy` makes one.');
  const changed = sourceChanges(root);
  if (changed.length === 0) throw new OwnCodeRefusal('Nothing in the working copy differs from the released code.');
  const kept = changed.filter(isKept);
  if (kept.length > 0) {
    throw new OwnCodeRefusal(`These files stay as released, since the approval, the switch and the way back rest on them: ${kept.join(', ')}. ` +
      'Put them back as they were, and submit again.');
  }
  for (const name of readdirSync(releases)) if (name.endsWith('.tmp')) removeTree(join(releases, name));
  const tmp = join(releases, 'own.tmp'), app = join(tmp, 'app');
  mkdirSync(app, { recursive: true, mode: 0o700 });
  let total = 0;
  for (const [part, at] of PARTS) {
    for (const file of filesOf(join(source, part), part)) {
      const named = `${part}/${file}`, bytes = readPlain(join(source, part, file), named), to = join(app, at, file);
      if ((total += bytes.length) > MAX_BYTES) throw new OwnCodeRefusal(`The working copy is larger than ${MAX_BYTES / 2 ** 20} MB.`);
      if (changed.includes(named) && textOf(bytes) === null) throw new OwnCodeRefusal(`${named} is not plain UTF-8 text, so nobody could read what changed in it.`);
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, bytes, { mode: 0o444 });
    }
  }
  linkReleased(released, app);
  for (const path of changed) {
    const from = join(released, inApp(path)), to = join(tmp, 'was', path);
    if (!there(from)) continue;
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, readFileSync(from), { mode: 0o444 });
  }
  const build = `own-${treeDigest(app, released).slice(0, 16)}`, sealed: Seal = { v: 1, base: programDigest(released), why, at: now.toISOString(), changed };
  writeFileSync(join(tmp, RELEASE_HOST_FILE), 'app\n');
  writeJsonAtomic(join(tmp, 'sealed.json'), sealed);
  const dir = releaseDir(root, build);
  // One that a power cut left half written is put there again.
  if (there(dir) && sealProblem(root, build) !== null) removeTree(dir);
  if (there(dir)) {
    // The same change again: only what it is for can be new.
    writeJsonAtomic(sealPath(root, build), sealed);
    removeTree(tmp);
  } else {
    renameSync(tmp, dir);
    syncPath(releases);
  }
  return { build, seal: sealed };
}

export function ask(root: string, build: string, now = new Date()): void {
  forget(root, build);
  writeJsonAtomic(requestPath(root), { v: 1, build, at: now.toISOString() } satisfies Request);
}

/** What a terminal or a person could take for something else than it is is spelled out: control characters, those that turn the order of a line, and all that shows as nothing or as a space. */
export const visible = (text: string): string =>
  text.replace(/[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu, (char) => ' \n\t'.includes(char) ? char : `\\u{${char.codePointAt(0)!.toString(16)}}`);

/** What a sound build changes in the released program it was made from: each file, and a unified diff that hides nothing. Read from the two programs themselves. */
export function diffOf(root: string, build: string): { changed: string[]; diff: string } {
  const released = releasedApp(root), app = buildApp(root, build), changed = changedFiles(released, (_source, at) => join(app, at));
  const diff = changed.map((path) => {
    const old = join(released, inApp(path)), now = join(app, inApp(path));
    const run = Bun.spawnSync(['diff', '-au', '-L', there(old) ? `released ${visible(path)}` : 'not in the release', '-L', there(now) ? `changed  ${visible(path)}` : 'removed',
      there(old) ? old : '/dev/null', there(now) ? now : '/dev/null'], { env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stdout: 'pipe', stderr: 'pipe' });
    if (run.exitCode !== 1) throw new OwnCodeRefusal(`The change of ${visible(path)} can't be shown: ${visible(run.stderr.toString().trim())}`);
    return visible(run.stdout.toString());
  }).join('\n');
  return { changed: changed.map(visible), diff };
}

/**
 * Puts the change of an earlier build into a fresh working copy. A file that the release hasn't touched since takes the
 * change as it was; one that both changed is merged, and where they meet both texts stay in it between marks. Gives the files
 * that need a look.
 */
export function carry(root: string, build: string): string[] {
  const seal = readSeal(root, build);
  if (seal === null) throw new OwnCodeRefusal(`There is no build ${build}.`);
  makeSource(root);
  const look: string[] = [];
  for (const path of seal.changed) {
    const old = join(wasDir(root, build), path), mine = join(buildApp(root, build), inApp(path)), to = join(sourceDir(root), path);
    const text = (file: string): Buffer | null => there(file) ? readFileSync(file) : null;
    const [was, own, now] = [text(old), text(mine), text(to)], same = (a: Buffer | null, b: Buffer | null) => a === b || (a !== null && b !== null && a.equals(b));
    if (same(own, now)) continue;
    if (same(was, now)) {
      if (own === null) remove(to);
      else {
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, own);
      }
      continue;
    }
    look.push(path);
    if (was === null || own === null || now === null) continue;
    const run = Bun.spawnSync(['git', 'merge-file', '-p', '-L', 'the new release', '-L', 'the release before', '-L', 'your change', to, old, mine],
      { cwd: '/', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: '/' }, stdout: 'pipe', stderr: 'ignore' });
    if (run.exitCode !== null && run.exitCode >= 0 && run.exitCode < 128) writeFileSync(to, run.stdout);
    if (run.exitCode === 0) look.pop();
  }
  return look;
}

/** The sealed builds, the newest first. */
export function builds(root: string): string[] {
  const { releases } = installPaths(root);
  return readdirSync(releases).filter(isOwnBuild).sort((a, b) => (readSeal(root, b)?.at ?? '').localeCompare(readSeal(root, a)?.at ?? ''));
}

const BUILDS_KEPT = 5;
/** Removes the oldest builds that nothing names. */
export function prune(root: string, also: string | null): void {
  const named = new Set([readCurrent(root), readRequest(root)?.build, readLast(root)?.build, also]);
  for (const build of builds(root).slice(BUILDS_KEPT)) {
    if (named.has(build)) continue;
    removeTree(releaseDir(root, build));
    forget(root, build);
  }
}

/** Makes `root` an install whose release is the program in `app`, or moves that pointer after an update. Safe to cut anywhere. */
export function prepareRoot(root: string, app: string, dataDir: string): void {
  const paths = installPaths(root), pointer = join(releaseDir(root, RELEASED), RELEASE_HOST_FILE);
  makeDirs(root, 0o700);
  if ((lstatSync(root).mode & 0o777) !== 0o700) chmodSync(root, 0o700);
  makeDirs(dirname(pointer), 0o700);
  const named = `${realpathSync(app)}\n`;
  if (!there(pointer) || readFileSync(pointer, 'utf-8') !== named) writeTextAtomic(pointer, named);
  // As a host outside an install makes its own; one in an install takes a missing folder for a mount that isn't there.
  makeDirs(dataDir);
  if (readJson<{ v: 1; dataDir?: string }>(paths.install)?.dataDir !== dataDir) writeJsonAtomic(paths.install, { v: 1, dataDir, extraState: [] });
}
