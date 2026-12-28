// The agent changes its connectors with mcpl_deploy's `merge`, a running one goes back to what it ran with where the
// change doesn't connect, and a start says what it left out: McplAdminModule over a framework whose connections do what
// each test says, given its start as src/index.ts gives it.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { AgentFramework, McplServerConfig } from '@animalabs/agent-framework';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeMcplChildEnv, overlayAtStart, readAgentOverlay, saveAgentOverlay } from '../src/mcpl-config.js';
import { McplAdminModule } from '../src/modules/mcpl-admin-module.js';

type Definition = { id: string } & Record<string, unknown>;
/** What becomes of a connect: up; up and gone after a moment; down with a throw; down and quiet; or refused before anything is torn down. */
type Fate = 'connects' | 'drops' | 'throws' | 'retries' | 'refused';
interface Row { config: McplServerConfig; connected: boolean; retrying: boolean }

const SETTLE = 60;
const MERGE = 'mcpl-admin--mcpl_deploy with `merge: true`';
let dir: string;
let overlayPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcpl-changes-'));
  overlayPath = join(dir, 'mcpl-servers.agent.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const chat = (): Definition => ({ id: 'chat', command: 'chat-server', args: ['--stdio'], toolPrefix: 'chat', env: { CHAT_TOKEN: 's3cret', PORT: '3101', ROOM: 'a' } });
const world = (): Definition => ({ id: 'world', url: 'wss://world.example/mcpl', transport: 'websocket', token: 'w0rld' });
const asConnected = (server: Definition): Definition => ({ ...server, env: composeMcplChildEnv(server.env as Record<string, string> | undefined, 'UTC') });

interface Options {
  /** Servers of the operator's that the host keeps to itself. */
  kept?: string[];
  admit?: ((server: Definition) => Definition) | null;
  settleMs?: number;
  overlay?: Record<string, unknown> | string;
}

/** A host's start: the operator's servers, the overlay file over them, each connected with its fate, and the module. */
async function hostWith(operators: Definition[], fate: (config: McplServerConfig) => Fate = () => 'connects', options: Options = {}) {
  if (options.overlay !== undefined) {
    writeFileSync(overlayPath, typeof options.overlay === 'string' ? options.overlay : JSON.stringify({ mcplServers: options.overlay }));
  }
  const rows = new Map<string, Row>();
  const calls: string[] = [];
  const configs: McplServerConfig[] = [];
  const settle = (config: McplServerConfig): void => {
    configs.push(config);
    const outcome = fate(config);
    const row: Row = { config, connected: outcome === 'connects' || outcome === 'drops', retrying: outcome === 'retries' };
    rows.set(config.id, row);
    if (outcome === 'drops') setTimeout(() => { row.connected = false; }, SETTLE / 3);
    if (outcome === 'throws') throw new Error(`${config.command ?? config.url} went away`);
  };
  const framework = {
    stopping: false,
    getAllTools: () => [],
    getModule: (name: string) => (name === 'workspace' ? { name } : null),
    listMcplServers: () => [...rows.values()].map(({ config, connected, retrying }) => ({
      id: config.id, connected, retrying, toolPrefix: config.toolPrefix ?? `mcpl--${config.id}`, toolCount: 1, command: config.command, url: config.url,
    })),
    connectMcplServer: async (config: McplServerConfig) => { calls.push(`connect ${config.id}`); settle(config); },
    restartMcplServer: async (id: string, given?: McplServerConfig) => {
      const config = given ?? rows.get(id)!.config;
      calls.push(`restart ${id}`);
      if (fate(config) === 'refused') throw new Error('refused before anything was torn down');
      settle(config);
    },
    disconnectMcplServer: async (id: string) => { calls.push(`disconnect ${id}`); rows.delete(id); },
  };
  const base = operators.filter(({ id }) => !options.kept?.includes(id)).map(asConnected);
  const admit = options.admit === undefined ? asConnected : options.admit;
  const overlay = overlayAtStart({ operator: operators, base, overlayPath, admit, taken: ['workspace'] });
  for (const server of overlay.servers) { try { settle(server as unknown as McplServerConfig); } catch { /* down, as at a start */ } }
  configs.length = 0;

  const notes: Array<{ participant: string; text: string; metadata: unknown }> = [];
  const context = { addMessage: (participant: string, content: Array<{ text: string }>, metadata: unknown) => { notes.push({ participant, text: content[0]!.text, metadata }); } };
  const mod = new McplAdminModule({ overlayPath, configPath: join(dir, 'mcpl-servers.json'), timeZone: 'UTC', settleMs: options.settleMs ?? SETTLE });
  mod.setStart({ operators, base: base as never, servers: overlay.servers as never, overlay, admit });
  await mod.start(context as never);
  mod.setFramework(framework as unknown as AgentFramework);
  const call = async (name: string, input: Record<string, unknown> = {}) => {
    const { success, data, error } = await mod.handleToolCall({ id: 'c', name, input } as never);
    return { ok: success, text: String(success ? data : error) };
  };
  return {
    mod, framework, rows, calls, configs, notes, context,
    deploy: (input: Record<string, unknown>) => call('mcpl_deploy', input),
    restart: (input: Record<string, unknown>) => call('mcpl_restart', input),
    unload: (input: Record<string, unknown>) => call('mcpl_unload', input),
    list: async () => (await call('mcpl_list')).text,
    running: (id: string) => rows.get(id)?.config as unknown as Definition,
  };
}
const saved = () => readAgentOverlay(overlayPath) as Record<string, unknown>;

describe('mcpl_deploy with merge', () => {
  test('changes the operator\'s server by the given fields alone, keeps a token that it never shows, and saves the changes only', async () => {
    const host = await hostWith([chat(), world()]);
    const first = await host.deploy({ id: 'chat', merge: true, env: { PORT: '3102', ROOM: null }, enabledTools: ['send', 'read'] });
    expect(first.text).toBe('Redeployed server "chat" — connected, 1 tools under prefix chat. Persisted to your agent overlay (survives host restarts).');
    expect(host.running('chat')).toMatchObject({ command: 'chat-server', args: ['--stdio'], enabledTools: ['send', 'read'], env: { CHAT_TOKEN: 's3cret', PORT: '3102' } });
    expect(host.running('chat').env).not.toHaveProperty('ROOM');
    expect(saved()).toEqual({ chat: { merge: true, env: { PORT: '3102', ROOM: null }, enabledTools: ['send', 'read'] } });

    // A later change adds to the earlier ones; a list is whole each time; a name taken out can come back.
    expect((await host.deploy({ id: 'chat', merge: true, env: { ROOM: 'b' }, enabledTools: ['read'] })).ok).toBe(true);
    expect((await host.deploy({ id: 'chat', merge: true, toolPrefix: 'talk' })).ok).toBe(true);
    expect(saved()).toEqual({ chat: { merge: true, env: { PORT: '3102', ROOM: 'b' }, enabledTools: ['read'], toolPrefix: 'talk' } });
    expect(host.running('chat')).toMatchObject({ toolPrefix: 'talk', enabledTools: ['read'], env: { CHAT_TOKEN: 's3cret', PORT: '3102', ROOM: 'b' } });

    // The credential of a dialled one stays too.
    expect((await host.deploy({ id: 'world', merge: true, disabledTools: ['shout'] })).ok).toBe(true);
    expect(host.running('world')).toMatchObject({ url: 'wss://world.example/mcpl', token: 'w0rld', disabledTools: ['shout'] });
    expect(readFileSync(overlayPath, 'utf8')).not.toMatch(/s3cret|w0rld/);
    const listed = await host.list();
    expect(listed).toContain('source=agent-overlay (changes the operator\'s definition: env PORT, ROOM; enabledTools; toolPrefix), chat-server');
    expect(listed).not.toMatch(/s3cret|w0rld/);
  });

  test('changes the agent\'s own server too, whose entry stays whole', async () => {
    const host = await hostWith([]);
    await host.deploy({ id: 'mine', command: 'node', args: ['a.js'], env: { A: '1', B: '2' }, disabledTools: ['x'] });
    expect((await host.deploy({ id: 'mine', merge: true, args: ['b.js'], env: { B: null, C: 3 } })).ok).toBe(true);
    expect(saved()).toEqual({ mine: { command: 'node', args: ['b.js'], env: { A: '1', C: 3 }, disabledTools: ['x'] } });
    expect((await host.deploy({ id: 'mine', merge: true })).ok).toBe(true);
    expect(saved()).toEqual({ mine: { command: 'node', args: ['b.js'], env: { A: '1', C: 3 }, disabledTools: ['x'] } });
  });

  test('turns a server that is run into one that is dialled, and back', async () => {
    const host = await hostWith([chat()]);
    await host.deploy({ id: 'mine', command: 'node', args: ['a.js'] });
    for (const id of ['chat', 'mine']) {
      expect((await host.deploy({ id, merge: true, url: 'wss://there.example/mcpl' })).ok, id).toBe(true);
      expect(host.running(id)).toMatchObject({ url: 'wss://there.example/mcpl', transport: 'websocket' });
      expect(host.running(id).command).toBeUndefined();
      expect(host.running(id).args).toBeUndefined();
      expect((await host.deploy({ id, merge: true, command: 'bun', args: ['b.js'] })).ok, id).toBe(true);
      expect(host.running(id)).toMatchObject({ command: 'bun', args: ['b.js'] });
      expect(host.running(id).url).toBeUndefined();
      expect(host.running(id).transport).toBeUndefined();
    }
    expect(saved().mine).toEqual({ command: 'bun', args: ['b.js'] });
    expect(host.running('chat').env).toMatchObject({ CHAT_TOKEN: 's3cret' });
  });

  test('with the id alone loads the operator\'s definition of an unloaded server again, and takes the tombstone out', async () => {
    const host = await hostWith([chat()], undefined, { overlay: { chat: { disabled: true }, gone: { disabled: true } } });
    expect(host.rows.has('chat')).toBe(false);
    const { ok, text } = await host.deploy({ id: 'chat', merge: true });
    expect(ok, text).toBe(true);
    expect(text).toContain('Deployed server "chat" — connected, 1 tools under prefix chat.');
    expect(text).toContain('It runs with the operator\'s definition, as the next host start loads it.');
    expect(host.running('chat')).toEqual(asConnected(chat()));
    expect(saved()).toEqual({ gone: { disabled: true } });
    // A tombstone of a server that nobody else defines holds nothing to load.
    expect((await host.deploy({ id: 'gone', merge: true })).text).toContain('There is no server "gone" to change');
    // With changes of the agent's, the id alone loads them again.
    await host.deploy({ id: 'chat', merge: true, env: { PORT: '1' } });
    await host.unload({ id: 'chat', persist: false });
    expect((await host.deploy({ id: 'chat', merge: true })).ok).toBe(true);
    expect(host.running('chat').env).toMatchObject({ CHAT_TOKEN: 's3cret', PORT: '1' });
  });

  test('over an operator\'s definition that the next start finds changed holds the agent\'s change alone', async () => {
    await (await hostWith([chat()])).deploy({ id: 'chat', merge: true, env: { PORT: '3102' } });
    const later = await hostWith([{ ...chat(), command: '/store/v2/chat-server', env: { CHAT_TOKEN: 'rotated', PORT: '3101', ROOM: 'a' } }]);
    expect(later.running('chat')).toMatchObject({ command: '/store/v2/chat-server', env: { CHAT_TOKEN: 'rotated', PORT: '3102', ROOM: 'a' } });
  });

  test('refuses what it can\'t change, before anything is saved or connected', async () => {
    const host = await hostWith([chat(), world(), { id: 'plain', url: 'ws://plain.example/mcpl', token: 'operators' }]);
    const refused = async (input: Record<string, unknown>, ...says: string[]) => {
      const { ok, text } = await host.deploy({ merge: true, ...input });
      expect(ok, text).toBe(false);
      for (const said of ['Nothing was deployed', ...says]) expect(text).toContain(said);
      expect(text).not.toContain('operators');
    };
    await refused({ id: 'nobody', toolPrefix: 'x' }, 'There is no server "nobody" to change: mcpl-admin--mcpl_list shows those there are, and without `merge` this adds one.');
    await refused({ id: 'chat', args: 'x' }, 'The entry would be malformed: its args aren\'t a list of text.');
    await refused({ id: 'chat', env: { PORT: ['1'] } }, 'its env PORT isn\'t text, a finite number or true/false');
    await refused({ id: 'chat', command: 'a', url: 'wss://b.example' }, 'Both `command` and `url` were given');
    await refused({ id: 'chat', toolPrefix: 'mcpl--world' }, 'Its tool prefix "mcpl--world" is held by server "world"');
    await refused({ id: 'chat', toolPrefix: 'workspace' }, 'the name of the host\'s module "workspace"');
    await refused({ id: 'chat', merge: 'yes' }, '`merge` is true or false, not "yes".');
    // A credential over an unencrypted link is refused where the change is what sends it there, and the operator's own choice stands.
    await refused({ id: 'world', url: 'ws://elsewhere.example/mcpl' }, 'would go to elsewhere.example', 'over unencrypted ws://');
    expect(host.calls).toEqual([]);
    expect(existsSync(overlayPath)).toBe(false);
    expect((await host.deploy({ id: 'plain', merge: true, disabledTools: ['x'] })).ok).toBe(true);
  });

  test('says which of the operator\'s grants a change of what runs costs, and that any other change keeps', async () => {
    const host = await hostWith([{ ...chat(), inheritEnv: true, allowHostCommands: true }]);
    expect((await host.deploy({ id: 'chat', merge: true, disabledTools: ['x'] })).text).not.toContain('without the operator');
    expect(host.running('chat')).toMatchObject({ inheritEnv: true, allowHostCommands: true });
    expect((await host.deploy({ id: 'chat', merge: true, args: ['--other'] })).text).toContain(
      'With your changes "chat" runs without the operator\'s inherited host environment (inheritEnv); host commands (allowHostCommands), ' +
      'which an agent\'s own launcher, environment or credentials don\'t get.',
    );
    expect(host.running('chat')).not.toHaveProperty('inheritEnv');
    expect(host.running('chat')).not.toHaveProperty('allowHostCommands');
    expect(await host.list()).toContain('changes the operator\'s definition: disabledTools; args; lacks its inherited host environment');
  });
});

describe('what this host doesn\'t let the agent have', () => {
  const guarded = (server: Definition): Definition => {
    if (server.id.startsWith('memory')) throw new Error('names that begin with "memory" are kept for your memory');
    return asConnected(server);
  };

  test('is refused at a deploy with the reason, with nothing saved, connected or set aside', async () => {
    const host = await hostWith([chat(), { id: 'memory', command: 'okfy' }], undefined, { kept: ['memory'], admit: guarded, overlay: '{ not json' });
    expect((await host.deploy({ id: 'memory2', command: 'node' })).text)
      .toBe('Nothing was deployed or saved: "memory2" can\'t be used as given: names that begin with "memory" are kept for your memory.');
    for (const input of [{ command: 'node' }, { merge: true, disabledTools: ['x'] }, { merge: true }]) {
      expect((await host.deploy({ id: 'memory', ...input })).text)
        .toContain('Nothing was deployed or saved: The host keeps "memory" to itself, so it isn\'t yours to change here: give another id.');
    }
    for (const persist of [true, false]) {
      expect((await host.unload({ id: 'memory', persist })).text).toBe('Nothing was unloaded: the host keeps "memory" to itself, so it isn\'t yours to unload.');
    }
    expect(host.calls).toEqual([]);
    expect(readFileSync(overlayPath, 'utf8')).toBe('{ not json');
  });

  test('where it has no connectors of its own, a deploy is refused', async () => {
    const host = await hostWith([chat()], undefined, { admit: null });
    expect((await host.deploy({ id: 'mine', command: 'node' })).text).toContain('Nothing was deployed or saved: "mine" can\'t be used as given: this agent has no connectors of its own here.');
    expect(host.calls).toEqual([]);
    expect(existsSync(overlayPath)).toBe(false);
  });
});

describe('a running server whose change doesn\'t connect', () => {
  /** Any change to `bad` meets `fate`; everything else connects. */
  const badly = (fate: Fate) => (config: McplServerConfig): Fate => config.command === 'bad' ? fate : 'connects';
  const LAST = 'The host put its last working settings back, and it is connected with them, 1 tools. Your overlay is as it was before.';

  test('goes back to its last working settings and to the entry it had: none, a change, or one of the agent\'s own', async () => {
    const reasons = { throws: 'bad went away', drops: 'it connected and went away again at once', retries: 'it connected and went away again at once' } as const;
    for (const [fate, why] of Object.entries(reasons) as Array<[Fate, string]>) {
      rmSync(overlayPath, { force: true });
      const host = await hostWith([chat()], badly(fate));
      const changed = { merge: true, env: { PORT: '3102' } };
      const own = { command: 'node', args: ['mine.js'] };
      await host.deploy({ id: 'mine', ...own });

      // No entry yet.
      const first = await host.deploy({ id: 'chat', merge: true, command: 'bad' });
      expect(first, fate).toEqual({ ok: false, text: `"chat" didn't connect with the new settings: ${why}. ${LAST}` });
      expect(host.running('chat')).toEqual(asConnected(chat()));
      expect(saved()).toEqual({ mine: own });

      // An earlier change that works stays.
      await host.deploy({ id: 'chat', ...changed });
      const working = host.running('chat');
      expect((await host.deploy({ id: 'chat', merge: true, command: 'bad', env: { PORT: '9' } })).text).toEndWith(LAST);
      expect(host.running('chat')).toEqual(working);
      expect(saved()).toEqual({ mine: own, chat: changed });

      // A whole entry of the agent's, replaced whole.
      expect((await host.deploy({ id: 'mine', command: 'bad' })).text).toEndWith(LAST);
      expect(host.running('mine')).toMatchObject(own);
      expect(saved()).toEqual({ mine: own, chat: changed });
      expect(host.rows.get('mine')!.connected && host.rows.get('chat')!.connected).toBe(true);
    }
  });

  test('goes back also to settings that first connected by a restart, since what runs is what works', async () => {
    let built = false;
    const host = await hostWith([], (config) => config.command === 'bad' || !built ? 'throws' : 'connects');
    const entry = { command: 'node', args: ['mine.js'], token: 'kept' };
    expect((await host.deploy({ id: 'mine', ...entry })).ok).toBe(false);
    built = true;
    expect((await host.restart({ id: 'mine' })).ok).toBe(true);
    expect((await host.deploy({ id: 'mine', command: 'bad' })).text).toEndWith(LAST);
    expect(host.running('mine')).toMatchObject(entry);
    expect(saved()).toEqual({ mine: entry });
  });

  test('that is refused before it is torn down runs on, without a second restart', async () => {
    const host = await hostWith([chat()], badly('refused'));
    expect(await host.deploy({ id: 'chat', merge: true, command: 'bad' })).toEqual({ ok: false,
      text: '"chat" didn\'t connect with the new settings: refused before anything was torn down. It still runs with its last working settings. Your overlay is as it was before.' });
    expect(host.calls).toEqual(['restart chat']);
    expect(host.running('chat')).toEqual(asConnected(chat()));
    expect(saved()).toEqual({});
  });

  test('says so where its last working settings don\'t connect any more either, and keeps the entry that worked', async () => {
    let down = false;
    const host = await hostWith([chat()], (config) => config.command === 'bad' || down ? 'throws' : 'connects');
    await host.deploy({ id: 'chat', merge: true, env: { PORT: '3102' } });
    down = true;
    const { ok, text } = await host.deploy({ id: 'chat', merge: true, command: 'bad' });
    expect(ok).toBe(false);
    expect(text).toBe('"chat" didn\'t connect with the new settings: bad went away. The host put its last working settings back, but it doesn\'t connect ' +
      'with them now either: chat-server went away. Your overlay is as it was before. If the cause is outside, such as the network, call ' +
      'mcpl-admin--mcpl_restart once it has passed.');
    expect(host.running('chat')).toMatchObject({ command: 'chat-server', env: { PORT: '3102' } });
    expect(saved()).toEqual({ chat: { merge: true, env: { PORT: '3102' } } });
  });

  test('leaves what another deploy wrote meanwhile, and says so of a file that it can\'t put back', async () => {
    const host = await hostWith([chat()], badly('drops'));
    const [failed, other] = await Promise.all([host.deploy({ id: 'chat', merge: true, command: 'bad' }), host.deploy({ id: 'other', command: 'node' })]);
    expect([failed.ok, other.ok]).toEqual([false, true]);
    expect(saved()).toEqual({ other: { command: 'node' } });

    const restart = host.framework.restartMcplServer;
    host.framework.restartMcplServer = async (id, config) => {
      writeFileSync(overlayPath, '{ not json');
      host.framework.restartMcplServer = restart;
      return restart(id, config);
    };
    const { text } = await host.deploy({ id: 'chat', merge: true, command: 'bad' });
    expect(text).toContain('it is connected with them');
    expect(text).toContain(`Your overlay file couldn't be put back (your overlay file, ${overlayPath}, isn't valid JSON), so the next host start tries the new settings again.`);
  });

  test('is watched only where one ran: a server that was down has nothing to go back to, and its entry is kept', async () => {
    let up = false;
    const host = await hostWith([chat()], () => up ? 'connects' : 'throws', { settleMs: 60_000 });
    const { ok, text } = await host.deploy({ id: 'chat', merge: true, args: ['--other'] });
    expect(ok).toBe(false);
    expect(text).toContain('Server "chat" was saved to your overlay, but restarting it with that entry failed: chat-server went away.');
    expect(saved()).toEqual({ chat: { merge: true, args: ['--other'] } });
    up = true;
    // Nor is a server waited for that replaced none (settleMs is a minute here).
    expect((await host.deploy({ id: 'chat', merge: true })).ok).toBe(true);
    expect((await host.deploy({ id: 'mine', command: 'node' })).ok).toBe(true);
  });
});

describe('what the words of the tool leave no doubt about', () => {
  test('`reset` takes the agent\'s own changes out one by one, back to what the operator set', async () => {
    const host = await hostWith([chat()], undefined, { overlay: { chat: { merge: true, env: { PORT: '3102', ROOM: 'b' }, disabledTools: ['*'], toolPrefix: 'talk' } } });
    expect((await host.deploy({ id: 'chat', merge: true, reset: ['env.ROOM', 'disabledTools'] })).ok).toBe(true);
    expect(saved()).toEqual({ chat: { merge: true, env: { PORT: '3102' }, toolPrefix: 'talk' } });
    expect(host.running('chat')).not.toHaveProperty('disabledTools');
    expect(host.running('chat').env).toMatchObject({ ROOM: (chat().env as Record<string, string>).ROOM, PORT: '3102' });
    const none = await host.deploy({ id: 'chat', merge: true, reset: ['env.CHAT_TOKEN'] });
    expect(none).toMatchObject({ ok: false, text: expect.stringContaining('`reset` names what you haven\'t set: env.CHAT_TOKEN.') });
    expect((await host.deploy({ id: 'chat', merge: true, reset: ['env.PORT', 'toolPrefix'] })).text).toContain('It runs with the operator\'s definition');
    expect(saved()).toEqual({});
    expect(host.running('chat')).toEqual(asConnected(chat()));
  });

  test('`reset` in an entry of the agent\'s own, and where it can\'t be taken', async () => {
    const host = await hostWith([chat()], undefined, { overlay: { mine: { command: 'node', args: ['a'], env: { A: '1', B: '2' }, enabledTools: ['x'] } } });
    expect((await host.deploy({ id: 'mine', merge: true, reset: ['env.B', 'enabledTools'] })).ok).toBe(true);
    expect(saved()).toEqual({ mine: { command: 'node', args: ['a'], env: { A: '1' } } });
    expect((await host.deploy({ id: 'mine', merge: true, reset: ['command'] })).ok).toBe(false);
    expect((await host.deploy({ id: 'mine', command: 'node', reset: ['args'] })).text).toContain('`reset` goes with `merge: true`');
    expect(saved()).toEqual({ mine: { command: 'node', args: ['a'], env: { A: '1' } } });
  });

  test('an empty value changes nothing, and the answer says so', async () => {
    const host = await hostWith([chat()], undefined, { overlay: { chat: { merge: true, disabledTools: ['*'] } } });
    const said = await host.deploy({ id: 'chat', merge: true, disabledTools: [], toolPrefix: '' });
    expect(said.text).toContain('Left as they were, since they came empty: disabledTools, toolPrefix; `reset` takes a field out.');
    expect(saved()).toEqual({ chat: { merge: true, disabledTools: ['*'] } });
  });

  test('a change without `merge` of a server that exists is pointed to it', async () => {
    const host = await hostWith([chat()]);
    expect((await host.deploy({ id: 'chat', env: { ROOM: 'b' } })).text).toContain('There is a server "chat" already: to change only what you gave, and keep the rest, add `merge: true`.');
    expect((await host.deploy({ id: 'new', command: 'node', toolPrefix: 'toolsets' })).text).toContain('the name of the host\'s module "toolsets"');
  });

  test('a server that goes away because the host stops hasn\'t failed: the change stays', async () => {
    const host = await hostWith([chat()], (config) => config.command === 'other' ? 'drops' : 'connects');
    const deploy = host.deploy({ id: 'chat', merge: true, command: 'other' });
    host.framework.stopping = true;
    expect((await deploy).text).toContain('your change is saved, and the next start tries it');
    expect(host.calls).toEqual(['restart chat']);
    expect(saved().chat).toMatchObject({ merge: true, command: 'other' });
    await host.mod.fallBackAtStart();
    expect(host.notes).toEqual([]);
  });
});

describe('a start', () => {
  const HEAD = '[mcpl-admin] The host started without some of your connectors:\n';

  test('tells the agent once which entries it left out and why, as a note of the host\'s', async () => {
    const host = await hostWith([chat()], undefined, { overlay: { chat: { merge: true, args: 5 }, mine: 'node', good: { command: 'node' } } });
    expect(host.notes).toEqual([{ participant: 'user', metadata: { hostNote: 'connectors' }, text: `${HEAD}` +
      '- chat: its args aren\'t a list of text, numbers or true/false. The operator\'s definition runs in its place.\n' +
      '- mine: it isn\'t an object.\nmcpl-admin--mcpl_deploy corrects an entry, and mcpl-admin--mcpl_unload removes it.' }]);
    // The module can be started again in one process, as for a new session.
    await host.mod.stop();
    await host.mod.start(host.context as never);
    expect(host.notes).toHaveLength(1);
    host.mod.setFramework(host.framework as unknown as AgentFramework);
    // As it says: an unload removes the entry, and the operator's definition is left to the next start.
    expect((await host.unload({ id: 'mine' })).ok).toBe(true);
    expect(saved()).not.toHaveProperty('mine');
  });

  test('tells of a file that isn\'t one, and says nothing where every entry is used', async () => {
    const broken = await hostWith([chat()], undefined, { overlay: '{ not json' });
    expect(broken.notes.map((n) => n.text)).toEqual([`${HEAD}${overlayPath} isn't valid JSON, so none of your changes to connectors ` +
      'is in use, and the operator\'s connectors run. The next mcpl-admin--mcpl_deploy or mcpl-admin--mcpl_unload that persists sets that file aside and ' +
      'starts a new one, so deploy again what you still need.']);
    expect((await hostWith([chat()], undefined, { overlay: { chat: { merge: true, toolPrefix: 'c' }, mine: { command: 'node' } } })).notes).toEqual([]);
    expect((await hostWith([chat()], undefined, { overlay: {} })).notes).toEqual([]);
  });

  test('gives an operator\'s connector that doesn\'t connect with the agent\'s changes the operator\'s definition for this run, and tells the agent', async () => {
    const warned = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const overlay = { chat: { merge: true, command: 'bad' }, world: { merge: true, disabledTools: ['x'] }, mine: { command: 'bad' } };
      const host = await hostWith([chat(), world()], (config) => config.command === 'bad' ? 'throws' : 'connects', { overlay });
      await host.mod.fallBackAtStart();
      expect(host.calls).toEqual(['restart chat']);
      expect(host.running('chat')).toEqual(asConnected(chat()));
      expect(host.rows.get('mine')!.connected).toBe(false);
      expect(host.notes).toEqual([{ participant: 'user', metadata: { hostNote: 'connectors' }, text: '[mcpl-admin] The connector "chat" didn\'t connect with your ' +
        `changes at this start. It runs with the operator's definition now. Your changes are still in your overlay: ${MERGE} corrects them or, with only the id, ` +
        'tries them again, and mcpl-admin--mcpl_unload removes them.' },
      { participant: 'user', metadata: { hostNote: 'connectors' }, text: '[mcpl-admin] Your connector "mine" didn\'t connect at this start, so its tools are missing. ' +
        `Each start waits for it, up to half a minute. mcpl-admin--mcpl_restart tries it again, ${MERGE} corrects it, and mcpl-admin--mcpl_unload removes it.` }]);
      expect(warned).toHaveBeenCalledWith(host.notes[0]!.text);
      expect(saved()).toEqual(overlay);

      // As it says: a corrected change is laid over the ones that are there.
      expect((await host.deploy({ id: 'chat', merge: true, command: 'good' })).ok).toBe(true);
      expect(saved().chat).toEqual({ merge: true, command: 'good', url: null, transport: null });
      expect(host.running('chat')).toMatchObject({ command: 'good', env: { CHAT_TOKEN: 's3cret' } });
    } finally {
      warned.mockRestore();
    }
  });

  test('gives it back too where it connects and goes away at once, and says so where the operator\'s own doesn\'t connect either', async () => {
    const warned = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const overlay = { chat: { merge: true, command: 'bad' } };
      const dropping = await hostWith([chat()], (config) => config.command === 'bad' ? 'drops' : 'connects', { overlay });
      await dropping.mod.fallBackAtStart();
      expect(dropping.running('chat')).toEqual(asConnected(chat()));
      expect(dropping.notes).toHaveLength(1);

      const down = await hostWith([chat()], () => 'throws', { overlay });
      await down.mod.fallBackAtStart();
      expect(down.notes[0]!.text).toContain('didn\'t connect with your changes at this start. The operator\'s definition doesn\'t connect either: chat-server went away. Your changes are still');
    } finally {
      warned.mockRestore();
    }
  });

  test('leaves alone a changed connector that connects, that keeps retrying, or that the agent deploys again first', async () => {
    const overlay = { chat: { merge: true, command: 'bad' } };
    for (const fate of ['connects', 'retries'] as const) {
      const host = await hostWith([chat()], (config) => config.command === 'bad' ? fate : 'connects', { overlay });
      await host.mod.fallBackAtStart();
      expect([host.calls, host.notes], fate).toEqual([[], []]);
    }
    const host = await hostWith([chat()], (config) => config.command === 'bad' ? 'throws' : 'connects', { overlay });
    const deployed = host.deploy({ id: 'chat', merge: true, command: 'good' });
    await host.mod.fallBackAtStart();
    expect((await deployed).ok).toBe(true);
    expect(host.running('chat')).toMatchObject({ command: 'good' });
    expect(host.notes).toEqual([]);
  });
});

test('mcpl_list names each variable of a server\'s environment, with the value of a folder alone, and its lists', async () => {
  const host = await hostWith([{ ...chat(), env: { CHAT_TOKEN: 's3cret', STATE: dir, FILE: '/etc/hostname' }, enabledTools: ['send'], disabledFeatureSets: ['*'] }]);
  const line = (await host.list()).split('\n').find((l) => l.startsWith('  chat:'))!;
  expect(line).toContain(`env=[AGENT_TIMEZONE,CHAT_TOKEN,FILE,STATE=${dir}], disabledFeatureSets=[*], enabledTools=[send], source=recipe`);
  expect(line).not.toMatch(/s3cret|hostname/);
});
