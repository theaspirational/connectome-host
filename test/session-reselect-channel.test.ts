import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import { reselectSoleStore } from '../src/session-reselect.js';
import { MARKER, NOTICE, Place, until } from './fixtures/reselect-host.js';

// A start with no sessions.json for a resident that speaks to a channel, on
// real mock Hosts with a local stand-in for the channel's server.
const UNCONFIRMED = "a reply of agent's that isn't confirmed to have reached its channel";
type Row = { id: string; participant: string; content: Array<{ text?: string }>; metadata: Record<string, unknown> };

const UNKNOWN = "a reply of agent's that may or may not have reached a channel: nothing in the store says which";
function recipe(at: Place, { mock = {}, publish = '', tools = '', agent = {}, top = {}, modules = {} }: { mock?: object; publish?: string; tools?: string; agent?: object; top?: object; modules?: object } = {}) {
  at.write('recipe.json', {
    name: 'Fictional', description: 'Channel fixture', ...top,
    agent: { name: 'agent', provider: 'mock', systemPrompt: 'No inference.', mock, ...agent },
    modules: { subagents: false, retrieval: false, wake: false, webui: false, ...modules },
    mcpServers: { zulip: {
      command: process.execPath, args: ['--no-install', '--no-env-file', join(import.meta.dir, 'fixtures/fake-zulip-mcpl-server.mjs')],
      channelSubscription: 'auto', toolPrefix: 'zulip',
      env: { FAKE_ZULIP_LOG: join(at.root, 'log'), FAKE_ZULIP_COMMANDS: join(at.root, 'commands'), FAKE_ZULIP_PUBLISH: publish, FAKE_ZULIP_TOOLS: tools },
    } },
  });
}
const published = (at: Place) => at.read('log').split('"event":"publish"').length - 1;
const arrives = (at: Place, id: string, text: string) => fs.appendFileSync(join(at.root, 'commands'), `incoming ${id} ${text}\n`);
function rows(at: Place): Row[] {
  const store = JsStore.open({ path: at.store });
  try { return store.getStateJson('messages') as Row[]; } finally { store.close(); }
}
const recorded = (at: Place, text: string) => { try { return fs.readFileSync(join(at.store, 'records.log')).includes(text); } catch { return false; } };

/** One message from the channel, one reply, and a clean stop. */
async function turn(at: Place, tail: string) {
  const child = at.headless();
  try {
    await until('the channel', () => at.read('log').includes('"channels/register"'));
    arrives(at, 'm1', MARKER);
    await until('the end of the turn', () => recorded(at, tail));
  } finally { child.kill('SIGTERM'); }
  expect(await child.exited).toBe(0);
  fs.rmSync(at.index);
}

const reselect = (at: Place) => reselectSoleStore(at.data, { trialOver: null, agentName: () => 'agent', say: () => {}, scratch: at.scratch });
async function refused(at: Place, why: string) {
  const before = at.tree();
  await expect(reselect(at), why).rejects.toThrow(why);
  expect(at.tree(), why).toEqual(before);
  expect(fs.readdirSync(at.scratch)).toEqual([]);
}

const HEARTBEAT = { modules: { heartbeat: { defaults: { intervalSeconds: 60, deliveryMode: 'silent' } } } };
/** The next Host's heartbeat is overdue, so it fires once the start's ten seconds of grace are over. */
function heartbeatDue(at: Place) {
  at.write('data/heartbeat.json', { v: 1, settings: { intervalSeconds: 60, paused: false, deliveryMode: 'silent' }, nextFireAt: 1, reminders: [] });
  fs.rmSync(join(at.root, 'commands'), { force: true });
}
/** One more start and clean stop, in which only a silent heartbeat wakes the resident. */
async function tick(at: Place) {
  heartbeatDue(at);
  const before = at.read('data/heartbeat.json');
  const child = at.headless();
  try {
    await until('the silent heartbeat', () => at.read('data/heartbeat.json') !== before && recorded(at, 'silentHeartbeat'), 20_000);
  } finally { child.kill('SIGTERM'); }
  expect(await child.exited).toBe(0);
}
const heartbeatFired = (at: Place) => JSON.parse(at.read('data/heartbeat.json')).nextFireAt > 1;

