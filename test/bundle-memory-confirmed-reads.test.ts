// One request's notes reads from one confirmed commit (confirmed-reads.ts).
// Fictional bundle in a real Git repository, and a real Chronicle store where a
// generation is pending: no provider, network or credentials. A search asks OKFy's real one (fixtures/okfy-search.ts).
import { PROGRAMS } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { JsStore } from '@animalabs/chronicle';
import { BundleStore } from '../extensions/bundle-memory/bundle-store.js';
import {
  bindConfirmedReads, MAX_EXPANDED_PATHS, MAX_FOLDER_DEPTH, type ConfirmedNote, type ConfirmedRead, type ConfirmedReads,
} from '../extensions/bundle-memory/confirmed-reads.js';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { acceptInitialBaseline, storedBaselineState, type InitialBaseline } from '../extensions/bundle-memory/initial-baseline.js';
import { scopedRead, scopedSearch } from '../extensions/bundle-memory/notes-scope.js';
import { BundleMemoryStrategy } from '../extensions/bundle-memory/strategy.js';
import { resolveBundleMemoryConfig, type OwnerAdoptionConfig } from '../extensions/bundle-memory/types.js';
import { OKFY_PYTHON, okfyQuery, stopOkfy } from './fixtures/okfy-search.js';

afterAll(stopOkfy);

const NS = 'confirmed-reads';
/** File permissions stop no one with uid 0. */
const asUser = process.getuid?.() !== 0;
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

let root: string;
let bundle: string;
let storePath: string;
let pin: string;

const gitEnv = { ...PROGRAMS, PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const gitArgs = (...args: string[]) => ['-C', bundle, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid',
  '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args];
const git = (...args: string[]): string =>
  execFileSync('git', gitArgs(...args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv }).trim();
const commit = (message: string) => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
const write = (rel: string, text: string | Buffer) => {
  mkdirSync(dirname(join(bundle, rel)), { recursive: true });
  writeFileSync(join(bundle, rel), text);
};
const bundleStore = () => new BundleStore({ bundlePath: bundle, dnaSha256: pin });
const at = (rev = 'HEAD') => ({ commit: git('rev-parse', rev), tree: git('rev-parse', `${rev}^{tree}`) });
const objectPath = (id: string) => join(bundle, '.git/objects', id.slice(0, 2), id.slice(2));

function bind(version = at()): ConfirmedReads {
  const bound = bindConfirmedReads(bundleStore(), version);
  if (bound.status !== 'bound') throw new Error(`${bound.status}: ${bound.reason}`);
  return bound.reads;
}
function answered<T = Record<string, unknown>>(read: ConfirmedRead): T {
  if (read.status !== 'answered') throw new Error(JSON.stringify(read));
  return read.answer as T;
}
const show = (reads: ConfirmedReads, id: string, more = {}) => reads.read('okfy_show', { concept_id: id, ...more });
const note = (reads: ConfirmedReads, id: string) => answered<ConfirmedNote>(show(reads, id));
const ids = (reads: ConfirmedReads) => answered<{ concepts: Array<{ id: string }> }>(reads.read('okfy_overview', {})).concepts.map(c => c.id);
const search = (reads: ConfirmedReads, input: Record<string, unknown>) => reads.search(input, okfyQuery(bundle));
/** Null without OKFy. */
const hits = async (reads: ConfirmedReads, text: string) => !OKFY_PYTHON ? null
  : answered<{ results: Array<{ id: string }> }>(await search(reads, { text })).results.map(r => r.id);

/** Accept `main` as the baseline, as its owner would (A4.3). */
function baseline(expect: 'fresh' | 'existing'): Readonly<InitialBaseline> {
  const store = JsStore.open({ path: storePath });
  try {
    const result = acceptInitialBaseline({ prior: { branch: 'main', ...at('refs/heads/main'), writersExcluded: true },
      bundle: bundleStore(), state: storedBaselineState(store, NS, expect) });
    if (result.status !== 'accepted') throw new Error(`${result.status}:${result.code}`);
    return result.baseline;
  } finally {
    store.close();
  }
}

/** Every path, mode, time and byte under a directory, `.git` included. */
function fingerprint(dir: string): string {
  const hash = createHash('sha256');
  const walk = (path: string) => {
    const st = lstatSync(path);
    hash.update(`${path}\0${st.mode}\0${st.mtimeMs}\0`);
    if (st.isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name));
    else if (st.isFile()) hash.update(readFileSync(path));
  };
  walk(dir);
  return hash.digest('hex');
}

const HUB = 'Hub v1. See [tea](tea.md), [log](/notes/log/first.md#top), [gone](never.md), [core](/core/identity.md) and [web](https://x.invalid/a.md).\n';

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-confirmed-reads-')));
  bundle = join(root, 'bundle');
  storePath = join(root, 'store');
  write('dna/10-rules.md', '# Rules\nRule one.\n');
  write('core/identity.md', '---\ntype: Memory\ntitle: Identity\ndescription: Synthetic.\n---\nCore v0.\n');
  write('meta/memory.jsonl', '');
  write('notes/hub.md', HUB);
  write('notes/tea.md', 'Tea v1. Back to the [hub](hub.md).\n');
  write('notes/log/first.md', 'First log v1.\n');
  write('notes/timeline/2026-12/r1.md', 'Record v1.\n');
  git('init', '-q', '-b', 'main');
  commit('seed');
  pin = readDnaManifest(bundle).sha256;
  JsStore.create({ path: storePath }).close();
});
afterEach(() => {
  execFileSync('chmod', ['-R', 'u+rwX', root]);
  rmSync(root, { recursive: true, force: true });
});

