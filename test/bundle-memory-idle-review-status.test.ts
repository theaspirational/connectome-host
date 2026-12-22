// How the three idle starts of Memory Review are told, and the operator's line on the estimated cache window: fixed
// text only. The starts themselves run in bundle-memory-native-review.test.ts.
import { describe, expect, test } from 'bun:test';
import { memoryReviewHomeClasses } from '../extensions/bundle-memory/notices/home-classes.js';
import { idleReviewCacheWindow, idleReviewStatusText } from '../extensions/bundle-memory/notices/idle-review-status.js';
import { REVIEW_FINISHED_KIND, REVIEW_START_REASONS, REVIEW_STARTED_KIND, reviewStartNotice, reviewStartReasonText,
  withReviewEpisodeText } from '../extensions/bundle-memory/notices/review-start-notice.js';
import { timelineFileKind } from '../extensions/bundle-memory/timeline-file.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/types.js';

const MIN = 60_000;

describe('Idle Review: one name, three triggers', () => {
  test('early, cache-ttl and quiet are Idle Review, each with its trigger; the context limit is not', () => {
    expect(Object.fromEntries(REVIEW_START_REASONS.map((r) => [r, reviewStartReasonText(r)]))).toEqual({
      'idle-window-fill': 'Idle Review · trigger=early',
      'idle-cache-ttl': 'Idle Review · trigger=cache-ttl',
      'idle-quiet': 'Idle Review · trigger=quiet',
      'context-limit': 'approaching context limit',
    });
    expect((['early', 'cache-ttl', 'quiet'] as const).map(timelineFileKind)).toEqual(['idle', 'idle', 'idle']);
    expect((['context-full', 'gap', 'manual'] as const).map(timelineFileKind)).toEqual(['full', 'gap', 'manual']);
  });

  test('stored values are unchanged: an event or home record kept by an earlier version is told with the new label and the same data', () => {
    for (const [reason, trigger] of [['idle-window-fill', 'early'], ['idle-cache-ttl', 'cache-ttl'], ['idle-quiet', 'quiet']]) {
      const event = { type: 'ops:alert', kind: REVIEW_STARTED_KIND, message: 'as an earlier version said it', data: { reason } };
      expect(withReviewEpisodeText(event)).toEqual({ ...event,
        message: `Native Memory Review started automatically: Idle Review · trigger=${trigger}.` });
      const finished = withReviewEpisodeText({ type: 'ops:alert', kind: REVIEW_FINISHED_KIND, message: 'old',
        data: { reason, throughSequence: 12, attempts: 1 } });
      expect(finished.message).toStartWith(`Native Memory Review finished (Idle Review · trigger=${trigger}): `);
      expect(finished.data).toEqual({ reason, throughSequence: 12, attempts: 1 } as never);
      const home = memoryReviewHomeClasses().get(REVIEW_STARTED_KIND)!;
      const found = home.classify({ kind: REVIEW_STARTED_KIND, data: { reason } } as never)!;
      expect(found).toMatchObject({ name: 'review-started', mode: 'announcement', identity: reason, detail: { reason } });
      expect(home.text({ name: 'review-started', detail: { reason } } as never))
        .toBe(`**Native Memory Review started automatically**\n\n**Reason:** Idle Review · trigger=${trigger}.`);
    }
    // The label's word is not a stored reason.
    expect(reviewStartNotice(REVIEW_STARTED_KIND, { reason: 'cache-ttl' })).toBeNull();
  });
});

describe('the estimated cache window', () => {
  const at = Date.UTC(2026, 11, 22, 9, 0, 0);

  test.each([
    [5 * MIN, 30_000, 270_000, '4m30s to 5m', 'TTL 5m, margin 30s'],
    [60 * MIN, 15 * MIN, 45 * MIN, '45m to 1h', 'TTL 1h, margin 15m'],
    [30 * MIN, 5 * MIN, 25 * MIN, '25m to 30m', 'TTL 30m, margin 5m'],
  ])('TTL %d, margin %d', (ttl, margin, opens, range, configured) => {
    const { nativeReview } = resolveBundleMemoryConfig({ bundlePath: '/tmp/unused', dnaSha256: 'a'.repeat(64), readBeforeWrite: { enabled: true },
      nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, cacheTtlMs: ttl, cacheTtlMarginMs: margin } });
    const window = idleReviewCacheWindow(nativeReview.cacheTtlMs, nativeReview.cacheTtlMarginMs, at);
    expect(window).toEqual({ basis: 'host-scheduling-estimate', ttlMs: ttl, marginMs: margin,
      opensAfterMs: opens, closesAfterMs: ttl, anchorAt: at, providerTtl: 'unknown' });
    expect(idleReviewStatusText(window, 'cache-ttl-pending')).toBe(
      `Idle Review · trigger=cache-ttl: state cache-ttl-pending; Host scheduling estimate window ${range} after the anchor ` +
      `(configured ${configured}); anchor (last confirmed ordinary request began) 2026-12-22T09:00:00.000Z; actual provider TTL unknown.`);
  });

  test('missing values are unknown, never a default', () => {
    const none = idleReviewCacheWindow(undefined, undefined, undefined);
    expect(none).toEqual({ basis: 'host-scheduling-estimate', ttlMs: 'unknown', marginMs: 'unknown', opensAfterMs: 'unknown',
      closesAfterMs: 'unknown', anchorAt: 'unknown', providerTtl: 'unknown' });
    expect(idleReviewStatusText(none, 'cache-expiry-unknown')).toBe(
      'Idle Review · trigger=cache-ttl: state cache-expiry-unknown; Host scheduling estimate window unknown ' +
      '(configured TTL unknown, margin unknown); anchor (last confirmed ordinary request began) unknown; actual provider TTL unknown.');
    // One figure alone gives no window.
    expect(idleReviewCacheWindow(5 * MIN, undefined, at)).toMatchObject({ ttlMs: 5 * MIN, marginMs: 'unknown', opensAfterMs: 'unknown', closesAfterMs: 'unknown' });
  });
});
