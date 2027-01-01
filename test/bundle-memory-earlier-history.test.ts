// The first start of Bundle Memory over the Chronicle of an agent whose memory was another strategy's. The store is one
// that agent-framework 0.32.0, context-manager 0.24.2 (autobiographical) and Chronicle 0.5.1 wrote: 16 fictional turns,
// two chunks and one summary.
import { program, KILLED, inJson } from './fixtures/programs.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs, { mkdtempSync } from 'node:fs';
import { join, relative } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { MessageStore } from '@animalabs/context-manager';
import { Place } from './fixtures/reselect-host.js';
import { AGENT, clockedHost, closeHosts, noChange, prose, text, v1Host, type V1Host } from './fixtures/v1-host.js';

afterEach(closeHosts);
const STATE = `agents/${AGENT}/bundle-memory:okfy-state`;
const SUMMARIES = `agents/${AGENT}/autobio:summaries`;
/** The last row the old stack stored: the reply that ends TURN-15. */
const LAST = 115;

type Row = [participant: string, content: Parameters<MessageStore['append']>[1]];
/** The old store in a directory of its own, with `rows` stored after its last turn. */
function oldStore(...rows: Row[]): string {
  const dir = mkdtempSync(join(process.cwd(), 'tmp-v1-host-'));
  const tar = spawnSync('tar', ['-xzf', 'autobiographical-chronicle-0.5.1.tgz', '-C', relative(join(import.meta.dir, 'fixtures'), dir).replaceAll('\\', '/')], { cwd: join(import.meta.dir, 'fixtures'), encoding: 'utf8' });
  expect([tar.status, tar.stderr]).toEqual([0, '']);
  if (rows.length > 0) {
    withStore(dir, (chronicle) => {
      const store = new MessageStore(chronicle);
      for (const [participant, content] of rows) store.append(participant, content);
    });
  }
  return dir;
}
function withStore<T>(dir: string, use: (store: JsStore) => T): T {
  const store = JsStore.open({ path: join(dir, 'store') });
  try {
    return use(store);
  } finally {
    store.close();
  }
}
const lastWindow = (h: V1Host, kind: 'stream' | 'review' = 'stream') => JSON.stringify(h.requests(kind).at(-1)!.messages);
/** What the state says of the rows, without the time of its first write. */
const account = (h: V1Host) => { const { anchor, v1CarriedThrough, reviewedThroughSequence, v1Gaps } = h.state(); return { anchor, v1CarriedThrough, reviewedThroughSequence, v1Gaps }; };

test('the account begins after the last complete turn: no Review, no gap, a window with the core, one honest note and the last turns', async () => {
  const dir = oldStore();
  const h = await v1Host({ reuseDir: dir, nativeReview: { v1GapReview: true } });
  h.coordinator.historySearchAvailable = true;
  expect(account(h)).toEqual({ anchor: h.row('TURN-11 ')!.sequence, v1CarriedThrough: LAST, reviewedThroughSequence: LAST, v1Gaps: undefined });
  await h.tick(5);
  const request = await h.turn('HELLO: after the change');
  const window = JSON.stringify(request.messages);
  expect(JSON.stringify(request)).toContain('Synthetic core');
  expect(window).toContain('From here on your memory is your core and your notes');
  expect(window).toContain('history--search');
  expect(window).toContain('The last turns from before the change follow word for word');
  expect([window.includes('TURN-10 '), window.includes('TURN-11 '), window.includes('TURN-15 ')]).toEqual([false, true, true]);
  // The old summaries are not shown; they and the old messages stay where they were.
  expect(window).not.toContain('OLD-SUMMARY');
  expect(h.row('TURN-0 ')).toBeDefined();
  await h.tick(3);
  expect([h.requests('review').length, h.requests('late').length, h.strategy.getV1Gaps(), h.strategy.getV1RecoveryStatus(), h.inferenceErrors])
    .toEqual([0, 0, [], null, []]);
  await h.fw.stop();
  expect(withStore(dir, (store) => (store.getStateJson(SUMMARIES) as Array<{ content: string }>).map((s) => s.content)))
    .toEqual(['OLD-SUMMARY: I remember the harbor crew and the weekly meeting.']);
}, 60_000);

