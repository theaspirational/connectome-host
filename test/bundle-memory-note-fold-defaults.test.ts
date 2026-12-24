// The effective nativeReview.maxNoteBytes and v1IdleReview.fold of a recipe that omits them, and what the defaults
// must not do: turn on a feature the recipe leaves off or absent, or loosen a refusal. No framework needed.
import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_MAX_NOTE_BYTES, MAX_NOTE_BYTES, MIN_NOTE_BYTES, refuseRemovedReviewModes, resolveBundleMemoryConfig,
} from '../extensions/bundle-memory/types.js';

const base = { bundlePath: '/tmp/fictional-bundle', dnaSha256: 'a'.repeat(64), readBeforeWrite: { enabled: true } };
const V1 = { enabled: true, v1Window: true, v1AutoStart: true };
const FILES = { ...V1, v1Timeline: true, v1TimelineFiles: true };
const IDLE = { maxPlanUpdates: 6 };
/** As the start and the preflight admit a recipe: resolved, then checked for removed Review modes. */
const admit = (nativeReview?: unknown) => {
  const resolved = resolveBundleMemoryConfig({ ...base, ...(nativeReview !== undefined ? { nativeReview } : {}) });
  refuseRemovedReviewModes(resolved);
  return resolved.nativeReview;
};
const resolveOnly = (nativeReview?: unknown) =>
  resolveBundleMemoryConfig({ ...base, ...(nativeReview !== undefined ? { nativeReview } : {}) }).nativeReview;

describe('nativeReview.maxNoteBytes and v1IdleReview.fold when omitted', () => {
  test('both omitted, Idle Review and timeline files on: 8192 bytes and fold', () => {
    expect(DEFAULT_MAX_NOTE_BYTES).toBe(8192);
    const native = admit({ ...FILES, v1IdleReview: IDLE });
    expect(native.maxNoteBytes).toBe(8192);
    expect(native.v1IdleReview?.fold).toBe(true);
    // The same configuration as one that writes both out.
    expect(native).toEqual(admit({ ...FILES, maxNoteBytes: 8192, v1IdleReview: { ...IDLE, fold: true } }));
    // An undefined value is an omitted one.
    expect(admit({ ...FILES, maxNoteBytes: undefined, v1IdleReview: { ...IDLE, fold: undefined } })).toEqual(native);
  });

  test('each option set beside the other omitted keeps its own value', () => {
    for (const limit of [MIN_NOTE_BYTES, 4096, 8193, MAX_NOTE_BYTES]) {
      const native = admit({ ...FILES, maxNoteBytes: limit, v1IdleReview: IDLE });
      expect([native.maxNoteBytes, native.v1IdleReview?.fold]).toEqual([limit, true]);
    }
    const off = admit({ ...FILES, v1IdleReview: { ...IDLE, fold: false } });
    expect(off.maxNoteBytes).toBe(8192);
    expect(off.v1IdleReview).toBeDefined();
    expect(off.v1IdleReview).not.toHaveProperty('fold');
    // fold: false alone is still a set option.
    expect(admit({ ...FILES, v1IdleReview: { fold: false } }).v1IdleReview).not.toHaveProperty('fold');
  });

  test('no Idle Review: timeline files alone get no Idle Review and no fold', () => {
    for (const native of [admit(V1), admit(FILES)]) {
      expect(native).not.toHaveProperty('v1IdleReview');
      expect(native.maxNoteBytes).toBe(8192);
    }
    expect(admit(V1)).not.toHaveProperty('v1TimelineFiles');
  });

  test('Idle Review without timeline files: no fold and no timeline files', () => {
    for (const extra of [{}, { v1Timeline: true }, { v1Timeline: true, v1TimelineFiles: false }]) {
      const native = admit({ ...V1, ...extra, v1IdleReview: IDLE });
      expect(native.v1IdleReview).toBeDefined();
      expect(native.v1IdleReview).not.toHaveProperty('fold');
      expect(native).not.toHaveProperty('v1TimelineFiles');
      expect(() => admit({ ...V1, ...extra, v1IdleReview: { ...IDLE, fold: true } })).toThrow('v1IdleReview.fold requires v1TimelineFiles: true');
    }
  });

  test('a disabled or absent nativeReview stays exactly as it was, whatever else it carries', () => {
    const disabled = resolveOnly(false);
    expect(disabled.enabled).toBe(false);
    for (const key of ['maxNoteBytes', 'v1IdleReview', 'v1TimelineFiles']) expect(disabled).not.toHaveProperty(key);
    for (const raw of [undefined, {}, { ...FILES, enabled: false, v1IdleReview: IDLE }, { ...FILES, enabled: undefined, v1IdleReview: IDLE }]) {
      expect(resolveOnly(raw)).toEqual(disabled);
    }
  });

  test('legacy profiles: Review without v1Window gets the limit and nothing else; the pilot itinerary, which has no limit, reports none', () => {
    const legacy = resolveOnly({ enabled: true });
    expect(legacy.maxNoteBytes).toBe(8192);
    for (const key of ['v1Window', 'v1AutoStart', 'v1IdleReview', 'v1TimelineFiles']) expect(legacy).not.toHaveProperty(key);
    expect(() => admit({ enabled: true })).toThrow('nativeReview requires v1Window: true and v1AutoStart: true');
    expect(resolveOnly({ enabled: true, pilotItinerary: true })).not.toHaveProperty('maxNoteBytes');
    expect(resolveOnly({ enabled: true, pilotItinerary: true, maxNoteBytes: 4096 }).maxNoteBytes).toBe(4096);
  });

  test('invalid values are refused as before, not replaced by a default', () => {
    for (const bad of [0, 511, MAX_NOTE_BYTES + 1, 4096.5, '4096', null, false]) {
      expect(() => admit({ ...FILES, maxNoteBytes: bad, v1IdleReview: IDLE })).toThrow('nativeReview.maxNoteBytes must be an integer from 512 to 262144');
    }
    for (const bad of ['true', 1, 0, null, {}]) {
      expect(() => admit({ ...FILES, v1IdleReview: { ...IDLE, fold: bad } })).toThrow('v1IdleReview.fold must be a boolean');
    }
    // The fold default does not make an empty Idle Review a configured one.
    for (const empty of [{}, { fold: undefined }, { quietHours: null }]) {
      expect(() => admit({ ...FILES, v1IdleReview: empty })).toThrow('v1IdleReview must set at least one of');
    }
  });
});
