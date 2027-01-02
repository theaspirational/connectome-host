/**
 * `/session new`: a bundle of its own for the new conversation, beside the recipe's and named after the session
 * (`memory` and `memory-1a2b3c4d`). The Host keeps the folder's name in the session's entry of sessions.json, so that the
 * choice of a session is the choice of its bundle, in one step. A session with no name there uses the recipe's bundle.
 *
 * What a new bundle holds is what the agent started with, taken from the Git history of the bundle in use (startCommit).
 * What the owner writes or configures is taken as it is committed now: dna/, protocols/, .gitignore, and of meta/ the purpose
 * and the extraction plan. Nothing a Review or a person wrote since is in it, its history begins anew, and so do its ledger
 * and its bundle_uid.
 *
 * The bundle in use is only read, from its commits. The new one gets its local Git settings, but no remote: a push of it
 * would reach the backup of the old memory.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { BundleStore } from './bundle-store.js';
import { programEnv, renamePath, syncPath } from './files.js';
import { turnOn } from './facts-turn-on.js';
import { hostPageType, type guidePages } from './guides.js';
import { readDnaManifest } from './dna-manifest.js';

const PURPOSE = 'meta/purpose.md';
const STARTED = 'Start the memory of a new session';
const AS_COMMITTED_NOW = ['dna', 'protocols', '.gitignore', PURPOSE, 'meta/extraction-plan.md'];
/** connectome-kitchen's own commit right after a new bundle's first ones: the page with the name the person gave the agent. */
const INSTALLED_PAGE = /^Add (core\/[a-z0-9/_-]+\.md) from the installation's answers$/;
/** Settings that are of one repository, or would let the new one reach another. */
const NOT_COPIED = /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|worktree)$|(?:extensions|remote|branch|submodule|include|includeif|url|credential|http|https)\.)/;

/** The folder of a session's bundle: the recipe's, or the one its entry names beside it. */
export function sessionBundlePath(recipePath: string, memory?: string): string {
  if (memory === undefined) return recipePath;
  const base = resolve(recipePath);
  if (typeof memory !== 'string' || !sessionOf(base, memory)) throw new Error(`Bundle Memory: sessions.json names a memory bundle that is none of this agent's: ${JSON.stringify(memory)}`);
  return join(dirname(base), memory);
}

/** The session that a folder beside the recipe's bundle was made for, or null: it is no bundle of a session. */
function sessionOf(base: string, name: string): string | null {
  const id = name.startsWith(`${basename(base)}-`) ? name.slice(basename(base).length + 1) : '';
  return /^[0-9a-f]{8}$/.test(id) ? id : null;
}

/** The bundles made for sessions beside the recipe's, by their folder names. */
export function sessionBundles(recipePath: string): string[] {
  const base = resolve(recipePath);
  return fs.readdirSync(dirname(base), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && sessionOf(base, entry.name)).map(entry => entry.name).sort();
}

/** Make the bundle of session `id` from the start set of `current`, the bundle in use. The name of its folder, or a throw with nothing left. */
export function makeSessionBundle(recipePath: string, current: BundleStore, id: string, guides?: typeof guidePages): string {
  const name = `${basename(resolve(recipePath))}-${id}`;
  const final = sessionBundlePath(recipePath, name);
  const parent = dirname(final);
  const stage = join(parent, `.${name}.new`);
  if (fs.lstatSync(final, { throwIfNoEntry: false })) throw new Error(`${final} is there already`);
  fs.mkdirSync(stage, { mode: 0o700 });
  try {
    fs.chmodSync(stage, 0o700);
    fill(current, stage, guides);
    if (current.dnaSha256 !== undefined && readDnaManifest(fs.realpathSync(stage)).sha256 !== current.dnaSha256) {
      throw new Error(`the dna/ that ${current.rootPath} has committed is not the one the recipe pins`);
    }
    syncTree(stage);
    renamePath(stage, final, fs.renameSync);
    syncFile(parent);
  } catch (err) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw err;
  }
  return name;
}

/**
 * Why the bundle in `path` would not open as the one in use does, with what to do, or null. A recipe that pins the DNA pins one for
 * all; under gitPublication each has the dna/ that it has committed.
 * `types`: those of the Host's pages by the options that are on, which the bundle has to declare (FactsTypeUndeclaredError).
 */