let made: Place;
/** The same store after one more run, in which only a silent heartbeat woke the resident. */
let ticked: Place;
let at: Place;
beforeAll(async () => {
  made = new Place();
  recipe(made);
  await turn(made, '[delivered] plain speech');
  ticked = new Place(made);
  recipe(ticked, HEARTBEAT);
  await tick(ticked);
  fs.rmSync(ticked.index);
}, 60_000);
afterAll(() => { made.remove(); ticked?.remove(); });
beforeEach(() => { at = new Place(made); recipe(at); });
afterEach(() => at.remove());

test('a resident whose reply reached its channel is selected again, and nothing is sent twice over two more starts', async () => {
  const before = rows(at);
  expect(before.at(-1)!.metadata.kind).toBe('delivery-receipt');
  expect(published(at)).toBe(1);
  fs.rmSync(join(at.root, 'commands')); // The stand-in would send it again; a real server keeps its own place.
  for (let run = 0; run < 3; run++) {
    const { code, out, err } = await at.host();
    expect(code, err).toBe(0);
    expect(err.includes(NOTICE)).toBe(run === 0);
    expect(out).toContain('because sessions.json was missing');
    expect(out).toContain(MARKER);
  }
  const after = rows(at);
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after.slice(before.length).filter(row => row.participant === 'agent')).toEqual([]);
  expect(published(at)).toBe(1);
}, 40_000);

for (const [publish, tail] of [['refused', 'could not be delivered'], ['unconfirmed', 'was not confirmed']] as const) {
  test(`a reply whose publication was ${publish} isn't settled`, async () => {
    const other = new Place();
    try {
      recipe(other, { publish });
      await turn(other, tail);
      await refused(other, UNCONFIRMED);
      const start = await other.host();
      expect(start.code).toBe(1);
      expect(start.err).toContain(UNCONFIRMED);
      expect(fs.existsSync(other.index)).toBe(false);
    } finally { other.remove(); }
  }, 40_000);
}

test('input that came during a turn and was never answered stops the selection, though a reply is last on record', async () => {
  const other = new Place();
  try {
    recipe(other, { mock: { completeDelayMs: 600, streamChunkDelayMs: 600 } });
    const child = other.headless();
    try {
      await until('the channel', () => other.read('log').includes('"channels/register"'));
      arrives(other, 'a', 'First fictional question');
      await until('the first turn', () => recorded(other, 'First fictional question') && other.read('log').includes('context-hook'));
      arrives(other, 'b', 'Second fictional question');
      await until('the first reply', () => published(other) === 1);
      // The second turn has started by its own hook, and the model takes a while.
      await until('the second turn', () => other.read('log').split('context-hook').length === 3);
      await Bun.sleep(200);
    } finally { child.kill('SIGKILL'); }
    await child.exited;
    fs.rmSync(other.index);
    await refused(other, 'ended without a clean stop');
    fs.rmSync(join(other.data, 'headless.pid')); // As an operator who follows that message.
    const found = rows(other).filter(row => !row.metadata.system).map(row => row.participant === 'agent' ? 'reply' : row.content[0]!.text!);
    expect(found.slice(-3).map(text => /First|Second|reply/.exec(text)?.[0])).toEqual(['First', 'Second', 'reply']);
    await refused(other, 'input that agent never answered');
    const start = await other.host();
    expect(start.code).toBe(1);
    expect(start.err).toContain('input that agent never answered');
    expect(published(other)).toBe(1);
  } finally { other.remove(); }
}, 40_000);

test('a turn at the console of a Host with channels is settled, and the notice says that the reply went to none', async () => {
  const other = new Place();
  try {
    recipe(other);
    expect((await other.host(MARKER)).code).toBe(0);
    expect(rows(other).at(-1)!.metadata).toMatchObject({ kind: 'discord-send-failed', channelId: '' });
    fs.rmSync(other.index);
    const start = await other.host();
    expect(start.code, start.err).toBe(0);
    expect(start.err).toContain(NOTICE);
    expect(start.err).toContain("agent's last reply had no channel to go to");
  } finally { other.remove(); }
}, 40_000);

const says = (defaultResponse: string) => ({ mock: { echoMode: false, defaultResponse } });
/** A turn for the channel, then one at the console of the same Host, which
 *  stops cleanly, or is killed as the channel's server leaves it waiting. */
