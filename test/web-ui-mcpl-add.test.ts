import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { DEFAULT_CONFIG_PATH } from '../src/mcpl-config.js';
import { startObservedHost, type ObservedHost } from './web-ui-observed-host.js';

describe("the Web UI's + add", () => {
  const original = existsSync(DEFAULT_CONFIG_PATH) ? readFileSync(DEFAULT_CONFIG_PATH, 'utf-8') : null;
  const files = {
    command: 'files-server', args: ['--root', '/data'], env: { FILES_TOKEN: 'secret', FILES_MODE: 'ro' },
    toolPrefix: 'files', disabledTools: ['delete_*'], reconnect: true,
  };
  const net = { url: 'wss://a.example/mcpl', token: 't', tokenTransport: 'header', disabledTools: ['x'] };
  let host: ObservedHost;

  beforeAll(async () => {
    host = await startObservedHost({ grants: {} });
  });
  beforeEach(() => {
    writeFileSync(DEFAULT_CONFIG_PATH, JSON.stringify({ mcplServers: { files, net } }));
  });
  afterAll(async () => {
    await host.stop();
    if (original !== null) writeFileSync(DEFAULT_CONFIG_PATH, original);
    else if (existsSync(DEFAULT_CONFIG_PATH)) unlinkSync(DEFAULT_CONFIG_PATH);
  });

  /** Sends what the form sends; gives the entry it left, and what the page was told. */
  async function add(input: { id: string; command: string; args?: string[]; env?: Record<string, string>; toolPrefix?: string }) {
    const page = await host.operator();
    page.ws.send(JSON.stringify({ type: 'mcpl-add', ...input, corrId: 'mcpl-add' }));
    await page.until('mcpl-list');
    const replies = page.framesOf('command-result');
    const said = replies.flatMap((frame) => (frame.lines as Array<{ text: string }>).map((line) => line.text));
    page.ws.close();
    return { entry: JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, 'utf-8')).mcplServers[input.id], said, replies };
  }

  test('over an existing id replaces the command line and keeps the other settings', async () => {
    const { entry, said, replies } = await add({ id: 'files', command: 'files-server-v2' });
    // By this the page knows to show its chat, whatever its list of servers holds.
    expect(replies.map((frame) => frame.corrId)).toEqual(['mcpl-add']);
    const { args: _args, ...kept } = files;
    expect(entry).toEqual({ ...kept, command: 'files-server-v2' });
    expect(said).toEqual(['Updated server "files". Restart to apply.', '  (kept env: FILES_TOKEN, FILES_MODE)']);
  });

  test('replaces env and toolPrefix where the form gives them, and names the env it drops', async () => {
    const { entry, said } = await add({
      id: 'files', command: 'files-server', args: ['--root', '/srv'], env: { FILES_TOKEN: 'new' }, toolPrefix: 'docs',
    });
    expect(entry).toEqual({ ...files, args: ['--root', '/srv'], env: { FILES_TOKEN: 'new' }, toolPrefix: 'docs' });
    expect(said).toEqual([
      'Updated server "files". Restart to apply.',
      '  (removed env, which the new env replaces: FILES_MODE)',
    ]);
  });

  test("removes a url server's url settings, and names them", async () => {
    const { entry, said } = await add({ id: 'net', command: 'node', args: ['server.js'] });
    expect(entry).toEqual({ command: 'node', args: ['server.js'], disabledTools: ['x'] });
    expect(said).toEqual([
      'Updated server "net". Restart to apply.',
      '  (removed, since the server now runs a command: url, token, tokenTransport)',
    ]);
  });

  test('marks a failure as the answer to the add', async () => {
    writeFileSync(DEFAULT_CONFIG_PATH, '{');
    const page = await host.operator();
    page.ws.send(JSON.stringify({ type: 'mcpl-add', id: 'files', command: 'files-server', corrId: 'mcpl-add' }));
    expect(await page.until('error')).toMatchObject({ corrId: 'mcpl-add' });
    page.ws.close();
  });

  test('adds a new id as the form gave it, with no reply but the list', async () => {
    const { entry, said } = await add({ id: 'other', command: 'other-server', env: { A: '1' } });
    expect(entry).toEqual({ command: 'other-server', env: { A: '1' } });
    expect(said).toEqual([]);
  });
});
