// The agent's overlay entries that change the operator's definition of a server (`merge: true`), what a start makes of
// the whole file (overlayAtStart), whatever it holds, and how the file is saved.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { AgentFramework, type McplServerConfig } from '@animalabs/agent-framework';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGENT_DEPLOY_DENIED_CAPABILITIES, changedDefinition, composeMcplChildEnv, composeOverlay, overlayAtStart, overlayWarnings, readAgentOverlay,
  readOverlayEntryOver, resolveOverlayEntry, saveAgentOverlay, setAsideOverlay, type AgentOverlayEntry, type OverlayAtStart,
} from '../src/mcpl-config.js';

type Definition = { id: string } & Record<string, unknown>;

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'overlay-merge-'));
  path = join(dir, 'mcpl-servers.agent.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const chat = (): Definition => ({
  id: 'chat', command: '/usr/bin/node', args: ['/store/v1/chat.js', '--stdio'], toolPrefix: 'chat', reconnect: true,
  env: { CHAT_TOKEN: 's3cret', PORT: '3101', ROOM: 'a' }, enabledTools: ['send', 'read'],
});
const world = (): Definition => ({ id: 'world', url: 'wss://world.example/mcpl', transport: 'websocket', token: 'w0rld' });
/** The operator's servers with `overlay` over them, as the entries are resolved at a start. */
const composed = (servers: Definition[], overlay: Record<string, unknown>) =>
  composeOverlay(servers, overlay as Record<string, AgentOverlayEntry>) as Definition[];
const over = (server: Definition, changes: Record<string, unknown>) => composed([server], { [server.id]: { merge: true, ...changes } })[0]!;

describe('an entry with merge', () => {
  test('changes env by name and every other field whole, and keeps what it doesn\'t name, a token among it', () => {
    const changed = over(chat(), { env: { PORT: '3102', ROOM: null, NEW: 'x' }, enabledTools: ['read'] });
    expect(changed).toMatchObject({ id: 'chat', command: '/usr/bin/node', args: ['/store/v1/chat.js', '--stdio'], toolPrefix: 'chat', reconnect: true });
    expect(changed.env).toEqual({ CHAT_TOKEN: 's3cret', PORT: '3102', NEW: 'x' });
    expect(changed.enabledTools).toEqual(['read']);
    expect(over(world(), { toolPrefix: 'w' })).toEqual({ ...world(), toolPrefix: 'w' });
    // null takes a whole field out too.
    expect(over(chat(), { enabledTools: null })).not.toHaveProperty('enabledTools');
    expect(over(chat(), { env: null }).env).toBeUndefined();
    // The operator's own definition isn't written into.
    const operator = chat();
    over(operator, { env: { ROOM: null } });
    expect(operator).toEqual(chat());
  });

  test('changedDefinition leaves out the entry\'s own marks, its id among them', () => {
    expect(changedDefinition(chat(), { merge: true, disabled: false, id: 'other', toolPrefix: 'c', reconnect: undefined }))
      .toEqual({ ...chat(), toolPrefix: 'c' });
  });

  test('follows an operator\'s definition that changes between two starts, where a whole entry stays as it was written', () => {
    const v2 = (): Definition => ({ ...chat(), args: ['/store/v2/chat.js', '--stdio'], env: { CHAT_TOKEN: 'rotated', PORT: '3101', ROOM: 'a' } });
    const entry = { env: { PORT: '3102' } };
    expect(over(v2(), entry)).toMatchObject({ args: ['/store/v2/chat.js', '--stdio'], env: { CHAT_TOKEN: 'rotated', PORT: '3102', ROOM: 'a' } });
    const { id: _id, ...whole } = chat();
    expect(composed([v2()], { chat: whole })[0]).toMatchObject({ args: ['/store/v1/chat.js', '--stdio'], env: { CHAT_TOKEN: 's3cret' } });
  });

  test('turns a server that is run into one that is dialled, and back, with nothing left of the other', () => {
    const dialled = over(chat(), { url: 'wss://chat.example/mcpl', transport: 'websocket', command: null, args: null });
    expect(dialled).toMatchObject({ url: 'wss://chat.example/mcpl', transport: 'websocket', toolPrefix: 'chat' });
    expect(dialled).not.toHaveProperty('command');
    expect(dialled).not.toHaveProperty('args');
    const run = over(world(), { command: 'node', args: ['world.js'], url: null, transport: null });
    expect(run).toMatchObject({ command: 'node', args: ['world.js'] });
    expect(run).not.toHaveProperty('url');
    expect(run).not.toHaveProperty('transport');
  });

  test('changes only a server that the operator defines, and judges what it comes to, not its own fields alone', () => {
    const read = (raw: unknown, operator?: Definition) => readOverlayEntryOver(raw, operator).problem;
    expect(read({ merge: true, toolPrefix: 'x' })).toBe('it changes a server that the operator doesn\'t define');
    expect(read({ merge: true }, chat())).toBeUndefined();
    expect(read({ merge: true, command: null }, chat())).toBe('it names no command to run and no url to dial');
    expect(read({ merge: true, args: 'x' }, chat())).toBe('its args aren\'t a list of text, numbers or true/false');
    expect(read({ merge: 'yes', command: 'node' }, chat())).toBe('its merge is neither true nor false');
    for (const env of [['A=1'], 'A=1', 5]) expect(read({ merge: true, env }, chat())).toBe('its env isn\'t a map of names to values');
    // Without merge the entry is whole, whoever defines the id.
    expect(composed([chat()], { chat: { merge: false, command: 'bun' } })[0]).toEqual({
      id: 'chat', command: 'bun', disabledCapabilities: [...AGENT_DEPLOY_DENIED_CAPABILITIES].sort(),
    });
    expect(resolveOverlayEntry('chat', { merge: true })).toBeNull();
  });

  test('a key is the server\'s id, whatever the entry\'s own id says', () => {
    expect(composed([chat()], { mine: { id: 'chat', command: 'bun' }, chat: { merge: true, id: 'mine', reconnect: false } as never })
      .map(({ id, command }) => [id, command])).toEqual([['chat', '/usr/bin/node'], ['mine', 'bun']]);
  });
});