describe('files under notes/ that no read can reach', () => {
  const listed = (input = {}) => answered<{ notice?: string }>(bind().read('okfy_overview', input)).notice;
  const names = 'A note is a plain file named with a-z, 0-9, - and _ only.';
  test('a list and a tree name them; a bundle without them answers as before', () => {
    expect(listed()).toBeUndefined();
    const plain = listed({ prefix: 'notes' });
    write('notes/Ціни.md', 'Written by hand.\n');
    write('notes/log/Copy 2/first.md', 'A copy.\n');
    symlinkSync('hub.md', join(bundle, 'notes/link.md'));
    write('notes/.obsidian/x.md', 'Not told.\n');
    write('notes/picture.png', 'Not told.\n');
    commit('by hand');
    expect(listed()).toBe(`Not listed, and not found by a search: notes/link.md, notes/log/Copy 2, notes/Ціни.md. ${names}`);
    expect(listed({ prefix: 'notes' })).toBe(`${plain} ${listed()}`);
    expect(listed({ prefix: 'notes/log' })).toEndWith(` Not listed, and not found by a search: notes/log/Copy 2. ${names}`);
    expect(ids(bind())).toEqual(['notes/hub', 'notes/log/first', 'notes/tea']);
    for (let i = 0; i < 4; i++) write(`notes/X${i}.md`, 'More.\n');
    commit('more');
    expect(listed()).toBe(`Not listed, and not found by a search: notes/X0.md, notes/X1.md, notes/X2.md, notes/X3.md, notes/link.md and 2 more. ${names}`);
  });
});