async function thenConsole(at: Place, cut: boolean) {
  const child = Bun.spawn({ cmd: at.command('src/index.ts', 'recipe.json', '--no-tui'), cwd: at.root, env: at.env,
    stdin: 'pipe', stdout: 'ignore', stderr: 'ignore', timeout: 25_000, killSignal: 'SIGKILL' });
  try {
    await until('the channel', () => at.read('log').includes('"channels/register"'));
    arrives(at, 'm1', MARKER);
    await until('the first reply', () => published(at) === 1);
    await Bun.sleep(300); // Explicit routing leaves nothing on record to wait for.
    child.stdin.write('A fictional question at the console\n');
    await child.stdin.end();
    await until('the second reply', () => published(at) === 2);
    if (cut) await Bun.sleep(300); else expect(await child.exited).toBe(0);
  } finally { child.kill('SIGKILL'); }
  await child.exited;
  fs.rmSync(at.index);
  const last = rows(at).filter(row => !row.metadata.system).slice(-2);
  expect(last.map(row => [row.participant, row.metadata.channelId])).toEqual([['user', undefined], ['agent', undefined]]);
}

/** The Host itself refuses, and sends nothing again. */
async function startRefused(at: Place, ...whys: string[]) {
  const sent = published(at);
  await refused(at, whys[0]!);
  const start = await at.host();
  expect(start.code).toBe(1);
  for (const why of whys) expect(start.err).toContain(why);
  expect(fs.existsSync(at.index)).toBe(false);
  expect(published(at)).toBe(sent);
}

for (const [mode, options] of Object.entries({
  'latest-inbound': { top: { speech: { locus: 'latest-inbound' } } },
  hybrid: { agent: { proseRouting: 'hybrid' }, ...says('>>>#general Fictional answer') },
  locked: { agent: { proseRouting: 'locked', proseLock: 'zulip:stream:general' } },
  explicit: { agent: { proseRouting: 'explicit' }, ...says('>>#general Fictional answer') },
})) {
  test(`a console turn's reply to a channel is settled by its receipt alone, with ${mode} routing`, async () => {
    for (const cut of [false, true]) {
      const other = new Place();
      try {
        recipe(other, { ...options, publish: cut ? 'once' : '' });
        await thenConsole(other, cut);
        fs.rmSync(join(other.root, 'commands'));
        if (cut || mode === 'explicit') {
          await startRefused(other, UNKNOWN, 'Nothing was sent again', 'only a restored sessions.json selects this session');
          expect((await other.host()).err.includes('as explicit routing records no delivery')).toBe(mode === 'explicit');
        } else {
          expect(await reselect(other)).toContain(NOTICE);
        }
      } finally { other.remove(); }
    }
  }, 60_000);
}

test('with explicit routing, a reply that reached its channel is refused too, since nothing on record says that it did', async () => {
  const other = new Place();
  try {
    recipe(other, { agent: { proseRouting: 'explicit' }, ...says('>>#general Fictional answer') });
    const child = other.headless();
    try {
      await until('the channel', () => other.read('log').includes('"channels/register"'));
      arrives(other, 'm1', MARKER);
      await until('the reply', () => published(other) === 1);
      await Bun.sleep(300);
    } finally { child.kill('SIGTERM'); }
    expect(await child.exited).toBe(0);
    fs.rmSync(other.index);
    await startRefused(other, UNKNOWN + ', as explicit routing records no delivery');
  } finally { other.remove(); }
}, 40_000);

test('a part of a reply that had no channel to go to says nothing of the part sent to one', async () => {
  for (const cut of [false, true]) {
    const other = new Place();
    try {
      recipe(other, { agent: { proseRouting: 'hybrid' }, ...says('For no channel.\n\n>>>#general For this one.'), publish: cut ? 'silent' : '' });
      const child = Bun.spawn({ cmd: other.command('src/index.ts', 'recipe.json', '--no-tui'), cwd: other.root, env: other.env,
        stdin: Buffer.from(MARKER + '\n'), stdout: 'ignore', stderr: 'ignore', timeout: 25_000, killSignal: 'SIGKILL' });
      try {
        await until('the reply', () => published(other) === 1);
        if (cut) await Bun.sleep(300); else expect(await child.exited).toBe(0);
      } finally { child.kill('SIGKILL'); }
      await child.exited;
      fs.rmSync(other.index);
      expect(rows(other).filter(row => row.metadata.kind === 'discord-send-failed').map(row => row.metadata.channelId)).toEqual(['']);
      if (cut) await startRefused(other, UNKNOWN);
      else expect(await reselect(other)).toContain("Part of agent's last reply had no channel to go to");
    } finally { other.remove(); }
  }
}, 40_000);

