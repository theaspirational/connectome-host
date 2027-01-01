/** An agent that changes its own code, in an install whose releases the host switches itself. */
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLast } from '../src/own-code/store.js';
import { InstalledRig, makeApp, until } from './own-code-rig.js';

setDefaultTimeout(120_000);
const INDEX = 'host/src/index.ts';
const FIRST = "import './bun-floor-check.js';";
const ONE = '0.99.0-memory.9', TWO = '0.99.0-memory.10', THREE = '0.99.0-memory.11';
let dir: string, app: string, rig: InstalledRig;

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'own-code-install-')));
  app = makeApp(join(dir, 'app'));
});
afterEach(async () => { await rig.done(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function started(): Promise<void> {
  rig = new InstalledRig(ONE, app);
  rig.add(TWO, app, (text) => `console.error('SECOND RELEASE');\n${text}`);
  rig.serve();
  await rig.up();
  await rig.say('Remember the heron.');
}
/** The agent's build, approved and kept. */
async function ownBuild(): Promise<string> {
  expect(await rig.submit(INDEX, FIRST, `console.error('HERON RUNS');\n${FIRST}`)).toContain('waits for the person');
  const build = rig.yes();
  await rig.told('You run on your own build');
  expect(await rig.tool({ action: 'keep' })).toContain('stays');
  expect(rig.running).toBe(build);
  return build;
}
const prompt = (): string => rig.model.requests.at(-1)!.map((message) => JSON.stringify(message.content)).join('\n');

test('an update from the agent\'s own build, and back: each release runs with its own recipe, and the conversation stays', async () => {
  await started();
  expect(prompt()).toContain(`Prompt of ${ONE}.`);
  const build = await ownBuild();
  expect(rig.release).toBe(ONE);
  const starts = rig.starts;
  const asked = await rig.command('connectome', 'update', 'restart', TWO);
  expect(asked.said).toContain(TWO);
  await until('the new release', () => rig.release === TWO);
  await rig.up(starts);
  expect(rig.running).toBe('release');
  expect(rig.log).toContain('SECOND RELEASE');
  expect(readLast(rig.root)).toMatchObject({ build, by: 'host' });
  await rig.say('And now?');
  expect(prompt()).toContain(`Prompt of ${TWO}.`);
  expect(prompt()).toContain('Remember the heron.');
  expect(rig.release).toBe(TWO);

  const before = rig.starts, back = await rig.command('connectome', 'update', 'back', 'keep');
  expect(back.said).toContain(ONE);
  await until('the earlier release', () => rig.release === ONE);
  await rig.up(before);
  await rig.say('And then?');
  expect(prompt()).toContain(`Prompt of ${ONE}.`);
  expect(prompt()).toContain('And now?');
  expect(await rig.tool({ action: 'status' })).toContain('You run on the released code.');
});

test('a release that does not start gives way to the one before, with its recipe and the conversation', async () => {
  await started();
  rig.add(THREE, app, () => "throw new Error('no start at all');");
  await ownBuild();
  await rig.stop();
  const asked = await rig.command('start.js', '--switch', THREE);
  expect(asked).toMatchObject({ status: 0 });
  const starts = rig.starts;
  rig.serve();
  await rig.up(starts + 1);
  expect(rig.log).toContain('no start at all');
  expect(rig.release).toBe(ONE);
  await rig.say('Still there?');
  expect(prompt()).toContain(`Prompt of ${ONE}.`);
  expect(prompt()).toContain('Remember the heron.');
});

test('a switch asked for in a shell takes an installed, newer release, and only where no host runs', async () => {
  await started();
  expect((await rig.command('start.js', '--switch', TWO)).status).toBe(1);
  await rig.stop();
  for (const [word, said] of [[THREE, "isn't installed"], [ONE, 'is the release that runs'], ['0.98.0', 'is older than']]) {
    const answer = await rig.command('start.js', '--switch', word!);
    expect(answer.status).toBe(1);
    expect(answer.said).toContain(said!);
  }
  const answer = await rig.command('start.js', '--switch', TWO);
  expect(answer).toMatchObject({ status: 0 });
  rig.serve();
  await until('the new release', () => rig.release === TWO);
});
