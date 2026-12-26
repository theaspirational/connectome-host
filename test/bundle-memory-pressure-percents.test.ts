// Where the Pressure Review starts in the background (nativeReview.v1PressureStartPercent), and from where on a message waits
// for it: the hold, which the Host computes (v1OrdinaryAdmissionCap). LIMIT_70K is the limit whose hold is 70_000 tokens here.
import { afterEach, describe, expect, test } from 'bun:test';
import { resolveBundleMemoryConfig, v1OrdinaryAdmissionCap, v1StartTokens } from '../extensions/bundle-memory/types.js';
import { reviewBudgetText } from '../extensions/bundle-memory/notices/review-budget-notice.js';
import { clockedHost, closeHosts, noChange, prose, until, LIMIT_70K } from './fixtures/v1-host.js';

afterEach(closeHosts);

const RECORD = 'Decided: RECORD-ONE.\nOpen: nothing.\nLast: the user was told.';

describe('the start: configuration', () => {
  const base = { v1Window: true, v1AutoStart: true, cacheTtlMs: 3_600_000, cacheTtlMarginMs: 900_000, v1Snapshot: true,
    v1EarlyStartPercent: 50, v1EarlyIdleMs: 60_000 };
  const resolve = (nativeReview: Record<string, unknown>) => resolveBundleMemoryConfig({
    bundlePath: '/tmp/unused', dnaSha256: 'a'.repeat(64), readBeforeWrite: { enabled: true }, nativeReview: { enabled: true, ...nativeReview },
  }).nativeReview;

  test('60 unless set, above the early start, and only where a Pressure Review starts by it', () => {
    expect(resolve(base).v1PressureStartPercent).toBeUndefined();
    expect(resolve({ ...base, v1EarlyStartPercent: 79 }).v1EarlyStartFraction).toBe(0.79);
    expect(resolve({ ...base, v1PressureStartPercent: 70 }).v1PressureStartPercent).toBe(70);
    expect(() => resolve({ ...base, v1PressureStartPercent: 50 })).toThrow('v1EarlyStartPercent (50) must be below v1PressureStartPercent (50)');
    for (const value of [0, 100, 60.5, 0.6, '60', null]) {
      expect(() => resolve({ ...base, v1PressureStartPercent: value }), `${value}`).toThrow('v1PressureStartPercent must be an integer from 1 to 99');
    }
    const { v1Snapshot: _, ...without } = base;
    expect(() => resolve({ ...without, v1PressureStartPercent: 70 })).toThrow('v1PressureStartPercent requires v1Snapshot: true');
  });

  test('the hold is no setting', () => {
    expect(() => resolve({ ...base, v1PressureHoldPercent: 80 })).toThrow('does not accept unknown option "v1PressureHoldPercent"');
  });
});

describe('the hold', () => {
  const at = (configuredLimitTokens: number, maxTokens: number, more: { reviewCeilingTokens?: number; outputReserveTokens?: number } = { reviewCeilingTokens: 1_000_000 }) =>
    v1OrdinaryAdmissionCap({ configuredLimitTokens, maxTokens, suffixReserveTokens: 2048, lookupReserveTokens: 10_000, ...more });

  test('the limit less the longest reply and 5% of the limit; always below the room beside the reply', () => {
    expect(at(160_000, 16_384)).toBe(135_616);
    expect(at(160_000, 32_000)).toBe(120_000);
    for (const [limit, reply] of [[99_999, 1], [82_003, 16_384], [47_001, 16_384], [1_000_000, 128_000]] as const) {
      expect(at(limit, reply)).toBeLessThan(limit - reply);
      expect(v1StartTokens(limit, 100)).toBe(limit);
    }
  });

  test('a Review without a higher ceiling of its own works inside the same limit: its room is left free too', () => {
    expect(at(160_000, 16_384, {})).toBe(160_000 - 16_384 - 2048 - 10_000);
    expect(at(160_000, 16_384, { outputReserveTokens: 20_000 })).toBe(160_000 - 20_000 - 2048 - 10_000);
    expect(at(160_000, 16_384, { reviewCeilingTokens: 160_000 })).toBe(at(160_000, 16_384, {}));
    // A ceiling a little over the limit gives that much more; one below it does not move the hold.
    expect(at(160_000, 16_384, { reviewCeilingTokens: 162_000 })).toBe(at(160_000, 16_384, {}) + 2_000);
    expect(at(160_000, 16_384, { reviewCeilingTokens: 50_000 })).toBe(at(160_000, 16_384, {}));
    // 5% is more than that room.
    expect(at(400_000, 16_384, {})).toBe(400_000 - 16_384 - 20_000);
  });

  test('the notice of a held message names the figure in effect, and no percent', () => {
    const text = reviewBudgetText({ decision: 'held', code: 'ordinary-admission-held',
      figures: { actualTokens: 140_000, capTokens: 135_616, configuredLimitTokens: 160_000 } });
    expect(text).toContain('135616 (the configured context limit 160000 less the longest reply and a margin)');
    expect(text).not.toContain('%');
  });

  test('a longer reply: the message waits from a lower point, and the Review that began at 40% is the one it waits for', async () => {
    const maxTokens = 35_000;
    const hold = LIMIT_70K - maxTokens - 4_375;
    const { h } = await clockedHost({ maxTokens, nativeReview: { v1EarlyStartPercent: 30, v1PressureStartPercent: 40 } });
    await h.turn('OLD: ' + prose(36_000));
    let go!: () => void;
    let began = false;
    const gate = new Promise<void>((r) => { go = r; });
    h.scripted.reviews.push(async (request) => { began = true; await gate; return noChange(RECORD)(request); });
    const ticked = h.fw.maintenanceTick();
    await until(() => began, 'the background Review did not start');
    h.push('WAITING: ' + prose(11_000));
    await until(() => h.strategy.getV1PressureRecovery() !== null, 'the message was not held');
    expect(h.strategy.getLastOrdinaryAdmission()).toMatchObject({ admitted: false, capTokens: hold, configuredLimitTokens: LIMIT_70K });
    go();
    await until(() => h.sent('WAITING: '), 'the held message was not answered');
    await ticked;
    expect(h.requests('review')).toHaveLength(1);
    expect(JSON.stringify(h.requests('stream').at(-1)!.messages)).toContain('RECORD-ONE');
  }, 60_000);

  test('a shorter reply: a message over 80% of the limit goes through, and nothing starts below the set 80%', async () => {
    const { h } = await clockedHost({ contextBudgetTokens: 120_000, maxTokens: 8_000, nativeReview: {
      v1PressureStartPercent: 80, reviewCeilingTokens: 400_000 } });
    await h.turn('OLD: ' + prose(76_000));
    await h.tick(3);
    expect(h.requests('review')).toHaveLength(0);
    await h.turn('NEXT: ' + prose(20_000));
    expect(h.strategy.getLastOrdinaryAdmission()).toMatchObject({ admitted: true, capTokens: 106_000 });
    expect(h.strategy.getLastOrdinaryAdmission()!.actualTokens).toBeGreaterThan(96_000);
    expect(h.strategy.getV1PressureRecovery()).toBeNull();
  }, 60_000);
});