describe('what only the operator grants', () => {
  const grants = {
    enabledCapabilities: ['contextHooks'], toolLifecycle: { observe: { tools: ['*'] } }, inheritEnv: true, allowHostCommands: true, tokenCommand: ['cat', '/token'],
  };
  const granted = (base: Definition): Definition => ({ ...base, ...grants });

  test('stays with a change that leaves what runs alone', () => {
    for (const change of [{}, { toolPrefix: 'c' }, { enabledTools: ['read'] }, { disabledTools: ['send'] }, { presentation: 'tab' }, { reconnect: false }, { toolHints: false }]) {
      const changed = over(granted(chat()), change);
      expect(changed, JSON.stringify(change)).toEqual({ ...granted(chat()), ...change });
      expect(overlayLines(granted(chat()), change)).toEqual([]);
    }
  });

  test('goes with a change to what is run or dialled, or to its environment or credentials, and the start says so', () => {
    for (const change of [{ command: 'bun' }, { args: ['mine.js'] }, { env: { PORT: '1' } }, { env: { ROOM: null } }, { transport: 'stdio' }, { protocol: 'legacy' }]) {
      const changed = over(granted(chat()), change);
      for (const k of Object.keys(grants)) expect(changed, `${JSON.stringify(change)} ${k}`).not.toHaveProperty(k);
      expect(changed.disabledCapabilities).toEqual([...AGENT_DEPLOY_DENIED_CAPABILITIES].sort());
      // The operator's own values it still has.
      expect(changed.env).toMatchObject({ CHAT_TOKEN: 's3cret' });
      expect(overlayLines(granted(chat()), change).join('\n')).toContain('lacks its inherited host environment (inheritEnv); enabled capabilities (enabledCapabilities)');
    }
    for (const change of [{ url: 'wss://other.example' }, { token: 'mine' }, { access: 'eidoverse' }]) {
      expect(over(granted(world()), change), JSON.stringify(change)).not.toHaveProperty('enabledCapabilities');
    }
  });

  test('is never the entry\'s to set, nor what the operator denies the entry\'s to lift', () => {
    const own = over(chat(), { toolPrefix: 'c', ...grants });
    for (const k of Object.keys(grants)) expect(own).not.toHaveProperty(k);
    expect(over(granted(chat()), { toolPrefix: 'c', enabledCapabilities: ['inferenceRequest'], allowHostCommands: false }))
      .toMatchObject({ enabledCapabilities: ['contextHooks'], allowHostCommands: true });

    const denying = (): Definition => ({ ...granted(chat()), disabledCapabilities: ['inferenceRequest'] });
    for (const disabledCapabilities of [null, [], 'channels']) {
      expect(over(denying(), { disabledCapabilities }).disabledCapabilities, JSON.stringify(disabledCapabilities)).toContain('inferenceRequest');
    }
    expect(over(denying(), { disabledCapabilities: ['channels'] }).disabledCapabilities).toEqual(['inferenceRequest', 'channels']);
  });

  function overlayLines(operator: Definition, change: Record<string, unknown>): string[] {
    writeFileSync(path, JSON.stringify({ mcplServers: { [operator.id]: { merge: true, ...change } } }));
    return overlayWarnings([operator], path);
  }
});