export function sessionBundleRefusal(path: string, current: BundleStore, types: readonly string[] = []): string | null {
  const store = new BundleStore({ bundlePath: path, dnaSha256: current.dnaSha256 });
  const dna = current.dnaSha256 === undefined ? ownBundle(store) : store.loadVerifiedDna();
  if (dna.ok) {
    // As at a start: the options were turned on while another conversation was in use.
    try {
      if (types.length) turnOn(store, types);
      const declared = types.length ? store.declaredConceptTypes(true) : [];
      for (const type of types) if (!declared?.includes(type)) throw new Error(`the last commit does not declare the type ${type}`);
    } catch (error) {
      return `the memory in ${path} does not have what the setting ${types.join(' and the setting ')} needs, and it could not be added: ${(error as Error).message}`;
    }
    return null;
  }
  if (dna.code === 'hash_mismatch') {
    return `the dna/ in ${path} is not the one the recipe pins, which ${current.rootPath} has. Copy dna/ from there, commit it, and switch again.`;
  }
  return `the memory in ${path} can't be opened (${dna.reason}). Put the folder itself there, not a link, with the dna/ that ${current.rootPath} has, committed, and switch again.`;
}

/** Whether the folder is a bundle with a history of its own, which is all that is asked of one whose DNA is not pinned. */
function ownBundle(store: BundleStore): { ok: true } | { ok: false; code: 'unreadable'; reason: string } {
  try {
    if (fs.realpathSync(store.rootPath) !== store.rootPath) throw new Error('it is reached through a link');
    store.gitHead();
    return { ok: true };
  } catch (error) {
    return { ok: false, code: 'unreadable', reason: (error as Error).message };
  }
}

