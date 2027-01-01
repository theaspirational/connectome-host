/**
 * The options `facts` and `rules` turned on: what they need in the bundle is put there by the first start that finds it missing, in a commit
 * of its own. That is the declaration of their types in meta/extraction-plan.md, and with `rules` the two pages that say how all this is used
 * (guides.ts). So a person only turns the setting on. From then on the pages are the memory's own: an edit stays, and one that was deleted is
 * not put back. A branch of the memory from before (memory-branches.ts) gets the two pages when it is opened at a start.
 *
 * The commit is made beside the files, from what is committed, and the branch moves to it in one step. Only then do the files and git's index
 * follow, and UNDERWAY says so until they have: a kill leaves the memory as it was, or the next start lets them follow. Nothing is taken back,
 * and a file that is not as it was is a person's and stays.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BundleStore } from './bundle-store.js';
import { programEnv, renamePath, samePath, syncPath } from './files.js';
import { RULES_TYPE } from './rules-language.js';
import { missingGuides, withType } from './scripts/facts-by-subject.js';

const PLAN = 'meta/extraction-plan.md';
type Store = Pick<BundleStore, 'rootPath' | 'declaredConceptTypes'>;
/** The first line of such a commit. */
export const TURNED_ON = /^Turn facts(?: and rules)? on$/;
/** The commit that the files and the index have yet to follow. In .git, so never in a commit itself. */
const UNDERWAY = 'connectome-turn-on.json', INDEX = 'connectome-turn-on.index';
interface Underway { commit: string; files: Record<string, { was: string | null; text: string }> }
/** What OKFy writes into git's index.lock while it publishes (core/src/okfy/publication.py): git puts an index there, never this. */
const OKFY_LOCK = 'okfy publication\n';
const LOCK_WAIT_MS = 15_000, DEAD_LOCK_MS = 10 * 60_000;

/** Something in the memory that a person has to put right: no program would turn the options on here. */
export class CannotTurnOn extends Error {}