describe('confirmed reads: one version for the whole request', () => {
  test('an accepted baseline is bound as it is; page, list, tree, search and links agree with it, and nothing is written', async () => {
    const accepted = baseline('fresh');
    const before = fingerprint(bundle);
    const reads = bind(accepted);
    expect([reads.commit, reads.tree]).toEqual([accepted.commit, accepted.tree]);
    expect(note(reads, 'notes/hub')).toEqual({ id: 'notes/hub', content: HUB, sha256: sha256(HUB), truncated: false,
      links: [{ id: 'notes/tea', exists: true }, { id: 'notes/log/first', exists: true }, { id: 'notes/never', exists: false }] });
    expect(show(reads, 'notes/never')).toEqual({ status: 'absent', id: 'notes/never' });
    expect(show(reads, 'notes/no/such/folder')).toEqual({ status: 'absent', id: 'notes/no/such/folder' });
    // On an unchanged checkout the list, tree and search answer exactly as the existing disk reads do.
    for (const [tool, input] of [['okfy_overview', {}], ['okfy_overview', { max_items: 1, offset: 1 }], ['okfy_overview', { depth: 1 }],
      ['okfy_overview', { prefix: 'notes/timeline' }], ['okfy_overview', { prefix: 'notes/none' }]] as const) {
      expect([tool, input, answered(reads.read(tool, input))]).toEqual([tool, input, scopedRead(bundle, tool, input)! as never]);
    }
    if (OKFY_PYTHON) for (const input of [{ text: 'v1 hub' }, { text: 'v1', n: 1, max_tokens: 40 }, { text: 'record', type: 'timeline' }]) {
      const found = answered<{ results: unknown[] }>(await search(reads, input));
      expect(found.results.length).toBeGreaterThan(0);
      expect([input, found]).toEqual([input, await scopedSearch(bundle, input, okfyQuery(bundle)) as never]);
    }
    expect(fingerprint(bundle)).toBe(before);
  });

  test('main moves mid-request: pages, links, list and search stay on the bound version; the next request gets the next one', async () => {
    const reads = bind();
    const first = note(reads, 'notes/hub');
    write('notes/hub.md', 'Hub v2. See [new](new.md).\n');
    write('notes/new.md', 'New v2.\n');
    unlinkSync(join(bundle, 'notes/tea.md'));
    git('mv', 'notes/log/first.md', 'notes/log/moved.md');
    commit('v2');

    // The link of the page read before the move is followed after it.
    expect(first.links[0]).toEqual({ id: 'notes/tea', exists: true });
    expect(note(reads, first.links[0]!.id).content).toBe('Tea v1. Back to the [hub](hub.md).\n');
    expect(note(reads, first.links[1]!.id).content).toBe('First log v1.\n');
    expect(note(reads, 'notes/hub')).toEqual(first);
    expect(show(reads, 'notes/new').status).toBe('absent');
    expect(ids(reads)).toEqual(['notes/hub', 'notes/log/first', 'notes/tea']);
    if (OKFY_PYTHON) {
      // Ranked: all three, the short pages before the hub.
      expect(await hits(reads, 'v1')).toEqual(['notes/log/first', 'notes/tea', 'notes/hub']);
      expect(await hits(reads, 'v2')).toEqual([]);
    }

    const next = bind();
    expect(ids(next)).toEqual(['notes/hub', 'notes/log/moved', 'notes/new']);
    expect(note(next, 'notes/hub').links).toEqual([{ id: 'notes/new', exists: true }]);
    expect(show(next, 'notes/tea').status).toBe('absent');
    // Both requests side by side, each on its own version.
    expect(note(reads, 'notes/hub').content).toBe(HUB);
    reads.end();
    expect(show(reads, 'notes/hub')).toMatchObject({ status: 'refused' });
    expect(reads.read('okfy_overview', {})).toMatchObject({ status: 'refused' });
    expect(note(next, 'notes/new').content).toBe('New v2.\n');
  });

  test('another process commits all the time: no read of a request sees any of it', async () => {
    const pages = ['notes/a', 'notes/b', 'notes/c'];
    for (const id of pages) write(`${id}.md`, 'round 0\n');
    commit('round 0');
    const stopFile = join(root, 'stop');
    // Each round rewrites every page and commits, bounded by the round count.
    const writer = Bun.spawn(['/bin/sh', '-c', `i=0; while [ $i -lt 20000 ] && [ ! -e "$1" ]; do i=$((i+1));
      for p in a b c; do echo "round $i" > "$2/notes/$p.md"; done
      git -C "$2" -c user.name=Fixture -c user.email=fixture@invalid -c commit.gpgsign=false -c gc.auto=0 commit -qam "round $i" || exit 1
      done`, 'sh', stopFile, bundle], { env: gitEnv, stdout: 'ignore', stderr: 'pipe' });
    try {
      const seen = new Set<string>();
      for (let request = 0; request < 12; request++) {
        const version = at('refs/heads/main');
        const reads = bind({ commit: version.commit, tree: git('rev-parse', `${version.commit}^{tree}`) });
        const expected = git('show', `${version.commit}:notes/a.md`);
        for (let i = 0; i < 2; i++) for (const id of pages) expect(note(reads, id).content.trim()).toBe(expected);
        if (OKFY_PYTHON) expect(await hits(reads, expected.split(' ')[1]!)).toEqual(expect.arrayContaining(pages));
        // The writer moved main at least once inside this request.
        const deadline = Date.now() + 10_000;
        while (git('rev-parse', 'refs/heads/main') === version.commit && Date.now() < deadline) await Bun.sleep(2);
        expect(git('rev-parse', 'refs/heads/main')).not.toBe(version.commit);
        for (const id of pages) expect(note(reads, id).content.trim()).toBe(expected);
        seen.add(expected);
      }
      expect(seen.size).toBeGreaterThan(1);
    } finally {
      writeFileSync(stopFile, '');
      await writer.exited;
    }
    expect([writer.exitCode, await new Response(writer.stderr).text()]).toEqual([0, '']);
  }, 60_000);

  test('a dirty index, working tree or HEAD does not leak', async () => {
    const version = at();
    const clean = bind(version);
    const all = async (reads: ConfirmedReads) => [note(reads, 'notes/hub'), note(reads, 'notes/tea'), ids(reads), await hits(reads, 'v1 draft')];
    const want = await all(clean);
    write('notes/hub.md', 'Staged draft.\n');
    write('notes/staged.md', 'Staged draft.\n');
    git('add', '-A');
    write('notes/hub.md', 'Unstaged draft.\n');
    write('notes/untracked.md', 'Untracked draft.\n');
    unlinkSync(join(bundle, 'notes/tea.md'));
    git('update-index', '--assume-unchanged', 'notes/log/first.md');
    write('notes/log/first.md', 'Hidden draft.\n');
    for (const reads of [clean, bind(version)]) {
      expect(await all(reads)).toEqual(want);
      expect(show(reads, 'notes/staged').status).toBe('absent');
      expect(show(reads, 'notes/untracked').status).toBe('absent');
    }
    // Neither another checkout nor no working tree at all matters.
    git('checkout', '-q', '-f', '--orphan', 'other');
    rmSync(join(bundle, 'notes'), { recursive: true });
    expect(await all(bind(version))).toEqual(want);
    // A replacement object is not followed.
    write('notes/hub.md', 'Replaced.\n');
    git('replace', version.commit, commit('other'));
    expect(await all(bind(version))).toEqual(want);
  });
});

