import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutobiographicalStrategy, ContextManager } from '@animalabs/context-manager';
import type { WelcomeMessageEntry } from '../src/web/protocol.js';
import { coalesceAndFlatten } from '../src/web/history.js';
import { createChat } from '../web/src/chat.js';
import { BASIC, startObservedHost, type Connection, type ObservedHost } from './web-ui-observed-host.js';

const LONG = `long-echo-probe ${'c'.repeat(70_000)}`;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('an image names the part of a long message that it is stored in', () => {
  const image = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: PNG } };
  const part = (shardIndex: number, ...content: unknown[]) =>
    ({ id: `s${shardIndex}`, participant: 'user', bodyGroupId: 'g', shardIndex, content });
  const text = (said: string) => ({ type: 'text', text: said });
  const [entry] = coalesceAndFlatten([part(0, text('one ')), part(1, text('two'), image)], 0);
  expect(entry!.blocks).toEqual([{ kind: 'text', text: 'one two' }, { kind: 'media', mediaType: 'image/png', ref: 's1/1' }]);
});

// #345: what the page is sent of a message too long to be stored or sent whole.
describe.each([['in shards, as by default', true], ['whole', false]])('a long message stored %s', (_, adaptiveResolution) => {
  const undo: Array<() => unknown> = [];
  afterEach(async () => { for (const f of undo.splice(0).reverse()) await f(); });

  async function start(): Promise<{ host: ObservedHost; cm: ContextManager; page: Connection; say(text: string, by?: string): void }> {
    const root = mkdtempSync(join(tmpdir(), 'webui-long-message-'));
    undo.push(() => rmSync(root, { recursive: true, force: true }));
    const cm = await ContextManager.open({
      path: join(root, 'store'),
      strategy: new AutobiographicalStrategy({ compressionModel: 'none', autoTickOnNewMessage: false, adaptiveResolution }),
    });
    undo.push(() => cm.close());
    const agent = { name: 'agent', getContextManager: () => cm };
    const host = await startObservedHost({
      grants: {},
      framework: { getAllAgents: () => [agent], getAgent: () => agent },
    });
    undo.push(() => host.stop());
    const page = await host.operator();
    undo.push(() => page.ws.close());
    await page.until('welcome');
    return { host, cm, page, say: (text, by = 'user') => { cm.addMessage(by, [{ type: 'text', text }]); } };
  }
  const appended = (page: Connection): WelcomeMessageEntry[] =>
    page.framesOf('message-appended').map((f) => f.entry as WelcomeMessageEntry);
  const welcomed = (page: Connection): WelcomeMessageEntry[] =>
    page.framesOf('welcome').at(-1)!.messages as WelcomeMessageEntry[];

  test('shows once on the page that sent it, as a reload shows it', async () => {
    const { host, cm, page, say } = await start();
    const chat = createChat(() => {});
    chat.show([], { startIndex: 0, totalCount: 0 }, false);
    for (const text of [LONG, 'short']) chat.append({ participant: 'user', text });
    const counts: number[] = [];
    for (const text of [LONG, 'short']) {
      say(text);
      counts.push(cm.getMessageCount());
    }
    expect(counts[0]! > 1).toBe(adaptiveResolution);
    await host.fence([page]);
    // What the page counts, a reconnect's rows are joined to the shown ones by.
    expect(page.framesOf('message-appended').map((f) => {
      chat.store(f.entry as WelcomeMessageEntry, f.totalCount as number);
      return chat.history()!.totalCount;
    })).toEqual(counts);
    expect(appended(page)).toEqual(welcomed(page));
    expect(chat.rows.map((m) => [m.storeId, m.text.slice(0, 15)])).toEqual(
      welcomed(page).map((e) => [e.id, e.text.slice(0, 15)]));
    expect(chat.rows).toHaveLength(2);
  });

  test('keeps its images, as it comes in and after a reload', async () => {
    const { host, cm, page } = await start();
    const image = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: PNG } };
    cm.addMessage('user', [
      { type: 'text', text: LONG },
      image,
      { type: 'tool_result', toolUseId: 't1', content: [{ type: 'text', text: 'a frame' }, image] },
    ]);
    // A page is sent nothing between the fence's start and its welcome.
    await Promise.resolve();
    await host.fence([page]);
    expect(appended(page)).toEqual(welcomed(page));
    const refs = appended(page).flatMap((e) => e.blocks).flatMap((b) => b.kind === 'media' ? [b.ref] : []);
    expect(refs).toHaveLength(2);
    for (const ref of refs) {
      const res = await fetch(`http://127.0.0.1:${host.port}/media/${ref}`, { headers: { authorization: BASIC } });
      expect([res.status, Buffer.from(await res.arrayBuffer()).toString('base64')]).toEqual([200, PNG]);
    }
  });

  test('sent twice, shows twice', async () => {
    const { host, cm, page, say } = await start();
    say(LONG);
    const between = cm.getMessageCount();
    say(LONG);
    await Promise.resolve();
    await host.fence([page]);
    expect(page.framesOf('message-appended').map((f) => f.totalCount)).toEqual([between, cm.getMessageCount()]);
    expect(appended(page)).toEqual(welcomed(page));
  });

  test('goes out before what the host sends next: a trace, or the welcome of a session switch', async () => {
    const { host, page, say } = await start();
    say(LONG);
    host.emitTrace({ type: 'inference:completed', agentName: 'agent' });
    say(LONG);
    host.rebind();
    await page.until('welcome', (f) => f !== page.framesOf('welcome')[0]);
    await host.fence([page]);
    const types = page.frames.map((f) => f.type).filter((t) => t === 'message-appended' || t === 'trace' || t === 'welcome');
    expect(types.slice(0, 5)).toEqual(['welcome', 'message-appended', 'trace', 'message-appended', 'welcome']);
  });
});
