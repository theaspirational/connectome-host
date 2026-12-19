// Recipe options the Host no longer has: an older recipe that still writes one with the value that meant
// "off" keeps loading (the option is ignored); one that asks for the removed behaviour is refused.
import { describe, expect, test } from 'bun:test';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/types.js';

const base = {
  bundlePath: '/tmp/fictional-bundle',
  dnaSha256: 'a'.repeat(64),
  readBeforeWrite: { enabled: true },
};
const native = (extra: Record<string, unknown>) =>
  resolveBundleMemoryConfig({ ...base, nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, ...extra } });

describe('retired nativeReview options', () => {
  test('signedThinkingWitness: false is accepted and ignored; true is refused', () => {
    expect(native({ signedThinkingWitness: false }).nativeReview).toEqual(native({}).nativeReview);
    expect(() => native({ signedThinkingWitness: true })).toThrow(/nativeReview\.signedThinkingWitness was removed/);
    expect(() => native({ signedThinkingWitness: 'yes' })).toThrow(/nativeReview\.signedThinkingWitness was removed/);
  });

  test('v1EarlyStartFraction and v1CarryTurnsFraction: null is accepted and ignored; a value is refused, naming the percent', () => {
    expect(native({ v1EarlyStartFraction: null, v1CarryTurnsFraction: null }).nativeReview).toEqual(native({}).nativeReview);
    expect(() => native({ v1CarryTurnsFraction: 0.1 })).toThrow('nativeReview.v1CarryTurnsFraction was removed: write v1CarryTurnsPercent: 10');
    expect(() => native({ v1EarlyStartFraction: 0.3 })).toThrow('nativeReview.v1EarlyStartFraction was removed: write v1EarlyStartPercent: 30');
  });
});