test('its first Review reads what came after that point, is told what lies before it, and the next window opens on its record', async () => {
  const { h, reopen } = await clockedHost({ reuseDir: oldStore() });
  await h.turn('NEW-ONE: ' + prose(53_000));
  const first = h.row('NEW-ONE')!.sequence;
  h.scripted.reviews.push(noChange('Decided: RECORD-ONE.'));
  await h.tick(3);
  const review = lastWindow(h, 'review');
  expect(review).toContain(`messages up to ${LAST} were kept by another memory`);
  expect(review).not.toContain('Nothing came before it');
  expect(review).toContain(`Review only messages ${first} to `);
  expect(h.strategy.getV1Timeline()).toMatchObject([{ kind: 'credited', fromSequence: first, rows: 2 }]);
  const again = await reopen(h);
  await again.turn('NEXT: hello');
  const window = lastWindow(again);
  expect(window).toContain('RECORD-ONE');
  expect(window).not.toContain('From here on your memory');
  expect([again.strategy.getV1Gaps(), again.strategy.getV1RecoveryStatus(), again.inferenceErrors]).toEqual([[], null, []]);
}, 60_000);

test('a Review that fails records a gap from that point on, never of what lies before it', async () => {
  const { h, clock } = await clockedHost({ reuseDir: oldStore() });
  await h.turn('NEW-ONE: ' + prose(53_000));
  const first = h.row('NEW-ONE')!.sequence;
  h.push('NEW-TWO: ' + prose(20_000));
  for (let i = 0; i < 40 && !h.sent('NEW-TWO'); i++) {
    await h.tick();
    await new Promise((r) => setTimeout(r, 10));
    clock.now += 61_000;
  }
  expect(h.strategy.getV1Gaps().map((gap) => gap.fromSequence)).toEqual([first]);
}, 60_000);

test('started again, also after its first turn, nothing of the account changes', async () => {
  const { h, reopen } = await clockedHost({ reuseDir: oldStore() });
  const [before, generations] = [account(h), h.state().generations];
  const again = await reopen(h);
  expect([account(again), again.state().generations]).toEqual([before, generations]);
  await again.turn('HELLO: after the change');
  const third = await reopen(again);
  expect([account(third), third.state().generations]).toEqual([before, generations]);
  await third.turn('MORE: hello');
  expect(lastWindow(third)).toContain('From here on your memory');
}, 60_000);

for (const cut of ['registered', 'written'] as const) {
  test(`a first start killed with its state ${cut}: the next one finds the same point`, async () => {
    const dir = oldStore();
    const child = spawnSync(process.execPath, [join(import.meta.dir, 'fixtures/v1-first-start.ts'), dir, cut], { encoding: 'utf8' });
    expect(child.signal).toBe(KILLED);
    expect(withStore(dir, (store) => [store.listStates().some((s) => s.id === STATE), store.getStateJson(STATE) !== null]))
      .toEqual([true, cut === 'written']);
    const h = await v1Host({ reuseDir: dir });
    expect(account(h)).toMatchObject({ anchor: h.row('TURN-11 ')!.sequence, reviewedThroughSequence: LAST });
  }, 60_000);
}

test('a Host process whose recipe is changed to Bundle Memory opens the old session, and its second start changes nothing', async () => {
  const [at, old] = [new Place(), oldStore()];
  try {
    const extension = join(import.meta.dir, '../extensions/bundle-memory');
    const recipe = JSON.parse(fs.readFileSync(join(extension, 'pilots/pilot-recipe.sample.json'), 'utf8')
      .replaceAll('${MEMORY_BUNDLE_PATH}', inJson(join(at.root, 'bundle'))).replaceAll('${OKFY_MEMORY_COMMAND}', inJson(join(at.root, 'memory'))));
    recipe.extensions['bundle-memory'].path = join(extension, 'index.ts');
    recipe.agent.contextBudgetTokens = 160_000;
    at.write('recipe.json', recipe);
    program(join(at.root, 'memory'), process.execPath, '--no-install', '--no-env-file', join(import.meta.dir, 'fixtures/fake-memory-server.mjs'));
    fs.mkdirSync(join(at.root, 'bundle/.git'), { recursive: true });
    fs.cpSync(join(extension, 'pilots/dna'), join(at.root, 'bundle/dna'), { recursive: true });
    fs.mkdirSync(join(at.root, 'bundle/core'));
    at.write('bundle/core/pier.md', '---\ntype: Memory\ntitle: Pier\ndescription: Fictional.\n---\n\nThe pier is fictional.\n');
    fs.mkdirSync(join(at.data, 'sessions'), { recursive: true });
    fs.renameSync(join(old, 'store'), join(at.data, 'sessions/0a1b2c3d'));
    fs.writeFileSync(at.index, JSON.stringify({ version: 1, activeSessionId: '0a1b2c3d', sessions: { '0a1b2c3d': {
      id: '0a1b2c3d', name: 'Main', manuallyNamed: false, createdAt: '2026-11-01T00:00:00.000Z', lastAccessedAt: '2026-11-01T00:00:00.000Z' } } }));
    const memory = () => {
      const store = JsStore.open({ path: at.store });
      try { return store.getStateJson(STATE) as Record<string, any>; } finally { store.close(); }
    };
    // What is asked before the Host starts (Kitchen's launch check) admits it.
    const asked = await at.run(at.command('extensions/bundle-memory/scripts/preflight-bundle-memory.ts', 'recipe.json', '--admission-only', '--json'));
    expect(asked.code, asked.out + asked.err).toBe(0);
    const first = await at.host('/history');
    expect(first.code, first.err).toBe(0);
    expect(first.err).toContain(`the account begins after sequence ${LAST}`);
    expect(first.out).toContain('TURN-15 ');
    const state = memory();
    // The recipe's own limit has reached the first start: without one, no turn is kept.
    expect(state).toMatchObject({ v1CarriedThrough: LAST, reviewedThroughSequence: LAST });
    expect(state.anchor).toBeLessThan(LAST);
    const again = await at.host('/history');
    expect(again.code, again.err).toBe(0);
    expect(again.err).not.toContain('the account begins');
    expect(memory()).toEqual(state);
  } finally {
    at.remove();
    fs.rmSync(old, { recursive: true, force: true });
  }
}, 60_000);

