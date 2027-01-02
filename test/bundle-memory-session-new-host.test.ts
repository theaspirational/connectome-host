// `/session new` with Bundle Memory in real mock Hosts (src/index.ts), over a fictional bundle in a real Git repository
// with a stand-in memory connector: which memory a session has after the command, a cut at each of its steps, a switch back
// and forth, a restart, a deletion, a lost index, and the check before a start. No provider, OKFy, network or credentials.
import { PROGRAMS, program, inJson } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { auditStores } from '../src/update/audit-stores.js';
import { Place } from './fixtures/reselect-host.js';

const extension = join(import.meta.dir, '../extensions/bundle-memory');
let at: Place;
let bundle: string;
const git = (...args: string[]) => execFileSync('git', ['-C', bundle, ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...PROGRAMS, HOME: at.root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
interface Index { version: number; activeSessionId: string; sessions: Record<string, { name: string; memory?: string }> }
const index = () => JSON.parse(fs.readFileSync(at.index, 'utf8')) as Index;
const active = () => index().sessions[index().activeSessionId]!;
/** The folders beside the recipe's bundle. */
const made = () => fs.readdirSync(at.root).filter(name => /^bundle-/.test(name));
const memoryLine = (out: string) => /^ {2}Memory: (.+)$/m.exec(out)?.[1];
/** All files by their bytes and times, but what the start of a Host over it touches anyway. */
const tree = () => at.tree(bundle);
const cut = (step: string, input = '/session new Second chat') => at.run([process.execPath, '--no-install', '--no-env-file', '--preload',
  join(import.meta.dir, 'fixtures/session-new-preload.ts'), join(import.meta.dir, '../src/index.ts'), 'recipe.json', '--no-tui'], `${input}\n/session\n`);

function recipe(config: object) {
  const value = JSON.parse(fs.readFileSync(join(extension, 'pilots/pilot-recipe.sample.json'), 'utf8')
    .replaceAll('${MEMORY_BUNDLE_PATH}', inJson(bundle)).replaceAll('${OKFY_MEMORY_COMMAND}', inJson(join(at.root, 'memory-server'))));
  value.extensions['bundle-memory'].path = join(extension, 'index.ts');
  Object.assign(value.extensions['bundle-memory'].config, config);
  at.write('recipe.json', value);
}

beforeEach(() => {
  at = new Place();
  bundle = join(at.root, 'bundle');
  program(join(at.root, 'memory-server'), process.execPath, '--no-install', '--no-env-file', join(import.meta.dir, 'fixtures/fake-memory-server.mjs'));
  fs.cpSync(join(extension, 'pilots/dna'), join(bundle, 'dna'), { recursive: true });
  for (const dir of ['core', 'meta', 'protocols']) fs.mkdirSync(join(bundle, dir));
  at.write('bundle/core/pier.md', '---\ntype: Memory\ntitle: Pier\ndescription: Fictional.\n---\n\nThe pier is fictional.\n');
  at.write('bundle/meta/purpose.md', '---\ntype: Purpose\nwrite_policy: proposals\ndirect:\n  prefixes: [core/, notes/]\n---\nFictional.\n');
  at.write('bundle/protocols/memory.md', 'Fictional.\n');
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('add', '-A');
  git('commit', '-qm', 'Synthetic seed');
  // What a Review leaves: a commit of its own, and that something was published.
  at.write('bundle/core/crew.md', '---\ntype: Memory\ntitle: Crew\ndescription: Fictional.\n---\n\nThe crew meets on Thursdays.\n');
  git('add', '-A');
  git('commit', '-qm', 'memory(#1-2): fictional\n\nOkfy-Operation: 1');
  recipe({ gitPublication: true });
});
afterEach(() => at.remove());

/** What a first publication leaves, as far as the Host reads it. */
function published() {
  at.write('epoch', { attempt: crypto.randomUUID(), epoch: '0'.repeat(40), outcome: 'published', commit: git('rev-parse', 'HEAD') });
  git('update-ref', 'refs/okfy/epoch', git('hash-object', '-w', join(at.root, 'epoch')));
}
async function ok(run: Promise<{ code: number; out: string; err: string }>) {
  const { code, out, err } = await run;
  expect(code, err).toBe(0);
  return out;
}

describe('/session new', () => {
  test('begins over a clean memory of its own; /session switch and a restart go to the memory of the session', async () => {
    expect(memoryLine(await ok(at.host('A fictional hello\n/session')))).toBe(bundle);
    published();
    const first = index().activeSessionId;
    expect(index()).toMatchObject({ version: 1 });
    expect(JSON.stringify(index())).not.toContain('memory');
    const [before, conversation] = [tree(), at.tree(join(at.data, 'sessions', first))];

    const out = await ok(at.host('/session new Second chat\nAnother hello\n/session\n/session list'));
    const second = index().activeSessionId;
    const own = join(at.root, `bundle-${second}`);
    expect(second).not.toBe(first);
    expect(index()).toMatchObject({ version: 2, sessions: { [second]: { name: 'Second chat', memory: `bundle-${second}` } } });
    expect(out).toContain(`with a new, clean memory in ${own}`);
    expect(out).toContain(`The old conversation and its memory in ${bundle} stay as they are`);
    expect(memoryLine(out)).toBe(own);
    expect(out).toContain(`, memory ${bundle}\n`);
    expect(fs.readdirSync(join(own, 'core'))).toEqual(['pier.md']);
    expect(tree()).toEqual(before);

    // The old conversation was open while the command ran, and is not opened again.
    expect(memoryLine(await ok(at.host('/session')))).toBe(own);
    expect(tree()).toEqual(before);
    expect(Object.keys(at.tree(join(at.data, 'sessions', first))).sort()).toEqual(Object.keys(conversation).sort());

    const back = await ok(at.host(`/session switch ${first}\n/session`));
    expect(memoryLine(back)).toBe(bundle);
    expect(index()).toMatchObject({ version: 1, activeSessionId: first });
    expect(memoryLine(await ok(at.host('/session')))).toBe(bundle);
    expect(memoryLine(await ok(at.host(`/session switch ${second}\n/session`)))).toBe(own);
    // A third one starts from the same set.
    await ok(at.host('/session new Third chat'));
    expect(made()).toHaveLength(2);
    expect(fs.readdirSync(join(at.root, active().memory!, 'core'))).toEqual(['pier.md']);
  }, 120_000);

  // Up to the choice of the session it is the old one over the old memory, and from then on the new one over the new one.
  for (const [step, chosen] of [['memory-begun', false], ['memory-ready', false], ['memory-done', false], ['store-begun', false], ['listing-ready', false],
    ['listing-done', false], ['selection-ready', false], ['selection-done', true]] as const) {
    test(`cut at ${step}: the next start opens ${chosen ? 'the new session over its own memory' : 'the old session over the old memory'}`, async () => {
      await ok(at.host('A fictional hello'));
      published();
      const first = index().activeSessionId;
      const before = tree();
      at.env.SESSION_NEW_CUT = step;
      const { code, err } = await cut(step);
      expect(code, err).not.toBe(0);
      expect(err).toContain(`session-new ${step}\n`);
      delete at.env.SESSION_NEW_CUT;
      expect(tree()).toEqual(before);

      const out = await ok(at.host('/session'));
      expect(index().activeSessionId === first).toBe(!chosen);
      expect(memoryLine(out)).toBe(chosen ? join(at.root, `bundle-${index().activeSessionId}`) : bundle);
      expect(tree()).toEqual(before);
      // And the command works again.
      await ok(at.host('/session new Third chat'));
      expect(active()).toMatchObject({ name: 'Third chat', memory: `bundle-${index().activeSessionId}` });
      expect(tree()).toEqual(before);
    }, 120_000);
  }

  test('takes the dna/ that is committed now, not the draft over it', async () => {
    await ok(at.host('A fictional hello'));
    const file = fs.readdirSync(join(bundle, 'dna'))[0]!;
    at.write(`bundle/dna/${file}`, 'Changed and committed by somebody.\n');
    git('add', '-A');
    git('commit', '-qm', 'Other words');
    at.write(`bundle/dna/${file}`, 'A draft.\n');
    await ok(at.host('/session new\n/session'));
    expect(fs.readFileSync(join(at.root, active().memory!, 'dna', file), 'utf8')).toBe('Changed and committed by somebody.\n');
  }, 60_000);

  test('that cannot make the memory says why, leaves nothing and goes on with the session', async () => {
    await ok(at.host('A fictional hello'));
    fs.symlinkSync('memory.md', join(bundle, 'protocols/other.md'));
    git('add', '-A');
    git('commit', '-qm', 'A link in the start set');
    const { sessions } = index();
    const out = await ok(at.host('/session new\n/session'));
    expect(out).toContain('A new session wasn\'t made: ');
    expect(out).toContain('has a link in its start set');
    expect(memoryLine(out)).toBe(bundle);
    expect([Object.keys(index().sessions), made(), fs.readdirSync(at.root).filter(name => name.endsWith('.new'))]).toEqual([Object.keys(sessions), [], []]);
  }, 60_000);

  test('without gitPublication is refused as before', async () => {
    recipe({});
    const out = await ok(at.host('/session new\n/session'));
    expect(out).toContain('A second chat can\'t be created');
    expect([memoryLine(out), made()]).toEqual([undefined, []]);
  }, 60_000);
});

describe('a session with a memory of its own', () => {
  beforeEach(async () => { await ok(at.host('A fictional hello\n/session new Second chat\nAnother hello')); });
  const first = () => Object.keys(index().sessions).find(id => id !== index().activeSessionId)!;

  test('is not opened over another memory where its folder is gone, neither by a start nor by a switch', async () => {
    const own = join(at.root, active().memory!);
    fs.renameSync(own, join(at.root, 'elsewhere'));
    const { code, err } = await at.host('/session');
    expect(code).not.toBe(0);
    expect(err).toContain(`keeps its memory in ${own}, which isn't there`);
    fs.renameSync(join(at.root, 'elsewhere'), own);
    const second = index().activeSessionId;
    await ok(at.host(`/session switch ${first()}`));
    fs.renameSync(own, join(at.root, 'elsewhere'));
    const out = await ok(at.host(`/session switch ${second}\n/session`));
    expect(out).toContain('The running session continues.');
    expect(memoryLine(out)).toBe(bundle);
  }, 60_000);

  test('is switched away from to a memory whose dna/ was changed meanwhile, but not to one that can not be opened', async () => {
    const second = index().activeSessionId;
    fs.appendFileSync(join(bundle, 'dna/20-disclosure.md'), '\nA line of another time.\n');
    git('commit', '-qam', 'another dna');
    const said: string[] = [];
    const cwd = process.cwd();
    process.chdir(at.root);
    try {
      expect(await auditStores([at.data], (line) => said.push(line), { recipe: 'recipe.json' })).toBe(0);
    } finally { process.chdir(cwd); }
    expect(said.join('\n')).not.toContain('dna/');
    expect(memoryLine(await ok(at.host(`/session switch ${first()}\n/session`)))).toBe(bundle);
    expect(memoryLine(await ok(at.host(`/session switch ${second}\n/session`)))).toBe(join(at.root, active().memory!));
    // A link in its place opens no bundle.
    fs.renameSync(bundle, `${bundle}.moved`);
    fs.symlinkSync(`${bundle}.moved`, bundle);
    const linked = await ok(at.host(`/session switch ${first()}\n/session`));
    expect(linked).toContain(`Switch refused: the memory in ${bundle} can't be opened`);
    expect(index().activeSessionId).toBe(second);
    fs.unlinkSync(bundle);
    fs.renameSync(`${bundle}.moved`, bundle);
    expect(memoryLine(await ok(at.host(`/session switch ${first()}\n/session`)))).toBe(bundle);
  }, 60_000);

  test('keeps it when it is deleted, and the command says where it is', async () => {
    const { memory } = active();
    const second = index().activeSessionId;
    const out = await ok(at.host(`/session switch ${first()}\n/session delete ${second} --confirm`));
    expect(out).toContain(`Its memory stays: ${join(at.root, memory!)}. No session uses it now`);
    expect([fs.existsSync(join(at.root, memory!, 'core/pier.md')), Object.keys(index().sessions)]).toEqual([true, [index().activeSessionId]]);
  }, 60_000);

  test('gets it back where sessions.json is lost and it is the only one left', async () => {
    const second = index().activeSessionId;
    const own = join(at.root, active().memory!);
    fs.rmSync(join(at.data, 'sessions', first()), { recursive: true });
    fs.rmSync(at.index);
    const out = await ok(at.host('/session'));
    expect(index()).toMatchObject({ version: 2, activeSessionId: second, sessions: { [second]: { memory: `bundle-${second}` } } });
    expect(memoryLine(out)).toBe(own);
  }, 60_000);

  test('that published there and is lost with all data is not followed by an empty conversation over the recipe\'s memory', async () => {
    const own = join(at.root, active().memory!);
    execFileSync('git', ['-C', own, 'update-ref', 'refs/okfy/epoch', 'HEAD^{commit}']);
    fs.rmSync(at.data, { recursive: true });
    const { code, err } = await at.host('/session');
    expect(code).not.toBe(0);
    expect(err).toContain('an earlier conversation published to this memory bundle');
    expect(err).toContain(own);
  }, 60_000);

  test('is what the check before a start looks at, and what the store audit opens its store over', async () => {
    const check = async () => {
      const { code, out } = await at.run(at.command('extensions/bundle-memory/scripts/preflight-bundle-memory.ts', '--admission-only', '--json', 'recipe.json'));
      return { code, ok: (JSON.parse(out) as { ok: boolean }).ok };
    };
    expect(await check()).toEqual({ code: 0, ok: true });
    const said: string[] = [];
    const cwd = process.cwd();
    process.chdir(at.root);
    try {
      expect(await auditStores([at.data], (line) => said.push(line), { recipe: 'recipe.json' })).toBe(0);
    } finally { process.chdir(cwd); }
    expect(said.filter(line => line.endsWith(': opens'))).toHaveLength(2);
    const own = join(at.root, active().memory!);
    fs.renameSync(own, join(at.root, 'elsewhere'));
    expect((await check()).ok).toBe(false);
    // The memory of a session that is not selected holds nothing up.
    fs.renameSync(join(at.root, 'elsewhere'), own);
    await ok(at.host(`/session switch ${first()}`));
    fs.renameSync(own, join(at.root, 'elsewhere'));
    said.length = 0;
    process.chdir(at.root);
    try {
      expect(await auditStores([at.data], (line) => said.push(line), { recipe: 'recipe.json' })).toBe(0);
    } finally { process.chdir(cwd); }
    expect(said.filter(line => line.endsWith(': opens'))).toHaveLength(1);
    expect(said.join('\n')).toContain(`keeps its memory in ${own}, which isn't there`);
  }, 60_000);
});