test('with routing disabled, a reply is only for the transcript, and its session is selected again', async () => {
  for (const from of ['channel', 'console']) {
    const other = new Place();
    try {
      recipe(other, { agent: { proseRouting: 'disabled' } });
      if (from === 'channel') await turn(other, '(proseRouting=disabled');
      else {
        expect((await other.host(MARKER)).code).toBe(0);
        fs.rmSync(other.index);
      }
      const before = rows(other);
      expect(before.at(-1)!.metadata.kind).toBe('delivery-receipt');
      fs.rmSync(join(other.root, 'commands'), { force: true });
      for (let run = 0; run < 2; run++) {
        const { code, err } = await other.host();
        expect(code, err).toBe(0);
        expect(err.includes(NOTICE)).toBe(run === 0);
      }
      expect(rows(other).slice(0, before.length)).toEqual(before);
      expect(rows(other).slice(before.length).filter(row => row.participant === 'agent')).toEqual([]);
      expect(published(other)).toBe(0);
    } finally { other.remove(); }
  }
}, 40_000);

const text = (value: string) => [{ type: 'text' as const, text: value }];
/** Edit the store as its agent's framework would. */
async function edit(change: (manager: ContextManager, store: JsStore) => void) {
  const store = JsStore.open({ path: at.store });
  const manager = await ContextManager.open({ store, namespace: 'agents/agent' });
  try { change(manager, store); } finally { manager.close(); store.close(); }
}
const own = { system: true, audience: ['agent'], ownRowOf: 'agent' };
const add = (manager: ContextManager, who: string, what: string, metadata: object) =>
  manager.presentRows([manager.addMessage(who, text(what), metadata as never)]);

const stamp = (agentName: string) => ({ silentHeartbeat: { eventId: 'heartbeat_1', serverId: 'heartbeat', agentName } });
const failed = { ...own, kind: 'discord-send-failed', channelId: 'zulip:stream:general', serverId: 'zulip', textLen: 5, outcome: 'failed' };
const ONLY_TICKS = 'agent has only spoken in silent heartbeats since';

test("a silent heartbeat's last words were never to be posted, so the session is selected again, and sends nothing", async () => {
  at.remove();
  at = new Place(ticked);
  const before = rows(at);
  const last = before.at(-1)!;
  expect([last.participant, last.metadata.silentHeartbeat]).toMatchObject(['agent', { agentName: 'agent', serverId: 'heartbeat' }]);
  expect(last.content.some(block => block.text?.trim())).toBe(true);
  expect(before.filter(row => row.metadata.kind === 'delivery-receipt').length).toBe(1);
  for (let run = 0; run < 3; run++) {
    const { code, err } = await at.host();
    expect(code, err).toBe(0);
    expect(err.includes(NOTICE)).toBe(run === 0);
  }
  expect(rows(at).slice(0, before.length)).toEqual(before);
  expect(rows(at).slice(before.length).filter(row => row.participant === 'agent')).toEqual([]);
  expect(published(at)).toBe(1);
}, 40_000);

