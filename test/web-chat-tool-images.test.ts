import { plugin } from 'bun';
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { toWireEntry } from '../src/web/history.js';
import { createChat, createChildChat } from '../web/src/chat.js';
import { entryToMessage } from '../web/src/transcript.js';

// The chat's components, compiled as the web build compiles them, but to HTML text: bun has no DOM.
const web = createRequire(join(import.meta.dir, '../web/package.json'));
plugin({
  name: 'solid-to-html',
  setup(build) {
    build.onLoad({ filter: /\/web\/src\/\w+\.tsx$/ }, ({ path }) => ({
      loader: 'ts',
      contents: web('@babel/core').transformSync(readFileSync(path, 'utf8'), {
        filename: path, babelrc: false, configFile: false, parserOpts: { plugins: ['jsx', 'typescript'] },
        presets: [[web('babel-preset-solid'), { generate: 'ssr' }]],
      }).code,
    }));
  },
});

const image = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: '' } };
const calls = { id: 'm1', participant: 'main', content: ['c1', 'c2', 'c3'].map((id) => ({ type: 'tool_use', id, name: 'camera', input: {} })) };
const results = { id: 'm2', participant: 'user', content: [
  { type: 'tool_result', toolUseId: 'c1', content: [{ type: 'text', text: 'two shots' }, image, image] },
  { type: 'tool_result', toolUseId: 'c2', content: 'none' },
  { type: 'tool_result', toolUseId: 'c3', content: [image] },
] };
const photo = { id: 'm3', participant: 'user', content: [{ type: 'text', text: 'look' }, image] };

/** What a chat's pane shows, in order, with its calls closed and then open: results' texts, and images by their URLs. */
async function shown(pane: object): Promise<{ closed: string[]; open: string[] }> {
  const { renderToString } = await import(web.resolve('solid-js/web'));
  const { ChatPane, toggleKind } = await import('../web/src/ChatPane.js');
  const read = (): string[] => {
    const html: string = renderToString(() => ChatPane({ empty: null, ...pane } as Parameters<typeof ChatPane>[0]));
    return [...html.matchAll(/<img[^>]* src="([^"]*)"|two shots|none(?=<)/g)].map((m) => m[1] ?? m[0]);
  };
  const had = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  try {
    const closed = read();
    toggleKind('tool:camera');
    try {
      return { closed, open: read() };
    } finally {
      toggleKind('tool:camera');
    }
  } finally {
    globalThis.ResizeObserver = had;
  }
}

test("an opened call of the host's own chat shows its result's images, asked for from the session shown", async () => {
  const chat = createChat(() => {});
  const show = (...messages: Array<typeof results | typeof photo | typeof calls>): void =>
    chat.show(messages.map((m, i) => entryToMessage(toWireEntry(m, i))), { startIndex: 0, totalCount: messages.length }, false);
  show(calls, results, photo);
  const own = '/media/m3/1?session=s1';
  expect(await shown({ chat, session: 's1' })).toEqual({
    closed: [own],
    open: ['two shots', '/media/m2/0.1?session=s1', '/media/m2/0.2?session=s1', 'none', '/media/m2/2.0?session=s1', own],
  });

  // With the call not loaded, the result's own row shows them.
  show(results, photo);
  expect((await shown({ chat, session: 's1' })).closed.filter((x) => x.startsWith('/'))).toEqual([
    '/media/m2/0.1?session=s1', '/media/m2/0.2?session=s1', '/media/m2/2.0?session=s1', own,
  ]);
});

test("a fleet child's chat asks and shows what it did before: an opened call has only its result's text", async () => {
  const sent: Array<{ corrId?: string }> = [];
  const chat = createChildChat('kid', (message) => { sent.push(message); });
  const answer = (...messages: Array<typeof results | typeof photo | typeof calls>): void => chat.takeNewest({
    type: 'history-page', corrId: sent.at(-1)!.corrId!, agent: 'kid', sessionId: 's1', branchId: '1',
    startIndex: 0, totalCount: messages.length, entries: messages.map((m, i) => toWireEntry(m, i)),
  });
  chat.open();
  expect(sent).toEqual([{ type: 'request-history', scope: 'kid', corrId: expect.any(String) }]);
  answer(calls, results, photo);
  const own = '/media/m3/1?scope=kid';
  expect(await shown({ chat, scope: 'kid' })).toEqual({ closed: [own], open: ['two shots', 'none', own] });

  // With the call not loaded, the result's own row shows its images.
  chat.read();
  answer(results, photo);
  const row = ['two shots', 'none', '/media/m2/0.1?scope=kid', '/media/m2/0.2?scope=kid', '/media/m2/2.0?scope=kid', own];
  const { closed, open } = await shown({ chat, scope: 'kid' });
  expect(closed.toSorted()).toEqual(row.toSorted());
  expect(open).toEqual(closed);
  chat.dispose();
});