describe('what a start makes of the overlay', () => {
  const asConnected = (server: Definition): Definition => ({ ...server, env: composeMcplChildEnv(server.env as Record<string, string> | undefined, 'UTC') });
  const start = (operator: Definition[], extra: Partial<Parameters<typeof overlayAtStart>[0]> = {}): OverlayAtStart =>
    overlayAtStart({ operator, base: operator.map(asConnected), overlayPath: path, admit: asConnected, taken: ['workspace', 'toolsets'], ...extra });
  const write = (servers: Record<string, unknown>) => writeFileSync(path, JSON.stringify({ mcplServers: servers }));
  const ids = (made: OverlayAtStart) => made.servers.map((server) => server.id);

  test('lays each entry over what the operator\'s servers became: one changed in its place, one added, one unloaded', () => {
    write({ mine: { command: 'bun' }, chat: { merge: true, env: { PORT: '3102' } }, world: { disabled: true } });
    const made = start([world(), chat()]);
    expect(ids(made)).toEqual(['chat', 'mine']);
    expect(made).toMatchObject({ own: ['mine', 'chat'], skipped: [] });
    expect(made.servers[0]!.env).toMatchObject({ CHAT_TOKEN: 's3cret', PORT: '3102', AGENT_TIMEZONE: 'UTC' });
    expect(readAgentOverlay(path)).toHaveProperty('mine');
  });

  /** One of each kind of entry that can't be used, over the operator's `chat` or for an id of the agent's own. */
  const BROKEN: Record<string, [entry: unknown, why: string]> = {
    nothing: [null, 'it isn\'t an object'],
    text: ['node', 'it isn\'t an object'],
    list: [['node'], 'it isn\'t an object'],
    empty: [{}, 'it names no command to run and no url to dial'],
    oddDisabled: [{ disabled: 'yes', command: 'node' }, 'its disabled is neither true nor false'],
    oddMerge: [{ merge: 1, command: 'node' }, 'its merge is neither true nor false'],
    mergesNothing: [{ merge: true, toolPrefix: 'x' }, 'it changes a server that the operator doesn\'t define'],
    oddArgs: [{ command: 'node', args: 'x' }, 'its args aren\'t a list of text, numbers or true/false'],
    // agent-framework's create() throws on this one.
    oddCredential: [{ url: 'wss://own.example', credentialRequired: 'yes' }, 'its credentialRequired is neither true nor false'],
    module: [{ command: 'node', toolPrefix: 'workspace' }, 'its tool prefix "workspace" is the name of a module of the host'],
    toolsets: [{ command: 'node', toolPrefix: 'toolsets' }, 'its tool prefix "toolsets" is the name of a module of the host'],
    samePrefix: [{ command: 'node', toolPrefix: 'chat' }, 'its tool prefix "chat" meets that of "chat" ("chat")'],
    meets: [{ command: 'node', toolPrefix: 'chat--x' }, 'its tool prefix "chat--x" meets that of "chat" ("chat")'],
  };

  test('leaves out each entry that can\'t be used, with why, and uses the others', () => {
    for (const [id, [entry, why]] of Object.entries(BROKEN)) {
      write({ [id]: entry, mine: { command: 'bun' } });
      const made = start([chat()]);
      expect(ids(made), id).toEqual(['chat', 'mine']);
      expect(made.skipped.map((s) => [s.id, s.why]), id).toEqual([[id, why]]);
      expect(made.own, id).toEqual(['mine']);
    }
  });

  test('keeps the operator\'s definition where the entry over it can\'t be used', () => {
    const refused = (server: Definition): Definition => {
      if (server.toolPrefix === 'bad') throw new Error('not that name');
      return asConnected(server);
    };
    const cases: Array<[unknown, string]> = [
      ['node', 'it isn\'t an object'],
      [{ merge: true, args: 5 }, 'its args aren\'t a list of text, numbers or true/false'],
      [{ command: 'node', url: 'wss://both.example' }, 'the framework refuses it as written'],
      [{ merge: true, url: 'wss://both.example' }, 'the framework refuses it as written'],
      [{ merge: true, toolPrefix: 'bad' }, 'not that name'],
      [{ merge: true, toolPrefix: 'workspace' }, 'its tool prefix "workspace" is the name of a module of the host'],
      [{ merge: true, toolPrefix: 'mcpl--world' }, 'its tool prefix "mcpl--world" meets that of "world" ("mcpl--world")'],
    ];
    for (const [entry, why] of cases) {
      write({ chat: entry });
      const made = start([chat(), world()], { admit: refused });
      expect(made.skipped.map((s) => s.why), JSON.stringify(entry)).toEqual([why]);
      expect(made.servers).toEqual([chat(), world()].map(asConnected));
      expect(made.own).toEqual([]);
    }
  });

  test('a file with all of them at once starts a real framework, with the connectors that can be used', async () => {
    const quiet = [spyOn(console, 'error').mockImplementation(() => {}), spyOn(console, 'warn').mockImplementation(() => {})];
    write({ ...Object.fromEntries(Object.entries(BROKEN).map(([id, [entry]]) => [id, entry])), 'an id with spaces': { command: join(dir, 'none') },
      chat: { merge: true, command: join(dir, 'none') }, both: { command: 'node', url: 'wss://both.example' }, last: { command: join(dir, 'none') } });
    try {
      const made = start([chat()]);
      expect(ids(made)).toEqual(['chat', 'an id with spaces', 'both', 'last']);
      const framework = await AgentFramework.create({ storePath: join(dir, 'store'), membrane: {} as never, modules: [],
        agents: [{ name: 'agent', model: 'mock', systemPrompt: 'x' }] as never, mcplServers: made.servers as unknown as McplServerConfig[] });
      try {
        expect(framework.listMcplServers().map((s) => s.id).sort()).toEqual(['an id with spaces', 'both', 'chat', 'last']);
      } finally {
        await framework.stop();
      }
    } finally {
      for (const spy of quiet) spy.mockRestore();
    }
  }, 30_000);

  test('an entry takes a prefix that another entry frees, whichever the file names first', () => {
    // As two deploys leave it: `mine` was there first, then `chat` was unloaded or renamed, then `mine` took its prefix.
    const mine = { command: 'bun', toolPrefix: 'chat' };
    for (const frees of [{ disabled: true }, { merge: true, toolPrefix: 'old' }]) {
      write({ mine, chat: frees });
      const made = start([chat(), world()]);
      expect(made.skipped).toEqual([]);
      expect(made.servers.find((s) => s.id === 'mine')).toMatchObject(mine);
      expect(ids(made).includes('chat')).toBe(!('disabled' in frees));
    }
    // Two of the agent's own that want one prefix: the first has it.
    write({ one: { command: 'bun', toolPrefix: 'x' }, two: { command: 'bun', toolPrefix: 'x' } });
    expect(start([])).toMatchObject({ own: ['one'], skipped: [{ id: 'two', why: 'its tool prefix "x" meets that of "one" ("x")' }] });
  });

  test('a file that can\'t be used leaves the operator\'s servers, says why, and is left as it is', () => {
    const cases: Array<[string, () => void, string]> = [
      ['not JSON', () => writeFileSync(path, '{ "mcplServers": { "chat": '), 'isn\'t valid JSON'],
      ['empty', () => writeFileSync(path, ''), 'isn\'t valid JSON'],
      ['null', () => writeFileSync(path, 'null'), 'isn\'t an object with mcplServers'],
      ['a directory', () => mkdirSync(path), 'can\'t be read (it isn\'t a file)'],
      ['a FIFO, which would hold a reader', () => execFileSync('mkfifo', [path]), 'can\'t be read (it isn\'t a file)'],
    ];
    for (const [what, make, why] of cases) {
      make();
      const before = lstatSync(path);
      expect(start([chat()]), what).toEqual({ servers: [asConnected(chat())], own: [], skipped: [], unused: `${path} ${why}` });
      expect(overlayWarnings([chat()], path), what).toHaveLength(1);
      expect(lstatSync(path).mtimeMs, what).toBe(before.mtimeMs);
      rmSync(path, { recursive: true });
    }
    // Roots and maps of another kind hold no entry that loads.
    for (const text of ['5', '[]', '{}', '{"mcplServers": 5}', '{"mcplServers": null}']) {
      writeFileSync(path, text);
      expect(start([chat()]), text).toEqual({ servers: [asConnected(chat())], own: [], skipped: [] });
    }
    writeFileSync(path, '{"mcplServers": [5]}');
    expect(start([chat()])).toMatchObject({ skipped: [{ id: '0', why: 'it isn\'t an object', malformed: true }] });
  });

  test('without leave to have connectors of its own, no entry is used, a tombstone among them', () => {
    write({ chat: { disabled: true }, mine: { command: 'bun' }, odd: null });
    const made = start([chat()], { admit: null });
    expect(ids(made)).toEqual(['chat']);
    expect(made.own).toEqual([]);
    expect(made.skipped.map((s) => s.id)).toEqual(['chat', 'mine', 'odd']);
    for (const { why } of made.skipped) expect(why).toBe('this agent isn\'t let change its connectors here (modules.mcplAdmin, or an extension that isolates its tools)');
  });
});

