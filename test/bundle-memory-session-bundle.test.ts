// `/session new` with Bundle Memory: the new session's own bundle, made from the start set of the bundle in use.
// Fictional bundles in real Git repositories; the last part runs real Hosts over OKFy's real MCP adapter
// (fixtures/publication-world.ts, only with OKFY_PUBLICATION_PYTHON). No provider, network or credentials.
import { PROGRAMS } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BundleStore } from '../extensions/bundle-memory/bundle-store.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { guidePages } from '../extensions/bundle-memory/guides.js';
import { makeSessionBundle, sessionBundleRefusal, sessionBundlePath, sessionBundles } from '../extensions/bundle-memory/session-bundle.js';
import { HAS_OKFY, doc, makeWorld } from './fixtures/publication-world.js';

const page = (title: string, body: string) => `---\ntype: Memory\ntitle: ${title}\ndescription: Fictional.\n---\n${body}\n`;
const PURPOSE = '---\ntype: Purpose\ntitle: Agent memory\nwrite_policy: proposals\ndirect:\n  prefixes: [core/, notes/]\n---\nFictional.\n';
const UID = /^bundle_uid: ([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/m;

/** Every file under `dir` by its bytes, mode and times, so that any write shows. */
function tree(dir: string, at = '', found: Record<string, string> = {}): Record<string, string> {
  const info = fs.lstatSync(join(dir, at), { bigint: true });
  found[at] = [info.ino, info.mode, info.size, info.mtimeNs].join(' ');
  if (info.isDirectory()) for (const name of fs.readdirSync(join(dir, at))) tree(dir, join(at, name), found);
  else found[at] += createHash('sha256').update(fs.readFileSync(join(dir, at))).digest('hex');
  return found;
}

let root: string;
let memory: string;
const gitIn = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...PROGRAMS, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trimEnd();
const git = (...args: string[]) => gitIn(memory, ...args);
const put = (path: string, text: string) => {
  fs.mkdirSync(dirname(join(memory, path)), { recursive: true });
  fs.writeFileSync(join(memory, path), text);
};
const commit = (message: string) => { git('add', '-A'); git('commit', '-qm', message); };
const store = (dir = memory, dna = readDnaManifest(memory).sha256) => new BundleStore({ bundlePath: dir, dnaSha256: dna });
const committed = (dir: string) => gitIn(dir, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n');

/** As connectome-kitchen makes one: the seed, OKFy's bundle_uid and the page with the agent's name. */
function installed() {
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Harbor Agent');
  git('config', 'user.email', 'harbor@example.invalid');
  put('.gitignore', '.okfy-cache/\n');
  put('dna/00-identity.md', 'You are a fictional harbor agent.\n');
  put('core/memory/recall.md', page('Recall', 'Look before you answer.'));
  put('notes/memory/organization.md', page('Organization', 'One subject for each page.'));
  put('meta/purpose.md', PURPOSE);
  put('meta/corpus.md', '---\ntype: CorpusSnapshot\n---\nNone.\n');
  put('meta/extraction-plan.md', '---\ntype: ExtractionPlan\ntypes: [Memory]\n---\nFictional.\n');
  put('protocols/memory.md', 'Fictional protocol.\n');
  commit('Initialize the neutral Bundle Memory seed');
  put('meta/purpose.md', PURPOSE.replace('---\n', '---\nbundle_uid: 11111111-1111-4111-8111-111111111111\n'));
  commit('migrate seed-uid: bundle_uid');
  put('core/identity/name.md', page('Name', 'Your name is Pier.'));
  commit("Add core/identity/name.md from the installation's answers");
}
/** What a life leaves: Reviews, the owner's settings, a published epoch, a remote, and drafts. */
function lived() {
  put('core/memory/recall.md', page('Recall', 'A rule that a Review changed.'));
  put('core/crew.md', page('Crew', 'The crew meets on Thursdays.'));
  put('notes/people/ada.md', page('Ada', 'Ada leads the crew.'));
  put('meta/memory.jsonl', '{"at":"2026-12-01T00:00:00Z"}\n');
  commit('memory(#1-9): fictional\n\nOkfy-Operation: 1\nOkfy-Review-Seq: 1-9');
  put('meta/extraction-plan.md', '---\ntype: ExtractionPlan\ntypes: [Memory, timeline]\n---\nFictional.\n');
  commit('The owner declares the type timeline');
  git('update-ref', 'refs/okfy/epoch', git('rev-parse', 'HEAD:meta/memory.jsonl'));
  git('config', 'gc.auto', '0');
  git('remote', 'add', 'origin', 'git@example.invalid:harbor/memory.git');
  git('config', 'branch.main.remote', 'origin');
  put('notes/draft.md', 'Not committed.\n');
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'session-bundle-')));
  memory = join(root, 'memory');
  fs.mkdirSync(memory, { mode: 0o700 });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('the bundle of a new session', () => {
  test('holds what the agent started with, with the settings of now, in a repository of its own; the old one is not touched', () => {
    installed();
    lived();
    const before = tree(memory);
    expect(makeSessionBundle(memory, store(), '1a2b3c4d')).toBe('memory-1a2b3c4d');
    expect(tree(memory)).toEqual(before);

    const made = join(root, 'memory-1a2b3c4d');
    expect(fs.readdirSync(root).sort()).toEqual(['memory', 'memory-1a2b3c4d']);
    expect(fs.statSync(made).mode & 0o7777).toBe(0o700);
    expect(committed(made)).toEqual(['.gitignore', 'core/identity/name.md', 'core/memory/recall.md', 'dna/00-identity.md', 'meta/corpus.md',
      'meta/extraction-plan.md', 'meta/purpose.md', 'notes/memory/organization.md', 'protocols/memory.md']);
    expect(fs.readFileSync(join(made, 'core/memory/recall.md'), 'utf8')).toBe(page('Recall', 'Look before you answer.'));
    expect(fs.readFileSync(join(made, 'core/identity/name.md'), 'utf8')).toBe(page('Name', 'Your name is Pier.'));
    expect(fs.readFileSync(join(made, 'meta/extraction-plan.md'), 'utf8')).toContain('types: [Memory, timeline]');
    const purpose = fs.readFileSync(join(made, 'meta/purpose.md'), 'utf8');
    expect(purpose.replace(/^bundle_uid:.*\n/m, '')).toBe(PURPOSE);
    expect(UID.exec(purpose)![1]).not.toBe('11111111-1111-4111-8111-111111111111');
    expect(readDnaManifest(made).sha256).toBe(readDnaManifest(memory).sha256);

    expect(gitIn(made, 'rev-list', '--count', '--all')).toBe('1');
    expect(gitIn(made, 'log', '-1', '--format=%an <%ae> %s')).toBe('Harbor Agent <harbor@example.invalid> Start the memory of a new session');
    expect(gitIn(made, 'status', '--porcelain')).toBe('');
    expect(gitIn(made, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
    expect([gitIn(made, 'config', 'user.name'), gitIn(made, 'config', 'gc.auto'), gitIn(made, 'remote')]).toEqual(['Harbor Agent', '0', '']);
    expect(gitIn(made, 'config', '--local', '--list')).not.toMatch(/remote|branch\./);
    // Git's own tidying ends before the commit does: nothing comes and goes in a folder that is copied next.
    expect(['maintenance.autoDetach', 'gc.autoDetach'].map(key => gitIn(made, 'config', '--local', key))).toEqual(['false', 'false']);
    // Nothing of the old memory is in its objects either.
    expect(() => gitIn(made, 'cat-file', '-e', git('rev-parse', 'HEAD:core/crew.md'))).toThrow();
  });

  test('of a bundle that was itself made for a session holds the same start again, whatever was written there first', () => {
    installed();
    lived();
    const dna = readDnaManifest(memory).sha256;
    makeSessionBundle(memory, store(), '1a2b3c4d');
    const first = join(root, 'memory-1a2b3c4d');
    fs.writeFileSync(join(first, 'notes', 'kite.md'), page('Kite', 'A page of a person.'));
    gitIn(first, 'add', '-A');
    gitIn(first, 'commit', '-qm', 'A page');
    makeSessionBundle(memory, store(first, dna), '5e6f7a8b');
    const second = join(root, 'memory-5e6f7a8b');
    expect(gitIn(second, 'rev-parse', 'HEAD:core', 'HEAD:notes', 'HEAD:dna')).toBe(gitIn(first, 'rev-parse', 'HEAD~:core', 'HEAD~:notes', 'HEAD~:dna'));
    expect(sessionBundles(memory)).toEqual(['memory-1a2b3c4d', 'memory-5e6f7a8b']);
  });

  test('with the rules on holds the pages on how they are used as shipped, where the one in use has them', () => {
    installed();
    lived();
    const [core, note] = guidePages();
    put(`${core!.id}.md`, `${core!.text}\nWhat a Review wrote here of this conversation.\n`);
    put(`${note!.id}.md`, note!.text);
    commit('The owner turns rules on');
    git('rm', '-q', `${note!.id}.md`);
    commit('The note is not wanted');
    makeSessionBundle(memory, store(), '1a2b3c4d', guidePages);
    const made = join(root, 'memory-1a2b3c4d');
    expect(fs.readFileSync(join(made, `${core!.id}.md`), 'utf8')).toBe(core!.text);
    expect(committed(made)).not.toContain(`${note!.id}.md`);
    expect(gitIn(made, 'rev-list', '--count', '--all')).toBe('1');
  });

  test('of a memory that was filled for an older agent holds none of the filling', () => {
    installed();
    put('core/old.md', page('Old', 'From the older agent.'));
    commit('Fill the memory');
    makeSessionBundle(memory, store(), '1a2b3c4d');
    expect(committed(join(root, 'memory-1a2b3c4d'))).not.toContain('core/old.md');
  });

  test('of a bundle an operator set up by hand starts from the last commit before the first Review', () => {
    git('init', '-q', '-b', 'trunk');
    git('config', 'user.name', 'Operator');
    git('config', 'user.email', 'operator@example.invalid');
    put('meta/purpose.md', PURPOSE);
    commit('First');
    put('dna/00-identity.md', 'You are fictional.\n');
    put('core/seed.md', page('Seed', 'By hand.'));
    commit('Operator seed');
    lived();
    makeSessionBundle(memory, store(), '1a2b3c4d');
    expect(committed(join(root, 'memory-1a2b3c4d'))).toEqual(['core/seed.md', 'dna/00-identity.md', 'meta/extraction-plan.md', 'meta/purpose.md']);
  });

  test('of an agent without DNA has none either, and opens as the one in use does', () => {
    installed();
    git('rm', '-r', '-q', 'dna');
    commit('As a new agent is made now');
    makeSessionBundle(memory, store(), '1a2b3c4d');
    const made = join(root, 'memory-1a2b3c4d');
    expect(committed(made).filter(path => path.startsWith('dna/'))).toEqual([]);
    expect(sessionBundleRefusal(made, store())).toBeNull();
  });

  test('is not made, and leaves nothing, where the committed dna/ is not the pinned one or the folder is taken', () => {
    installed();
    const pin = readDnaManifest(memory).sha256;
    put('dna/00-identity.md', 'Changed and committed by somebody.\n');
    commit('Another identity');
    expect(() => makeSessionBundle(memory, store(memory, pin), '1a2b3c4d')).toThrow('is not the one the recipe pins');
    fs.mkdirSync(join(root, 'memory-5e6f7a8b'));
    expect(() => makeSessionBundle(memory, store(), '5e6f7a8b')).toThrow('is there already');
    expect(fs.readdirSync(root).sort()).toEqual(['memory', 'memory-5e6f7a8b']);
  });

  test('is only ever a folder beside the recipe\'s and named after a session', () => {
    expect(sessionBundlePath('/srv/memory')).toBe('/srv/memory');
    expect(sessionBundlePath('/srv/memory', 'memory-1a2b3c4d')).toBe('/srv/memory-1a2b3c4d');
    for (const name of ['../memory-1a2b3c4d', 'memory', '', 'other-1a2b3c4d', 'memory-1A2B3C4D', 'memory-1a2b3c4d/..']) {
      expect(() => sessionBundlePath('/srv/memory', name)).toThrow('none of this agent\'s');
    }
  });
});

describe.skipIf(!HAS_OKFY)('two conversations of one agent, each with Reviews of its own', () => {
  test('write each into their own bundle, also after going back to the first', async () => {
    const w = makeWorld();
    try {
      w.seed({ 'core/standing': 'The fictional crew meets on Tuesdays.', 'notes/first': 'First.' });
      const change = (name: string, body: string) => [{ path: `notes/${name}`, content: doc(name, body) }];
      const one = await w.startHost();
      const seen = await w.review(one, 'first', change('first', 'The first conversation wrote this.'));
      expect(seen).toMatchObject({ outcomes: ['credited'], stop: null, outstanding: 0 });
      await one.stop();
      const old = tree(w.bundle);

      const name = makeSessionBundle(w.bundle, new BundleStore({ bundlePath: w.bundle, dnaSha256: readDnaManifest(w.bundle).sha256 }), '1a2b3c4d');
      const made = join(dirname(w.bundle), name);
      const session = { store: 'store-two', memory: name };
      const two = await w.startHost({ session });
      expect((two.ready as unknown as { reads: { root: string } }).reads.root).toBe(made);
      const other = await w.review(two, 'first', change('first', 'The second conversation wrote this.'));
      expect(other).toMatchObject({ outcomes: ['credited'], stop: null, outstanding: 0, fault: null });
      await two.stop();
      // Reads and writes of the second went to its bundle alone.
      expect(tree(w.bundle)).toEqual(old);
      expect(gitIn(made, 'show', 'HEAD:notes/first.md')).toContain('The second conversation wrote this.');
      expect(gitIn(made, 'rev-parse', '--verify', 'refs/okfy/epoch')).toMatch(/^[0-9a-f]{40}$/);

      const were = tree(made);
      const back = await w.startHost();
      const again = await w.review(back, 'first', change('first', 'The first conversation goes on.'));
      expect(again).toMatchObject({ stop: null, outstanding: 0, fault: null });
      await back.stop();
      expect(w.read('notes/first.md')).toContain('The first conversation goes on.');
      expect(tree(made)).toEqual(were);
      // And the second starts again over its own, settled.
      const later = await w.startHost({ session });
      expect(await later.settled()).toMatchObject({ stop: null, outstanding: 0, fault: null, reviews: 0 });
      await later.stop();
    } finally { await w.end(); }
  }, 120_000);

  test('a Review that is publishing at the moment of the command belongs to the old conversation, and is settled there', async () => {
    const w = makeWorld();
    try {
      w.seed({ 'core/standing': 'The fictional crew meets on Tuesdays.', 'notes/first': 'First.' });
      const one = await w.startHost();
      w.arm('before-ready', 'wait');
      await one.arm([{ path: 'notes/first', content: doc('first', 'Written while the command came.') }]);
      const said = one.say('first').catch(() => null);
      expect(await w.hit()).toBe(true);
      const name = makeSessionBundle(w.bundle, new BundleStore({ bundlePath: w.bundle, dnaSha256: readDnaManifest(w.bundle).sha256 }), '1a2b3c4d');
      // The old Host ends in the middle of the publication, as a switch that cannot wait for it would.
      w.arm('after-intent', 'host', one.pid);
      w.go();
      await one.exited;
      await said;
      const made = join(dirname(w.bundle), name);
      const before = tree(made);
      const two = await w.startHost({ session: { store: 'store-two', memory: name } });
      expect(await two.settled()).toMatchObject({ stop: null, outstanding: 0, fault: null, attempts: [], planHeld: false });
      await two.stop();
      expect(tree(made)).toEqual(before);
      const back = await w.startHost();
      expect(await back.settled()).toMatchObject({ stop: null, outstanding: 0, fault: null, planHeld: false });
      await back.stop();
    } finally { await w.end(); }
  }, 180_000);
});
