// gitPublication: a lock file of Git's own stands in the memory folder while a turn waits for its Pressure Review. The real OKFy
// (OKFY_PUBLICATION_PYTHON), a real framework, store and Git, a scripted provider. Host time runs several times as fast as real time.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { boot, bundle, commits, dispose, later, long, provision, type Host } from './fixtures/publication-pressure-host.js';

const FILES = { v1Handoff: true };
/** What `git commit -a` with an open editor does; without `ms` it stays. */
const lock = (ms?: number) => {
  const file = join(bundle, '.git/index.lock');
  writeFileSync(file, '');
  if (ms !== undefined) setTimeout(() => rmSync(file, { force: true }), ms);
};
const wake = async (h: Host, speed = 80) => {
  const before = h.adapter.ordinary.length;
  h.push({ type: 'external-message', content: long('WAKE') });
  for (const end = Date.now() + 80_000; h.adapter.ordinary.length <= before && Date.now() < end;) { await Bun.sleep(20); later(speed); }
  expect(h.adapter.ordinary.length).toBeGreaterThan(before);
};

describe.skipIf(!process.env.OKFY_PUBLICATION_PYTHON)('a Git lock beside a held turn', () => {
  beforeEach(() => provision(true, true));
  afterEach(dispose);

  test('gone after nine seconds: the Review runs, and the window opens with its record', async () => {
    const h = await boot(FILES);
    await h.say(long('HISTORY'));
    h.adapter.creates('notes/a');
    lock(9_000);
    await wake(h);
    expect([h.gaps(), h.credited().length, h.adapter.reviews]).toEqual([[], 1, 2]); // two rounds of one Review
  }, 100_000);

  test('it comes as the plan is written and goes: that Review is lost, the next attempt is credited', async () => {
    const h = await boot(FILES);
    await h.say(long('HISTORY'));
    h.adapter.creates('notes/a');
    h.adapter.creates('notes/a');
    const plans = h.adapter.plans as unknown as { shift: () => unknown };
    const shift = plans.shift.bind(h.adapter.plans);
    let taken = 0;
    plans.shift = () => { if (++taken === 2) lock(14_000); return shift(); };
    await wake(h);
    expect([h.gaps(), h.credited().length]).toEqual([[], 1]);
  }, 100_000);

  test('one from before is gone, and the pause of the last look still runs: the turn looks again', async () => {
    const h = await boot(FILES);
    await h.say(long('HISTORY'));
    lock(6_000);
    await h.strategy.releasePublications();
    await Bun.sleep(1_500);
    h.adapter.creates('notes/a');
    await wake(h, 5);
    expect([h.gaps(), h.credited().length, h.adapter.reviews]).toEqual([[], 1, 2]); // two rounds of one Review
  }, 100_000);

  test('it stays: no model is asked, and the turn goes on past an open gap once the attempts are used up', async () => {
    const h = await boot(FILES);
    await h.say(long('HISTORY'));
    const before = commits();
    lock();
    await wake(h, 400);
    expect(h.gaps()).toMatchObject([{ reason: 'review-not-started', cause: 'git-locked' }]);
    expect([h.credited().length, h.adapter.reviews, commits()]).toEqual([0, 0, before]);
  }, 100_000);
});