const WINDOWS = process.platform === 'win32';
const hash = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
const git = (root: string, args: readonly string[], { env = {}, input }: { env?: Record<string, string>; input?: string } = {}): Buffer => {
  // The owner's hooks are for what others commit: turning the setting on is the owner's word.
  const done = spawnSync('git', ['--no-replace-objects', '--no-optional-locks', '--literal-pathspecs', '-C', root, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', '-c', 'log.showSignature=false', ...args], {
    env: { ...programEnv(), HOME: '/nonexistent', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', ...env },
    timeout: 60_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024, input: input ?? '',
  });
  if (done.error || done.status !== 0) throw new Error(`git ${args[0]}: ${(done.stderr?.toString('utf8') || String(done.error ?? `exit ${done.status}`)).trim()}`);
  return done.stdout;
};
const line = (root: string, ...args: string[]): string => git(root, args).toString('utf8').trim();
const ok = (run: () => unknown): boolean => { try { run(); return true; } catch { return false; } };
const looked = (path: string) => lstatSync(path, { throwIfNoEntry: false });
/** The bytes of a page, null where there is none. Throws where anything on the way to it is a link, or it is no file. */
function bytesAt(root: string, path: string): Buffer | null {
  const parts = path.split('/');
  for (let n = 1; n <= parts.length; n++) {
    const there = looked(join(root, ...parts.slice(0, n)));
    if (!there) return null;
    if (n < parts.length ? !there.isDirectory() : !there.isFile()) throw new CannotTurnOn(`${parts.slice(0, n).join('/')} in ${root} is a link or something else that is no ${n < parts.length ? 'folder' : 'file'} of its own`);
  }
  return readFileSync(join(root, path));
}
function writeWhole(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.turn-on`, text);
  syncPath(`${path}.turn-on`);
  renamePath(`${path}.turn-on`, path);
}

function missing(store: Store, root: string, types: readonly string[]): { types: string[]; guides: boolean } {
  let declared: string[] | null = null;
  try { declared = store.declaredConceptTypes(true); } catch { /* as good as undeclared: Git says why below */ }
  const left = types.filter(type => !declared?.includes(type));
  return { types: left, guides: !left.length && types.includes(RULES_TYPE) && missingGuides(root, declared).length > 0 };
}

/** The pages that have to be written, with their whole text, and the commit that it is worked out over. Only reads; throws CannotTurnOn with what is in the way. */
function plan(root: string, types: readonly string[]): { ref: string; head: string; files: Map<string, string> } {
  // Never the repository of somebody else that the folder happens to lie in.
  if (!looked(join(root, '.git'))?.isDirectory() || !samePath(line(root, 'rev-parse', '--show-toplevel'), root)) throw new CannotTurnOn(`${root} is not a Git repository of its own`);
  let ref = '';
  ok(() => { ref = line(root, 'symbolic-ref', '-q', 'HEAD'); });
  if (!ref) throw new CannotTurnOn(`no branch is checked out in ${root}, so a commit there would belong to none: check one out with git, and start again`);
  const head = line(root, 'rev-parse', '--verify', 'HEAD^{commit}');
  const there = bytesAt(root, PLAN), committed = ok(() => git(root, ['cat-file', '-e', `${head}:${PLAN}`])) ? git(root, ['cat-file', 'blob', `${head}:${PLAN}`]) : null;
  if (!committed || !there || git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--no-renames', '--', PLAN]).length) {
    throw new CannotTurnOn(`${PLAN} in ${root} has changes that are not committed. Look with git status: commit what is yours, or take it back, and start again`);
  }
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let declared: string | null = null;
  ok(() => { declared = types.reduce<string | null>((now, type) => now === null ? null : withType(now, type), text.decode(there)); });
  if (declared === null) throw new CannotTurnOn(`${PLAN} in ${root} declares no "types" that can be read here: add ${types.join(' and ')} to them by hand, commit it, and start again`);
  if (declared === text.decode(there) && missingFrom(text.decode(committed), types)) throw new CannotTurnOn(`${PLAN} in ${root} declares ${types.join(' and ')}, and the last commit does not: commit it, and start again`);
  const files = new Map<string, string>();
  if (types.includes(RULES_TYPE)) for (const { id, text: page } of missingGuides(root, null)) if (bytesAt(root, `${id}.md`) === null) files.set(`${id}.md`, page);
  if (declared !== text.decode(there)) files.set(PLAN, declared);
  return { ref, head, files };
}
const missingFrom = (text: string, types: readonly string[]): boolean => types.some(type => withType(text, type) !== text);

/** Why a start with the options on would be refused here, for a check before the agent is stopped; null where it would not. Changes nothing. */
export function turnOnFault(store: Store, types: readonly string[]): string | null {
  const root = realpathSync(store.rootPath);
  if (!missing(store, root, types).types.length) return null;
  // A Review of the running agent may be writing this very moment.
  for (let left = 5; ; left--) {
    try { plan(root, types); return null; } catch (error) { if (!left) return (error as Error).message; }
    Bun.sleepSync(400);
  }
}

/** Whether any git runs on this computer, as far as its list of programs says; true where it cannot be read. */
function gitRuns(): boolean {
  const list = WINDOWS ? spawnSync('tasklist', ['/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 20_000 })
    : spawnSync('ps', ['-axo', 'comm='], { encoding: 'utf8', timeout: 20_000, env: programEnv() });
  return list.status !== 0 || /^"?(?:\S*\/)?git(?:\.exe)?(?:"|\s*$)/mu.test(list.stdout);
}

/**
 * Free of git's locks. OKFy holds index.lock for a moment while it publishes, and nobody publishes here at a start: one with its text that stays is
 * of a killed OKFy, which would take it away itself at its next publication. Any other is of a git, and goes aside once it is old and no git runs.
 */
function freeOfLocks(root: string, ref: string): void {
  for (const name of ['index.lock', 'HEAD.lock', `${ref}.lock`]) {
    const lock = join(root, '.git', name);
    for (const began = performance.now(); ; Bun.sleepSync(250)) {
      const there = looked(lock);
      if (!there) break;
      if (performance.now() - began < LOCK_WAIT_MS) {
        // One that is old already was not taken by what runs now.
        if (Math.abs(Date.now() - there.mtimeMs) < DEAD_LOCK_MS) continue;
        Bun.sleepSync(1000);
      }
      const okfy = name === 'index.lock' && ok(() => { if (readFileSync(lock, 'utf8') !== OKFY_LOCK) throw new Error(); });
      if (!okfy && (Math.abs(Date.now() - there.mtimeMs) < DEAD_LOCK_MS || gitRuns())) {
        throw new CannotTurnOn(`${lock} is there: a git that works on this memory holds it, or one that was killed left it. If no git runs, delete that file, and start again`);
      }
      if (looked(lock)?.ino !== there.ino) continue;
      if (okfy) { rmSync(lock, { force: true }); break; }
      const aside = join(root, '.git', 'okfy-dead-locks');
      mkdirSync(aside, { recursive: true });
      renamePath(lock, join(aside, `${name.replaceAll('/', '-')}-${Date.now()}`));
      break;
    }
  }
}

/** The files and the index as the commit has them: each file that still is what it was before, and each entry of the index that is. */
function follow(root: string, { commit, files }: Underway): void {
  const entry = (...args: string[]): string => git(root, args).toString('utf8').split(/\s+/)[args[0] === 'ls-tree' ? 2 : 1] ?? '';
  const staged = Object.keys(files).filter(path => entry('ls-files', '-s', '--', path) === entry('ls-tree', `${commit}^`, '--', path));
  for (const [path, { was, text }] of Object.entries(files)) {
    let there: Buffer | null;
    try { there = bytesAt(root, path); } catch { continue; }
    if ((there && hash(there)) === was) writeWhole(join(root, path), text);
  }
  if (staged.length) git(root, ['reset', '--quiet', 'HEAD', '--', ...staged]);
}

/** What an earlier start left to do. */
function finish(root: string): void {
  for (const rest of [`${UNDERWAY}.turn-on`, INDEX, `${INDEX}.lock`]) rmSync(join(root, '.git', rest), { force: true });
  const file = join(root, '.git', UNDERWAY);
  if (!existsSync(file)) return;
  let left: Underway | null = null;
  ok(() => { left = JSON.parse(readFileSync(file, 'utf8')) as Underway; });
  // Without the commit on the branch nothing was touched.
  if (left && ok(() => git(root, ['merge-base', '--is-ancestor', left!.commit, 'HEAD']))) {
    freeOfLocks(root, line(root, 'rev-parse', '--symbolic-full-name', 'HEAD'));
    follow(root, left);
  }
  rmSync(file, { force: true });
}

function commit(root: string, types: readonly string[], { ref, head, files }: ReturnType<typeof plan>): string {
  const own = (key: string): string => { try { return line(root, 'config', '--local', '--get', key); } catch { return ''; } };
  let [name, email] = [own('user.name'), own('user.email')];
  if (!name || !email) [name = '', email = ''] = line(root, 'log', '-1', '--format=%an%n%ae', head).split('\n');
  const index = join(root, '.git', INDEX);
  const env = { GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: name || 'Agent', GIT_AUTHOR_EMAIL: email || 'agent@localhost', GIT_COMMITTER_NAME: name || 'Agent', GIT_COMMITTER_EMAIL: email || 'agent@localhost' };
  const underway = join(root, '.git', UNDERWAY);
  const clear = () => { for (const file of [index, `${index}.lock`]) rmSync(file, { force: true }); };
  try {
    clear();
    git(root, ['read-tree', head], { env });
    for (const [path, text] of files) {
      const mode = git(root, ['ls-tree', head, '--', path]).toString('utf8').split(' ')[0] || '100644';
      git(root, ['update-index', '--add', '--cacheinfo', `${mode},${git(root, ['hash-object', '-w', '--stdin', `--path=${path}`], { input: text }).toString('utf8').trim()},${path}`], { env });
    }
    const made = git(root, ['commit-tree', git(root, ['write-tree'], { env }).toString('utf8').trim(), '-p', head, '-m', `Turn ${types.join(' and ')} on`], { env }).toString('utf8').trim();
    const todo: Underway = { commit: made, files: Object.fromEntries([...files].map(([path, text]) => { const was = bytesAt(root, path); return [path, { was: was && hash(was), text }]; })) };
    writeWhole(underway, JSON.stringify(todo));
    git(root, ['update-ref', '-m', `Turn ${types.join(' and ')} on`, ref, made, head], { env });
    follow(root, todo);
    rmSync(underway, { force: true });
    return made;
  } finally { clear(); }
}

/**
 * Has the bundle declare `types` in a commit, with the pages that go with them. Returns the lines for the log, none where nothing was missing.
 * Throws where it cannot: CannotTurnOn where a person has to put something right, with the bundle as it was.
 */
export function turnOn(store: Store, types: readonly string[]): string[] {
  const root = realpathSync(store.rootPath);
  finish(root);
  if (!types.length) return [];
  const due = missing(store, root, types);
  if (!due.types.length && !due.guides) return [];
  try {
    const todo = plan(root, types);
    if (!todo.files.size) return [];
    freeOfLocks(root, todo.ref);
    const made = commit(root, types, plan(root, types));
    return [`${types.join(' and ')} turned on: ${[...todo.files.keys()].join(', ')} committed in ${root} as ${made.slice(0, 9)}`];
  } catch (error) {
    // The pages alone are no reason not to start.
    if (due.types.length) throw error;
    return [`the pages on how facts and rules are used were not added: ${(error as Error).message}`];
  }
}