test("a silent heartbeat settles only its own resident's words, and nothing said, failed or held before it", async () => {
  const says = (manager: ContextManager, metadata: object = {}) => add(manager, 'agent', 'Done.', { audience: ['agent'], ownRowOf: 'agent', ...metadata });
  const cases: Array<[string, (manager: ContextManager, store: JsStore) => void, string | null]> = [
    ['another of its own', manager => { says(manager, stamp('agent')); }, null],
    ["another resident's stamp", manager => { says(manager, stamp('other')); }, UNKNOWN],
    ['a stamp of another form', manager => { says(manager, { silentHeartbeat: { agentName: 'agent' } }); }, UNKNOWN],
    ['a reply before it with nothing on record', manager => { says(manager); says(manager, stamp('agent')); says(manager, stamp('agent')); }, ONLY_TICKS],
    ['a reply before it that failed', manager => { says(manager); add(manager, 'user', '[send-failed]', failed); says(manager, stamp('agent')); }, UNCONFIRMED],
    ['a failure after it', manager => { says(manager, stamp('agent')); add(manager, 'user', '[send-failed]', failed); }, UNCONFIRMED],
    ['a reply before it that is held', manager => {
      says(manager);
      add(manager, 'user', '[delivered] nothing confirmed — draft d-abcdefg is unconfirmed: it may have been posted', { ...own, kind: 'delivery-receipt', draftIds: ['d-abcdefg'] });
      says(manager, stamp('agent'));
    }, UNCONFIRMED],
    ['a draft', (_, store) => {
      store.appendJson('framework/prose-draft', { op: 'held', draft: { agent: 'agent', id: 'd-abcdefg', text: 'Unsent', reason: 'explicit-send', heldAt: 1 } });
    }, "hold speech that wasn't sent"],
    ['input after it', manager => { add(manager, 'user', 'And this?', { channelId: 'c1', serverId: 'zulip' }); }, 'input that agent never answered'],
  ];
  for (const [what, change, why] of cases) {
    at.remove();
    at = new Place(ticked);
    await edit(change);
    if (why === null) expect(await reselect(at), what).toContain(NOTICE);
    else if (what.startsWith('another')) await startRefused(at, why);
    else await refused(at, why);
  }
  at.remove();
  at = new Place(ticked);
  await edit(manager => {
    says(manager);
    add(manager, 'user', '[send-undeliverable]', { ...own, kind: 'discord-send-failed', channelId: '', textLen: 5, outcome: 'failed' });
    says(manager, stamp('agent'));
  });
  expect(await reselect(at)).toContain("agent's last reply before a silent heartbeat had no channel to go to");
}, 40_000);

test('a message that comes in with a silent heartbeat makes an ordinary turn, whose reply needs its receipt', async () => {
  const mixed = async (cut: boolean) => {
    const other = new Place(made);
    try {
      // A reply takes about five seconds: a few chunks, with a second between them.
      recipe(other, { ...HEARTBEAT, mock: { echoMode: false, defaultResponse: 'Fictional words. '.repeat(3), streamChunkDelayMs: 1000 }, publish: cut ? 'once' : '' });
      heartbeatDue(other);
      const child = other.headless();
      try {
        await until('the channel', () => other.read('log').split('"channels/register"').length === 3);
        await Bun.sleep(7000);
        arrives(other, 'a', 'First fictional question');
        // Both wakes come during that turn, the heartbeat's first, so one turn takes them together.
        await until('the heartbeat', () => heartbeatFired(other));
        expect(published(other)).toBe(1);
        arrives(other, 'b', 'Second fictional question');
        await until('the second reply', () => published(other) === 3, 15_000);
        await Bun.sleep(300);
      } finally { child.kill(cut ? 'SIGKILL' : 'SIGTERM'); }
      await child.exited;
      fs.rmSync(other.index);
      fs.rmSync(join(other.data, 'headless.pid'), { force: true });
      const said = rows(other).filter(row => row.participant === 'agent');
      expect(said.length).toBe(3);
      expect(said.filter(row => row.metadata.silentHeartbeat)).toEqual([]);
      if (cut) await startRefused(other, UNKNOWN); else expect(await reselect(other)).toContain(NOTICE);
    } finally { other.remove(); }
  };
  await Promise.all([mixed(false), mixed(true)]);
}, 60_000);

test('a reply that a Host was cut off sending stays unknown after another start and its silent heartbeat', async () => {
  recipe(at, { ...HEARTBEAT, publish: 'silent' });
  fs.rmSync(join(at.root, 'commands'));
  const cut = at.headless();
  try {
    await until('the channel', () => at.read('log').split('"channels/register"').length === 3);
    arrives(at, 'a', 'First fictional question');
    await until('the reply', () => published(at) === 2);
    await Bun.sleep(300);
  } finally { cut.kill('SIGKILL'); }
  await cut.exited;
  fs.rmSync(join(at.data, 'headless.pid'));
  await tick(at); // Its index is still there, so it starts as ever.
  fs.rmSync(at.index);
  expect(rows(at).filter(row => row.participant === 'agent').map(row => !!row.metadata.silentHeartbeat)).toEqual([false, false, true]);
  expect(published(at)).toBe(2);
  await startRefused(at, UNKNOWN, ONLY_TICKS);
}, 40_000);