describe('confirmed reads: no answer is not absence', () => {
  /** A version that main no longer has, with other pages on main and on disk. */
  function abandoned() {
    const version = at();
    write('notes/hub.md', 'Hub v2.\n');
    commit('v2');
    return version;
  }

  test('a version that cannot be read is unavailable, and nothing is read from main or disk instead', () => {
    const version = abandoned();
    const parts = { commit: version.commit, tree: version.tree, notes: git('rev-parse', `${version.commit}:notes`),
      folder: git('rev-parse', `${version.commit}:notes/log`), page: git('rev-parse', `${version.commit}:notes/tea.md`) };
    const status = () => bindConfirmedReads(bundleStore(), version);
    for (const [name, id] of Object.entries(parts)) {
      const path = objectPath(id);
      const bytes = readFileSync(path);
      const damage: Array<[string, () => void]> = [
        ['missing', () => unlinkSync(path)],
        ['cut short', () => { chmodSync(path, 0o644); writeFileSync(path, bytes.subarray(0, 8)); }],
        ...(asUser ? [['unreadable', () => chmodSync(path, 0)] as [string, () => void]] : []),
      ];
      for (const [how, spoil] of damage) {
        spoil();
        expect([name, how, status()]).toEqual([name, how, { status: 'unavailable', reason: expect.stringContaining('does not say that a note is absent') }]);
        rmSync(path, { force: true });
        writeFileSync(path, bytes, { mode: 0o444 });
      }
    }
    expect(status().status).toBe('bound');
    expect(bindConfirmedReads(bundleStore(), { ...version, commit: 'b'.repeat(40) }).status).toBe('unavailable');
    renameSync(join(bundle, '.git'), join(root, 'git-away'));
    expect(status().status).toBe('unavailable');
    renameSync(bundle, join(root, 'bundle-away'));
    expect(status().status).toBe('unavailable');
  });

  test('a page lost or damaged after the request began: that page and a search over it are unavailable, no other version is shown', async () => {
    const version = abandoned();
    const reads = bind(version);
    const id = git('rev-parse', `${version.commit}:notes/hub.md`);
    const bytes = readFileSync(objectPath(id));
    // Another page's valid object in its place: Git prints it without complaint, the ID does not fit.
    rmSync(objectPath(id));
    writeFileSync(objectPath(id), readFileSync(objectPath(git('rev-parse', `${version.commit}:notes/tea.md`))));
    expect(show(reads, 'notes/hub')).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('damaged') });
    rmSync(objectPath(id));
    expect(show(reads, 'notes/hub').status).toBe('unavailable');
    if (OKFY_PYTHON) await expect(search(reads, { text: 'hub' })).rejects.toThrow(/the search did not run \(OKFy: E_QUERY_COMMIT: .*does not say that nothing matches/);
    // What was read at the start is still this version's: the page exists, and says so in lists and links.
    expect(ids(reads)).toContain('notes/hub');
    expect(note(reads, 'notes/tea').links).toEqual([{ id: 'notes/hub', exists: true }]);
    writeFileSync(objectPath(id), bytes);
    expect(note(reads, 'notes/hub').content).toBe(HUB);
  });

  test('main rewritten and the old version pruned mid-request', () => {
    const reads = bind();
    git('checkout', '-q', '--orphan', 'again');
    write('notes/hub.md', 'Hub of another history.\n');
    write('notes/tea.md', 'Tea of another history.\n');
    commit('again');
    git('branch', '-M', 'main');
    git('reflog', 'expire', '--expire=now', '--all');
    git('gc', '-q', '--prune=now');
    expect(existsSync(objectPath(reads.commit))).toBe(false);
    expect(show(reads, 'notes/hub').status).toBe('unavailable');
    expect(show(reads, 'notes/never').status).toBe('absent');
    expect(bindConfirmedReads(bundleStore(), reads).status).toBe('unavailable');
    // Packed objects read the same.
    expect(note(bind(), 'notes/hub').content).toBe('Hub of another history.\n');
  });

  test('a partial clone does not fetch the missing page', async () => {
    const version = at();
    const remote = join(root, 'remote.git');
    execFileSync('git', ['clone', '-q', '--bare', bundle, remote], { env: gitEnv });
    git('remote', 'add', 'origin', `file://${remote}`);
    git('config', 'remote.origin.promisor', 'true');
    git('config', 'remote.origin.partialclonefilter', 'blob:none');
    git('config', 'extensions.partialClone', 'origin');
    git('config', 'protocol.file.allow', 'always');
    const id = git('rev-parse', 'HEAD:notes/tea.md');
    rmSync(objectPath(id));
    expect(bindConfirmedReads(bundleStore(), version).status).toBe('unavailable');
    // The remote does have it: without the Host's own limit Git gets it.
    expect(git('cat-file', 'blob', id)).toContain('Tea v1.');
    expect(bindConfirmedReads(bundleStore(), version).status).toBe('bound');
  });

  describe('a malformed tree that fits its ID', () => {
    /** A loose object of these exact bytes, which Git's own commands would not write. */
    function put(type: string, body: Buffer): string {
      const bytes = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
      const id = createHash('sha1').update(bytes).digest('hex');
      mkdirSync(dirname(objectPath(id)), { recursive: true });
      if (!existsSync(objectPath(id))) writeFileSync(objectPath(id), deflateSync(bytes), { mode: 0o444 });
      return id;
    }
    const entry = (mode: string, name: string | Buffer, id: string) =>
      Buffer.concat([Buffer.from(`${mode} `), Buffer.from(name), Buffer.from([0]), Buffer.from(id, 'hex')]);
    const version = (tree: string) => ({ tree, commit: put('commit', Buffer.from(
      `tree ${tree}\nauthor Fixture <fixture@invalid> 0 +0000\ncommitter Fixture <fixture@invalid> 0 +0000\n\nsynthetic\n`)) });
    /** `body` as the root tree, as notes/ and as a folder below it. */
    function versions(body: Buffer) {
      const id = put('tree', body);
      const notes = put('tree', entry('40000', 'deep', id));
      return [id, put('tree', entry('40000', 'notes', id)), put('tree', entry('40000', 'notes', notes))].map(version);
    }
    /** In a child that is killed when it does not end: a loop in the reader would stop this process's own timeouts too. */
    function boundInChild(asked: unknown): unknown {
      const module = (name: string) => JSON.stringify(join(import.meta.dir, '../extensions/bundle-memory', name));
      const child = spawnSync(process.execPath, ['--no-install', '--no-env-file', '-e', `
        import { BundleStore } from ${module('bundle-store.ts')};
        import { bindConfirmedReads } from ${module('confirmed-reads.ts')};
        const [bundlePath, dnaSha256, asked] = JSON.parse(await Bun.stdin.text());
        const bundle = new BundleStore({ bundlePath, dnaSha256 });
        console.log(JSON.stringify(asked.map(version => {
          const bound = bindConfirmedReads(bundle, version);
          return bound.status === 'bound' ? bound.reads.read('okfy_show', { concept_id: 'notes/tea' }) : bound;
        })));`], { input: JSON.stringify([bundle, pin, asked]), env: { PATH: gitEnv.PATH, HOME: root, TMPDIR: root }, encoding: 'utf8',
        timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
      expect([child.signal, child.status, child.stderr]).toEqual([null, 0, '']);
      return JSON.parse(child.stdout);
    }

    const blob = 'c'.repeat(40);
    const good = entry('100644', 'ok.md', blob);
    const shapes: Array<[string, Buffer]> = [
      ['no space and no end of name', Buffer.alloc(40, 'x')],
      ['no space', Buffer.from('100644\0' + 'x'.repeat(40))],
      ['no end of name', Buffer.from('100644 tea.md' + 'x'.repeat(40))],
      ['no end of name after a good entry', Buffer.concat([good, Buffer.from('100644 tea.md' + 'x'.repeat(40))])],
      ['an ID cut short', Buffer.concat([good, entry('100644', 'tea.md', blob).subarray(0, -1)])],
      ['no ID', Buffer.from('100644 tea.md\0')],
      ['an empty mode', entry('', 'tea.md', blob)],
      ['a mode that is no number', entry('10x644', 'tea.md', blob)],
      ['a folder mode with a leading zero', entry('040000', 'log', blob)],
      ['an empty name', entry('100644', '', blob)],
      ['a name with a slash', entry('100644', 'log/first.md', blob)],
      ['a name twice', Buffer.concat([good, good])],
    ];
    test.each(shapes)('%s: unavailable, in bounded time, and the valid version still reads', (_shape, body) => {
      const asked = [...versions(body), at()];
      const before = fingerprint(bundle);
      const malformed = { status: 'unavailable', reason: expect.stringMatching(/tree [0-9a-f]{40} is malformed\); this does not say that a note is absent$/) };
      expect(boundInChild(asked)).toEqual([malformed, malformed, malformed,
        { status: 'answered', answer: expect.objectContaining({ content: 'Tea v1. Back to the [hub](hub.md).\n' }) }]);
      expect(fingerprint(bundle)).toBe(before);
    }, 20_000);

    test('an empty tree, an early mode and different names that are not UTF-8 are not malformed', () => {
      const tea = git('rev-parse', 'HEAD:notes/tea.md');
      const notes = put('tree', Buffer.concat([entry('100664', 'early.md', tea), entry('40000', 'empty', put('tree', Buffer.alloc(0))),
        entry('100644', 'tea.md', tea), entry('100644', Buffer.from([0xfe]), tea), entry('100644', Buffer.from([0xff]), tea)]));
      const reads = bind(version(put('tree', entry('40000', 'notes', notes))));
      expect(ids(reads)).toEqual(['notes/tea']);
      expect(note(reads, 'notes/tea').content).toContain('Tea v1.');
      expect(show(reads, 'notes/early').status).toBe('refused');
      expect(show(reads, 'notes/empty/page').status).toBe('absent');
    });

    /** `levels` trees, each naming the next one `width` times, around `inner`. */
    const nested = (inner: string, levels: number, width = 1) => {
      let id = inner;
      for (let i = 0; i < levels; i++) id = put('tree', Buffer.concat(Array.from({ length: width }, (_, n) => entry('40000', `d${n}`, id))));
      return version(put('tree', entry('40000', 'notes', id)));
    };
    const page = () => put('tree', entry('100644', 'page.md', git('rev-parse', 'HEAD:notes/tea.md')));
    const past = (text: string) => ({ status: 'unavailable', reason: expect.stringContaining(text) });

    test('shared trees that name exponentially many paths are unavailable, in bounded time; shared trees within the limit read', () => {
      // 26 small objects, 10^24 paths; the last one is as wide as the limit alone.
      const asked = [nested(page(), 24, 10), nested(page(), MAX_FOLDER_DEPTH, 2), nested(page(), 1, MAX_EXPANDED_PATHS + 1), at()];
      const started = performance.now();
      expect(boundInChild(asked)).toEqual([...Array(3).fill(past(`more than ${MAX_EXPANDED_PATHS} entries`)),
        expect.objectContaining({ status: 'answered' })]);
      expect(performance.now() - started).toBeLessThan(8000);
      const reads = bind(nested(page(), 3, 10));
      expect(answered<{ total: number }>(reads.read('okfy_overview', {})).total).toBe(1000);
      expect(note(reads, 'notes/d1/d2/d3/page').content).toContain('Tea v1.');
      expect(show(reads, 'notes/d1/d2/d3/other').status).toBe('absent');
    }, 20_000);

    test('folders to the depth limit read; one more is unavailable, not absent', () => {
      const reads = bind(nested(page(), MAX_FOLDER_DEPTH));
      expect(note(reads, `notes/${'d0/'.repeat(MAX_FOLDER_DEPTH)}page`).content).toContain('Tea v1.');
      expect(bindConfirmedReads(bundleStore(), nested(page(), MAX_FOLDER_DEPTH + 1))).toEqual(past(`more than ${MAX_FOLDER_DEPTH} deep`) as never);
    });
  });

  test('a version that is not fully stated or whose parts do not belong together is refused', () => {
    const old = at();
    abandoned();
    const now = at();
    for (const bad of [{ ...now, tree: old.tree }, { ...now, commit: 'main' }, { ...now, commit: now.commit.slice(0, 12) }, { ...now, tree: '' },
      { commit: now.commit, tree: 'a'.repeat(64) }]) {
      expect([bad, bindConfirmedReads(bundleStore(), bad).status]).toEqual([bad, 'refused']);
    }
    // A tree in place of the commit is no commit that can be read.
    expect(bindConfirmedReads(bundleStore(), { commit: now.tree, tree: now.tree }).status).toBe('unavailable');
  });
});

