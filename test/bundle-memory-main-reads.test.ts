// The ordinary notes reads under `gitPublication` (main-reads.ts), through the agent's memory tools (memory-tools.ts)
// as the extension sets them up. A fictional bundle in a real Git repository; the OKFy child is a stand-in that answers
// okfy_query with OKFy's real handler (fixtures/okfy-search.ts) and would show itself if another read reached it.
// No provider, network or credentials.
import { PROGRAMS } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { McplServerConfig } from '@animalabs/agent-framework';
import { isolateMemoryTools } from '../extensions/bundle-memory/dispatch.js';
import { register } from '../extensions/bundle-memory/index.js';
import type { MemoryReads } from '../extensions/bundle-memory/memory-tools.js';
import { ordinaryTool } from '../extensions/bundle-memory/notes-scope.js';
import { memoryTools, type Answer } from './fixtures/memory-tools.js';
import { OKFY_PYTHON } from './fixtures/okfy-search.js';

let root: string;
let bundle: string;
let okfy: string;
const readers: Array<{ stop(): Promise<void> }> = [];

const env = { ...PROGRAMS, PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const gitIn = (input: string, ...args: string[]): string => execFileSync('git', ['-C', bundle, '-c', 'user.name=Fixture',
  '-c', 'user.email=fixture@invalid', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], { encoding: 'utf8', input, env,
  stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const git = (...args: string[]) => gitIn('', ...args);
const write = (rel: string, text: string) => {
  mkdirSync(dirname(join(bundle, rel)), { recursive: true });
  writeFileSync(join(bundle, rel), text);
};
const commit = (message: string) => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
/** OKFy's epoch record, as publication.py `_epoch_record` writes it. */
const epochRecord = (outcome: string, published: string | null) =>
  JSON.stringify({ attempt: '00000000-0000-4000-8000-000000000001', commit: published, epoch: '0'.repeat(40), outcome });
const setEpoch = (text: string) => git('update-ref', 'refs/okfy/epoch', gitIn(text, 'hash-object', '-w', '--stdin'));

const recipe = { agent: { strategy: { type: 'bundle-memory' } }, extensions: { 'bundle-memory': {} }, modules: { workspace: false } } as never;
const memory = (): McplServerConfig => ({ id: 'memory', toolPrefix: 'memory', command: okfy, args: ['serve', bundle],
  enabledTools: ['okfy_show', 'okfy_query', 'okfy_overview', 'okfy_write'] });
/** What the extension's own tool isolation makes of the recipe's memory server. The framework gets no server for it. */
function memoryReads(gitPublication?: boolean, agent: Record<string, unknown> = {}, refused: string[] = []): MemoryReads {
  let isolate: ((...args: never[]) => { servers: McplServerConfig[]; denyToolsAtDispatch: string[] }) | undefined;
  let module: { memoryReads?: () => MemoryReads } | undefined;
  const api = new Proxy({}, { get: (_t, name) => name === 'registerToolIsolation' ? (fn: typeof isolate) => { isolate = fn; }
    : name === 'registerModule' ? (make: (ctx: object) => typeof module) => { module = make({}); }
      : name === 'usePrivateProviderAttempts' || name === 'sessionMemory' ? undefined : () => {} });
  register(api as never, { bundlePath: bundle, dnaSha256: 'a'.repeat(64),
    readBeforeWrite: { enabled: true }, nativeReview: { enabled: true, v1Window: true, v1AutoStart: true }, ...(gitPublication === undefined ? {} : { gitPublication }) });
  Object.assign(agent, (recipe as { agent: object }).agent);
  const isolated = isolate!(...[{ ...(recipe as object), agent }, [memory()], join(root, 'store')] as never[]);
  expect(isolated.servers).toEqual([]);
  refused.push(...isolated.denyToolsAtDispatch);
  return module!.memoryReads!();
}

function reader(reads = memoryReads(true)) {
  const { server } = reads;
  const self = memoryTools({ ...reads, server: { ...server,
    env: { ...env, HOME: root, TMPDIR: root, OKFY_PUBLICATION_PYTHON: OKFY_PYTHON, ...(process.env.PYTHONPATH ? { PYTHONPATH: process.env.PYTHONPATH } : {}) } } });
  readers.push(self);
  return self;
}
const show = (id: string) => ['okfy_show', { concept_id: id }] as const;
const names = (answer: Answer) => answer.concepts.map((c: { id: string }) => c.id);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-main-reads-')));
  bundle = join(root, 'bundle');
  okfy = join(root, 'okfy');
  writeFileSync(okfy, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { okfyQuery, stopOkfy } from '${join(import.meta.dir, 'fixtures/okfy-search.ts')}';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'okfy', version: '0' } } }));
  if (method !== 'tools/call') continue;
  if (params?.name === 'okfy_query') {
    const text = await okfyQuery('${bundle}')(params.arguments).then(JSON.stringify, err => JSON.stringify({ error: 'E', message: err.message }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { isError: false, content: [{ type: 'text', text }] } }));
  } else console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { isError: false, content: [{ type: 'text', text: '"REACHED OKFY"' }] } }));
}
stopOkfy();`, { mode: 0o700 });
  write('core/identity.md', 'Core v1.\n');
  for (const name of ['a', 'b', 'c', 'd']) write(`notes/${name}.md`, `Page ${name} v1. See [b](b.md).\n`);
  git('init', '-q', '-b', 'main');
  commit('seed');
});
afterEach(async () => {
  process.env.PATH = env.PATH;
  while (readers.length) await readers.pop()!.stop();
  rmSync(root, { recursive: true, force: true });
});

test('off by default: the offered schemas and a show through OKFy are as before', async () => {
  const before = memoryReads();
  expect(memoryReads(false)).toEqual(before);
  expect(isolateMemoryTools(recipe, [memory()], bundle, join(root, 'store')).reads).toEqual(before);
  expect(memoryReads(true)).toEqual({ ...before, readMain: true });
  const r = reader(before);
  // As OKFy lists them, whatever the order of the recipe.
  expect(r.tools).toEqual(['okfy_query', 'okfy_show', 'okfy_overview'].map(name => ordinaryTool({ name })) as never);
  expect(await r.raw(...show('notes/a'))).toEqual({ text: '"REACHED OKFY"', isError: false });
  const list = await r.ok('okfy_overview', {});
  expect(list.commit).toBeUndefined();
  expect(await r.no('okfy_overview', { offset: 1, commit: git('rev-parse', 'main') })).toContain('unsupported notes argument');
});

test("the recipe's own lists of tools hold for the reads by their names of now and of before", () => {
  const agent = { allowedTools: ['memory--okfy_show', 'memory--search'], denyTools: ['memory--okfy_overview'] };
  const refused: string[] = [];
  memoryReads(true, agent, refused);
  expect(agent.allowedTools).toEqual(['memory--okfy_show', 'memory--search', 'memory--okfy_query', 'memory--read']);
  expect(refused.sort()).toEqual(['memory--okfy_overview', 'memory--okfy_write', 'memory--overview']);
});

test('the offered schemas name what is served, and only that', async () => {
  const { tools } = reader();
  const keys = Object.fromEntries(tools.map((t: Answer) => [t.name, Object.keys(t.inputSchema.properties).sort()]));
  expect(keys).toEqual({
    read: ['concept_id', 'max_chars', 'outline', 'section'],
    search: ['expand', 'from', 'max_tokens', 'n', 'passages', 'text', 'to', 'type'],
    overview: ['commit', 'depth', 'listing', 'max_items', 'offset', 'prefix'],
  });
  for (const { name, description, inputSchema } of tools.slice(2) as Answer[]) {
    expect([name, description]).toEqual([name, expect.stringContaining('also give the commit of the page before') as never]);
    expect(description).toContain('status "restart"');
    expect(inputSchema.properties.commit.description).toBe('Required with an offset above 0: the commit of the page before.');
  }
  const r = reader();
  for (const more of [{ max_tokens: 9 }, { commit: git('rev-parse', 'main') }]) {
    expect(await r.no('okfy_show', { concept_id: 'notes/a', ...more })).toContain('unsupported notes argument');
  }
  expect(await r.no('okfy_write', { concept_id: 'notes/a' })).toContain('not available');
  expect(await r.no('okfy_write', { offset: 1 })).toContain('not available');
  expect(await r.no(...show('core/identity'))).toContain('notes/');
});

test('a tool answers by its own name and by OKFy\'s, which it had before, alike', async () => {
  const r = reader();
  expect(r.tools.map((t: Answer) => t.name)).toEqual(['search', 'read', 'overview']);
  for (const [own, before, input] of [['read', 'okfy_show', { concept_id: 'notes/a' }], ['overview', 'okfy_overview', {}],
    ['overview', 'okfy_overview', { offset: 1 }], ['read', 'okfy_show', { concept_id: 'core/identity' }], ['search', 'okfy_query', { text: '?' }]] as const) {
    const answer = await r.raw(own, input);
    expect([own, answer]).toEqual([own, await r.raw(before, input)]);
  }
  expect((await r.ok('read', { concept_id: 'notes/a' })).content).toContain('Page a v1');
  // What the recipe leaves out is out by either name.
  const two = reader({ ...memoryReads(true), tools: ['okfy_query', 'okfy_show'] });
  expect(two.tools.map((t: Answer) => t.name)).toEqual(['search', 'read']);
  for (const name of ['overview', 'okfy_overview', 'write', 'show', 'query']) expect(await two.no(name, {})).toContain('not available');
});

test('each call answers from main as it is then, and names the commit; drafts, the index and other branches are not shown', async () => {
  const r = reader();
  const v1 = git('rev-parse', 'main');
  write('notes/a.md', 'Draft.\n');
  write('notes/staged.md', 'Draft.\n');
  git('add', 'notes/staged.md');
  expect(await r.ok(...show('notes/a'))).toMatchObject({ commit: v1, content: 'Page a v1. See [b](b.md).\n',
    links: [{ id: 'notes/b', exists: true }], epoch: { status: 'none' } });
  expect(names(await r.ok('okfy_overview', {}))).toEqual(['notes/a', 'notes/b', 'notes/c', 'notes/d']);
  if (OKFY_PYTHON) {
    const none = await r.ok('okfy_query', { text: 'draft' });
    expect([none.commit, none.results]).toEqual([v1, []]);
  }
  expect(await r.no(...show('notes/staged'))).toContain(`there is no note notes/staged in commit ${v1} of main`);
  // A commit on another branch, which is not checked out.
  git('checkout', '-q', '-b', 'side');
  commit('drafts');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  expect((await r.ok(...show('notes/a'))).commit).toBe(v1);
  // main moves: the same process, the next call.
  git('update-ref', 'refs/heads/main', 'side');
  expect(await r.ok(...show('notes/a'))).toMatchObject({ commit: git('rev-parse', 'side'), content: 'Draft.\n' });
  expect(names(await r.ok('okfy_overview', {}))).toContain('notes/staged');
});

test('while main moves all the time every answer is whole: its list, links and texts are of the commit it names', async () => {
  const stop = join(root, 'stop');
  // Each round renames its one page and changes every text, in one commit.
  const writer = Bun.spawn(['/bin/sh', '-c', `i=0; while [ $i -lt 500 ] && [ ! -e "$1" ]; do i=$((i+1));
    rm -f "$2"/notes/r*.md; echo "round $i" > "$2/notes/r$i.md"; echo "round $i [now](r$i.md)" > "$2/notes/a.md"
    git -C "$2" add -A && git -C "$2" -c user.name=F -c user.email=f@invalid -c commit.gpgsign=false -c gc.auto=0 commit -qm "$i" || exit 1
    done`, 'sh', stop, bundle], { env, stdout: 'ignore', stderr: 'pipe' });
  const seen = new Set<string>();
  try {
    const r = reader();
    for (let i = 0; i < 40; i++) {
      const page = await r.ok(...show('notes/a'));
      seen.add(page.commit);
      expect(page.content).toBe(`${git('show', `${page.commit}:notes/a.md`)}\n`);
      expect(page.links.every((l: { exists: boolean }) => l.exists)).toBe(true);
      if (!OKFY_PYTHON) continue;
      const found = await r.ok('okfy_query', { text: 'round' });
      const subject = git('log', '-1', '--format=%s', found.commit);
      if (subject !== 'seed') {
        expect(found.results.map((x: Answer) => x.id).sort()).toEqual(['notes/a', `notes/r${subject}`]);
        for (const { excerpt } of found.results) expect(excerpt).toStartWith(`round ${subject}`);
      }
      seen.add(found.commit);
    }
  } finally {
    writeFileSync(stop, '');
    await writer.exited;
  }
  expect([writer.exitCode, await new Response(writer.stderr).text()]).toEqual([0, '']);
  expect(seen.size).toBeGreaterThan(5);
}, 60_000);

describe('the branch is the one the symbolic HEAD names', () => {
  const calls = [show('notes/b'), show('notes/none'), ['okfy_overview', {}], ['okfy_query', { text: 'v1' }]] as const;

  test.each(['master', 'notes/live', 'zażółć'])('%s: read, paged and compared with the epoch as main is; an older main beside it is not used', async name => {
    const r = reader();
    const old = git('rev-parse', 'main');
    git('checkout', '-q', '-b', name);
    write('notes/a.md', 'Page a v2.\n');
    const v2 = commit('v2');
    setEpoch(epochRecord('published', v2));
    const check = async () => {
      expect(await r.ok(...show('notes/a'))).toMatchObject({ commit: v2, content: 'Page a v2.\n', epoch: { status: 'on-main', commit: v2 } });
      expect(await r.no(...show('notes/none'))).toContain(`there is no note notes/none in commit ${v2} of ${name} (`);
      const first = await r.ok('okfy_overview', { max_items: 2 });
      expect(first).toMatchObject({ commit: v2, next_offset: 2 });
      expect(names(await r.ok('okfy_overview', { max_items: 2, offset: 2, commit: v2 }))).toEqual(['notes/c', 'notes/d']);
      expect(await r.ok('okfy_overview', { offset: 2, commit: old })).toMatchObject({ status: 'restart', reason: 'commit-not-current' });
    };
    await check();
    git('branch', '-D', 'main');
    await check();
  });

  test('a detached HEAD is refused with that reason, also for a next page and with main there; checking a branch out ends it', async () => {
    const r = reader();
    const v1 = git('rev-parse', 'main');
    git('checkout', '-q', '--detach');
    for (const [tool, args] of [...calls, ['okfy_overview', { offset: 1, commit: v1 }], ['okfy_overview', { offset: 1 }]] as const) {
      expect(await r.no(tool, args)).toBe("Bundle memory: the notes cannot be read now (the bundle's HEAD is detached, so no branch " +
        'is checked out); this does not say that a note is absent');
    }
    git('checkout', '-q', 'main');
    expect(await r.ok('okfy_overview', { offset: 1, commit: v1 })).toMatchObject({ commit: v1, total: 4 });
  });

  test('a HEAD that names no branch, a branch without a commit, or an unreadable HEAD: unavailable, and main is not used instead', async () => {
    const r = reader();
    git('update-ref', 'refs/remotes/origin/main', 'main');
    const head = join(bundle, '.git/HEAD');
    for (const [text, why] of [['ref: refs/remotes/origin/main\n', "HEAD does not name a branch"],
      ['ref: refs/heads/unborn\n', 'the checked-out branch unborn has no readable commit'], ['garbage\n', 'gave no answer']] as const) {
      writeFileSync(head, text);
      for (const [tool, args] of calls) {
        const said = await r.no(tool, args);
        expect(said).toContain(why);
        expect(said).toContain('does not say that a note is absent');
      }
    }
  });

  test('HEAD that moves to another branch or is detached within a call: the call stays on the one it found, the next one follows', async () => {
    const v1 = git('rev-parse', 'main');
    git('checkout', '-q', '-b', 'master');
    write('notes/a.md', 'Page a v2.\n');
    git('rm', '-q', 'notes/d.md');
    const v2 = commit('v2');
    git('symbolic-ref', 'HEAD', 'refs/heads/main');
    // Git as the reader finds it: right after the answer about HEAD, HEAD is what the file `move` says.
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), `#!/bin/sh
PATH='${env.PATH}'; export PATH
git "$@"; code=$?
case " $* " in *' symbolic-ref '*) echo asked >> '${root}/asked'; cat '${root}/move' > '${bundle}/.git/HEAD';; esac
exit $code
`);
    chmodSync(join(bin, 'git'), 0o700);
    const r = reader();
    process.env.PATH = `${bin}:${env.PATH}`;
    const move = (to: string) => writeFileSync(join(root, 'move'), `${to}\n`);
    move('ref: refs/heads/master');
    expect(await r.ok(...show('notes/a'))).toMatchObject({ commit: v1, content: 'Page a v1. See [b](b.md).\n' });
    move('ref: refs/heads/main');
    expect(await r.ok('okfy_overview', {})).toMatchObject({ commit: v2, total: 3 });
    move('ref: refs/heads/master');
    const first = await r.ok('okfy_overview', { max_items: 2 });
    expect(first).toMatchObject({ commit: v1, total: 4, next_offset: 2 });
    // The branch did not move, HEAD did: the page before is of another version.
    move(v1);
    expect(await r.ok('okfy_overview', { max_items: 2, offset: 2, commit: v1 })).toMatchObject({ status: 'restart', reason: 'commit-not-current' });
    expect(await r.no(...show('notes/a'))).toContain('HEAD is detached');
    // Asked once in each call.
    expect(readFileSync(join(root, 'asked'), 'utf8')).toBe('asked\n'.repeat(5));
  });
});

describe('the next page', () => {
  /** Exactly this, and no error: no text, list or ID of a note, no count and no commit to go on with. */
  const restarts = async (r: ReturnType<typeof reader>, tool: string, args: object, reason: string) => {
    const answer = await r.ok(tool, args);
    expect(answer).toEqual({ scope: 'notes', status: 'restart', reason, epoch: { status: 'none' }, notice: expect.any(String) });
    expect(answer.notice).toContain('start again from the first page: the same call without offset and commit');
    expect(answer.notice).toContain('says nothing about which notes exist');
  };
  const calls = [['okfy_overview', { max_items: 2 }], ['okfy_overview', { depth: 1, max_items: 2 }]] as const;

  test('is served with the commit of the page before, while main still names it', async () => {
    const r = reader();
    const first = await r.ok('okfy_overview', { max_items: 2 });
    expect(first).toMatchObject({ next_offset: 2, total: 4 });
    const next = { offset: first.next_offset, commit: first.commit };
    const second = await r.ok('okfy_overview', { max_items: 2, ...next });
    expect(second).toMatchObject({ commit: first.commit, total: 4 });
    expect([...names(first), ...names(second)]).toEqual(['notes/a', 'notes/b', 'notes/c', 'notes/d']);
    expect(await r.ok('okfy_overview', { depth: 1, max_items: 2, ...next })).toMatchObject({ commit: first.commit,
      entries: [{ path: 'notes/c' }, { path: 'notes/d' }] });
    // A search has no next page.
    expect(await r.no('okfy_query', { text: 'v1', ...next })).toContain('unsupported notes argument');
    // Offset 0 is the first page, with or without commit.
    for (const args of [{ offset: 0 }, { offset: 0, commit: first.commit }]) expect((await r.ok('okfy_overview', args)).total).toBe(4);
  });

  test('of an earlier main: start again, and a note deleted since is not shown', async () => {
    const r = reader();
    const { commit: v1 } = await r.ok('okfy_overview', { max_items: 2 });
    git('rm', '-q', 'notes/d.md');
    const v2 = commit('delete d');
    for (const [tool, args] of calls) {
      for (const offset of [0, 2]) await restarts(r, tool, { ...args, offset, commit: v1 }, 'commit-not-current');
    }
    expect(await r.no(...show('notes/d'))).toContain(`there is no note notes/d in commit ${v2} of main`);
    // The guidance works.
    const first = await r.ok('okfy_overview', { max_items: 2 });
    expect([names(first), first.commit]).toEqual([['notes/a', 'notes/b'], v2]);
    expect(names(await r.ok('okfy_overview', { max_items: 2, offset: first.next_offset, commit: v2 }))).toEqual(['notes/c']);
    if (OKFY_PYTHON) {
      expect((await r.ok('okfy_query', { text: 'v1' })).results.map((x: Answer) => x.id)).toEqual(['notes/a', 'notes/b', 'notes/c']);
    }
  });

  test('without commit: start again, whether or not main moved', async () => {
    const r = reader();
    for (const [tool, args] of calls) await restarts(r, tool, { ...args, offset: 2 }, 'commit-missing');
    write('notes/e.md', 'Page e v1.\n');
    commit('e');
    for (const [tool, args] of calls) await restarts(r, tool, { ...args, offset: 2 }, 'commit-missing');
    // An offset that is none is still an argument error.
    for (const offset of [-1, '2', null]) expect(await r.no('okfy_overview', { offset })).toContain('outside pilot bounds');
  });

  test('of any other ID gets the same answer whether the object is there, unpublished, damaged or not there', async () => {
    const r = reader();
    const v1 = git('rev-parse', 'main');
    write('notes/a.md', 'Page a v2.\n');
    commit('v2');
    const secret = gitIn('unpublished words\n', 'hash-object', '-w', '--stdin');
    const notes = gitIn(`100644 blob ${secret}\tsecret.md\n`, 'mktree');
    const dangling = git('commit-tree', gitIn(`040000 tree ${notes}\tnotes\n`, 'mktree'), '-p', v1, '-m', 'dangling');
    git('tag', '-a', '-m', 'tag', 'v1', v1);
    const ids = [v1, dangling, git('rev-parse', 'v1'), git('rev-parse', 'main^{tree}'), 'e'.repeat(40), 'f'.repeat(64)];
    const all = async () => {
      for (const id of ids) {
        await restarts(r, 'okfy_overview', { offset: 1, commit: id }, 'commit-not-current');
        expect(await r.no('okfy_query', { text: 'unpublished words', commit: id })).toContain('unsupported notes argument');
      }
    };
    await all();
    // The earlier commit is damaged, then gone: it is not looked up, so nothing changes.
    const path = join(bundle, '.git/objects', v1.slice(0, 2), v1.slice(2));
    rmSync(path);
    writeFileSync(path, 'damaged');
    await all();
    rmSync(path);
    await all();
  });

  test('only a full commit ID, and only beside offset', async () => {
    const r = reader();
    const v1 = git('rev-parse', 'main');
    for (const args of [{ commit: v1 }, ...['main', 'HEAD', v1.slice(0, 12), v1.toUpperCase(), `${v1}\n`, `${v1}^`, '', 7, null]
      .map(id => ({ commit: id, offset: 1 }))]) {
      expect([args, await r.no('okfy_overview', args)]).toEqual([args, expect.stringContaining('must be the full commit ID') as never]);
    }
  });
});

describe('a search and OKFy', () => {
  /** The stand-in OKFy, with its own answer to okfy_query. */
  const standIn = (onQuery: string) => writeFileSync(okfy, `#!${process.execPath}
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'okfy', version: '0' } } }));
  const say = text => console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }));
  if (params?.name === 'okfy_query') { ${onQuery} }
}`, { mode: 0o700 });

  test.skipIf(!OKFY_PYTHON)('OKFy as it is served finds the committed page and quotes it; the working tree is searched only without gitPublication', async () => {
    writeFileSync(okfy, `#!/bin/sh\nexec '${OKFY_PYTHON}' -B -m okfy_mcp "$@"\n`, { mode: 0o700 });
    write('meta/purpose.md', '---\ntype: Purpose\ntitle: p\n---\np\n');
    write('notes/memory.md', '---\ntype: note\ntitle: Памʼять\ndescription: rc.4\n---\nСтіл.\n');
    write('notes/timeline/2026-12/r.md', '---\ntype: timeline\ntitle: r\nperiod_start: 2026-12-15T10:00:00Z\n---\nпам’ять\n');
    write('core/memory.md', '---\ntype: note\ntitle: пам’ять\n---\nx\n');
    const v = commit('memory');
    write('notes/draft.md', 'пам’ять draft\n');
    const r = reader();
    const ids = (answer: Answer) => answer.results.map((x: Answer) => x.id);
    const found = await r.ok('okfy_query', { text: "пам'яттю rc.4" });
    expect(found).toMatchObject({ scope: 'notes', commit: v, epoch: { status: 'none' },
      results: [{ id: 'notes/memory', title: 'Памʼять', score: expect.any(Number), excerpt: 'rc.4\n\nСтіл.' }] });
    expect(Object.keys(found.results[0])).toEqual(['id', 'title', 'score', 'excerpt']);
    expect(ids(await r.ok('okfy_query', { text: '2026-12-15', type: 'timeline' }))).toEqual(['notes/timeline/2026-12/r']);
    expect(ids(await reader(memoryReads()).ok('okfy_query', { text: 'пам’ять' })).sort()).toEqual(['notes/draft', 'notes/memory']);
  }, 60_000);

  test('an OKFy that does not know the arguments, or refuses: no result is shown, the reason is, and the other reads go on', async () => {
    for (const [answer, why] of [
      [{ results: [{ id: 'core/identity', score: 9 }] }, 'this OKFy cannot search one folder of one version; it must be updated'],
      [{ error: 'E_QUERY_COMMIT', message: 'E_QUERY_COMMIT: object x is damaged' }, 'OKFy: E_QUERY_COMMIT: object x is damaged'],
    ] as const) {
      standIn(`say(${JSON.stringify(JSON.stringify(answer))});`);
      const r = reader();
      expect(await r.no('okfy_query', { text: 'v1' })).toBe(`Bundle memory: the search did not run (${why}); this does not say that ` +
        'nothing matches. Try again later, or look for the page with memory--overview.');
      expect((await r.ok(...show('notes/a'))).content).toContain('Page a v1');
      expect((await r.ok('okfy_overview', {})).total).toBe(4);
    }
  });

  test('an OKFy that stops while it is asked: the search says so; one that is slow holds up no other read', async () => {
    standIn('setTimeout(() => process.exit(1), 1000);');
    const r = reader();
    const order: string[] = [];
    const search = r.no('okfy_query', { text: 'v1' }).finally(() => order.push('search'));
    await r.ok(...show('notes/a')).finally(() => order.push('show'));
    expect(await search).toContain('the search did not run (OKFy stopped)');
    expect(order).toEqual(['show', 'search']);
  });
});