const CALL = '<function_calls>\n<invoke name="zulip--send_message">\n<parameter name="content">Fictional send</parameter>\n</invoke>\n</function_calls>';
for (const [what, before, options] of [
  ['while the model answered', true, { mock: { streamChunkDelayMs: 60_000 } }],
  ['while the model answered its first message', false, { mock: { streamChunkDelayMs: 60_000 } }],
  ['inside a send of unknown outcome', true, { agent: { formatter: 'anthropic-xml' }, mock: { echoMode: false, defaultResponse: CALL }, tools: 'silent' }],
] as const) {
  test(`a turn cut off ${what} is as unfinished after another start and its silent heartbeat`, async () => {
    const other = before ? new Place(made) : new Place();
    try {
      recipe(other, options);
      fs.rmSync(join(other.root, 'commands'), { force: true });
      const cut = other.headless();
      const hooks = () => other.read('log').split('context-hook').length;
      const [from, calls] = [hooks(), () => other.read('log').split('"event":"tools/call"').length - 1];
      try {
        await until('the channel', () => other.read('log').split('"channels/register"').length === (before ? 3 : 2));
        arrives(other, 'a', 'First fictional question');
        await until('the turn', () => recorded(other, 'First fictional question') && ('tools' in options ? calls() === 1 : hooks() > from));
        await Bun.sleep(300);
      } finally { cut.kill('SIGKILL'); }
      await cut.exited;
      fs.rmSync(join(other.data, 'headless.pid'));
      const index = fs.readFileSync(other.index);
      fs.rmSync(other.index);
      await refused(other, 'ends with input that agent never answered');
      fs.writeFileSync(other.index, index);
      recipe(other, HEARTBEAT);
      await tick(other);
      fs.rmSync(other.index);
      expect(rows(other).filter(row => row.participant === 'agent').map(row => !!row.metadata.silentHeartbeat)).toEqual(before ? [false, true] : [true]);
      const sent = other.read('log');
      await startRefused(other, 'holds input that agent never answered', ONLY_TICKS);
      expect(other.read('log')).toBe(sent);
      expect([published(other), calls()]).toEqual([before ? 1 : 0, 'tools' in options ? 1 : 0]);
    } finally { other.remove(); }
  }, 60_000);
}

test('silent heartbeats leave whatever came before them as it was, finished or not', async () => {
  const mine = { audience: ['agent'], ownRowOf: 'agent' };
  let count = 0;
  /** A turn's start on record, as the framework writes it. */
  const start = (manager: ContextManager, store: JsStore) => {
    const name = 'framework/turn-checkpoints/tree';
    const kept = JSON.parse(store.getBlob(store.treeGet(name, 'agent')!.blobHash)!.toString());
    const bytes = Buffer.from(JSON.stringify([...kept, { ...kept.at(-1), turnIndex: kept.length, indexLengthBefore: manager.indexLength() }].slice(-20)));
    store.treeSet(name, 'agent', { blobHash: store.storeBlob(bytes, 'application/json'), size: bytes.length, mode: 0o644 });
  };
  const put = (manager: ContextManager, who: string, content: object[], metadata: object) =>
    manager.presentRows([manager.addMessage(who, content as never, metadata as never)]);
  /** A round of tools, with its results. */
  const round = (manager: ContextManager, metadata: object) => {
    const id = `call_${++count}`;
    put(manager, 'agent', [{ type: 'tool_use', id, name: 'zulip--send_message', input: {} }], { ...mine, ...metadata });
    put(manager, 'user', [{ type: 'tool_result', toolUseId: id, content: 'ok' }], { ...mine, ...metadata });
  };
  const beat = (manager: ContextManager, store: JsStore, { ends = true, during = () => {} } = {}) => {
    start(manager, store);
    const metadata = { silentHeartbeat: { eventId: `heartbeat_x${++count}`, serverId: 'heartbeat', agentName: 'agent' } };
    put(manager, 'system_context:fictional', text('Fictional context.'), { ...own, kind: 'context-injection',
      contextInjection: { agent: 'agent', namespace: 'fictional', contentHash: `h${count}`, part: 0, parts: 1 } });
    round(manager, metadata);
    during();
    if (ends) put(manager, 'agent', text('All quiet.'), { ...mine, ...metadata });
  };
  const asked = { channelId: 'c1', serverId: 'zulip' };
  const cases: Array<[string, (manager: ContextManager, store: JsStore) => void, string | null]> = [
    ['a delivered reply', () => {}, null],
    ['input', manager => { add(manager, 'user', 'And this?', asked); }, 'input that agent never answered'],
    ['a start with no row', start, "a turn of agent's that started and has no reply"],
    ['a tool result', (manager, store) => { add(manager, 'user', 'And this?', asked); start(manager, store); round(manager, {}); }, 'a tool result that agent never went on from'],
    ['a tool call', (manager, store) => {
      add(manager, 'user', 'And this?', asked);
      start(manager, store);
      put(manager, 'agent', [{ type: 'tool_use', id: 'call_open', name: 'zulip--send_message', input: {} }], mine);
    }, "a tool call of agent's that has no result"],
    ['a reply with no words', (manager, store) => {
      add(manager, 'user', 'And this?', asked);
      start(manager, store);
      put(manager, 'agent', [{ type: 'thinking', thinking: 'Nothing to add.' }], mine);
    }, "a reply of agent's that has no words"],
    ['a heartbeat that was cut off', (manager, store) => { beat(manager, store, { ends: false }); }, 'a tool result that agent never went on from'],
    ['input during a heartbeat', (manager, store) => {
      beat(manager, store, { during: () => { add(manager, 'user', 'And this?', asked); } });
    }, 'input that agent never answered'],
    ['a message that was answered', (manager, store) => {
      add(manager, 'user', 'And this?', asked);
      start(manager, store);
      add(manager, 'agent', 'Done.', mine);
      add(manager, 'user', '[delivered] plain speech → #general (c1)', { ...own, kind: 'delivery-receipt' });
    }, null],
  ];
  for (const [what, change, why] of cases) {
    // The framework keeps only 20 starts; after that, a turn's rows alone tell of it.
    for (const beats of what === 'a start with no row' ? [0, 1, 3] : [0, 1, 3, 25]) {
      at.remove();
      at = new Place(made);
      await edit((manager, store) => {
        change(manager, store);
        for (let i = 0; i < beats; i++) beat(manager, store);
      });
      if (why === null) expect(await reselect(at), `${what}, ${beats}`).toContain(NOTICE);
      else {
        await refused(at, why);
        if (beats) await refused(at, ONLY_TICKS);
      }
    }
  }
}, 120_000);

