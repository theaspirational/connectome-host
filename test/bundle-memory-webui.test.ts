// modules.webui beside Bundle Memory: accepted whole, and with it the agent may not give out a key to its conversation.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateMemoryTools } from '../extensions/bundle-memory/dispatch.js';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-webui-')));
  for (const dir of ['memory/.git', 'data/sessions/one']) mkdirSync(join(root, dir), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const isolate = (modules: Record<string, unknown>) => {
  const memory = join(root, 'memory');
  return isolateMemoryTools({ agent: { strategy: { type: 'bundle-memory' } }, extensions: { 'bundle-memory': {} }, modules: { workspace: false, ...modules } } as never,
    [{ id: 'memory', toolPrefix: 'memory', command: join(root, 'okfy-mcp'), args: ['serve', memory],
      enabledTools: ['okfy_show', 'okfy_query', 'okfy_write', 'okfy_overview'] }], memory, join(root, 'data/sessions/one'));
};

test('the Web UI is accepted, and with it alone the agent may not call observers--grant', () => {
  const on = isolate({ webui: { host: '127.0.0.1', port: 7340, basicAuth: { username: 'admin', password: 'open-sesame' } } });
  const without = isolate({}).denyToolsAtDispatch;
  expect(without).toEqual(['memory--okfy_write']);
  expect(isolate({ webui: false }).denyToolsAtDispatch).toEqual(without);
  expect(on.denyToolsAtDispatch).toEqual([...without, 'observers--grant']);
});

test('a Web UI without a password is refused: every program of this computer could be the person there', () => {
  for (const webui of [true, {}, { host: '127.0.0.1' }]) expect(() => isolate({ webui })).toThrow('modules.webui needs basicAuth');
});

test('a module outside the known set is refused as before', () => {
  expect(() => isolate({ lessons: true })).toThrow('modules.lessons');
});
