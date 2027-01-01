/**
 * The options `facts` and `rules` turned on: what they need in the bundle is put there by the first start that finds it missing, in a commit
 * of its own. That is the declaration of their types in meta/extraction-plan.md, with `rules` the two pages that say how all this is used
 * (guides.ts), and the tables of earlier trial builds as they are kept now (scripts/facts-by-subject.ts, which does the same without a commit).
 * So a person only turns the setting on. From then on the pages are the memory's own: an edit stays, and one that was deleted is not put back.
 * A branch of the memory from before (memory-branches.ts) gets the two pages when it is opened at a start.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BundleStore } from './bundle-store.js';
import { programEnv } from './files.js';
import { GUIDE_CORE, GUIDE_NOTE } from './guides.js';
import { RULES_TYPE } from './rules-language.js';
import { missingGuides, prepareBundle, writePrepared, type Prepared } from './scripts/facts-by-subject.js';

const PLAN = 'meta/extraction-plan.md';
type Store = Pick<BundleStore, 'rootPath' | 'declaredConceptTypes'>;
/** The first line of such a commit. */
export const TURNED_ON = /^Turn facts(?: and rules)? on$/;
/** What is being written, for the start after one that was cut: path and hash of its new text. Beside Git's own files, so never in a commit. */
const UNDERWAY = 'connectome-turn-on.json';
/** What OKFy writes into git's index.lock while it publishes (core/src/okfy/publication.py): git puts an index there, never this. */
const OKFY_LOCK = 'okfy publication\n';
const LOCK_WAIT_MS = 15_000;