test('a reply with no words is refused in words that fit it, since the turn may have spoken before it', async () => {
  await edit(manager => {
    add(manager, 'user', 'And this?', {});
    manager.presentRows([manager.addMessage('agent', [{ type: 'thinking', thinking: 'Nothing to add.' }] as never, { audience: ['agent'], ownRowOf: 'agent' } as never)]);
  });
  await refused(at, "a reply of agent's that has no words, and anything the same turn said before it may or may not have reached a channel");
}, 20_000);

const KEPT = '1 plain-speech segment(s) kept in the transcript (proseRouting=disabled — post to a channel only with an explicit send tool)';
test('only a receipt that says where all speech arrived, or that none was to be sent, settles a turn', async () => {
  const good = new Place(at);
  const receipts: Array<[string, object, boolean]> = [
    ['[delivered] plain speech → #general (zulip:stream:general)', {}, true],
    ['[delivered] plain speech → #general (zulip:stream:general) · zulip:dm:7', {}, true],
    ['[delivered] plain speech → #general (c1) · 1 plain-speech segment(s) held as draft d-abcdefg (not sent — drafts can resend them unchanged)', { draftOwner: 'agent', draftIds: ['d-abcdefg'] }, false],
    ['[delivered] plain speech → #general (c1)', { draftOwner: 'agent', draftIds: ['d-abcdefg'] }, false],
    ['[delivered] nothing confirmed — draft d-abcdefg is unconfirmed: it may have been posted', { draftIds: ['d-abcdefg'] }, false],
    ['[delivered] plain speech → #general (c1) · 1 plain-speech segment(s) suppressed', {}, false],
    [`[delivered] plain speech → no channel — ${KEPT}`, {}, true],
    [`[delivered] plain speech → no channel — ${KEPT}`, { draftOwner: 'agent', draftIds: ['d-abcdefg'] }, false],
    [`[delivered] plain speech → no channel — 1 plain-speech segment(s) kept private (skip_reply, a drafts call or a private think) · ${KEPT}`, {}, false],
    [`[delivered] plain speech → #general (c1) · ${KEPT}`, {}, false],
    ['[delivered] plain speech → no channel — 1 plain-speech segment(s) kept in the transcript', {}, false],
    ['[closed channel] That channel is closed.', {}, false],
  ];
  try {
    for (const [said, metadata, settles] of receipts) {
      await edit(manager => {
        // Another turn's reply follows its receipt, so each case stands alone.
        add(manager, 'user', 'And this?', { channelId: 'c1', serverId: 'zulip' });
        add(manager, 'agent', 'Done.', { audience: ['agent'], ownRowOf: 'agent' });
        add(manager, 'user', said, { ...own, kind: 'delivery-receipt', ...metadata });
      });
      if (settles) expect(await reselect(at), said).toContain(NOTICE); else await refused(at, UNCONFIRMED);
      fs.rmSync(at.data, { recursive: true });
      fs.cpSync(good.data, at.data, { recursive: true });
    }
    // No receipt at all: the Host may have been cut off before it sent the
    // reply, whether a channel or the console asked.
    for (const [asked, sent] of [[{ channelId: 'c1', serverId: 'zulip' }, undefined], [{}, undefined], [{}, 4]] as const) {
      await edit(manager => {
        add(manager, 'user', 'And this?', asked);
        add(manager, 'agent', 'Done.', { audience: ['agent'], ownRowOf: 'agent' });
        // A marker for less than the reply leaves the rest unknown.
        if (sent) add(manager, 'user', '[send-undeliverable]', { ...own, kind: 'discord-send-failed', channelId: '', textLen: sent, outcome: 'failed' });
      });
      await refused(at, UNKNOWN);
      fs.rmSync(at.data, { recursive: true });
      fs.cpSync(good.data, at.data, { recursive: true });
    }
  } finally { good.remove(); }
}, 30_000);

