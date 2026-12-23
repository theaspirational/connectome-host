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
function recipe(at: Place, { mock = {}, publish = '', agent = {}, top = {} }: { mock?: object; publish?: string; agent?: object; top?: object } = {}) {
  at.write('recipe.json', {
    name: 'Fictional', description: 'Channel fixture', ...top,
    agent: { name: 'agent', provider: 'mock', systemPrompt: 'No inference.', mock, ...agent },
    modules: { subagents: false, retrieval: false, wake: false, webui: false },
    mcpServers: { zulip: {
      command: process.execPath, args: ['--no-install', '--no-env-file', join(import.meta.dir, 'fixtures/fake-zulip-mcpl-server.mjs')],
      channelSubscription: 'auto', toolPrefix: 'zulip',
      env: { FAKE_ZULIP_LOG: join(at.root, 'log'), FAKE_ZULIP_COMMANDS: join(at.root, 'commands'), FAKE_ZULIP_PUBLISH: publish },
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

let made: Place;
let at: Place;
beforeAll(async () => {
  made = new Place();
  recipe(made);
  await turn(made, '[delivered] plain speech');
}, 30_000);
afterAll(() => made.remove());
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
          await startRefused(other, UNKNOWN, "It wasn't sent again", 'only a restored sessions.json selects this session');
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
