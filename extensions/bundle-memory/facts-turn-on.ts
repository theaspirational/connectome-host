/**
 * The options `facts` and `rules` turned on: what they need in the bundle is put there by the first start that finds it missing, in a commit
 * of its own. That is the declaration of their types in meta/extraction-plan.md, with `rules` the two pages that say how all this is used
 * (guides.ts), and the tables of earlier trial builds as they are kept now (scripts/facts-by-subject.ts, which does the same without a commit).
 * So a person only turns the setting on. From then on the pages are the memory's own: an edit stays, and one that was deleted is not put back.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BundleStore } from './bundle-store.js';
import { FACTS_PREFIX } from './facts.js';
import { programEnv } from './files.js';
import { guidePages, hostPageType } from './guides.js';
import { RULES_TYPE } from './rules-language.js';
import { prepareBundle, withType } from './scripts/facts-by-subject.js';

const PLAN = 'meta/extraction-plan.md';

/**
 * Has the bundle declare `types` in a commit. Returns the lines for the log, none where nothing was missing. Throws, with the bundle as it was,
 * where a person's own changes that are not committed are in the way, or Git refuses.
 */
export function turnOn(store: Pick<BundleStore, 'rootPath' | 'declaredConceptTypes'>, types: readonly string[]): string[] {
  let declared: string[] | null = null;
  try { declared = store.declaredConceptTypes(true); } catch { /* git() below says it */ }
  const missing = types.filter(type => !declared?.includes(type));
  if (!missing.length) return [];
  const root = realpathSync(store.rootPath), rules = types.includes(RULES_TYPE);
  const git = (args: string[], identity: Record<string, string> = {}) => {
    const done = spawnSync('git', ['--no-replace-objects', '-C', root, '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', '-c', 'log.showSignature=false', ...args], {
      env: { ...programEnv(), HOME: '/nonexistent', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', ...identity },
      encoding: 'utf8', timeout: 60_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (done.error || done.status !== 0) throw new Error(`git ${args[0]}: ${(done.stderr || String(done.error ?? `exit ${done.status}`)).trim()}`);
    return done.stdout;
  };
  if (!git(['symbolic-ref', '-q', 'HEAD']).trim()) throw new Error('no branch of the memory is checked out');
  const guides = rules ? guidePages(hostPageType(declared)) : [];
  // A start that was cut between the files and the commit left them as they would be written now: then they are only committed.
  const before = git(['show', `HEAD:${PLAN}`]), after = types.reduce<string | null>((plan, type) => plan && withType(plan, type), before);
  const same = (path: string, text: string | null): boolean => text !== null && existsSync(join(root, path)) && readFileSync(join(root, path), 'utf8') === text;
  const left = [...(same(PLAN, after) ? [PLAN] : []), ...guides.filter(({ id, text }) => same(`${id}.md`, text)).map(({ id }) => `${id}.md`)];
  const changed = git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', PLAN, FACTS_PREFIX, ...guides.map(({ id }) => `${id}.md`)])
    .split('\0').filter(Boolean).map(line => line.slice(3));
  const own = changed.filter(path => !left.includes(path));
  if (own.length) throw new Error(`these changes in ${root} are not committed: ${own.join(', ')}. Commit them, or take them back, and start again`);
  const { paths } = prepareBundle(root, { rules, write: true });
  const all = [...new Set([...paths, ...changed])];
  try {
    git(['add', '--all', '--', ...all]);
    const named = ['user.name', 'user.email'].every(key => spawnSync('git', ['-C', root, 'config', '--local', '--get', key], { env: programEnv(), stdio: 'ignore', windowsHide: true }).status === 0);
    const [author = '', email = ''] = named ? [] : git(['log', '-1', '--format=%an%n%ae', 'HEAD']).split('\n');
    // Only these paths: what somebody staged beside them stays staged.
    git(['commit', '--quiet', '--only', '-m', `Turn ${types.join(' and ')} on`, '--', ...all],
      named ? {} : { GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: author, GIT_COMMITTER_EMAIL: email });
  } catch (error) {
    // A commit hook of the owner's, for one. None of these paths held anything but what is committed or was written here.
    try {
      git(['reset', '--quiet', 'HEAD', '--', ...all]);
      for (const path of all) {
        if (git(['ls-tree', '--name-only', '--full-tree', 'HEAD', '--', path]).trim()) git(['checkout', '--quiet', 'HEAD', '--', path]);
        else rmSync(join(root, path), { force: true });
      }
    } catch { /* the first error says more */ }
    throw error;
  }
  return [`${types.join(' and ')} turned on: ${all.join(', ')} committed in ${root} as ${git(['rev-parse', '--short', 'HEAD']).trim()}`];
}