test('speech held as a draft, or sent with no known outcome, stops the selection until it is delivered or dismissed', async () => {
  const entry = (value: object) => edit((_, store) => { store.appendJson('framework/prose-draft', value); });
  const about = { agent: 'agent', id: 'd-abcdefg' };
  const draft = { ...about, text: 'Unsent', reason: 'explicit-send', heldAt: 1 };
  await entry({ op: 'held', draft });
  await refused(at, "hold speech that wasn't sent, or may have been (d-abcdefg)");
  const held = new Place(at);
  try {
    await entry({ op: 'dismissed', ...about, at: 2 });
    expect(await reselect(at)).toContain(NOTICE);
    fs.rmSync(at.data, { recursive: true });
    fs.cpSync(held.data, at.data, { recursive: true });

    await entry({ op: 'attempt', ...about, attemptId: 'a1', at: 2, destination: {}, via: 'resend' });
    await entry({ op: 'dismissed', ...about, at: 3 });
    await refused(at, 'd-abcdefg'); // Set aside, but it may have been posted.
    await entry({ op: 'outcome', ...about, attemptId: 'a1', outcome: { status: 'delivered', at: 4 } });
    await edit((_, store) => {
      const through = store.getRecordIdsByType('framework/prose-draft').at(-1)!;
      store.appendJson('framework/prose-draft/checkpoint', { through, snapshot: { v: 1, latestBounces: {}, drafts: [
        { ...draft, id: 'd-hjkmnpq', attempts: [{ attemptId: 'a2', at: 5, outcome: { status: 'unknown', at: 6 } }] },
      ] } });
    });
    await refused(at, 'may have been (d-hjkmnpq)');
    await entry({ op: 'outcome', agent: 'agent', id: 'd-hjkmnpq', attemptId: 'a2', outcome: { status: 'delivered', at: 7 } });
    expect(await reselect(at)).toContain(NOTICE);
  } finally { held.remove(); }
}, 30_000);

test('a turn that started over input an earlier turn had read, and has no reply, stops the selection', async () => {
  await edit((manager, store) => {
    const name = 'framework/turn-checkpoints/tree';
    const kept = JSON.parse(store.getBlob(store.treeGet(name, 'agent')!.blobHash)!.toString());
    const bytes = Buffer.from(JSON.stringify([...kept, { ...kept.at(-1), turnIndex: 1, indexLengthBefore: manager.indexLength() }]));
    store.treeSet(name, 'agent', { blobHash: store.storeBlob(bytes, 'application/json'), size: bytes.length, mode: 0o644 });
  });
  await refused(at, "a turn of agent's that started and has no reply");
}, 20_000);
