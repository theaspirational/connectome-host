/** An agent changes the code it runs on: whole hosts with a service and a stand-in model. */
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { back, show } from '../src/own-code/cli.js';
import { isApproved, readLast, readRequest } from '../src/own-code/store.js';
import { watch } from '../src/own-code/watch.js';
import { makeApp, Rig, until } from './own-code-rig.js';

setDefaultTimeout(120_000);
const INDEX = 'host/src/index.ts';
const FIRST = "import './bun-floor-check.js';";
let dir: string, app: string, rig: Rig;
const rigs: Rig[] = [];

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'own-code-app-')));
  app = makeApp(join(dir, 'app'));
});
afterEach(async () => { for (const each of rigs.splice(0)) await each.done(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function started(alone = false, of = app): Promise<Rig> {
  rig = new Rig(of, alone);
  rigs.push(rig);
  rig.serve();
  await rig.up();
  return rig;
}
/** Puts `code` at the top of the host's entry, submits it, says yes to it, and gives the build. */
async function approved(code: string): Promise<string> {
  const answer = await rig.submit(INDEX, FIRST, `${code}\n${FIRST}`);
  expect(answer).toContain('waits for the person');
  return rig.yes();
}
const ON_TRIAL = 'You run on your own build';


test('a change runs after the yes, the agent keeps it, and the person returns in one step', async () => {
  await started();
  await rig.say('Remember the heron.');
  const answer = await rig.submit(INDEX, FIRST, `console.error('HERON RUNS');\n${FIRST}`);
  expect(answer).toContain('waits for the person');
  const { waiting, running } = show(rig.root);
  expect(running).toBe('release');
  expect(waiting).toMatchObject({ changed: [INDEX], problem: null });
  expect(waiting!.diff).toContain("+console.error('HERON RUNS');");
  await Bun.sleep(3_000);
  expect(rig.starts).toBe(1);

  const build = rig.yes();
  await rig.told(ON_TRIAL);
  expect(rig.running).toBe(build);
  expect(rig.log).toContain('HERON RUNS');
  expect(rig.model.seen()).toContain('Remember the heron.');
  expect(await rig.tool({ action: 'keep' })).toContain('stays');
  expect(show(rig.root).running).toMatchObject({ build, kept: true });

  // A proper stop and start stays on it, without a word to the agent.
  const starts = rig.starts, asked = rig.model.requests.length;
  await rig.stop();
  rig.serve();
  await rig.up(starts);
  expect(rig.running).toBe(build);
  expect(rig.model.requests.length).toBe(asked);

  expect((await back(rig.root)).how).toBe('went back');
  await until('the released program', () => rig.running === 'release');
  await rig.up(starts + 1);
  expect(await rig.tool({ action: 'status' })).toContain('You run on the released code.');
  expect(rig.model.seen()).toContain('the person asked for it');
  expect(rig.model.seen()).toContain('Remember the heron.');
  expect(isApproved(rig.root, build)).toBe(false);
});

test('a change that does not fit together is refused, and nothing waits', async () => {
  await started();
  const answer = await rig.submit(INDEX, FIRST, `import { nothingOfTheKind } from './speaker.js';\nnothingOfTheKind();\n${FIRST}`);
  expect(answer).toContain("doesn't fit together");
  expect(answer).toContain('nothingOfTheKind');
  expect(readRequest(rig.root)).toBeNull();
  expect(rig.starts).toBe(1);
});

test('a build that does not start with a stand-in model never restarts the host', async () => {
  await started();
  await approved("throw new Error('no start at all');");
  await rig.told('no start at all');
  expect(rig.starts).toBe(1);
  expect(rig.running).toBe('release');
  expect(readRequest(rig.root)).toBeNull();
});

test('a build that only fails in the real place falls back by itself, and the agent learns why', async () => {
  await started();
  await rig.say('Remember the heron.');
  const build = await approved("if (process.env.CONNECTOME_INSTALL_ROOT) throw new Error('not in the real place');");
  await rig.told('You run on the released code, and not');
  expect(rig.running).toBe('release');
  expect(rig.model.seen()).toContain('it ended before it was ready');
  expect(rig.model.seen()).toContain('Remember the heron.');
  expect(readLast(rig.root)).toMatchObject({ build, by: 'host' });

  // Nothing of the conversation's size is left behind once the next start has looked.
  const starts = rig.starts;
  await rig.stop();
  rig.serve();
  await rig.up(starts);
  for (const left of [join(rig.data, '.connectome-update'), join(rig.root, 'copy'), join(rig.root, 'set-aside')]) expect(existsSync(left)).toBe(false);
});

test('a yes outlives a host that is killed before the switch has begun', async () => {
  await started();
  const build = await approved("console.error('HERON RUNS');");
  await until('the stand-in start', () => rig.model.everSeen('waits for the person'));
  await Bun.sleep(2_500);
  rig.kill();
  await rig.told(ON_TRIAL);
  expect(rig.running).toBe(build);
  expect(readRequest(rig.root)).toBeNull();
});

test('a build that ends by itself before the agent keeps it gives way at once', async () => {
  await started();
  await approved("if (process.env.CONNECTOME_INSTALL_ROOT) setTimeout(() => process.exit(3), 4_000);");
  await rig.told('You run on the released code, and not');
  expect(rig.running).toBe('release');
  expect(rig.model.seen()).toContain('it ended by itself before you confirmed it');
});

test('a kept build that breaks later gives way after three ends in a row', async () => {
  await started();
  const flag = join(rig.dir, 'break');
  const build = await approved(`import { existsSync as there } from 'node:fs';\nif (there(${JSON.stringify(flag)})) process.exit(3);`);
  await rig.told(ON_TRIAL);
  await rig.tool({ action: 'keep' });
  writeFileSync(flag, '');
  const starts = rig.starts;
  rig.kill();
  await rig.told('You run on the released code, and not');
  expect(rig.starts - starts).toBe(3);
  expect(rig.model.seen()).toContain('it ended by itself 3 times in a row');
  expect(readLast(rig.root)!.build).toBe(build);
});

test('a second build that fails falls back to the first, which the agent has kept, and the agent learns why', async () => {
  await started();
  const first = await approved("console.error('HERON RUNS');");
  await rig.told(ON_TRIAL);
  await rig.tool({ action: 'keep' });
  const second = await approved("if (process.env.CONNECTOME_INSTALL_ROOT) throw new Error('no');");
  await rig.told(`not on your build ${second}`);
  expect(rig.running).toBe(first);
  expect(readLast(rig.root)).toMatchObject({ build: second, by: 'host' });
});

test('a build that nobody confirms, and that does not stop either, is ended from outside', async () => {
  await started();
  const build = await approved("if (process.env.CONNECTOME_INSTALL_ROOT) setTimeout(() => { for (;;); }, 4_000);");
  await rig.told(ON_TRIAL);
  await Bun.sleep(4_000);
  expect(await watch(rig.root, build, rig.pid, { confirm: 1_000, stop: 2_000 })).toBe('ended');
  await rig.told('it was not confirmed');
  expect(rig.running).toBe('release');
});

test('the person returns from a build that hangs', async () => {
  await started();
  await approved("if (process.env.CONNECTOME_INSTALL_ROOT) setTimeout(() => { for (;;); }, 4_000);");
  await rig.told(ON_TRIAL);
  await Bun.sleep(4_000);
  expect((await back(rig.root, 2_000)).how).toBe('went back');
  await until('the released program', () => rig.running === 'release');
  await rig.tool({ action: 'status' });
  expect(rig.model.seen()).toContain('the person asked for it');
});

test('a new release starts as released, and the change is carried over and approved again', async () => {
  await started();
  const build = await approved("console.error('HERON RUNS');");
  await rig.told(ON_TRIAL);
  await rig.tool({ action: 'keep' });
  await rig.stop();

  const newer = makeApp(join(dir, 'newer'));
  const entry = join(newer, 'src', 'index.ts');
  writeFileSync(entry, `${readFileSync(entry, 'utf-8')}\n// The next release.\n`);
  rig.app = newer;
  const starts = rig.starts;
  rig.serve();
  await rig.up(starts);
  expect(rig.running).toBe('release');
  const asked = rig.model.requests.length;
  await Bun.sleep(1_000);
  expect(rig.model.requests.length).toBe(asked);

  const copied = await rig.tool({ action: 'copy', carry: build });
  expect(rig.model.seen()).toContain('a new release of the program is installed');
  expect(copied).toContain('Nothing in the release met it');
  const carried = readFileSync(rig.source(INDEX), 'utf-8');
  expect(carried).toContain('HERON RUNS');
  expect(carried).toContain('// The next release.');
  expect(await rig.tool({ action: 'submit', why: 'again' })).toContain('waits for the person');
  const next = rig.yes();
  expect(next).not.toBe(build);
  await until('the carried build', () => rig.running === next);
});

test('turning the ability off returns to the released program and takes the tool away', async () => {
  await started();
  await approved("console.error('HERON RUNS');");
  await rig.told(ON_TRIAL);
  await rig.stop();
  rig.on = false;
  const starts = rig.starts;
  rig.serve();
  await rig.up(starts);
  expect(rig.running).toBe('release');
  expect(readLast(rig.root)!.why).toBe('the person turned this ability off');
});

test('with nobody to ask, a submitted build runs at once, and a return is the agent\'s too', async () => {
  await started(true);
  expect(await rig.submit(INDEX, FIRST, `console.error('HERON RUNS');\n${FIRST}`)).toContain('restarts into it');
  await rig.told(ON_TRIAL);
  expect(rig.log).toContain('HERON RUNS');
  const starts = rig.starts;
  await rig.tool({ action: 'back', why: 'it was a try' });
  await rig.up(starts);
  await until('the released program', () => rig.running === 'release');
  expect(existsSync(rig.source(INDEX))).toBe(true);
});

test('changes of what the way back rests on are refused', async () => {
  await started();
  expect(await rig.submit('host/src/own-code/start.ts', 'if (!on)', 'if (false)')).toContain('stay as released');
  expect(readRequest(rig.root)).toBeNull();
});
