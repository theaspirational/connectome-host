// What makes a Review of the past count as lost by main (reopenLostRows), beside bundle-memory-reviewed-boundary.test.ts.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { boot, commits, dispose, git, page, provision, reviews, type Host } from './fixtures/publication-pressure-host.js';

const FILES = { v1TimelineFiles: true, v1Handoff: true, v1LatestTimelineEntry: true };
const writes = (h: Host, record: string, ...ids: string[]) => h.adapter.plans.push(
  JSON.stringify({ action: 'lookup', queries: [{ text: 'meetings' }], shows: ids }),
  JSON.stringify({ action: 'plan', summary: `Summary of ${record}`, candidates: ['a fact'], handoff: record,
    updates: ids.map(path => ({ path, mode: 'create', baseSha256: 'absent', content: page(`Fictional ${path}.`) })) }));
const timelinePages = () => git(['ls-tree', '-r', '--name-only', 'main', 'notes/timeline/']).split('\n').filter(Boolean);
const looks = async (h: Host) => { for (let i = 0; i < 2; i++) await h.strategy.releasePublications(); };

beforeEach(() => provision(true));
afterEach(dispose);

test('old timeline pages that a person took out, and a history squashed later: no Review is lost', async () => {
  const h = await boot(FILES);
  for (const n of ['A', 'B', 'C']) {
    await h.say(`${n}: a question.`);
    writes(h, `RECORD-${n}`, `notes/${n.toLowerCase()}`);
    expect(await reviews(h)).toMatchObject({ ok: true });
  }
  await looks(h);
  git(['rm', '-q', timelinePages()[0]!]);
  git(['commit', '-qm', 'Old pages cleaned up']);
  await looks(h);
  expect(h.gaps()).toEqual([]);
  git(['reset', '-q', '--soft', git(['rev-list', '--max-parents=0', 'main'])]);
  git(['commit', '-q', '--amend', '-m', 'All in one']);
  await looks(h);
  expect([commits(), h.gaps(), h.credited().length, h.held(), h.errors]).toEqual([1, [], 3, false, []]);
}, 60_000);

test('somebody looks at an old commit of the memory folder while the Host looks at it too: nothing is taken for lost, and no core of it is taken over', async () => {
  const h = await boot(FILES);
  for (const n of ['A', 'B', 'C']) {
    await h.say(`${n}: a question.`);
    writes(h, `RECORD-${n}`, `notes/${n.toLowerCase()}`, ...(n === 'B' ? ['core/added'] : []));
    expect(await reviews(h)).toMatchObject({ ok: true });
  }
  await looks(h);
  const pending = h.coordinator.getPendingGeneration();
  git(['checkout', '-q', '--detach', 'main~2']);
  await looks(h);
  expect(h.coordinator.getPendingGeneration()).toEqual(pending);
  expect(h.gaps()).toEqual([]);
  git(['checkout', '-q', 'main']);
  await looks(h);
  expect([h.gaps(), h.credited().length, h.held(), h.coordinator.getPendingGeneration()]).toEqual([[], 3, false, pending]);
}, 60_000);

