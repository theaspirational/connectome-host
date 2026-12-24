// The ordinary notes reads under `gitPublication` (main-reads.ts), through the real reader process as the Host
// starts it. A fictional bundle in a real Git repository; the OKFy child is a stand-in that only lists tools and
// would show itself if a read reached it. No provider, network or credentials.
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { McplServerConfig } from '@animalabs/agent-framework';
import { isolateMemoryTools } from '../extensions/bundle-memory/dispatch.js';
import { register } from '../extensions/bundle-memory/index.js';
import { ordinaryTool, READ_MAIN } from '../extensions/bundle-memory/notes-scope.js';

let root: string;
let bundle: string;
let okfy: string;
const readers: Array<{ stop(): Promise<void> }> = [];

const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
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
/** The ordinary server as the extension's own tool isolation gives it to the Host. */
function ordinaryServer(gitPublication?: boolean): McplServerConfig {
  let isolate: ((...args: never[]) => { servers: McplServerConfig[] }) | undefined;
  const api = new Proxy({}, { get: (_t, name) => name === 'registerToolIsolation'
    ? (fn: typeof isolate) => { isolate = fn; } : name === 'usePrivateProviderAttempts' ? undefined : () => {} });
  register(api as never, { bundlePath: bundle, dnaSha256: 'a'.repeat(64),
    readBeforeWrite: { enabled: true }, nativeReview: { enabled: true, v1Window: true, v1AutoStart: true }, ...(gitPublication === undefined ? {} : { gitPublication }) });
  return isolate!(...[recipe, [memory()], join(root, 'store')] as never[]).servers[0]!;
}

