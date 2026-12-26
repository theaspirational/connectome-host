// nativeReview.v1PressureStartPercent and v1PressureHoldPercent: where the Pressure Review starts in the background, and from
// where on a message waits for it. LIMIT_70K is the configured limit whose default hold is 70_000 tokens (87_500).
import { afterEach, describe, expect, test } from 'bun:test';
import { resolveBundleMemoryConfig, v1OrdinaryAdmissionCap, v1StartTokens } from '../extensions/bundle-memory/types.js';
import { reviewBudgetText } from '../extensions/bundle-memory/notices/review-budget-notice.js';
import { clockedHost, closeHosts, noChange, prose, until, LIMIT_70K } from './fixtures/v1-host.js';

afterEach(closeHosts);

const RECORD = 'Decided: RECORD-ONE.\nOpen: nothing.\nLast: the user was told.';

describe('the two percents: configuration', () => {
  const base = { v1Window: true, v1AutoStart: true, cacheTtlMs: 3_600_000, cacheTtlMarginMs: 900_000, v1Snapshot: true,
    v1EarlyStartPercent: 50, v1EarlyIdleMs: 60_000 };
  const resolve = (nativeReview: Record<string, unknown>) => resolveBundleMemoryConfig({
    bundlePath: '/tmp/unused', dnaSha256: 'a'.repeat(64), readBeforeWrite: { enabled: true }, nativeReview: { enabled: true, ...nativeReview },
  }).nativeReview;

  test('60 and 80 unless set, and a recipe that sets neither loads as it did, with an early start of up to 79', () => {
    const { v1PressureStartPercent, v1PressureHoldPercent } = resolve(base);
    expect([v1PressureStartPercent, v1PressureHoldPercent]).toEqual([undefined, undefined]);
    expect(resolve({ ...base, v1EarlyStartPercent: 79 }).v1EarlyStartFraction).toBe(0.79);
    expect(() => resolve({ ...base, v1EarlyStartPercent: 80 })).toThrow('v1EarlyStartPercent must be an integer from 1 to 79');
    expect([v1StartTokens(100_000, 60), v1OrdinaryAdmissionCap(100_000)]).toEqual([60_000, 80_000]);
    // Exact for every limit: what the cap refuses is at or over the start.
    for (const limit of [99_999, 87_501, 82_003]) expect(v1StartTokens(limit, 80) - v1OrdinaryAdmissionCap(limit, 80)).toBeWithin(0, 2);
  });

  test('both as set, in order: early start below the background start below the hold', () => {
    expect(resolve({ ...base, v1PressureStartPercent: 70, v1PressureHoldPercent: 90 })).toMatchObject({ v1PressureStartPercent: 70, v1PressureHoldPercent: 90 });
    expect(() => resolve({ ...base, v1PressureStartPercent: 80 }))
      .toThrow('v1PressureStartPercent (80) must be below v1PressureHoldPercent (80, the default)');
    expect(() => resolve({ ...base, v1EarlyStartPercent: 40, v1PressureHoldPercent: 55 }))
      .toThrow('v1PressureStartPercent (60, the default) must be below v1PressureHoldPercent (55)');
    expect(() => resolve({ ...base, v1PressureStartPercent: 50 })).toThrow('v1EarlyStartPercent (50) must be below v1PressureStartPercent (50)');
    expect(() => resolve({ ...base, v1EarlyStartPercent: 65, v1PressureHoldPercent: 85 }))
      .toThrow('v1EarlyStartPercent (65) must be below v1PressureStartPercent (60, the default)');
  });

  test('whole percents from 1 to 99, and only where a Pressure Review starts by them', () => {
    for (const key of ['v1PressureStartPercent', 'v1PressureHoldPercent']) {
      for (const value of [0, 100, 60.5, 0.6, '60', null]) {
        expect(() => resolve({ ...base, [key]: value }), `${key} ${value}`).toThrow(`${key} must be an integer from 1 to 99`);
      }
      expect(() => resolve({ v1Window: true, [key]: 70 })).toThrow(`${key} requires v1AutoStart: true`);
    }
    const { v1Snapshot: _, ...without } = base;
    expect(() => resolve({ ...without, v1PressureStartPercent: 70 })).toThrow('v1PressureStartPercent requires v1Snapshot: true');
    // Without the background start the hold bounds the early start by itself.
    expect(resolve({ ...without, v1EarlyStartPercent: 85, v1PressureHoldPercent: 90 }).v1PressureHoldPercent).toBe(90);
    expect(() => resolve({ ...without, v1PressureHoldPercent: 50 })).toThrow('v1EarlyStartPercent must be an integer from 1 to 49');
  });

  test('the notice of a held message names the percent in effect', () => {
    const held = (capTokens: number) => reviewBudgetText({ decision: 'held', code: 'ordinary-admission-held',
      figures: { actualTokens: 90_000, capTokens, configuredLimitTokens: 87_500 } });
    expect(held(70_000)).toContain('70000 (80% of the configured context limit 87500)');
    expect(held(v1OrdinaryAdmissionCap(87_500, 55))).toContain('48125 (55% of the configured context limit 87500)');
  });
});

describe('the two percents: the Review', () => {
  test('lower ones: the Review starts in the background from 40%, and a message over 55% waits for it', async () => {
    const { h } = await clockedHost({ nativeReview: { v1EarlyStartPercent: 30, v1PressureStartPercent: 40, v1PressureHoldPercent: 55 } });
    await h.turn('OLD: ' + prose(36_000));
    let go!: () => void;
    let began = false;
    const gate = new Promise<void>((r) => { go = r; });
    h.scripted.reviews.push(async (request) => { began = true; await gate; return noChange(RECORD)(request); });
    const ticked = h.fw.maintenanceTick();
    await until(() => began, 'the background Review did not start');
    h.push('WAITING: ' + prose(16_000));
    await until(() => h.strategy.getV1PressureRecovery() !== null, 'the message was not held');
    expect(h.strategy.getLastOrdinaryAdmission()).toMatchObject({ admitted: false, capTokens: Math.floor(LIMIT_70K * 0.55), configuredLimitTokens: LIMIT_70K });
    go();
    await until(() => h.sent('WAITING: '), 'the held message was not answered');
    await ticked;
    expect(h.requests('review')).toHaveLength(1);
    expect(JSON.stringify(h.requests('stream').at(-1)!.messages)).toContain('RECORD-ONE');
  }, 60_000);

  test('higher ones: nothing starts at the usual 60%, and a message over 80% goes through', async () => {
    const { h } = await clockedHost({ contextBudgetTokens: 120_000, nativeReview: {
      v1PressureStartPercent: 80, v1PressureHoldPercent: 85, reviewCeilingTokens: 400_000 } });
    await h.turn('OLD: ' + prose(76_000));
    await h.tick(3);
    expect(h.requests('review')).toHaveLength(0);
    await h.turn('NEXT: ' + prose(20_000));
    expect(h.strategy.getLastOrdinaryAdmission()).toMatchObject({ admitted: true, capTokens: 102_000 });
    expect(h.strategy.getLastOrdinaryAdmission()!.actualTokens).toBeGreaterThan(96_000);
    expect(h.strategy.getV1PressureRecovery()).toBeNull();
  }, 60_000);
});
