// OKFy as a process that is there only while something is asked of it (okfy-process.ts): what a kill, a hang, a Python that is
// away and the end of the Host cost the agent's memory tools and a Review. The real OKFy over stdio where it can be, a stand-in
// where OKFy itself is to fail; a fictional bundle, no provider or network.
import { PROGRAMS, script } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import type { McplServerConfig } from '@animalabs/agent-framework';
import { digest, openReviewMemory, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import { OkfyProcess, type OkfyProcessOwner } from '../extensions/bundle-memory/okfy-process.js';
import { PublicationJournal } from '../extensions/bundle-memory/publication-journal.js';
import { memoryTools } from './fixtures/memory-tools.js';
import { waitForEnd } from './process-ended.js';

const PYTHON = process.env.OKFY_PUBLICATION_PYTHON ?? '';

let root: string;
let bundle: string;
/** What starts OKFy. It appends its process ID to `pids`. */
let okfy: string;
const open: Array<() => Promise<unknown>> = [];
const env = { ...PROGRAMS, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'F', GIT_AUTHOR_EMAIL: 'f@invalid', GIT_COMMITTER_NAME: 'F', GIT_COMMITTER_EMAIL: 'f@invalid' };
const git = (...args: string[]) => execFileSync('git', ['-C', bundle, ...args], { encoding: 'utf8', env }).trim();
const page = (title: string, body: string) => `---\ntype: Memory\ntitle: ${title}\ndescription: Synthetic.\n---\n${body}\n`;
const write = (rel: string, text: string) => {
  mkdirSync(dirname(join(bundle, rel)), { recursive: true });
  writeFileSync(join(bundle, rel), text);
};
const pids = () => existsSync(join(root, 'pids')) ? readFileSync(join(root, 'pids'), 'utf8').trim().split('\n').map(Number) : [];
const kill = async (pid = pids().at(-1)!) => { process.kill(pid, 'SIGKILL'); expect(await waitForEnd(pid, 5000)).toBe(true); };
const until = async (what: () => boolean) => { for (let i = 0; i < 400 && !what(); i++) await Bun.sleep(25); expect(what()).toBe(true); };
const config = (): McplServerConfig => ({ id: 'memory', command: okfy, args: ['serve', bundle], env: { ...env, HOME: root, TMPDIR: root } });
const tools = (idleMs?: number) => {
  const one = memoryTools({ root: bundle, readMain: true, tools: ['okfy_query', 'okfy_show', 'okfy_overview'], server: config() }, idleMs);
  open.push(one.stop);
  return one;
};
const realOkfy = () => writeFileSync(okfy, `#!/bin/sh\necho $$ >> '${root}/pids'\nexec '${PYTHON}' -B -m okfy_mcp "$@"\n`, { mode: 0o700 });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-okfy-process-')));
  bundle = join(root, 'bundle');
  okfy = join(root, 'okfy');
  write('meta/purpose.md', '---\ntype: Purpose\ntitle: p\n---\np\n');
  write('notes/garden.md', page('Garden', 'Roses by the wall.'));
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'seed');
});
afterEach(async () => {
  for (const stop of open.splice(0).reverse()) await stop();
  for (const pid of pids()) expect([pid, await waitForEnd(pid, 5000)]).toEqual([pid, true]);
  rmSync(root, { recursive: true, force: true });
});

