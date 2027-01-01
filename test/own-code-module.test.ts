/** The agent's tool for its own code, against a host that is stood in for. */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ModuleContext } from '@animalabs/agent-framework';
import { ALONE_A_DAY, OwnCodeModule, type OwnCodeHook } from '../src/modules/own-code-module.js';
import { back } from '../src/own-code/cli.js';
import { approve, askBack, makeSource, prepareRoot, readBack, readLast, readRequest, sourceDir, writeLast } from '../src/own-code/store.js';
import { appendJournal } from '../src/update/contract.js';

let dir: string, root: string, n = 0;
beforeAll(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'own-code-module-'))); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const put = (path: string, text: string): void => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
beforeEach(() => {
  root = join(dir, `root-${++n}`);
  const app = join(dir, `app-${n}`);
  for (const path of ['src/index.ts', 'extensions/e.ts', 'node_modules/@animalabs/agent-framework/src/index.ts', 'node_modules/@animalabs/context-manager/src/index.ts']) put(join(app, path), `${path}\n`);
  prepareRoot(root, app, join(dir, 'data'));
  makeSource(root);
  put(join(sourceDir(root), 'host/src/index.ts'), 'mine\n');
});

/** A module that runs, what it asked of the host, and what it told the agent. */
function running(more: Partial<OwnCodeHook> = {}, standsIn: () => Promise<string | null> = async () => null) {
  const calls: string[] = [], told: string[] = [];
  let armed: string | null = null;
  const module = new OwnCodeModule({
    root, running: 'release', alone: false, resident: () => 'main', extensions: [], inBuild: (_build, extension) => extension, personsCommand: 'THE COMMAND',
    arm: (build) => { calls.push(`arm ${build}`); armed = build; return { done: true, lines: [] }; }, armed: () => armed,
    disarm: async () => { calls.push('disarm'); armed = null; }, dropped: () => null,
    restart: (_reason, when) => { calls.push(`restart ${when}`); return true; },
    checks: { fitsTogether: async () => null, standsIn }, pollMs: 10, ...more,
  });
  void module.start({
    addMessage: (_who: string, content: Array<{ text: string }>) => { told.push(content[0]!.text); },
    pushEvent: (event: never) => { void module.onProcess(event, {} as never).then((answer) => { for (const each of answer.addMessages ?? []) told.push((each.content[0] as { text: string }).text); }); },
  } as unknown as ModuleContext);
  const call = async (input: object, by = 'main'): Promise<string> => {
    const answer = await module.handleToolCall({ id: '1', name: 'change', input, callerAgentName: by } as never);
    return answer.success ? String(answer.data) : `REFUSED ${answer.error}`;
  };
  return { module, calls, told, call };
}
const soon = (): Promise<void> => Bun.sleep(80);

test('a build waits for the yes, is armed once, and its request stays until the switch', async () => {
  const { calls, call, module } = running();
  expect(await call({ action: 'submit', why: 'w' })).toContain('THE COMMAND');
  await soon();
  expect(calls).toEqual([]);
  const { build } = readRequest(root)!;
  approve(root, build, 'person');
  await soon();
  expect(calls).toEqual([`arm ${build}`]);
  expect(readRequest(root)?.build).toBe(build);
  await module.stop();
});

test('what the person takes back while the stand-in runs is never armed', async () => {
  let end: (fault: string | null) => void = () => {};
  const { calls, told, call, module } = running({}, () => new Promise((done) => { end = done; }));
  await call({ action: 'submit', why: 'w' });
  approve(root, readRequest(root)!.build, 'person');
  await soon();
  expect((await back(root)).dropped).not.toBeNull();
  await soon();
  end(null);
  await soon();
  expect(calls).toEqual([]);
  expect(told.join()).toContain('it was taken back');
  expect(readBack(root)).toBeNull();
  await module.stop();
});

test('a restart that is armed is off when the person asks for the released code', async () => {
  const { calls, told, call, module } = running();
  await call({ action: 'submit', why: 'w' });
  approve(root, readRequest(root)!.build, 'person');
  await soon();
  await back(root);
  await soon();
  expect(calls.at(-1)).toBe('disarm');
  expect(told.join()).toContain('the person asked for it');
  await module.stop();
});

test('a stop that the host cannot make yet is asked for again', async () => {
  let ready = false, asked = 0;
  const { module } = running({ running: 'own-0123456789abcdef', restart: () => { asked++; return ready; } });
  askBack(root, 'the person asked for it', 'person');
  await soon();
  expect(asked).toBeGreaterThan(1);
  ready = true;
  await soon();
  const then = asked;
  await soon();
  expect(asked).toBe(then);
  await module.stop();
});

test('the agent\'s own way back waits for its turn, and the person\'s does not', async () => {
  const { calls, call, module } = running({ running: 'own-0123456789abcdef' });
  expect(await call({ action: 'back', why: 'a try' })).toContain('once this turn has ended');
  await soon();
  expect(calls).toEqual(['restart quiet']);
  askBack(root, 'the person asked for it', 'person');
  await soon();
  expect(calls).toEqual(['restart quiet', 'restart now']);
  await module.stop();
});

test('the agent hears once why a build of its own does not run, also on another one', async () => {
  writeLast(root, { v: 1, build: 'own-aaaaaaaaaaaaaaaa', why: 'it ended before it was ready', at: '', by: 'host' });
  const first = running({ running: 'own-bbbbbbbbbbbbbbbb' });
  await soon();
  expect(first.told.join()).toContain('not on your build own-aaaaaaaaaaaaaaaa: it ended before it was ready');
  expect(readLast(root)!.told).toBe(true);
  await first.module.stop();
  const second = running();
  await soon();
  expect(second.told).toEqual([]);
  await second.module.stop();
});

test('without asking, so many a day; and never for a helper', async () => {
  const { calls, call, module } = running({ alone: true });
  expect(await call({ action: 'submit', why: 'w' }, 'helper')).toContain('REFUSED');
  for (let i = 0; i < ALONE_A_DAY; i++) appendJournal(root, { at: new Date().toISOString(), step: 'trial-start', from: 'release', to: 'own-0123456789abcdef', outcome: 'ok' });
  expect(await call({ action: 'submit', why: 'w' })).toContain('tomorrow');
  expect(calls).toEqual([]);
  await module.stop();
});
