import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import { checkPreflightLayout } from '../src/session-layout.js';
import { SessionManager } from '../src/session-manager.js';
import { reselectSoleStore, type ReselectOptions } from '../src/session-reselect.js';
import { startSession } from '../src/session-start.js';

const MARKER = 'Amber kite at Luma Pier';
const REMINDER = { id: 'r1', message: 'Water the fictional fern', createdAt: 1_800_000_000_000, fireAt: 4_000_000_000_000, everySeconds: null };
const NOTICE = 'sessions.json was missing from';

/** A directory a real mock Host made and stopped, and its session's id. */
let made: string;
let id: string;
let root: string;
let data: string;
let index: string;
let store: string;

function target(path: string) {
  root = path;
  data = join(root, 'fictional data');
  index = join(data, 'sessions.json');
  store = join(data, 'sessions', id ?? '');
}

function recipe(mock?: object) {
  fs.writeFileSync(join(root, 'recipe.json'), JSON.stringify({
    name: 'Fictional', description: 'Reselection fixture',
    agent: { name: 'agent', provider: 'mock', systemPrompt: 'No inference.', ...(mock ? { mock } : {}) },
    modules: { subagents: false, retrieval: false, wake: false, webui: false, heartbeat: true },
  }));
}

function launch(input: string, { fault, args = ['recipe.json', '--no-tui'] }: { fault?: string; args?: string[] } = {}) {
  return Bun.spawn({
    cmd: [process.execPath, '--no-install', '--no-env-file',
      ...(fault ? ['--preload', join(import.meta.dir, 'fixtures/session-index-preload.ts')] : []),
      join(import.meta.dir, '../src/index.ts'), ...args],
    cwd: root,
    env: {
      HOME: root, TMPDIR: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root,
      XDG_STATE_HOME: root, XDG_RUNTIME_DIR: root, MODEL_FACTS: 'off', CONNECTOME_UPDATE_CHECK: '0', DATA_DIR: data,
      ...(fault ? { INDEX_FAULT: fault } : {}),
    },
    stdin: Buffer.from(input + '\n'), stdout: 'pipe', stderr: 'pipe', timeout: 15_000, killSignal: 'SIGKILL',
  });
}

async function host(input = '/session\n/history', options?: Parameters<typeof launch>[1]) {
  const child = launch(input, options);
  const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { code, out, err, signal: child.signalCode };
}