const hash = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
const git = (root: string, args: readonly string[], identity: Record<string, string> = {}): Buffer => {
  // The owner's hooks are for what others commit: turning the setting on is the owner's word.
  const done = spawnSync('git', ['--no-replace-objects', '-C', root, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', '-c', 'log.showSignature=false', ...args], {
    env: { ...programEnv(), HOME: '/nonexistent', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', ...identity },
    timeout: 60_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (done.error || done.status !== 0) throw new Error(`git ${args[0]}: ${(done.stderr?.toString('utf8') || String(done.error ?? `exit ${done.status}`)).trim()}`);
  return done.stdout;
};
const ok = (run: () => unknown): boolean => { try { run(); return true; } catch { return false; } };
const gitFile = (root: string, name: string): string => join(git(root, ['rev-parse', '--absolute-git-dir']).toString('utf8').trim(), name);

function missing(store: Store, root: string, types: readonly string[]): { types: string[]; guides: boolean } {
  let declared: string[] | null = null;
  try { declared = store.declaredConceptTypes(true); } catch { /* as good as undeclared: Git says why below */ }
  const left = types.filter(type => !declared?.includes(type));
  return { types: left, guides: !left.length && types.includes(RULES_TYPE) && missingGuides(root, declared).length > 0 };
}

/** What has to be written, where nothing speaks against it; throws with why where something does. Only reads. */
function plan(root: string, types: readonly string[]): Prepared['files'] {
  if (!ok(() => git(root, ['symbolic-ref', '-q', 'HEAD']))) throw new Error(`no branch is checked out in ${root}, so a commit there would belong to none: check one out with git, and start again`);
  const { files } = prepareBundle(root, types.includes(RULES_TYPE));
  // Only these: a publication of OKFy's that was cut, which it settles itself later, can leave others behind in the index.
  const looked = new Set([...files.keys(), PLAN, ...(types.includes(RULES_TYPE) ? [`${GUIDE_CORE}.md`, `${GUIDE_NOTE}.md`] : [])]);
  const own = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', ...looked]).toString('utf8').split('\0').filter(Boolean).map(line => line.slice(3));
  if (own.length) throw new Error(`these changes in ${root} are not committed: ${own.join(', ')}. Commit them, or take them back, and start again`);
  return files;
}

/** Why a start with the options on would be refused here, for a check before the agent is stopped; null where it would not. Changes nothing. */
export function turnOnFault(store: Store, types: readonly string[]): string | null {
  const root = realpathSync(store.rootPath), due = missing(store, root, types);
  if (!due.types.length || ok(() => statSync(gitFile(root, UNDERWAY)))) return null;
  // A Review of the running agent may be writing this very moment.
  for (let left = 5; ; left--) {
    try { plan(root, types); return null; } catch (error) { if (!left) return (error as Error).message; }
    Bun.sleepSync(400);
  }
}

/** Takes back what a cut start or a failed commit left of these files: each that still is what was written. An edit made since stays. */
function takeBack(root: string, file: string): void {
  const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string | null>;
  for (const [path, its] of Object.entries(written)) {
    const at = join(root, path), there = existsSync(at) ? hash(readFileSync(at)) : null;
    if (there !== its) continue;
    let before: Buffer | null = null;
    try { before = git(root, ['cat-file', 'blob', `HEAD:${path}`]); } catch { /* it is new */ }
    if (before) writeFileSync(at, before); else rmSync(at, { force: true });
  }
  git(root, ['reset', '--quiet', 'HEAD', '--', ...Object.keys(written)]);
  rmSync(file);
}

/** Free of git's index.lock, which a publication of OKFy's holds for a moment, and a killed one for good. At a start nobody else publishes here. */
function freeIndex(root: string): void {
  const lock = gitFile(root, 'index.lock');
  for (const end = Date.now() + LOCK_WAIT_MS; ;) {
    let text: string;
    try { text = readFileSync(lock, 'utf8'); } catch { return; }
    const since = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    // OKFy would take it away itself at its next publication, by the same mark.
    if (text === OKFY_LOCK && since > LOCK_WAIT_MS) { rmSync(lock, { force: true }); return; }
    if (Date.now() > end) {
      if (text === OKFY_LOCK) continue;
      throw new Error(`${lock} is there: a git that works on this memory holds it, or one that was killed left it. If no git runs, delete that file, and start again`);
    }
    Bun.sleepSync(250);
  }
}

/**
 * Has the bundle declare `types` in a commit, with the pages that go with them. Returns the lines for the log, none where nothing was missing.
 * Throws, with the bundle as it was, where a person's own changes that are not committed are in the way, or Git refuses.
 */
export function turnOn(store: Store, types: readonly string[]): string[] {
  if (!types.length) return [];
  const root = realpathSync(store.rootPath);
  const due = missing(store, root, types);
  if (!due.types.length && !due.guides) return [];
  try { return write(root, types); } catch (error) {
    if (due.types.length) throw error;
    return [`the pages on how facts and rules are used were not added: ${(error as Error).message}`];
  }
}

function write(root: string, types: readonly string[]): string[] {
  freeIndex(root);
  const underway = gitFile(root, UNDERWAY);
  if (existsSync(underway)) takeBack(root, underway);
  const files = plan(root, types), paths = [...files.keys()];
  if (!paths.length) return [];
  const named = ['user.name', 'user.email'].every(key => ok(() => git(root, ['config', '--local', '--get', key])));
  const [author = '', email = ''] = named ? [] : git(root, ['log', '-1', '--format=%an%n%ae', 'HEAD']).toString('utf8').split('\n');
  writeFileSync(underway, JSON.stringify(Object.fromEntries([...files].map(([path, text]) => [path, text === null ? null : hash(Buffer.from(text))]))));
  try {
    writePrepared(root, files);
    git(root, ['add', '--all', '--', ...paths]);
    // Only these paths: what somebody staged beside them stays staged.
    git(root, ['commit', '--quiet', '--no-verify', '--only', '-m', `Turn ${types.join(' and ')} on`, '--', ...paths],
      named ? {} : { GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: author, GIT_COMMITTER_EMAIL: email });
  } catch (error) {
    try { takeBack(root, underway); } catch { /* the next start tries again, and the first error says more */ }
    throw error;
  }
  rmSync(underway, { force: true });
  return [`${types.join(' and ')} turned on: ${paths.join(', ')} committed in ${root} as ${git(root, ['rev-parse', '--short', 'HEAD']).toString('utf8').trim()}`];
}