describe('confirmed reads: one part of a page', () => {
  const PAGE = '---\ntype: Memory\ntitle: Keys\nverified_at: 2026-12-20\nexpires: "2027-01-31"\n---\nWho has which key.\n\n## Spare key\nBoris, see [hub](hub.md).\n### Before\nAda.\n' +
    '\n## Garage\nNobody.\n\n## spare key \nA second one.\n';

  test('outline gives the headings alone; section one of them with its text, both with the dates of the page', () => {
    write('notes/keys.md', PAGE);
    commit('keys');
    const reads = bind();
    const { sha256 } = note(reads, 'notes/keys');
    const dates = { verified_at: '2026-12-20', expires: '2027-01-31' };
    expect(answered<object>(show(reads, 'notes/keys', { outline: true }))).toEqual({ id: 'notes/keys', sha256, ...dates, sections: ['Spare key', 'Garage', 'spare key'] });
    // By its text in any case; two of one name are both given, and only their links.
    expect(answered<object>(show(reads, 'notes/keys', { section: ' SPARE key' }))).toEqual({ id: 'notes/keys', sha256, ...dates, section: 'Spare key', truncated: false,
      content: '## Spare key\nBoris, see [hub](hub.md).\n### Before\nAda.\n\n## spare key \nA second one.\n', links: [{ id: 'notes/hub', exists: true }] });
    expect(answered(show(reads, 'notes/keys', { section: 'Garage', max_chars: 9 }))).toMatchObject({ content: '## Garage', truncated: true, links: [] });
    // A model that fills in every field asks for the whole page.
    expect(answered(show(reads, 'notes/keys', { section: '', outline: false }))).toEqual(note(reads, 'notes/keys') as never);
  });

  test('a section that is not there is said with those that are, and is not an absent page', () => {
    write('notes/keys.md', PAGE);
    commit('keys');
    expect(show(bind(), 'notes/keys', { section: 'Cellar' })).toEqual({ status: 'refused',
      reason: 'Bundle memory: notes/keys has no section "Cellar". Its sections: "Spare key", "Garage", "spare key".' });
    expect(show(bind(), 'notes/hub', { section: 'x' })).toEqual({ status: 'refused',
      reason: 'Bundle memory: notes/hub has no section "x". It has no sections: read it without section.' });
    expect(show(bind(), 'notes/none', { section: 'x' })).toEqual({ status: 'absent', id: 'notes/none' });
  });
});