describe('the process itself', () => {
  /** Answers each tools/call with its own process ID; `onCall` may do something else with it. */
  const standIn = (onCall = '') => script(okfy, `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(${JSON.stringify(join(root, 'pids'))}, process.pid + '\\n');
const start = (await Bun.file(${JSON.stringify(join(root, 'pids'))}).text()).trim().split('\\n').length;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const say = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  if (method === 'initialize') say({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'okfy', version: '0' } });
  if (method !== 'tools/call') continue;
  appendFileSync(${JSON.stringify(join(root, 'asked'))}, params.name + '\\n');
  const answer = () => say({ content: [{ type: 'text', text: String(process.pid) }] });
  ${onCall || 'answer();'}
}`);
  const make = (idleMs?: number, owner?: OkfyProcessOwner, more: object = {}) => {
    const one = new OkfyProcess({ ...config(), ...more }, owner, idleMs);
    open.push(() => one.close());
    return one;
  };
  const asked = () => readFileSync(join(root, 'asked'), 'utf8').trim().split('\n');
  const pidOf = async (answer: ReturnType<OkfyProcess['read']>) => Number((await answer).content[0]!.text);

  test('none runs until something is asked; reads that follow share one, and it is gone once nothing was asked for a while', async () => {
    standIn();
    const one = make(300);
    await Bun.sleep(200);
    expect(pids()).toEqual([]);
    const [a, b] = await Promise.all([pidOf(one.read('x', {})), pidOf(one.read('x', {}))]);
    expect([a, b, await pidOf(one.read('x', {}))]).toEqual([a, a, a]);
    expect(await waitForEnd(a, 5000)).toBe(true);
    expect(await pidOf(one.read('x', {}))).not.toBe(a);
    expect(pids()).toHaveLength(2);
  });

  test('killed while idle or in a read, at any moment: the read is asked again and answered', async () => {
    standIn('setTimeout(answer, 150);');
    const one = make();
    await one.read('x', {});
    await kill();
    await one.read('x', {});
    for (const after of [0, 20, 60, 100, 140]) {
      const reading = one.read('x', {});
      await Bun.sleep(after);
      process.kill(pids().at(-1)!, 'SIGKILL');
      expect(Number((await reading).content[0]!.text)).toBe(pids().at(-1)!);
    }
  });

  test('hangs in a read: that read fails after its limit, the hung one is killed, and the next read is answered', async () => {
    standIn("process.on('SIGTERM', () => {}); if (start > 1) answer();");
    const one = make(undefined, undefined, { requestTimeoutMs: 700 });
    await expect(one.read('x', {})).rejects.toThrow('OKFy gave no answer in time');
    const [hung] = pids();
    expect(await pidOf(one.read('x', {}))).toBe(pids()[1]!);
    expect(await waitForEnd(hung!, 6000)).toBe(true);
  }, 15_000);

  test('a call that is not a read is sent once, and what may still be at work on it is left to end it until the client is closed', async () => {
    standIn("if (params.name === 'read') answer();");
    let failed = 0;
    const one = make(200, { failed: () => { failed++; } }, { requestTimeoutMs: 500 });
    await expect(one.call('write', {})).rejects.toThrow();
    expect([failed, pids().length]).toEqual([1, 1]);
    await Bun.sleep(600);
    expect(await waitForEnd(pids()[0]!, 0)).toBe(false);
    expect(await pidOf(one.read('read', {}))).toBe(pids()[0]!);
    // Killed: nobody is at work on it any more, and it is not sent again.
    const writing = one.call('write', {}).catch((err: Error) => err);
    await until(() => asked().length === 3);
    await kill();
    expect(await writing).toBeInstanceOf(Error);
    expect([failed, asked()]).toEqual([2, ['write', 'read', 'write']]);
  }, 15_000);

  test('one that holds something is not ended for being idle, and its end is told', async () => {
    standIn();
    let [needed, failed] = [true, 0];
    const one = make(100, { needed: () => needed, failed: () => { failed++; } });
    await one.read('x', {});
    const [first] = pids();
    await Bun.sleep(400);
    expect(await waitForEnd(first!, 0)).toBe(false);
    await kill();
    await until(() => failed === 1);
    expect([one.alive, pids().length]).toEqual([false, 1]);
    needed = false;
    expect(await pidOf(one.call('step', {}))).toBe(pids()[1]!);
  });

  test('closed at any moment, also while it starts: every process is gone when close resolves, and none is started again', async () => {
    standIn('setTimeout(answer, 100);');
    for (const after of [0, 10, 40, 90, 150]) {
      const one = make();
      const reading = one.read('x', {}).catch((err: Error) => err);
      await Bun.sleep(after);
      await one.close();
      for (const pid of pids()) expect(await waitForEnd(pid, 0)).toBe(true);
      if (after < 90) expect(await reading).toBeInstanceOf(Error);
      await reading;
      await expect(one.read('x', {})).rejects.toThrow('closed');
    }
  });
});