beforeAll(async () => {
  target(fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'reselect-made-'))));
  made = root;
  recipe();
  const first = await host(MARKER);
  expect(first.code, first.err).toBe(0);
  [id] = fs.readdirSync(join(data, 'sessions')) as [string];
  const beat = JSON.parse(fs.readFileSync(join(data, 'heartbeat.json'), 'utf8'));
  fs.writeFileSync(join(data, 'heartbeat.json'), JSON.stringify({ ...beat, reminders: [REMINDER] }));
  fs.rmSync(index);
}, 20_000);
afterAll(() => fs.rmSync(made, { recursive: true, force: true }));
beforeEach(() => {
  target(fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'reselect-'))));
  fs.cpSync(made, root, { recursive: true });
  fs.mkdirSync(join(root, 'scratch'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** Everything but access times, so any write shows. */
function tree(dir: string, found: Record<string, string> = {}, at = ''): Record<string, string> {
  const path = join(dir, at);
  const info = fs.lstatSync(path, { bigint: true });
  found[at] = [info.ino, info.mode, info.nlink, info.size, info.mtimeNs, info.ctimeNs].join(' ');
  if (info.isDirectory()) for (const name of fs.readdirSync(path)) tree(dir, found, join(at, name));
  else if (info.isFile()) found[at] += ' ' + createHash('sha256').update(fs.readFileSync(path)).digest('hex');
  return found;
}

const said: string[] = [];
const reselect = (options: Partial<ReselectOptions> = {}) => reselectSoleStore(data, {
  trialOver: null, agentName: () => 'agent', say: line => { said.push(line); }, scratch: join(root, 'scratch'), ...options,
});

/** Refused for `why`, having opened no original and written nothing. */
async function refused(why: string, options?: Partial<ReselectOptions>) {
  const before = tree(data);
  const open = spyOn(JsStore, 'open');
  try {
    await expect(reselect(options), why).rejects.toThrow(why);
    for (const [config] of open.mock.calls) expect(config.path.startsWith(join(root, 'scratch') + '/')).toBe(true);
  } finally { open.mockRestore(); }
  expect(tree(data), why).toEqual(before);
  expect(fs.readdirSync(join(root, 'scratch'))).toEqual([]);
}

const history = () => {
  const opened = JsStore.open({ path: store });
  try { return opened.getStateJson('messages') as Array<{ participant: string; content: Array<{ text: string }>; metadata: Record<string, unknown> }>; }
  finally { opened.close(); }
};

test('a mock Host selects its sole store again, says so, and two cold restarts keep the history and reminders', async () => {
  const inode = fs.statSync(store).ino;
  const rows = history();
  const first = await host();
  expect(first.code, first.err).toBe(0);
  expect(first.err).toContain('[session] ' + NOTICE);
  expect(first.err).toContain('No earlier work was run again.');
  expect(first.out).toContain('Created: unknown');
  expect(first.out).toContain('because sessions.json was missing');
  const written = JSON.parse(fs.readFileSync(index, 'utf8'));
  const { lastAccessedAt, reselectedAt } = written.sessions[id];
  // Nothing in it claims to be what the old index held.
  expect(written).toEqual({
    version: 1, activeSessionId: id,
    sessions: { [id]: { id, name: `Session ${id}`, manuallyNamed: false, lastAccessedAt, reselectedAt } },
  });
  expect(Date.now() - Date.parse(reselectedAt)).toBeLessThan(60_000);
  expect(fs.statSync(index).mode & 0o777).toBe(0o600);
  const bytes = fs.readFileSync(index, 'utf8');

  for (let run = 0; run < 2; run++) {
    const again = await host();
    expect(again.code, again.err).toBe(0);
    expect(again.err).not.toContain(NOTICE);
    expect(again.out).toContain('ID: ' + id);
    expect(again.out).toContain(MARKER);
    expect(again.err).toContain('reminders=1');
    expect(fs.readFileSync(index, 'utf8')).toBe(bytes);
  }
  expect(fs.readdirSync(join(data, 'sessions'))).toEqual([id]);
  expect(fs.statSync(store).ino).toBe(inode);
  expect(JSON.parse(fs.readFileSync(join(data, 'heartbeat.json'), 'utf8')).reminders).toEqual([REMINDER]);
  // The old rows stand as they were, and no turn was run: only starts' own notes follow.
  const after = history();
  expect(after.slice(0, rows.length)).toEqual(rows);
  expect(after.slice(rows.length).filter(row => row.participant === 'agent')).toEqual([]);
  expect(after.filter(row => JSON.stringify(row).includes(MARKER)).length).toBe(rows.filter(row => JSON.stringify(row).includes(MARKER)).length);
  expect(fs.readdirSync(root).filter(name => name.startsWith('store-probe-'))).toEqual([]);
}, 60_000);

for (const [fault, published] of [
  ['before:open', false], ['after:partial', false], ['after:sync', false], ['before:rename', false],
  ['after:rename', true], ['before:parent-sync', true],
] as const) {
  test(`a publication killed ${fault} leaves ${published ? 'the whole index' : 'none'}, and the next start goes on`, async () => {
    const before = tree(store);
    const cut = await host('/session', { fault });
    expect(cut.signal, cut.err).toBe('SIGKILL');
    expect(cut.err).toContain('sessions.json is missing');
    expect(tree(store)).toEqual(before);
    expect(fs.existsSync(index)).toBe(published);
    if (published) expect(JSON.parse(fs.readFileSync(index, 'utf8')).activeSessionId).toBe(id);
    const remnants = fs.readdirSync(data).filter(name => name.startsWith('sessions.json.'));
    expect(remnants.length).toBe(published || fault === 'before:open' ? 0 : 1);
    for (let run = 0; run < 2; run++) {
      const next = await host();
      expect(next.code, next.err).toBe(0);
      expect(next.err.includes(NOTICE)).toBe(!published && run === 0);
      expect(next.out).toContain('ID: ' + id);
      expect(next.out).toContain('because sessions.json was missing');
      expect(next.out).toContain(MARKER);
    }
    expect(fs.readdirSync(data).filter(name => name.startsWith('sessions.json.'))).toEqual(remnants);
  }, 60_000);
}

test('a save that fails before its rename leaves no index and starts nothing', async () => {
  const before = tree(store);
  const failed = await host('/session', { fault: 'fail:rename' });
  expect(failed.code, failed.err).toBe(1);
  expect(failed.err).toContain('sessions.json was not replaced');
  expect(fs.existsSync(index)).toBe(false);
  expect(tree(store)).toEqual(before);
}, 20_000);

test('a Host killed in the middle of a turn is refused at the next start, with nothing written', async () => {
  recipe({ completeDelayMs: 60_000, streamChunkDelayMs: 60_000 });
  expect((await host('/session')).code).toBe(0);
  const child = launch('Fictional errand');
  const stored = () => fs.readFileSync(join(store, 'records.log')).includes('Fictional errand');
  // The model answers after a minute. Kill once the store has come to rest
  // before that, not in the middle of a write, which is refused as damage.
  let still = 0;
  for (let i = 0, last = ''; i < 200 && still < 10; i++) {
    await Bun.sleep(50);
    let now = '';
    try { now = JSON.stringify(tree(store)); } catch { /* A file went while it was listed. */ }
    still = now && now === last && stored() ? still + 1 : 0;
    last = now;
  }
  expect(still).toBe(10);
  child.kill('SIGKILL');
  await child.exited;
  expect(stored()).toBe(true);
  fs.rmSync(index);
  const before = tree(store);
  const start = await host('/session');
  expect(start.code, start.err).toBe(1);
  expect(start.err).toContain('Session startup refused: sessions.json is missing');
  expect(start.err).toContain('input that');
  expect(fs.existsSync(index)).toBe(false);
  expect(tree(store)).toEqual(before);
}, 40_000);

test('a headless Host writes the notice to its log, and starts again after a clean stop', async () => {
  const log = () => { try { return fs.readFileSync(join(data, 'headless.log'), 'utf8'); } catch { return ''; } };
  for (let run = 0; run < 2; run++) {
    const from = log().length;
    const child = launch('', { args: ['recipe.json', '--headless'] });
    try {
      for (let i = 0; i < 200 && !(fs.existsSync(join(data, 'headless.pid')) && log().length > from); i++) await Bun.sleep(50);
      expect(fs.readFileSync(join(data, 'headless.pid'), 'utf8')).toBe(String(child.pid));
    } finally { child.kill('SIGTERM'); }
    await child.exited;
    expect(log().slice(from).includes(NOTICE)).toBe(run === 0);
    expect(new SessionManager(data).getActiveSession()?.id).toBe(id);
    expect(fs.existsSync(join(data, 'headless.pid'))).toBe(false);
  }
}, 40_000);

test('an existing index, a legacy store or no store at all are left to startSession', async () => {
  for (const bytes of ['', '{"version":1']) {
    fs.writeFileSync(index, bytes);
    expect(await reselect()).toBeNull();
    expect(fs.readFileSync(index, 'utf8')).toBe(bytes);
  }
  fs.rmSync(index);
  fs.mkdirSync(join(data, 'store'));
  expect(await reselect()).toBeNull();
  fs.rmdirSync(join(data, 'store'));
  fs.rmSync(store, { recursive: true });
  expect(await reselect()).toBeNull();
  fs.rmdirSync(join(data, 'sessions'));
  expect(await reselect()).toBeNull();
  expect(fs.existsSync(index)).toBe(false);
});

test('preflight, audit and startSession alone read the same layout, select nothing and write nothing', async () => {
  const before = tree(data);
  const audit = await host('', { args: ['--audit-stores', '--recipe', 'recipe.json', data] });
  expect(audit.code, audit.err).toBe(1);
  expect(audit.err).toContain('This check selects none');
  expect(tree(data)).toEqual(before);
  const open = spyOn(JsStore, 'open');
  try {
    expect(() => checkPreflightLayout(data, undefined, '')).toThrow('This check selects none');
    expect(() => startSession(data, () => {})).toThrow('This check selects none');
    expect(open).not.toHaveBeenCalled();
  } finally { open.mockRestore(); }
  expect(tree(data)).toEqual(before);
});

test('ambiguous, incomplete, damaged, recovered, busy, foreign or trial stores are refused by name', async () => {
  const other = join(data, 'sessions', 'cccccccc');
  fs.mkdirSync(other);
  await refused('more than one store');
  fs.rmdirSync(other);
  fs.mkdirSync(join(data, 'sessions', 'backup'));
  await refused('unexpected entry');
  fs.rmdirSync(join(data, 'sessions', 'backup'));
  await refused('on trial over 1.2.3', { trialOver: '1.2.3' });
  await refused("doesn't list birch", { agentName: () => 'birch' });
  await refused("couldn't be checked", { scratch: join(root, 'scratch', 'none') });
  fs.writeFileSync(join(data, 'sessions.json.bak'), '{}');
  await refused('may be a copy of the missing index');
  fs.rmSync(join(data, 'sessions.json.bak'));

  const running = JsStore.open({ path: store });
  try { await refused('is held'); } finally { running.close(); }

  const good = join(root, 'good');
  fs.cpSync(store, good, { recursive: true });
  const harms: Array<[string, () => void]> = [
    ['lacks branches.bin', () => fs.rmSync(join(store, 'branches.bin'))],
    ['is damaged', () => fs.truncateSync(join(store, 'state.bin'), 10)],
    ["isn't whole", () => fs.writeFileSync(join(store, 'blobs', '.chronicle-blob-abc123'), 'cut off')],
    ["isn't part of a known store", () => fs.writeFileSync(join(store, 'foreign'), '')],
    ['newer format', () => fs.writeFileSync(join(store, 'MANIFEST'), Buffer.from('5253540003', 'hex'))],
  ];
  for (const [why, harm] of harms) {
    harm();
    await refused(why);
    fs.rmSync(store, { recursive: true });
    fs.cpSync(good, store, { recursive: true });
  }
  fs.rmSync(store, { recursive: true });
  JsStore.create({ path: store }).close();
  await refused('holds no history');
});

test('files that show unfinished work, or that say nothing certain, are refused by name', async () => {
  const recovery = join(store, 'recovery');
  const registry = JSON.parse(fs.readFileSync(join(recovery, 'dendrite-registry.json'), 'utf8'));
  const withRecord = (change: object) => ({ ...registry, records: [...registry.records, { ...registry.records[0], name: 'errand', ...change }] });
  const cases: Array<[string, string, unknown]> = [
    ['ended without a clean stop', join(data, 'headless.pid'), '1'],
    ['a restart that was asked for', join(data, 'self-restart.json'), {}],
    ['a child that may still run', join(data, 'fleet-children.json'), { v: 1, children: [{ name: 'c', pid: 7, bootId: null, dataDir: '/x' }] }],
    ["fleet-children.json can't be read", join(data, 'fleet-children.json'), '{'],
    ['deferred-writes.json may hold work', join(recovery, 'deferred-writes.json'), { version: 1, pending: [] }],
    ['discord-awareness-outbox.json may hold work', join(recovery, 'discord-awareness-outbox.json'), {}],
    ['the host mode is quiesced', join(recovery, 'host-mode.json'), { version: 1, quiesced: true }],
    ["the host mode can't be read", join(recovery, 'host-mode.json'), '{'],
    ['undelivered result', join(recovery, 'dendrite-registry.json'), { ...registry, mail: [{ id: 'm1' }] }],
    ['errand, whose work was cut off', join(recovery, 'dendrite-registry.json'), withRecord({ lifetime: { kind: 'task' } })],
    ["isn't a version-1 agent registry", join(recovery, 'dendrite-registry.json'), { version: 2 }],
  ];
  for (const [why, path, value] of cases) {
    const old = fs.existsSync(path) ? fs.readFileSync(path) : null;
    fs.writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
    await refused(why);
    if (old) fs.writeFileSync(path, old); else fs.rmSync(path);
  }
  fs.writeFileSync(join(data, 'fleet-children.json'), JSON.stringify({ v: 1, children: [{ name: 'c', pid: null, bootId: null, dataDir: '/x' }] }));
  fs.writeFileSync(join(recovery, 'host-mode.json'), JSON.stringify({ version: 1, quiesced: false }));
  expect(await reselect()).toContain(NOTICE);
});

test('unfinished work inside the store is refused by name', async () => {
  const good = join(root, 'good');
  fs.cpSync(store, good, { recursive: true });
  const say = (text: string) => [{ type: 'text' as const, text }];
  const call = [{ type: 'tool_use' as const, id: 'call-1', name: 'fictional--send', input: {} }];
  const result = [{ type: 'tool_result' as const, toolUseId: 'call-1', content: 'done' }];
  const shown = (...rows: Array<[string, Parameters<ContextManager['addMessage']>[1]]>) => async () => {
    const manager = await ContextManager.open({ path: store, namespace: 'agents/agent' });
    manager.presentRows(rows.map(([who, content]) => manager.addMessage(who, content)));
    manager.close();
  };
  const state = (name: string, value: unknown, strategy = 'snapshot') => async () => {
    const opened = JsStore.open({ path: store });
    try { opened.registerState({ id: name, strategy }); } catch { /* There already. */ }
    if (strategy === 'append_log') opened.appendToStateJson(name, value); else opened.setStateJson(name, value);
    opened.close();
  };
  const cases: Array<[string, () => Promise<void>]> = [
    ['input that agent never answered', shown(['user', say('Unanswered')])],
    ['a tool call of agent\'s that has no result', shown(['agent', call])],
    ['a tool result that agent never went on from', shown(['agent', call], ['user', result])],
    ['input that no resident was shown', async () => {
      const manager = await ContextManager.open({ path: store, namespace: 'agents/agent' });
      manager.addMessage('user', say('Unshown'));
      manager.close();
    }],
    ['deferred writes isn\'t empty', state('framework/deferred-writes', { version: 1, pending: [{}] })],
    ['coalesced pushes may hold', state('mcpl/coalescing', { version: 1, receipts: [], subjects: [{ subject: 'x' }] })],
    ['holds a tune-out', state('mcpl/channel-lifecycle', { kind: 'desired-state', serverId: 's', channelId: 'c', desired: 'tuned-out', tuneOut: {} }, 'append_log')],
    ['may name a turn that was asked for and not begun', state('tune-out/agent/stop-stamp', { v: 1, at: 1, wakesOwed: { 'zulip:quiet': 1 } })],
    ['lists one that was cut off', state('modules/subagent/state', { agents: { a: { status: 'running' } } })],
    ["the record of subagents isn't one this check can read", state('modules/subagent/state', { agents: 'x' })],
    ['the host mode is quiesced', state('framework/state', { hostMode: { quiesced: true } })],
    ["the host mode isn't known", state('framework/state', 'x')],
    ["modules/fictional/state isn't one this check can read", state('modules/fictional/state', { waiting: 1 })],
    ["agents/agent/bundle-memory:okfy-state isn't one this check can read", state('agents/agent/bundle-memory:okfy-state', {})],
  ];
  for (const [why, make] of cases) {
    await make();
    await refused(why);
    fs.rmSync(store, { recursive: true });
    fs.cpSync(good, store, { recursive: true });
  }
  // A subagent that ended, and a tune-out that is over, leave their records and hold nothing back.
  const helper = await ContextManager.open({ path: store, namespace: 'subagent/spawn-one-1', isolate: true });
  helper.addMessage('user', say('A task'));
  helper.addMessage('spawn-one-1', say('Done.'));
  helper.close();
  await state('modules/subagent/state', { agents: { one: { status: 'completed' } } })();
  await state('subagent/spawn-one-1/windowed:anchor', { anchor: 1 })();
  await state('subagent/spawn-one-1/compaction:state', { v: 1, records: [], pruned: [] })();
  await state('tune-out/agent/stop-stamp', { v: 1, at: 1 })();
  await state('tune-out/agent/last-looks', { v: 1 })();
  // A finished tool round is settled.
  await shown(['agent', call], ['user', result], ['agent', say('Sent.')])();
  expect(await reselect()).toContain(NOTICE);
});

test('a change after the look, or an index that turns up, stops the publication and is kept', async () => {
  const changes: Array<[string, () => void, () => void]> = [
    ['index', () => fs.writeFileSync(index, 'theirs'), () => {
      expect(fs.readFileSync(index, 'utf8')).toBe('theirs');
      fs.rmSync(index);
    }],
    ['store', () => fs.appendFileSync(join(store, 'records.log'), 'late'), () => expect(fs.existsSync(index)).toBe(false)],
  ];
  for (const [what, change, check] of changes) {
    // The agent is asked for while the copy is read, after both looks at the original.
    await expect(reselect({ agentName: () => { change(); return 'agent'; } }), what).rejects.toThrow('changed while the store was read');
    check();
  }
});

test('the store is held while the index is published, and free afterwards', async () => {
  const save = SessionManager.prototype.save;
  let held = false;
  const during = spyOn(SessionManager.prototype, 'save').mockImplementation(function (this: SessionManager, next) {
    expect(() => JsStore.open({ path: store })).toThrow();
    held = true;
    save.call(this, next);
  });
  try { expect(await reselect()).toContain(NOTICE); } finally { during.mockRestore(); }
  expect(held).toBe(true);
  JsStore.open({ path: store }).close();
});