describe('confirmed reads: the existing path rules', () => {
  test('only canonical notes/ IDs and the existing arguments', async () => {
    const reads = bind();
    for (const id of ['core/identity', 'dna/10-rules', 'meta/memory', 'notes', 'notes/', 'notes/hub.md', 'notes/../core/identity', '/notes/hub',
      'notes//hub', 'notes/Hub', 'notes/hub\n', '', 7, ['notes/hub'], undefined]) {
      expect([id, reads.read('okfy_show', { concept_id: id }).status]).toEqual([id, 'refused']);
    }
    for (const more of [{ section: 'x' }, { section: 7 }, { outline: 'yes' }, { max_tokens: 5 }, { commit: 'x' }, { max_chars: 0 }, { max_chars: '5' }]) {
      expect([more, show(reads, 'notes/hub', more).status]).toEqual([more, 'refused']);
    }
    for (const [tool, input] of [['okfy_overview', { prefix: 'core' }], ['okfy_overview', { prefix: 'notes/..' }],
      ['okfy_query', { text: 'x' }], ['okfy_write', { concept_id: 'notes/hub' }], ['okfy_history', {}]] as const) {
      expect([tool, input, reads.read(tool, input).status]).toEqual([tool, input, 'refused']);
    }
    for (const input of [{ text: 'x', type: 'core' }, { text: 'x', expand: true }, { text: 'x', prefix: 'core/' }, { text: 'x', commit: 'x' }]) {
      expect([input, (await search(reads, input)).status]).toEqual([input, 'refused']);
    }
    // A cut is by character, says so, keeps the whole file's digest, and lists only the links it shows.
    write('notes/wide.md', '🙂🙂 [hub](hub.md)\n');
    commit('wide');
    expect(answered<ConfirmedNote>(show(bind(), 'notes/wide', { max_chars: 1 }))).toEqual({ id: 'notes/wide', content: '🙂',
      sha256: sha256('🙂🙂 [hub](hub.md)\n'), truncated: true, links: [] });
  });

  test('committed links, submodules, oversized and non-text entries are refused, not absent, and links are not listed', async () => {
    symlinkSync('../core/identity.md', join(bundle, 'notes/link.md'));
    symlinkSync('../core', join(bundle, 'notes/linked'));
    write('notes/file', 'a file where a folder is asked for');
    write('notes/bytes.md', Buffer.from([0x68, 0x69, 0xff, 0xfe]));
    write('notes/Upper.md', 'v1 not canonical');
    commit('odd entries');
    git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD')},notes/module.md`);
    git('commit', '-q', '-m', 'submodule');
    const reads = bind();
    for (const id of ['notes/link', 'notes/linked/identity', 'notes/file/x', 'notes/bytes', 'notes/module']) {
      expect([id, show(reads, id).status]).toEqual([id, 'refused']);
    }
    expect(ids(reads)).toEqual(['notes/bytes', 'notes/hub', 'notes/log/first', 'notes/tea']);
    if (OKFY_PYTHON) expect(await hits(reads, 'v0 canonical')).toEqual([]);

    write('notes/big.md', 'x'.repeat(256 * 1024 + 1));
    commit('big');
    expect(show(bind(), 'notes/big').status).toBe('refused');
    // A search is not refused for it.
    if (OKFY_PYTHON) expect(await hits(bind(), 'hub')).toContain('notes/hub');

    git('rm', '-q', '-r', '-f', 'notes');
    symlinkSync('core', join(bundle, 'notes'));
    commit('notes is a link');
    expect(show(bind(), 'notes/identity').status).toBe('refused');
    expect(bind().read('okfy_overview', {}).status).toBe('refused');
    unlinkSync(join(bundle, 'notes'));
    commit('no notes');
    expect(show(bind(), 'notes/hub').status).toBe('absent');
    expect(ids(bind())).toEqual([]);
  });

  test.skipIf(!OKFY_PYTHON)('more than 2000 pages: one search reads them all, in the bound version while main moves', async () => {
    for (let i = 0; i < 2100; i++) write(`notes/n/p${String(i).padStart(4, '0')}.md`, i === 2050 ? 'needle v1' : `page ${i}`);
    commit('many');
    const reads = bind();
    write('notes/n/p2050.md', 'nothing here');
    write('notes/a-needle.md', 'needle v2');
    commit('moved');
    expect(answered(await search(reads, { text: 'needle' }))).toMatchObject({ results: [{ id: 'notes/n/p2050', excerpt: 'needle v1' }] });
  }, 30_000);
});