/** `guides`: the pages on facts and rules, with that option on. As they are shipped, since what a Review wrote on them is of the old conversation; one that is gone from the bundle in use is not put into the new one. */
function fill(current: BundleStore, stage: string, guides?: typeof guidePages): void {
  const ask = (args: string[]): string => {
    const { status, stdout } = current.gitAnswer(args);
    if (status !== 0) throw new Error(`git ${args[0]} failed in ${current.rootPath}`);
    return stdout.toString('utf8');
  };
  const head = current.gitHead();
  // By path: of the start, and over it what is as committed now. A path in both is of the later one.
  const files = new Map<string, { mode: string; blob: string }>();
  const take = (commit: string, ...paths: string[]) => {
    for (const row of ask(['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...paths]).split('\0').filter(Boolean)) {
      const [, mode, blob, path] = /^(\d+) blob ([0-9a-f]+)\t([^]+)$/.exec(row) ?? [];
      // What is no file of a DNA stops no agent (dna-in-use.ts), and so no new session.
      if (current.dnaSha256 === undefined && path?.startsWith('dna/') && !mode!.startsWith('100')) continue;
      if (!path || (mode !== '100644' && mode !== '100755')) throw new Error(`${current.rootPath} has a link in its start set`);
      files.set(path, { mode: mode!, blob: blob! });
    }
  };
  const now = (path: string) => AS_COMMITTED_NOW.some(each => path === each || path.startsWith(`${each}/`));
  take(startCommit(ask, head));
  for (const path of files.keys()) if (now(path)) files.delete(path);
  take(head, ...AS_COMMITTED_NOW);
  const about = guides?.(hostPageType(current.declaredConceptTypes(true))) ?? [];
  for (const { id } of about) files.delete(`${id}.md`);

  for (const [path, { mode, blob }] of files) {
    const { status, stdout } = current.gitAnswer(['cat-file', 'blob', blob]);
    if (status !== 0) throw new Error(`git cat-file failed in ${current.rootPath}`);
    const file = join(stage, path);
    const bytes = path === PURPOSE ? withNewUid(stdout.toString('utf8')) : stdout;
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes, { flag: 'wx' });
    // Not left to the service's umask: whoever compares the bundle compares the modes of its dna/, too.
    const there = fs.lstatSync(join(current.rootPath, path), { throwIfNoEntry: false });
    fs.chmodSync(file, there?.isFile() ? there.mode & 0o777 : mode === '100755' ? 0o755 : 0o644);
  }

  for (const { id, text } of about) {
    const path = `${id}.md`;
    if (!ask(['ls-tree', '--name-only', '--full-tree', head, '--', path]).trim()) continue;
    fs.mkdirSync(dirname(join(stage, path)), { recursive: true });
    fs.writeFileSync(join(stage, path), text, { mode: 0o644 });
  }

  const run = (...args: string[]) => {
    const done = spawnSync('git', ['-C', stage, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false',
      // Newer Git tidies up after a commit behind its back, and files then come and go while this is put on the disk.
      '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], {
      env: { ...programEnv(), HOME: '/nonexistent', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0', ...identity },
      encoding: 'utf8', timeout: 30_000,
    });
    if (done.error || done.status !== 0) throw new Error(`git ${args[0]} failed in the new bundle${done.stderr ? `: ${done.stderr.trim()}` : ''}`);
  };
  const settings = ask(['config', '--local', '--no-includes', '--list', '-z']).split('\0').filter(Boolean).map(entry => {
    const cut = entry.indexOf('\n');
    return cut < 0 ? [entry, 'true'] as const : [entry.slice(0, cut), entry.slice(cut + 1)] as const;
  }).filter(([key]) => !NOT_COPIED.test(key));
  const identity: Record<string, string> = {};
  if (!['user.name', 'user.email'].every(key => settings.some(([each]) => each === key))) {
    // The bundle's Git finds its author elsewhere: the last commit says whom.
    const [author = '', email = ''] = ask(['log', '-1', '--no-show-signature', '--format=%an%n%ae', head]).split('\n');
    Object.assign(identity, { GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: author, GIT_COMMITTER_EMAIL: email });
  }
  run('init', '--quiet', '--initial-branch=main', '--template=', '.');
  for (const [key, value] of settings) run('config', '--local', '--add', key, value);
  // Later it does so before the commit ends: an update or a backup may copy the folder the next moment.
  for (const key of ['maintenance.autoDetach', 'gc.autoDetach']) run('config', '--local', '--replace-all', key, 'false');
  run('add', '--all', '--force', '.');
  run('commit', '--quiet', '--no-verify', '-m', STARTED);
}

/**
 * The last commit of the bundle's start. In a bundle of connectome-kitchen that is its first commit, OKFy's of the
 * bundle_uid and that of the installed page (in one of ours, its first): what follows is of a Review or of a person, or of an older agent whose memory
 * was taken over. In any other bundle, whose operator set it up by hand, it is the last one before OKFy's first write.
 */
function startCommit(ask: (args: string[]) => string, head: string): string {
  const list = (...args: string[]) => ask(['rev-list', '--first-parent', '--reverse', ...args, head]).split('\n').filter(Boolean);
  const subject = (commit: string) => ask(['log', '-1', '--no-show-signature', '--format=%s', commit]).trim();
  const [first, second, third] = list();
  if (subject(first!) === STARTED) return first!;
  const changed = (commit: string) => ask(['diff-tree', '-r', '--no-commit-id', '--no-renames', '--name-status', '-z', `${commit}^1`, commit]);
  if (second && changed(second) === `M\0${PURPOSE}\0`) {
    const page = third && INSTALLED_PAGE.exec(subject(third))?.[1];
    return page && changed(third!) === `A\0${page}\0` ? third! : second;
  }
  const [written] = list('--grep=^Okfy-Operation:');
  return !written ? head : written === first ? first! : ask(['rev-parse', '--verify', `${written}^1`]).trim();
}

/** Another bundle is another memory to whatever compares them. The line is the one `okfy migrate seed-uid` writes. */
function withNewUid(purpose: string): string {
  const end = purpose.indexOf('\n---', 3);
  if (!purpose.startsWith('---\n') || end < 0) throw new Error(`${PURPOSE} has no frontmatter`);
  return `---\nbundle_uid: ${randomUUID()}\n${purpose.slice(4, end + 1).replace(/^bundle_uid:.*\n/m, '')}${purpose.slice(end + 1)}`;
}

/** On disk before sessions.json names it. */
function syncTree(path: string): void {
  if (fs.lstatSync(path).isDirectory()) for (const name of fs.readdirSync(path)) syncTree(join(path, name));
  syncFile(path);
}
function syncFile(path: string): void {
  syncPath(path);
}