describe('main cannot be read', () => {
  test('a missing or damaged commit, page or ref, or no main: unavailable, not absent, and nothing from disk or an older commit', async () => {
    const r = reader();
    const v1 = git('rev-parse', 'main');
    write('notes/b.md', 'Page b v2.\n');
    const v2 = commit('v2');
    const path = (id: string) => join(bundle, '.git/objects', id.slice(0, 2), id.slice(2));
    const said = expect.stringMatching(/does not say that (a note is absent|nothing matches)/) as never;
    const unavailable = async () => {
      for (const [tool, args] of [show('notes/b'), show('notes/none'), ['okfy_overview', {}], ['okfy_query', { text: 'v1' }],
        ['okfy_overview', { offset: 1, commit: v2 }]] as const) {
        expect([tool, args, await r.no(tool, args)]).toEqual([tool, args, said]);
      }
    };
    for (const id of [v2, git('rev-parse', 'main^{tree}'), git('rev-parse', 'main:notes'), git('rev-parse', 'main:notes/b.md')]) {
      const bytes = readFileSync(path(id));
      rmSync(path(id));
      await unavailable();
      writeFileSync(path(id), bytes.subarray(0, 8));
      await unavailable();
      rmSync(path(id));
      writeFileSync(path(id), bytes);
    }
    expect((await r.ok(...show('notes/b'))).commit).toBe(v2);
    // A hole in the history: only the epoch, which asks for it, is unclear.
    write('notes/b.md', 'Page b v3.\n');
    const v3 = commit('v3');
    renameSync(path(v2), join(root, 'v2'));
    expect(await r.ok('okfy_overview', { offset: 1, commit: v3 })).toMatchObject({ total: 4, commit: v3 });
    setEpoch(epochRecord('published', v1));
    expect(await r.ok(...show('notes/b'))).toMatchObject({ commit: v3, epoch: { status: 'unverified' } });
    renameSync(join(root, 'v2'), path(v2));
    // Another branch has that name's tail; main itself, still checked out, is not there.
    git('branch', 'refs/heads/main', v1);
    git('update-ref', '-d', 'refs/heads/main');
    await unavailable();
    writeFileSync(join(bundle, '.git/refs/heads/main'), 'garbage\n');
    await unavailable();
    renameSync(join(bundle, '.git'), join(root, 'away'));
    expect(existsSync(join(bundle, 'notes/b.md'))).toBe(true);
    await unavailable();
    renameSync(join(root, 'away'), join(bundle, '.git'));
    writeFileSync(join(bundle, '.git/refs/heads/main'), `${v3}\n`);
    expect((await r.ok(...show('notes/b'))).content).toBe('Page b v3.\n');
  }, 30_000);
});