describe.skipIf(!PYTHON)('the agent\'s memory tools over the real OKFy', () => {
  beforeEach(realOkfy);
  const ids = (answer: { results: Array<{ id: string }> }) => answer.results.map(hit => hit.id);
  const search = async (one: ReturnType<typeof tools>) => ids(await one.ok('okfy_query', { text: 'roses' }) as never);

  test('the first turn after a start, a kill at any moment, and a search without Python', async () => {
    const one = tools();
    // A list and a page need no OKFy at all.
    expect((await one.ok('okfy_overview', {})).total).toBe(1);
    expect((await one.ok('okfy_show', { concept_id: 'notes/garden' })).content).toContain('Roses');
    expect(pids()).toEqual([]);
    expect(await search(one)).toEqual(['notes/garden']);
    await kill();
    expect(await search(one)).toEqual(['notes/garden']);
    for (const after of [0, 5, 20, 60, 150]) {
      const searching = search(one);
      await Bun.sleep(after);
      try { process.kill(pids().at(-1)!, 'SIGKILL'); } catch { /* between two of them */ }
      expect(await searching).toEqual(['notes/garden']);
    }
    // Python is away for a while (an update of the system), then back.
    renameSync(okfy, join(root, 'away'));
    await kill();
    expect(await one.no('okfy_query', { text: 'roses' })).toContain('the search did not run (OKFy could not be started); this does not say that nothing matches');
    expect((await one.ok('okfy_show', { concept_id: 'notes/garden' })).content).toContain('Roses');
    renameSync(join(root, 'away'), okfy);
    expect(await search(one)).toEqual(['notes/garden']);
  }, 60_000);

  test('two Hosts on one bundle search at the same time, and one that ends takes nothing from the other', async () => {
    const [a, b] = [tools(), tools()];
    expect(await Promise.all([search(a), search(b)])).toEqual([['notes/garden'], ['notes/garden']]);
    await a.stop();
    expect(await search(b)).toEqual(['notes/garden']);
    expect(new Set(pids()).size).toBe(2);
  }, 60_000);

  for (const how of ['stopped', 'killed'] as const) test(`a Host that is ${how} leaves no OKFy behind`, async () => {
    const host = Bun.spawn([process.execPath, '-e', `
      const { MemoryToolsModule } = await import('${join(import.meta.dir, '../extensions/bundle-memory/memory-tools.ts')}');
      const one = new MemoryToolsModule(${JSON.stringify({ root: bundle, readMain: true, tools: ['okfy_query'], server: config() })});
      const said = await one.handleToolCall({ id: '1', name: 'okfy_query', input: { text: 'roses' } });
      process.once('SIGTERM', async () => { await one.stop(); process.exit(0); });
      console.log(said.success);
      setInterval(() => {}, 1000);`], { stdout: 'pipe', stderr: 'inherit', env: { ...process.env, ...env } });
    const { value } = await host.stdout.getReader().read();
    expect(new TextDecoder().decode(value).trim()).toBe('true');
    expect(await waitForEnd(pids()[0]!, 0)).toBe(false);
    host.kill(how === 'killed' ? 'SIGKILL' : 'SIGTERM');
    await host.exited;
    expect(await waitForEnd(pids()[0]!, how === 'killed' ? 5000 : 0)).toBe(true);
  }, 60_000);
});

