// Recipe options the Host no longer has: an older recipe that still writes one with the value that meant
// "off" keeps loading (the option is ignored); one that asks for the removed behaviour is refused.
import './bundle-memory-host.js';
import { describe, expect, test } from 'bun:test';
import { refuseRemovedReviewModes, resolveBundleMemoryConfig, retiredLimitsOf } from '../extensions/bundle-memory/types.js';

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

  test('v1GapCoreReview: false and null are accepted and ignored; true is refused', () => {
    const late = { v1Timeline: true, v1GapReview: true };
    expect(native({ ...late, v1GapCoreReview: false }).nativeReview).toEqual(native(late).nativeReview);
    expect(native({ ...late, v1GapCoreReview: null }).nativeReview).toEqual(native(late).nativeReview);
    expect(() => native({ ...late, v1GapCoreReview: true })).toThrow(/nativeReview\.v1GapCoreReview was removed/);
  });

  test('v1EarlyStartFraction and v1CarryTurnsFraction: null is accepted and ignored; a value is refused, naming the percent', () => {
    expect(native({ v1EarlyStartFraction: null, v1CarryTurnsFraction: null }).nativeReview).toEqual(native({}).nativeReview);
    expect(() => native({ v1CarryTurnsFraction: 0.1 })).toThrow('nativeReview.v1CarryTurnsFraction was removed: write v1CarryTurnsPercent: 10');
    expect(() => native({ v1EarlyStartFraction: 0.3 })).toThrow('nativeReview.v1EarlyStartFraction was removed: write v1EarlyStartPercent: 30');
  });
});

describe('retired top-level options', () => {
  test('dnaPath, coreDir and notesDir are accepted only as the fixed directories, which the resolved config no longer names', () => {
    const resolved = resolveBundleMemoryConfig({ ...base, dnaPath: 'dna', coreDir: 'core', notesDir: 'notes' }) as unknown as Record<string, unknown>;
    expect(resolved).toEqual(resolveBundleMemoryConfig(base) as unknown as Record<string, unknown>);
    for (const key of ['dnaPath', 'coreDir', 'notesDir']) expect(key in resolved).toBe(false);
    expect(() => resolveBundleMemoryConfig({ ...base, coreDir: 'memory' })).toThrow('bundle-memory coreDir was removed: the bundle\'s directory is always "core"');
    expect(() => resolveBundleMemoryConfig({ ...base, dnaPath: 'genes' })).toThrow('bundle-memory dnaPath was removed');
    expect(() => resolveBundleMemoryConfig({ ...base, notesDir: 'notes/' })).toThrow('bundle-memory notesDir was removed');
  });
});

describe('retired top-level options: proactiveReview', () => {
  test('false, null or a configuration that is not enabled is accepted and ignored; enabled is refused', () => {
    const plain = resolveBundleMemoryConfig(base);
    for (const off of [false, null, {}, { enabled: false }, { enabled: false, pressureRatio: 0.7, idleDelayMs: 60_000 }]) {
      expect(resolveBundleMemoryConfig({ ...base, proactiveReview: off })).toEqual(plain);
    }
    expect('proactiveReview' in (plain as unknown as Record<string, unknown>)).toBe(false);
    expect(() => resolveBundleMemoryConfig({ ...base, proactiveReview: { enabled: true, idleDelayMs: 60_000 } }))
      .toThrow('bundle-memory proactiveReview was removed');
    expect(() => resolveBundleMemoryConfig({ ...base, proactiveReview: true })).toThrow('bundle-memory proactiveReview was removed');
  });
});

