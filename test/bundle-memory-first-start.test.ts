// Starts of the Host over a Chronicle whose first start was cut, or whose memory state is gone.
import { KILLED } from './fixtures/programs.js';
import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { clockedHost, closeHosts, noChange, prose, v1Host } from './fixtures/v1-host.js';

afterEach(closeHosts);
const STATE = 'agents/PilotAgent/bundle-memory:okfy-state';

function withStore<T>(dir: string, use: (store: JsStore) => T): T {
  const store = JsStore.open({ path: join(dir, 'store') });
  try {
    return use(store);
  } finally {
    store.close();
  }
}

for (const cut of ['registered', 'written'] as const) {
  test(`a first start killed with its memory state ${cut}: the next start begins as a first one, and the one after goes on from it`, async () => {
    const dir = mkdtempSync(join(process.cwd(), 'tmp-v1-host-'));
    const child = spawnSync(process.execPath, [join(import.meta.dir, 'fixtures/v1-first-start.ts'), dir, cut], { encoding: 'utf8' });
    expect([child.signal, child.stderr]).toEqual([KILLED, '']);
    expect(withStore(dir, (store) => [store.listStates().some((s) => s.id === STATE), store.getStateJson(STATE) !== null]))
      .toEqual([true, cut === 'written']);
    const h = await v1Host({ reuseDir: dir });
    await h.turn('HELLO: a first message.');
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    await h.fw.stop();
    const again = await v1Host({ reuseDir: dir });
    const next = JSON.stringify((await again.turn('NEXT: a second one.')).messages);
    expect(next).toContain('HELLO: ');
  }, 60_000);
}

test('a registered state with no value in a Chronicle whose timeline has entries is a lost one: the start is refused, and nothing is changed', async () => {
  const { h } = await clockedHost();
  await h.turn('OLD: ' + prose(53_000));
  h.scripted.reviews.push(noChange('Decided: a.'));
  await h.tick();
  expect(h.strategy.getV1Timeline()).toHaveLength(1);
  await h.fw.stop();
  // The state's value alone gone, as Chronicle answers for one it registered and holds nothing of.
  const read = JsStore.prototype.getStateJson;
  JsStore.prototype.getStateJson = function (this: JsStore, id: string) { return id === STATE ? null : read.call(this, id); };
  try {
    await expect(v1Host({ reuseDir: h.dir })).rejects.toThrow('Missing stored memory state');
  } finally {
    JsStore.prototype.getStateJson = read;
  }
}, 60_000);

test('whether a state is registered is Chronicle\'s own code, never the words of its error', async () => {
  const { h, reopen } = await clockedHost();
  await h.turn('HELLO: a first message.');
  const register = JsStore.prototype.registerState;
  let reworded = 0;
  JsStore.prototype.registerState = function (this: JsStore, registration) {
    try {
      return register.call(this, registration);
    } catch (err) {
      if (!registration.id.includes('/bundle-memory:')) throw err;
      reworded++;
      throw Object.assign(new Error('worded another way'), { code: (err as { code?: string }).code });
    }
  };
  try {
    const r = await reopen(h);
    expect(reworded).toBe(2);
    // The timeline is on: a state that could not be registered would have left it off.
    await r.turn('OLD: ' + prose(53_000));
    r.scripted.reviews.push(noChange('Decided: a.'));
    await r.tick();
    expect(r.strategy.getV1Timeline()).toHaveLength(1);
  } finally {
    JsStore.prototype.registerState = register;
  }
}, 60_000);