describe.skipIf(!PYTHON)('a Review over the real OKFy', () => {
  beforeEach(() => {
    realOkfy();
    // A bundle whose own rules let a Review write.
    rmSync(bundle, { recursive: true });
    execFileSync(PYTHON, ['-B', join(import.meta.dir, 'fixtures/okfy-publication-stdio.py'), 'provision', bundle,
      join(import.meta.dir, '../extensions/bundle-memory/pilots')], { env: { ...env, HOME: root, TMPDIR: root }, stdio: ['ignore', 'ignore', 'inherit'] });
    write('notes/garden.md', page('Garden', 'Roses by the wall.'));
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'garden');
  });
  const main = () => git('rev-parse', 'main');
  /** A Review client that publishes, over a store of its own. */
  async function review(name = 'store', idleMs?: number): Promise<ReviewMemory> {
    const store = JsStore.create({ path: join(root, name) });
    open.push(async () => { store.close(); });
    const journal = new PublicationJournal(store, 'review');
    const memory = await openReviewMemory(config(), { journal: () => journal, scratch: join(root, `scratch-${name}`), head: main }, idleMs);
    open.push(() => memory.close());
    return memory;
  }
  const stage = async (memory: ReviewMemory, id: string) => {
    const plan = await memory.openPlan!(crypto.randomUUID());
    await plan.write(id, page(id, 'A lesson.'), 'absent', [], crypto.randomUUID());
    return plan;
  };
  const publish = async (memory: ReviewMemory, id: string) => (await stage(memory, id)).publish(() => true, () => {});

  test('opened without OKFy, and OKFy killed between its reads and its plan: the plan is published all the same', async () => {
    renameSync(okfy, join(root, 'away'));
    const memory = await review();
    await expect(memory.query!('roses')).rejects.toThrow('OKFy could not be started');
    renameSync(join(root, 'away'), okfy);
    expect((await memory.query!('roses')).results.map(hit => hit.id)).toEqual(['notes/garden']);
    await kill();
    const old = page('Garden', 'Roses by the wall.');
    expect(await memory.show!('notes/garden')).toMatchObject({ content: old, sha256: digest(old) });
    // As the model thinks about what it read.
    await kill();
    expect(memory.publications!.lost()).toBe(false);
    expect((await publish(memory, 'notes/one'))!.commit).toBe(main());
    // Whoever cleans the temporary directory took OKFy's empty one, without which it does not start.
    await kill();
    rmSync(join(root, 'scratch-store'), { recursive: true });
    expect((await memory.query!('roses')).results.map(hit => hit.id)).toEqual(['notes/garden']);
    await kill();
    expect((await publish(memory, 'notes/two'))!.commit).toBe(main());
    expect(git('ls-tree', '--name-only', 'main', 'notes/').split('\n')).toEqual(expect.arrayContaining(['notes/garden.md', 'notes/one.md', 'notes/two.md']));
  }, 60_000);

  test('killed with a plan open: nothing of it is published, the client asks to be replaced, and the next plan is published', async () => {
    const memory = await review();
    const tip = main();
    const plan = await stage(memory, 'notes/one');
    await kill();
    await until(() => memory.publications!.lost());
    await expect(plan.publish(() => true, () => {})).rejects.toThrow('OKFy stopped; nothing was published');
    expect(main()).toBe(tip);
    expect((await publish(memory, 'notes/one'))!.commit).toBe(main());
  }, 60_000);

  test('an open plan keeps its process beyond the idle limit, and it is gone after the plan', async () => {
    const memory = await review('store', 300);
    const plan = await stage(memory, 'notes/one');
    const pid = pids().at(-1)!;
    await Bun.sleep(1200);
    expect((await plan.publish(() => true, () => {}))!.commit).toBe(main());
    expect(pids().at(-1)).toBe(pid);
    expect(await waitForEnd(pid, 5000)).toBe(true);
    expect(memory.publications!.lost()).toBe(false);
  }, 60_000);

  test('two Hosts read and publish on one bundle, one after the other, with neither OKFy in the way of the other', async () => {
    const [a, b] = [await review('a'), await review('b')];
    await Promise.all([a.query!('roses'), b.query!('roses')]);
    expect((await publish(a, 'notes/one'))!.commit).toBe(main());
    expect((await publish(b, 'notes/two'))!.commit).toBe(main());
    expect((await a.show!('notes/two')).exists).toBe(true);
  }, 60_000);
});