type Answer = Record<string, any>;
function reader(server = ordinaryServer(true)) {
  const child = Bun.spawn([server.command!, ...server.args!], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
    env: { ...env, HOME: root, TMPDIR: root } });
  const lines = (async function* () {
    let rest = '';
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream() as never) as unknown as AsyncIterable<string>) {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop()!;
      yield* parts;
    }
  })();
  let id = 0;
  const send = async (method: string, params: object = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
    await child.stdin.flush();
    const reply = JSON.parse((await lines.next()).value as string) as Answer;
    expect(reply.id).toBe(id);
    return reply.result as Answer;
  };
  const raw = async (name: string, args: object) => {
    const result = await send('tools/call', { name, arguments: args });
    return { text: result.content[0].text as string, isError: result.isError as boolean };
  };
  const self = {
    send, raw,
    ok: async (name: string, args: object): Promise<Answer> => {
      const { text, isError } = await raw(name, args);
      if (isError) throw new Error(text);
      return JSON.parse(text) as Answer;
    },
    no: async (name: string, args: object): Promise<string> => {
      const { text, isError } = await raw(name, args);
      expect([text, isError]).toEqual([text, true]);
      return text;
    },
    stop: async () => { child.stdin.end(); await child.exited; },
  };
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
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'tools/list'
    ? { tools: ['okfy_show', 'okfy_query', 'okfy_overview'].map(name => ({ name, description: 'raw' })) }
    : { isError: false, content: [{ type: 'text', text: '"REACHED OKFY"' }] } }));
}`, { mode: 0o700 });
  write('core/identity.md', 'Core v1.\n');
  for (const name of ['a', 'b', 'c', 'd']) write(`notes/${name}.md`, `Page ${name} v1. See [b](b.md).\n`);
  git('init', '-q', '-b', 'main');
  commit('seed');
});
afterEach(async () => {
  while (readers.length) await readers.pop()!.stop();
  rmSync(root, { recursive: true, force: true });
});

test('off by default: the launcher, the offered schemas and a show through OKFy are as before', async () => {
  const before = ordinaryServer();
  expect(before.args!.slice(2)).toEqual([okfy, bundle]);
  expect(ordinaryServer(false)).toEqual(before);
  expect(isolateMemoryTools(recipe, [memory()], bundle, join(root, 'store')).servers[0]).toEqual(before);
  expect(ordinaryServer(true).args).toEqual([...before.args!, READ_MAIN]);
  const r = reader(before);
  expect((await r.send('tools/list')).tools).toEqual(['okfy_show', 'okfy_query', 'okfy_overview'].map(name => ordinaryTool({ name })));
  expect(await r.raw(...show('notes/a'))).toEqual({ text: '"REACHED OKFY"', isError: false });
  const list = await r.ok('okfy_overview', {});
  expect(list.commit).toBeUndefined();
  expect(await r.no('okfy_overview', { offset: 1, commit: git('rev-parse', 'main') })).toContain('unsupported notes argument');
});

test('the offered schemas name what is served, and only that', async () => {
  const { tools } = await reader().send('tools/list');
  const keys = Object.fromEntries(tools.map((t: Answer) => [t.name, Object.keys(t.inputSchema.properties).sort()]));
  expect(keys).toEqual({
    okfy_show: ['concept_id', 'max_chars'],
    okfy_query: ['commit', 'expand', 'max_tokens', 'n', 'offset', 'passages', 'text', 'type'],
    okfy_overview: ['commit', 'depth', 'listing', 'max_items', 'offset', 'prefix'],
  });
  const r = reader();
  for (const more of [{ section: 'x' }, { outline: true }, { max_tokens: 9 }, { commit: git('rev-parse', 'main') }]) {
    expect(await r.no('okfy_show', { concept_id: 'notes/a', ...more })).toContain('unsupported notes argument');
  }
  expect(await r.no('okfy_write', { concept_id: 'notes/a' })).toContain('not available');
  expect(await r.no(...show('core/identity'))).toContain('notes/');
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
  expect((await r.ok('okfy_query', { text: 'draft' })).results).toEqual([]);
  expect(await r.no(...show('notes/staged'))).toContain(`there is no note notes/staged in commit ${v1} of main`);
  // A commit on another, checked-out branch.
  git('checkout', '-q', '-b', 'side');
  commit('drafts');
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
      expect(page.content).toBe(`${git('show', `${page.commit}:notes/a.md`)}\n`);
      expect(page.links.every((l: { exists: boolean }) => l.exists)).toBe(true);
      const found = await r.ok('okfy_query', { text: 'round' });
      const subject = git('log', '-1', '--format=%s', found.commit);
      if (subject !== 'seed') {
        expect(found.results.map((x: Answer) => x.id).sort()).toEqual(['notes/a', `notes/r${subject}`]);
        for (const { description } of found.results) expect(description).toStartWith(`round ${subject}`);
      }
      seen.add(page.commit).add(found.commit);
    }
  } finally {
    writeFileSync(stop, '');
    await writer.exited;
  }
  expect([writer.exitCode, await new Response(writer.stderr).text()]).toEqual([0, '']);
  expect(seen.size).toBeGreaterThan(5);
}, 60_000);

describe('the next page', () => {
  test('with the commit of the page before stays on that version while main moves; without it, it is of the new main', async () => {
    const r = reader();
    const first = await r.ok('okfy_overview', { max_items: 2 });
    expect(first).toMatchObject({ next_offset: 2, total: 4 });
    git('rm', '-q', 'notes/a.md');
    write('notes/c.md', 'Page c v2.\n');
    const v2 = commit('v2');
    const next = { offset: first.next_offset, commit: first.commit };
    expect(await r.ok('okfy_overview', { max_items: 2, ...next })).toMatchObject({
      concepts: [{ id: 'notes/c' }, { id: 'notes/d' }], total: 4, commit: first.commit, main: v2 });
    expect(await r.ok('okfy_overview', { depth: 1, ...next })).toMatchObject({ total: 4, commit: first.commit });
    expect((await r.ok('okfy_query', { text: 'v1', ...next })).results.map((x: Answer) => x.id)).toEqual(['notes/c', 'notes/d']);
    const moved = await r.ok('okfy_overview', { max_items: 2, offset: 2 });
    expect([names(moved), moved.commit, moved.main]).toEqual([['notes/d'], v2, undefined]);
    // main itself, by its ID, is a next page as well.
    expect((await r.ok('okfy_overview', { offset: 2, commit: v2 })).main).toBeUndefined();
  });

  test('of a commit that is unpublished, dangling, rewritten away, gone or no commit: start again; no such text is shown', async () => {
    const r = reader();
    const v1 = git('rev-parse', 'main');
    const secret = gitIn('unpublished words\n', 'hash-object', '-w', '--stdin');
    const notes = gitIn(`100644 blob ${secret}\tsecret.md\n`, 'mktree');
    const dangling = git('commit-tree', gitIn(`040000 tree ${notes}\tnotes\n`, 'mktree'), '-p', v1, '-m', 'dangling');
    git('branch', 'draft', dangling);
    git('tag', '-a', '-m', 'tag', 'v1', v1);
    const other = [dangling, git('rev-parse', 'v1'), `${v1.slice(0, -1)}${v1.endsWith('0') ? '1' : '0'}`, git('rev-parse', 'main^{tree}'), 'f'.repeat(64)];
    for (const id of other) {
      for (const [tool, args] of [['okfy_overview', {}], ['okfy_query', { text: 'unpublished words' }]] as const) {
        const said = await r.no(tool, { ...args, offset: 0, commit: id });
        // The same words whether the object exists or not.
        expect(said).toBe(`Bundle memory: commit ${id} is not in main now, so its next page cannot be given; start again from the first page, without offset and commit`);
      }
    }
    expect((await r.ok('okfy_overview', { offset: 1, commit: v1 })).commit).toBe(v1);
    // main is rewritten: first the old commit still exists, then it does not.
    git('checkout', '-q', '--orphan', 'again');
    commit('again');
    git('branch', '-M', 'main');
    expect(await r.no('okfy_overview', { offset: 1, commit: v1 })).toContain('start again from the first page');
    git('tag', '-d', 'v1');
    git('branch', '-D', 'draft');
    git('reflog', 'expire', '--expire=now', '--all');
    git('gc', '-q', '--prune=now');
    expect(await r.no('okfy_overview', { offset: 1, commit: v1 })).toContain('start again from the first page');
    expect((await r.ok('okfy_overview', {})).commit).toBe(git('rev-parse', 'main'));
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

describe('main cannot be read', () => {
  test('a missing or damaged commit, page or ref, or no main: unavailable, not absent, and nothing from disk or an older commit', async () => {
    const r = reader();
    const v1 = git('rev-parse', 'main');
    write('notes/b.md', 'Page b v2.\n');
    const v2 = commit('v2');
    const path = (id: string) => join(bundle, '.git/objects', id.slice(0, 2), id.slice(2));
    const said = expect.stringContaining('does not say that a note is absent') as never;
    const unavailable = async () => {
      for (const [tool, args] of [show('notes/b'), show('notes/none'), ['okfy_overview', {}], ['okfy_query', { text: 'v1' }]] as const) {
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
    // A hole in the history says nothing about what main contains: neither "start again" nor a page.
    write('notes/b.md', 'Page b v3.\n');
    const v3 = commit('v3');
    renameSync(path(v2), join(root, 'v2'));
    expect(await r.no('okfy_overview', { offset: 1, commit: v1 })).toEqual(said);
    setEpoch(epochRecord('published', v1));
    expect(await r.ok(...show('notes/b'))).toMatchObject({ commit: v3, epoch: { status: 'unverified' } });
    renameSync(join(root, 'v2'), path(v2));
    // Another branch has that name's tail; main itself is not there.
    git('branch', 'refs/heads/main', v1);
    git('checkout', '-q', '--detach');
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
    expect((await r.ok('okfy_overview', { offset: 1, commit: v1 })).epoch).toEqual(epoch as never);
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