test('a pending generation: the reads bind to main, show no core, and leave the active pack, the pending one and the state as they are', async () => {
  const start = async <T>(during: (c: BundleMemoryCoordinator, s: BundleMemoryStrategy) => T | Promise<T>, ownerAdoption?: OwnerAdoptionConfig): Promise<T> => {
    const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({ bundlePath: bundle, dnaSha256: pin, ...(ownerAdoption ? { ownerAdoption } : {}) }));
    coordinator.bindRuntime('Synthetic', () => {});
    const strategy = new BundleMemoryStrategy(coordinator, 'synthetic-model');
    const store = JsStore.open({ path: storePath });
    const warn = console.warn;
    console.warn = () => {};
    try {
      await strategy.initialize({ store, namespace: NS, messageStore: { getAll: () => [] } } as never);
      return await during(coordinator, strategy);
    } finally {
      console.warn = warn;
      strategy.detach();
      store.close();
    }
  };
  const core = () => bundleStore().loadCoreSnapshot().sha256;
  await start(() => {});
  const from = core();
  write('core/identity.md', '---\ntype: Memory\ntitle: Identity\ndescription: Synthetic.\n---\nCore v1.\n');
  write('notes/tea.md', 'Tea v2. About [me](/core/identity.md).\n');
  const head = commit('core v1');
  await start(() => {}, { generation: 'gen.0', core: { from, to: core(), commit: head } });
  const accepted = baseline('existing');
  expect(accepted).toMatchObject({ commit: head, confirmedBy: 'pending', active: { tag: 'gen.0' }, pending: { tag: 'gen.1' } });

  const [before, after] = await start(async (coordinator, strategy) => {
    const state = () => [strategy.getActiveGeneration(), coordinator.getPendingGeneration(), coordinator.pack(), coordinator.gatherPack()];
    const was = structuredClone(state());
    const reads = bind(accepted);
    // The note is main's; its link to the pending core is neither listed nor readable.
    expect(note(reads, 'notes/tea')).toMatchObject({ content: 'Tea v2. About [me](/core/identity.md).\n', links: [] });
    expect(show(reads, 'core/identity').status).toBe('refused');
    expect(show(reads, 'dna/10-rules').status).toBe('refused');
    expect(JSON.stringify([await hits(reads, 'core'), reads.read('okfy_overview', { depth: 8 })])).not.toContain('Core v1');
    return [was, state()];
  });
  expect(after).toEqual(before!);
  expect(after![2]).toContain('Core v0.');
  expect(after![2]).not.toContain('Core v1.');
  expect(baseline('existing')).toEqual(accepted);
}, 30_000);
