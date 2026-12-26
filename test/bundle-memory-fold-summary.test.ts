// nativeReview.compaction, mode "model": the summary of a fold is written by the model. The real framework, Chronicle,
// context-manager chain and Host request guard with a scripted provider: the guard lets out no request without the pack.
import { afterEach, expect, test } from 'bun:test';
import { digest } from '../extensions/bundle-memory/okfy.js';
import { clockedHost, closeHosts, gapFrom, prose, provenBundle, text, type Reply, type V1Host } from './fixtures/v1-host.js';

afterEach(closeHosts);

const NATIVE = { v1EarlyStartPercent: undefined, v1EarlyIdleMs: undefined, v1Snapshot: undefined, cacheTtlMs: undefined, cacheTtlMarginMs: undefined,
  compaction: { triggerFraction: 0.1, keepRecentRounds: 1 } };
const look = (page: string): Reply => () => text(JSON.stringify({ action: 'lookup', summary: page, candidates: [page], queries: [{ text: page }], shows: [`notes/${page}`] }));
/** Every page is about 7,000 tokens long. */
const longPages = (h: V1Host) => { h.review.memory.show = async (id) => {
  const content = `Synthetic note ${id}. ${prose(7_000)}`;
  return { id, exists: true, content, sha256: digest(content), truncated: false };
}; };
const done: Reply = () => text(JSON.stringify({ action: 'no_change', summary: 'covered', candidates: [], handoff: 'Decided: nothing.' }));
const wire = (request: unknown) => JSON.stringify((request as { messages: unknown }).messages);

test('a fold of a Review asks the model for its summary, over the pack, and the next round holds it', async () => {
  const { h } = await clockedHost({ nativeReview: NATIVE });
  longPages(h);
  await h.turn('We meet on Mondays.');
  h.scripted.reviews.push(look('one'), look('two'), done);
  h.scripted.late.push(() => text('SUMMARY-OF-ROUNDS'));
  expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: true, nativeCompactions: [{ method: 'summarized', roundsFolded: 1 }] });
  const [summary] = h.requests('late');
  expect(h.requests('late')).toHaveLength(1);
  expect(JSON.stringify(summary!.system)).toContain('Synthetic DNA.');
  // What context-manager says to the summarizer opens the one message.
  expect(wire(summary)).toMatch(/summar/i);
  expect(wire(summary)).toContain('notes/one');
  expect(wire(h.requests('review').at(-1))).toContain('SUMMARY-OF-ROUNDS');
  expect(h.notices).toEqual([]);
}, 60_000);

test('a fold of a Gap Review too', async () => {
  const { h, clock } = await clockedHost({ nativeReview: { ...NATIVE, v1GapReview: true, v1GapReviewCeilingTokens: 90_000, v1CarryTurnsPercent: undefined } });
  for (let i = 1; i <= 5; i++) await h.turn(`T${i}: ${prose(4_000)}`);
  await gapFrom(h, clock, 'WAKE: ' + prose(55_000));
  provenBundle(h, h.strategy.getV1Gaps()[0]!);
  h.scripted.late.push(look('one'), look('two'), () => text('SUMMARY-OF-ROUNDS'), done);
  longPages(h);
  const before = h.notices.length;
  clock.now += 61_000;
  await h.tick();
  expect(h.strategy.getV1LateReviewStatus().last).toMatchObject({ outcome: 'recorded' });
  expect(h.requests('late')).toHaveLength(4);
  expect(JSON.stringify(h.requests('late')[2]!.system)).toContain('Synthetic DNA.');
  expect(wire(h.requests('late')[3])).toContain('SUMMARY-OF-ROUNDS');
  expect(h.notices.slice(before).map((n) => n.kind)).not.toContain('bundle-request-dna-missing');
}, 60_000);