test("OKFy's epoch is reported beside the read, and no state of it stops or changes one", async () => {
  const r = reader();
  const v1 = git('rev-parse', 'main');
  write('notes/a.md', 'Page a v2.\n');
  const v2 = commit('v2');
  const stray = git('commit-tree', 'main^{tree}', '-p', v1, '-m', 'stray');
  const looks = async (epoch: object) => {
    expect(await r.ok(...show('notes/a'))).toMatchObject({ commit: v2, content: 'Page a v2.\n', epoch });
    expect(await r.ok('okfy_overview', {})).toMatchObject({ commit: v2, total: 4, epoch });
    expect(await r.ok('okfy_overview', { offset: 1, commit: v2 })).toMatchObject({ commit: v2, total: 4, epoch });
    expect(await r.ok('okfy_overview', { offset: 1, commit: v1 })).toMatchObject({ status: 'restart', epoch });
  };
  await looks({ status: 'none' });
  setEpoch(epochRecord('published', v2));
  await looks({ status: 'on-main', commit: v2 });
  // main went on after the publication.
  setEpoch(epochRecord('published', v1));
  await looks({ status: 'on-main', commit: v1 });
  setEpoch(epochRecord('published', stray));
  await looks({ status: 'mismatch', commit: stray });
  expect(await r.no(...show('notes/none'))).toContain('(epoch: mismatch)');
  const unclear = [epochRecord('not-published', null), epochRecord('published', null), epochRecord('published', 'e'.repeat(40)),
    epochRecord('published', 'main'), epochRecord('other', v2), 'not json', 'null', '[]', JSON.stringify({ commit: v2, outcome: 'published' }),
    epochRecord('published', v2) + ' '.repeat(5000)];
  for (const text of unclear) {
    setEpoch(text);
    await looks({ status: 'unverified' });
  }
  git('update-ref', 'refs/okfy/epoch', v2);
  await looks({ status: 'unverified' });
  for (const ref of ['garbage', 'b'.repeat(40)]) {
    writeFileSync(join(bundle, '.git/refs/okfy/epoch'), `${ref}\n`);
    await looks({ status: 'unverified' });
  }
}, 60_000);
