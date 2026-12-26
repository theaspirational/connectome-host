// How the three idle starts of Memory Review are told, and the operator's line on the estimated cache window: fixed
// text only. The starts themselves run in bundle-memory-native-review.test.ts.
import { describe, expect, test } from 'bun:test';
import { handleCommand } from '../src/commands.js';
import { memoryReviewHomeClasses } from '../extensions/bundle-memory/notices/home-classes.js';
import { idleReviewCacheWindow, idleReviewStatusText } from '../extensions/bundle-memory/notices/idle-review-status.js';
import { REVIEW_FINISHED_KIND, REVIEW_START_REASONS, REVIEW_STARTED_KIND, reviewStartNotice, reviewStartReasonText,
  withReviewEpisodeText } from '../extensions/bundle-memory/notices/review-start-notice.js';
import { REVIEW_PASS_FAILED_KIND, reviewPassNotice, reviewPassText, withReviewPassText } from '../extensions/bundle-memory/notices/review-pass-notice.js';
import { REVIEW_WRITE_TRIGGERS, reviewEndText, reviewLabel } from '../extensions/bundle-memory/write-origin.js';
import { timelineFileKind } from '../extensions/bundle-memory/timeline-file.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/types.js';

const MIN = 60_000;

describe('Idle Review: one name, three triggers', () => {
  test('early, cache-ttl and quiet are Idle Review, each with its trigger; the context limit starts a Pressure Review', () => {
    expect(Object.fromEntries(REVIEW_START_REASONS.map((r) => [r, reviewStartReasonText(r)]))).toEqual({
      'idle-window-fill': 'Idle Review · trigger=early',
      'idle-cache-ttl': 'Idle Review · trigger=cache-ttl',
      'idle-quiet': 'Idle Review · trigger=quiet',
      'context-limit': 'Pressure Review · trigger=context-full',
    });
    expect((['early', 'cache-ttl', 'quiet'] as const).map(timelineFileKind)).toEqual(['idle', 'idle', 'idle']);
    expect((['context-full', 'gap', 'manual'] as const).map(timelineFileKind)).toEqual(['pressure', 'gap', 'manual']);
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

describe('how an operator is told which Review it was and how it ended', () => {
  test('every trigger has a name; the end is how far it reviewed, a gap, or what waits; a number the Host lacks is unknown', () => {
    expect(REVIEW_WRITE_TRIGGERS.map(reviewLabel)).toEqual([
      'Idle Review · trigger=early', 'Idle Review · trigger=cache-ttl', 'Idle Review · trigger=quiet',
      'Pressure Review · trigger=context-full', 'Gap Review · trigger=gap', 'Memory Review · trigger=manual',
      'Memory Review · trigger=proactive', 'Memory Review · trigger=unknown']);
    expect(reviewEndText('early', { end: 'reviewed', throughSequence: 12 })).toBe('Idle Review · trigger=early ended: reviewed through sequence 12.');
    expect(reviewEndText('gap', { end: 'reviewed', fromSequence: 3, throughSequence: 12 })).toBe('Gap Review · trigger=gap ended: sequences 3–12 reviewed.');
    expect(reviewEndText('context-full', { end: 'gap', fromSequence: 3, throughSequence: 12 }))
      .toBe('Pressure Review · trigger=context-full ended: sequences 3–12 are a gap: not reviewed in full, kept in history.');
    expect(reviewEndText('manual', { end: 'waiting', reviewedThroughSequence: 0, code: 'plan-target-unread' }))
      .toBe('Memory Review · trigger=manual ended: nothing credited (plan-target-unread); what follows sequence 0 waits for a later Review.');
    expect(reviewEndText('unknown', { end: 'waiting' })).toBe('Memory Review · trigger=unknown ended: nothing credited; what follows sequence unknown waits for a later Review.');
    expect(reviewEndText('unknown', { end: 'reviewed' })).toContain('reviewed through sequence unknown.');
    expect(reviewEndText('gap', { end: 'gap' })).toContain('sequences unknown–unknown are a gap');
  });

  test('a failed pass is told with its trigger; a missing or unknown trigger is left out', () => {
    const data = { code: 'plan-target-unread', trigger: 'cache-ttl' };
    const notice = reviewPassNotice(REVIEW_PASS_FAILED_KIND, data)!;
    expect(notice).toMatchObject({ trigger: 'cache-ttl' });
    expect(reviewPassText(notice)).toStartWith('Native Memory Review pass failed (Idle Review · trigger=cache-ttl; plan-target-unread): ');
    expect(withReviewPassText({ type: 'ops:alert', kind: REVIEW_PASS_FAILED_KIND, data }).data).toMatchObject({ trigger: 'cache-ttl' });
    for (const trigger of [undefined, 'a new word']) {
      const plain = reviewPassNotice(REVIEW_PASS_FAILED_KIND, { ...data, trigger })!;
      expect(plain).not.toHaveProperty('trigger');
      expect(reviewPassText(plain)).toStartWith('Native Memory Review pass failed (plan-target-unread): ');
    }
  });
});

describe('the estimated cache window', () => {
  const at = Date.UTC(2026, 11, 22, 9, 0, 0);

  test.each([
    [5 * MIN, 30_000, 270_000, '[4m30s, 5m)', 'TTL 5m, margin 30s'],
    [60 * MIN, 15 * MIN, 45 * MIN, '[45m, 1h)', 'TTL 1h, margin 15m'],
    [30 * MIN, 5 * MIN, 25 * MIN, '[25m, 30m)', 'TTL 30m, margin 5m'],
  ])('TTL %d, margin %d', (ttl, margin, opens, range, configured) => {
    const { nativeReview } = resolveBundleMemoryConfig({ bundlePath: '/tmp/unused', dnaSha256: 'a'.repeat(64), readBeforeWrite: { enabled: true },
      nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, cacheTtlMs: ttl, cacheTtlMarginMs: margin } });
    const window = idleReviewCacheWindow(nativeReview.cacheTtlMs, nativeReview.cacheTtlMarginMs, at);
    expect(window).toEqual({ basis: 'host-scheduling-estimate', ttlMs: ttl, marginMs: margin,
      opensAfterMs: opens, closesAfterMs: ttl, anchorAt: at, providerTtl: 'unknown' });
    expect(idleReviewStatusText(window, 'cache-ttl-pending')).toBe(
      `Idle Review · trigger=cache-ttl: state cache-ttl-pending; Host scheduling estimate [TTL - margin, TTL): ${range} after the anchor ` +
      `(configured ${configured}); anchor (last confirmed ordinary request began) 2026-12-22T09:00:00.000Z; actual provider TTL unknown.`);
  });

  test('missing values are unknown, never a default', () => {
    const none = idleReviewCacheWindow(undefined, undefined, undefined);
    expect(none).toEqual({ basis: 'host-scheduling-estimate', ttlMs: 'unknown', marginMs: 'unknown', opensAfterMs: 'unknown',
      closesAfterMs: 'unknown', anchorAt: 'unknown', providerTtl: 'unknown' });
    expect(idleReviewStatusText(none, 'cache-expiry-unknown')).toBe(
      'Idle Review · trigger=cache-ttl: state cache-expiry-unknown; Host scheduling estimate [TTL - margin, TTL): unknown ' +
      '(configured TTL unknown, margin unknown); anchor (last confirmed ordinary request began) unknown; actual provider TTL unknown.');
    // One figure alone gives no window.
    expect(idleReviewCacheWindow(5 * MIN, undefined, at)).toMatchObject({ ttlMs: 5 * MIN, marginMs: 'unknown', opensAfterMs: 'unknown', closesAfterMs: 'unknown' });
  });

  test('an invalid or out-of-range anchor stays unknown without losing the configured interval', () => {
    for (const anchor of [NaN, Infinity, Number.MAX_SAFE_INTEGER, 'not a timestamp', null]) {
      const window = idleReviewCacheWindow(5 * MIN, 30_000, anchor as number);
      expect(window.anchorAt).toBe('unknown');
      const text = idleReviewStatusText({ ...window, anchorAt: anchor as number }, 'cache-ttl-pending');
      expect(text).toContain('[4m30s, 5m) after the anchor');
      expect(text).toEndWith('anchor (last confirmed ordinary request began) unknown; actual provider TTL unknown.');
    }
  });
});

describe('/status Idle Review line', () => {
  const ordinary = ['--- Status ---', '  first: idle (model)', '  selected: idle (model)', '  Branch: main (head: 1)', '  Queue depth: 0'];
  const text = idleReviewStatusText(idleReviewCacheWindow(5 * MIN, 30_000, undefined), 'cache-ttl-no-request');

  function fixture(strategy: object = { getV1IdleReviewStatus: () => ({ text, private: 'not for display' }) }) {
    const reads: string[] = [];
    const agents = ['first', 'selected'].map(name => ({
      name, model: 'model', state: { status: 'idle' },
      getContextManager: () => ({
        currentBranch: () => ({ name: 'main', head: 1 }),
        getStrategy: () => { reads.push(name); return strategy; },
      }),
    }));
    const framework = { getAllAgents: () => agents, getQueueDepth: () => 0 };
    const status = (via?: string, agentName = 'selected') => handleCommand('/status', { framework, agentName } as never,
      via ? { requester: { via } } : {}).lines.map(l => l.text);
    return { status, reads };
  }

  test('only the resolved agent, under its own row, on the console and full Web UI', () => {
    const { status, reads } = fixture();
    const expected = [...ordinary.slice(0, 3), `    ${text}`, ...ordinary.slice(3)];
    expect(status()).toEqual(expected);
    expect(status('webui')).toEqual(expected);
    expect(status('webui', 'missing')).toEqual(ordinary);
    expect(reads).toEqual(['selected', 'selected']);
  });

  test('other requesters neither read the strategy nor receive its line', () => {
    const { status, reads } = fixture();
    for (const via of ['headless', 'fleet', 'webui-observer', 'unknown']) expect(status(via)).toEqual(ordinary);
    expect(reads).toEqual([]);
  });

  test('an absent, inactive or broken diagnostic leaves ordinary status alone', () => {
    for (const strategy of [{}, { getV1IdleReviewStatus: () => null },
      { getV1IdleReviewStatus: () => { throw new Error('not for display'); } },
      { getV1IdleReviewStatus: () => ({ text: 'extra\nline' }) }]) {
      expect(fixture(strategy).status()).toEqual(ordinary);
    }
  });
});