describe('the last turn at the switch', () => {
  const call = (id: string): Row => [AGENT, [{ type: 'tool_use', id, name: 'memory--okfy_show', input: { id: 'x' } }]];
  const result = (id: string, content = 'tool text'): Row => ['User', [{ type: 'tool_result', toolUseId: id, content }]];

  test('a message nobody answered is the first of the new account', async () => {
    const h = await v1Host({ reuseDir: oldStore(['User', text('WAITING: hello')]) });
    expect(account(h)).toMatchObject({ v1CarriedThrough: LAST, reviewedThroughSequence: LAST });
    await h.turn('HELLO: again');
    expect(lastWindow(h)).toContain('WAITING: ');
  }, 60_000);

  test('a turn that was cut in a tool call stays in the window, unreviewed', async () => {
    const h = await v1Host({ reuseDir: oldStore(['User', text('CUT: hello')], [AGENT, text('Let me look.')], call('a'), result('a'), call('b')) });
    expect(account(h)).toMatchObject({ reviewedThroughSequence: LAST });
    await h.turn('HELLO: again');
    expect(lastWindow(h)).toContain('CUT: ');
    expect(h.inferenceErrors).toEqual([]);
  }, 60_000);

  test('one that was cut and is too long for the window belongs to what lies before', async () => {
    const h = await v1Host({ reuseDir: oldStore(['User', text('CUT: hello')], call('a'), result('a', prose(60_000)), call('b')) });
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    expect(account(h)).toEqual({ anchor: through + 1, v1CarriedThrough: undefined, reviewedThroughSequence: through, v1Gaps: undefined });
    await h.turn('HELLO: again');
    const window = lastWindow(h);
    expect(window).toContain('From here on your memory');
    expect([window.includes('follow word for word'), window.includes('CUT: ')]).toEqual([false, false]);
    expect([h.strategy.getV1Gaps(), h.inferenceErrors]).toEqual([[], []]);
  }, 60_000);

  test('a call of long ago that never got its result holds nothing', async () => {
    const h = await v1Host({ reuseDir: oldStore(call('old'), ['User', text('LATER: hello')], [AGENT, text('Yes.')]) });
    expect(account(h)).toMatchObject({ anchor: h.row('LATER: ')!.sequence, reviewedThroughSequence: h.row('Yes.')!.sequence });
    await h.turn('HELLO: again');
    expect(h.inferenceErrors).toEqual([]);
  }, 60_000);

  test('a turn that ended on a tool result, with a message after it, is complete', async () => {
    const h = await v1Host({ reuseDir: oldStore(['User', text('ACT: hello')], call('a'), result('a'), ['User', text('WAITING: hello')]) });
    expect(account(h).reviewedThroughSequence).toBe(h.row('tool text')!.sequence);
  }, 60_000);
});

test('a conversation that began with Bundle Memory has no such point: its first window has no note and its first Review is told so', async () => {
  const { h } = await clockedHost();
  await h.turn('OLD: ' + prose(53_000));
  expect(lastWindow(h)).not.toContain('From here on your memory');
  h.scripted.reviews.push(noChange('Decided: a.'));
  await h.tick(3);
  expect(lastWindow(h, 'review')).toContain('this is the first window of the conversation');
}, 60_000);