describe('a save of the overlay', () => {
  const entry = (command: string): Record<string, AgentOverlayEntry> => ({ mine: { command } });

  test('puts a whole new file in the old one\'s place, with its mode, and leaves nothing beside it', () => {
    saveAgentOverlay(path, entry('one'));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    for (const mode of [0o640, 0o600]) {
      chmodSync(path, mode);
      const before = statSync(path).ino;
      saveAgentOverlay(path, entry(`two-${mode}`));
      expect(statSync(path).ino).not.toBe(before);
      expect(statSync(path).mode & 0o777).toBe(mode);
      expect(readAgentOverlay(path)).toEqual(entry(`two-${mode}`));
      expect(readdirSync(dir)).toEqual(['mcpl-servers.agent.json']);
    }
  });

  test('goes through a symlink to the file it names, one that isn\'t there yet too', () => {
    const real = join(dir, 'volume');
    mkdirSync(real);
    symlinkSync(join('volume', 'overlay.json'), path);
    for (const command of ['made', 'replaced']) {
      saveAgentOverlay(path, entry(command));
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(readAgentOverlay(join(real, 'overlay.json'))).toEqual(entry(command));
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readdirSync(real)).toEqual(['overlay.json']);
    }
  });

  test('that fails leaves the old file whole, and one that can\'t replace the file writes in it', () => {
    saveAgentOverlay(path, entry('old'));
    chmodSync(path, 0o640);
    const failing = (code: string) => () => { throw Object.assign(new Error(`${code}: made up`), { code }); };
    let spy = spyOn(fs, 'renameSync').mockImplementation(failing('ENOSPC'));
    try {
      expect(() => saveAgentOverlay(path, entry('new'))).toThrow('ENOSPC');
    } finally {
      spy.mockRestore();
    }
    expect(readAgentOverlay(path)).toEqual(entry('old'));
    expect(readdirSync(dir)).toEqual(['mcpl-servers.agent.json']);

    // A single-file bind mount.
    const before = statSync(path).ino;
    spy = spyOn(fs, 'renameSync').mockImplementation(failing('EBUSY'));
    try {
      saveAgentOverlay(path, entry('new'));
    } finally {
      spy.mockRestore();
    }
    expect(readAgentOverlay(path)).toEqual(entry('new'));
    expect(statSync(path).ino).toBe(before);
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(readdirSync(dir)).toEqual(['mcpl-servers.agent.json']);
  });

  test('a file set aside keeps its content, and takes the place of none set aside before', () => {
    for (const [text, name] of [['one', '.unreadable'], ['two', '.unreadable-2'], ['three', '.unreadable-3']] as const) {
      writeFileSync(path, text, { mode: 0o600 });
      expect(setAsideOverlay(path)).toBe(`${path}${name}`);
      expect(existsSync(path)).toBe(false);
    }
    expect(readFileSync(`${path}.unreadable`, 'utf8') + readFileSync(`${path}.unreadable-2`, 'utf8')).toBe('onetwo');
  });
});
