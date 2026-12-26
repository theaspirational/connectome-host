// The Host's clock put back between two tries (an NTP correction, a machine that woke with a wrong date): a wait that was
// set before it does not last until the old time comes round again.
import { afterEach, expect, test } from 'bun:test';
import { gapDueAt, V1_GAP_RETRY_MS } from '../extensions/bundle-memory/gap-retry.js';
import { clockedHost, closeHosts, gapFrom, json, noChange, prose, provenBundle, until, type V1Host } from './fixtures/v1-host.js';

afterEach(closeHosts);
const MONTH = 30 * 24 * 3_600_000;
const START = Date.parse('2026-12-01T12:00:00Z');

test('a held message: the pause before its next Review ends', async () => {
  const { h, clock } = await clockedHost();
  clock.now = START;
  await h.turn('OLD: ' + prose(45_000));
  h.push('WAITING: ' + prose(30_000));
  await until(() => h.strategy.getV1PressureRecovery() !== null, 'the message was not held');
  await h.tick();
  expect(h.strategy.getV1PressureRecovery()).toMatchObject({ attempts: 1 });
  // Kept in step by a second: the pause goes on.
  clock.now -= 1_000;
  await h.tick();
  expect(h.strategy.getV1PressureRecovery()).toMatchObject({ attempts: 1 });
  clock.now -= MONTH;
  h.scripted.reviews.push(noChange('Decided: RECORD-ONE.'));
  await h.tick();
  await until(() => h.sent('WAITING: '), 'the held message was not answered');
  expect(h.strategy.getV1Gaps()).toEqual([]);
}, 60_000);

test('the saved tries of a gap, short and long, across a restart', async () => {
  const { h, clock, reopen } = await clockedHost({ nativeReview: { v1GapReview: true } });
  clock.now = START;
  await h.turn('ONE: ' + prose(3_000));
  await gapFrom(h, clock, 'WAKE: ' + prose(66_000));
  provenBundle(h, h.strategy.getV1Gaps()[0]!);
  const standing = (at: V1Host) => at.strategy.getV1RecoveryStatus()?.standing;
  // A short try that failed, then the clock goes back.
  h.scripted.late.push(json({ nonsense: true }), json({ nonsense: true }));
  await h.tick();
  expect([standing(h), h.requests('late').length]).toEqual(['waiting', 2]);
  const dueAt = h.strategy.getV1GapRetryStatus()[0]!.dueAt!;
  expect(dueAt).toBeGreaterThan(clock.now + V1_GAP_RETRY_MS - 1);
  clock.now -= MONTH;
  const r = await reopen(h);
  expect(standing(r)).toBe('due');
  clock.now += 61_000;
  r.scripted.late.push(noChange('Decided: RECORD-ONE.'));
  await r.tick();
  expect(r.strategy.getV1GapRetryStatus()).toEqual([]);
  expect(r.strategy.getV1Timeline().at(-1)).toMatchObject({ kind: 'credited', late: { gap: 0 } });
}, 60_000);

test('when a gap is due: at once when never tried, after its pause when it failed, and at once where its time is ahead of the clock', () => {
  const failed = { throughSequence: 7, attempts: 0, at: START, reason: 'no-effect' as const };
  expect(gapDueAt(failed, START)).toBe(START + V1_GAP_RETRY_MS);
  expect(gapDueAt(failed, START - 1_000)).toBe(START + V1_GAP_RETRY_MS);
  expect(gapDueAt(failed, START - MONTH)).toBe(START - MONTH);
  expect(gapDueAt({ ...failed, reason: 'not-tried' }, START + 5)).toBe(START);
  expect(gapDueAt({ ...failed, reason: 'not-tried' }, START - MONTH)).toBe(START - MONTH);
});
