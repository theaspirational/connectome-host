import { describe, expect, test } from 'bun:test';
import { fitLookupLimits } from '../extensions/bundle-memory/lookup-room.js';
import { DEFAULT_READ_BEFORE_WRITE_LIMITS, defaultLookupReserveTokens } from '../extensions/bundle-memory/types.js';

const ORDINARY = { ...DEFAULT_READ_BEFORE_WRITE_LIMITS }; // 6 rounds, 8 reads, 4000 tokens per read
const ORDINARY_DERIVED = defaultLookupReserveTokens(ORDINARY);
const derived = (maxRounds: number, maxReadCalls: number) => defaultLookupReserveTokens({ ...ORDINARY, maxRounds, maxReadCalls });

describe('fitLookupLimits: room for the lookups of a pass with wider limits', () => {
  test('the figures it builds on: 8 reads of 4000 tokens and 5 echoed rounds for the ordinary limits', () => {
    expect(ORDINARY_DERIVED).toBe(8 * 4000 + 5 * 1024);
    expect(derived(32, 128)).toBe(128 * 4000 + 31 * 1024);
  });

  test('no wider limits: the ordinary limits and the ordinary reserve, when it fits', () => {
    expect(fitLookupLimits({ roomTokens: 50_000, ordinary: ORDINARY, ordinaryReserveTokens: ORDINARY_DERIVED }))
      .toEqual({ maxRounds: 6, maxReadCalls: 8, lookupReserveTokens: ORDINARY_DERIVED });
    // Limits equal to the ordinary ones are not wider.
    expect(fitLookupLimits({ roomTokens: 50_000, ordinary: ORDINARY, ordinaryReserveTokens: ORDINARY_DERIVED, widened: { maxRounds: 6, maxReadCalls: 8 } }))
      .toEqual({ maxRounds: 6, maxReadCalls: 8, lookupReserveTokens: ORDINARY_DERIVED });
  });

  test('null when not even the ordinary reserve fits', () => {
    expect(fitLookupLimits({ roomTokens: ORDINARY_DERIVED - 1, ordinary: ORDINARY, ordinaryReserveTokens: ORDINARY_DERIVED })).toBeNull();
    expect(fitLookupLimits({ roomTokens: ORDINARY_DERIVED - 1, ordinary: ORDINARY, ordinaryReserveTokens: ORDINARY_DERIVED, widened: { maxRounds: 16, maxReadCalls: 64 } })).toBeNull();
    expect(fitLookupLimits({ roomTokens: -5, ordinary: ORDINARY, ordinaryReserveTokens: 0 })).toBeNull();
    expect(fitLookupLimits({ roomTokens: Number.NaN, ordinary: ORDINARY, ordinaryReserveTokens: 0 })).toBeNull();
  });

  test('the wider limits whole, with a reserve sized for them, when it fits', () => {
    const room = derived(16, 64);
    expect(fitLookupLimits({ roomTokens: room, ordinary: ORDINARY, ordinaryReserveTokens: ORDINARY_DERIVED, widened: { maxRounds: 16, maxReadCalls: 64 } }))
      .toEqual({ maxRounds: 16, maxReadCalls: 64, lookupReserveTokens: room });
  });

  test('less room: the largest step between the ordinary and the wider limits that fits, both grown together, marked as narrowed', () => {
    const widened = { maxRounds: 16, maxReadCalls: 64 };
    const fit = fitLookupLimits({ roomTokens: 100_000, ordinary: ORDINARY, ordinaryReserveTokens: ORDINARY_DERIVED, widened })!;
    expect(fit.narrowedFrom).toEqual(widened);
    expect(fit.lookupReserveTokens).toBe(derived(fit.maxRounds, fit.maxReadCalls));
    expect(fit.lookupReserveTokens).toBeLessThanOrEqual(100_000);
    // The next step up does not fit. Steps go by read calls here (56 extra reads, 10 extra rounds).
    const k = fit.maxReadCalls - 8;
    expect(derived(6 + Math.floor(((k + 1) * 10) / 56), 8 + k + 1)).toBeGreaterThan(100_000);
    expect(fit.maxReadCalls).toBeGreaterThan(8);
    expect(fit.maxReadCalls).toBeLessThan(64);
    expect(fit.maxRounds).toBeGreaterThanOrEqual(6);
    expect(fit.maxRounds).toBeLessThan(16);
  });

  test('room for the ordinary reserve only: the ordinary limits, marked as narrowed', () => {
    expect(fitLookupLimits({ roomTokens: ORDINARY_DERIVED + 100, ordinary: ORDINARY, ordinaryReserveTokens: ORDINARY_DERIVED, widened: { maxRounds: 16, maxReadCalls: 64 } }))
      .toEqual({ maxRounds: 6, maxReadCalls: 8, lookupReserveTokens: ORDINARY_DERIVED, narrowedFrom: { maxRounds: 16, maxReadCalls: 64 } });
  });

  test('an explicit ordinary reserve still holds for the ordinary part; the extra lookups add their derived cost on top', () => {
    const widened = { maxRounds: 16, maxReadCalls: 64 };
    const full = 10_000 + derived(16, 64) - ORDINARY_DERIVED;
    expect(fitLookupLimits({ roomTokens: full, ordinary: ORDINARY, ordinaryReserveTokens: 10_000, widened }))
      .toEqual({ maxRounds: 16, maxReadCalls: 64, lookupReserveTokens: full });
    expect(fitLookupLimits({ roomTokens: 10_000, ordinary: ORDINARY, ordinaryReserveTokens: 10_000, widened }))
      .toEqual({ maxRounds: 6, maxReadCalls: 8, lookupReserveTokens: 10_000, narrowedFrom: widened });
    expect(fitLookupLimits({ roomTokens: 9_999, ordinary: ORDINARY, ordinaryReserveTokens: 10_000, widened })).toBeNull();
  });

  test('only the rounds widened: the steps go by rounds', () => {
    const widened = { maxRounds: 12, maxReadCalls: 8 };
    const room = ORDINARY_DERIVED + 3 * 1024;
    expect(fitLookupLimits({ roomTokens: room, ordinary: ORDINARY, ordinaryReserveTokens: ORDINARY_DERIVED, widened }))
      .toEqual({ maxRounds: 9, maxReadCalls: 8, lookupReserveTokens: room, narrowedFrom: widened });
  });
});