describe('retired limits of a Review pass', () => {
  test('a recipe that still counts rounds, reads or folds loads as without them, whatever the value, and each is named to the operator', () => {
    const old = {
      ...base,
      readBeforeWrite: { enabled: true, maxReadCalls: 0, maxRounds: 'six' },
      nativeReview: {
        enabled: true, v1Window: true, v1AutoStart: true,
        v1IdleReview: { maxPlanUpdates: 8, maxRounds: 999, maxReadCalls: null, maxShowChars: 99 }, compaction: { maxCompactions: 3 },
      },
    };
    const plain = { ...base, nativeReview: { ...old.nativeReview, v1IdleReview: { maxPlanUpdates: 8 }, compaction: {} } };
    expect(resolveBundleMemoryConfig(old)).toEqual(resolveBundleMemoryConfig(plain));
    expect(retiredLimitsOf(old)).toEqual([
      'readBeforeWrite.maxReadCalls', 'readBeforeWrite.maxRounds', 'nativeReview.v1IdleReview.maxReadCalls',
      'nativeReview.v1IdleReview.maxRounds', 'nativeReview.v1IdleReview.maxShowChars', 'nativeReview.compaction.maxCompactions',
    ]);
    expect(retiredLimitsOf(plain)).toEqual([]);
    expect(retiredLimitsOf({ ...base, readBeforeWrite: false, nativeReview: null })).toEqual([]);
  });

  test('a pass folds its older rounds unless the recipe says enabled: false', () => {
    expect(native({}).nativeReview.compaction).toEqual({ triggerFraction: 0.85, keepRecentRounds: 2, summaryMaxTokens: 16_000, mode: 'model' });
    expect(native({ compaction: { enabled: false } }).nativeReview.compaction).toBeUndefined();
  });
});

describe('retired Review texts', () => {
  test('the Gap Review with core: a recipe text for one of its keys is accepted and ignored', () => {
    const resolved = resolveBundleMemoryConfig({ ...base, prompts: { lateCore: { check: 'old text' }, gap: { deferQuestion: 'old?' } } });
    expect(resolved.prompts).toBeUndefined();
  });
});

describe('removed Review modes', () => {
  test('a recipe without Read-Before-Write is refused where it becomes a running extension', () => {
    for (const readBeforeWrite of [undefined, false, { enabled: false }]) {
      const resolved = resolveBundleMemoryConfig({ ...base, readBeforeWrite });
      expect(() => refuseRemovedReviewModes(resolved)).toThrow('bundle-memory requires readBeforeWrite.enabled: true (the one-shot Memory Review was removed)');
    }
  });
});

describe('retired top-level options: the old rollover', () => {
  test('each is accepted only with its old off or default value, and is not in the resolved config', () => {
    const plain = resolveBundleMemoryConfig(base);
    const old = resolveBundleMemoryConfig({
      ...base, rolloverKeepRatio: 0.5, autoReviewOnBlockedRollover: false, rolloverAlertKind: 'bundle-rollover-blocked',
    });
    expect(old).toEqual(plain);
    for (const key of ['rolloverKeepRatio', 'autoReviewOnBlockedRollover', 'rolloverAlertKind']) {
      expect(key in (plain as unknown as Record<string, unknown>)).toBe(false);
    }
    expect(() => resolveBundleMemoryConfig({ ...base, rolloverKeepRatio: 0.3 })).toThrow('bundle-memory rolloverKeepRatio was removed');
    expect(() => resolveBundleMemoryConfig({ ...base, autoReviewOnBlockedRollover: true }))
      .toThrow('bundle-memory autoReviewOnBlockedRollover was removed');
    expect(() => resolveBundleMemoryConfig({ ...base, rolloverAlertKind: 'custom-kind' })).toThrow('bundle-memory rolloverAlertKind was removed');
  });
});

describe('removed Review modes: only the native v1 Review or the Pilot itinerary', () => {
  test('native v1 with its automatic start passes', () => {
    expect(() => refuseRemovedReviewModes(native({}))).not.toThrow();
  });

  test('no native Review, or a native Review without the v1 window and its automatic start, is refused', () => {
    expect(() => refuseRemovedReviewModes(resolveBundleMemoryConfig(base)))
      .toThrow('bundle-memory requires nativeReview.enabled: true with v1Window: true and v1AutoStart: true');
    expect(() => refuseRemovedReviewModes(resolveBundleMemoryConfig({ ...base, nativeReview: { enabled: true } })))
      .toThrow('bundle-memory nativeReview requires v1Window: true and v1AutoStart: true');
    expect(() => refuseRemovedReviewModes(resolveBundleMemoryConfig({ ...base, nativeReview: { enabled: true, v1Window: true } })))
      .toThrow('bundle-memory nativeReview requires v1Window: true and v1AutoStart: true');
  });

  test('the Pilot itinerary (outside the v1 window) passes', () => {
    const pilot = resolveBundleMemoryConfig({ ...base, nativeReview: { enabled: true, pilotItinerary: true } });
    expect(() => refuseRemovedReviewModes(pilot)).not.toThrow();
  });
});
