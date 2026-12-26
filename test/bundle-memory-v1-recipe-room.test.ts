/**
 * The start checks of a Bundle Memory v1 automatic-start recipe: the hold, which the Host computes from the agent's own
 * figures (v1OrdinaryAdmissionCap), leaves a conversation room, both starts of a Review lie below it, and a Review ceiling
 * of its own holds a Review of a window at it. Legacy Bundle Memory and recipes without a configured budget are unaffected.
 * Pure, offline.
 */
import { bundleMemoryStartFault } from './bundle-memory-host.js';
import { describe, expect, test } from 'bun:test';
import { validateRecipe as validateShape } from '../src/recipe.js';

/** The recipe as the host takes it at start: its own checks, then the extension's recipe validator under its entry's name. */
function validateRecipe(raw: unknown) {
  const recipe = validateShape(raw);
  const name = Object.keys(recipe.extensions ?? {})[0] ?? 'bundle-memory';
  const fault = bundleMemoryStartFault(recipe, undefined, undefined, name);
  if (fault !== undefined) throw new Error(fault);
  return recipe;
}
import { effectiveNativeOutputReserveTokens, v1ReviewRoom } from '../extensions/bundle-memory/review-room.js';
import { resolveBundleMemoryConfig, v1OrdinaryAdmissionCap } from '../extensions/bundle-memory/types.js';

function recipe(agent: Record<string, unknown>, nativeReview: Record<string, unknown> | undefined, key = 'bundle-memory') {
  return {
    name: 'v1-room',
    agent: { name: 'Resident', model: 'claude-sonnet-4-6', systemPrompt: '', strategy: { type: 'bundle-memory' }, ...agent },
    modules: { workspace: false },
    extensions: {
      [key]: {
        kind: 'strategy',
        path: key === 'bundle-memory' ? './extensions/bundle-memory/index.ts' : '/opt/fork/bundle-memory/index.ts',
        config: { bundlePath: '/tmp/bundle', dnaSha256: 'b'.repeat(64), ...(nativeReview ? { nativeReview } : {}) },
      },
    },
  };
}
const V1 = { enabled: true, v1Window: true, v1AutoStart: true };

describe('the hold at recipe load', () => {
  const load = (agent: Record<string, unknown>, native: Record<string, unknown> | undefined, key?: string) => () => validateRecipe(recipe(agent, native, key));
  const SNAPSHOT = { ...V1, cacheTtlMs: 3_600_000, cacheTtlMarginMs: 900_000, v1EarlyStartPercent: 50, v1EarlyIdleMs: 60_000, v1Snapshot: true, reviewCeilingTokens: 1_000_000 };

  test('a longer reply only lowers it: 160k with a reply of 32000 loads, and so does every size that leaves both starts below it', () => {
    expect(load({ contextBudgetTokens: 160_000, maxTokens: 16_384 }, SNAPSHOT)).not.toThrow();
    // Refused before the hold was computed: 80% of 160000 is not below 160000 - 32000.
    expect(load({ contextBudgetTokens: 160_000, maxTokens: 32_000 }, SNAPSHOT)).not.toThrow();
    expect(load({ contextBudgetTokens: 47_000, maxTokens: 16_384 }, SNAPSHOT)).not.toThrow();
    expect(load({ contextBudgetTokens: 20_000, maxTokens: 16_384 }, { ...V1, reviewCeilingTokens: 100_000 })).not.toThrow();
  });

  test('a start that is not below it is refused, with the figures and what to change', () => {
    // 60% of 40000 is 24000; the hold is 40000 - 16384 - 2000.
    expect(load({ contextBudgetTokens: 40_000, maxTokens: 16_384 }, SNAPSHOT)).toThrow(
      'nativeReview.v1PressureStartPercent: 60% (the default) of the conversation, 24000 tokens, is not below the hold');
    expect(load({ contextBudgetTokens: 40_000, maxTokens: 16_384 }, SNAPSHOT)).toThrow(
      'a message waits for the Review from 21616 tokens (computed: agent.contextBudgetTokens 40000 less agent.maxTokens 16384 and what is kept free beside them)');
    expect(load({ contextBudgetTokens: 160_000, maxTokens: 16_384 }, { ...SNAPSHOT, v1PressureStartPercent: 85 })).toThrow('v1PressureStartPercent: 85% of the conversation, 136000 tokens');
    expect(load({ contextBudgetTokens: 160_000, maxTokens: 16_384 }, { ...SNAPSHOT, v1PressureStartPercent: 84 })).not.toThrow();
    // Without the background start the early one still has to lie below it.
    const { v1Snapshot: _, ...early } = SNAPSHOT;
    expect(load({ contextBudgetTokens: 40_000, maxTokens: 16_384 }, { ...early, v1EarlyStartPercent: 54 })).not.toThrow();
    expect(load({ contextBudgetTokens: 40_000, maxTokens: 16_384 }, { ...early, v1EarlyStartPercent: 55 })).toThrow('v1EarlyStartPercent: 55% of the conversation, 22000 tokens');
  });

  test('no room for a conversation at all is refused; the Host default reply counts when maxTokens is unset, and an extension found by its path counts too', () => {
    expect(load({ contextBudgetTokens: 16_000, maxTokens: 16_384 }, V1)).toThrow('there is no room for a conversation');
    expect(load({ contextBudgetTokens: 16_000 }, V1)).toThrow('less agent.maxTokens 16384');
    expect(load({ contextBudgetTokens: 16_000, maxTokens: 16_384 }, V1, 'memory')).toThrow('there is no room for a conversation');
  });

  test('every recipe without v1 automatic start or a configured budget loads', () => {
    for (const native of [undefined, { enabled: true }, { enabled: true, v1Window: true }, { ...V1, enabled: false }, { ...V1, v1AutoStart: false }]) {
      expect(load({ contextBudgetTokens: 16_000, maxTokens: 16_384 }, native)).not.toThrow();
    }
    expect(load({ maxTokens: 16_384 }, V1)).not.toThrow();
  });
});

/**
 * the Review of a window at the v1 admission cap,
 * with every reserve the native pass holds, must fit the effective local
 * Review ceiling: cap + suffix + output (at least the request's reply
 * allowance) + lookup <= reviewCeilingTokens (else contextBudgetTokens).
 */
describe('v1 admission cap plus Review reserves vs the Review ceiling at recipe load', () => {
  const RBW = { enabled: true };
  function v1(agent: Record<string, unknown>, nativeReview: Record<string, unknown>, readBeforeWrite: Record<string, unknown> | false = RBW) {
    const r = recipe(agent, { ...V1, ...nativeReview });
    if (readBeforeWrite) (r.extensions['bundle-memory'].config as Record<string, unknown>).readBeforeWrite = readBeforeWrite;
    return r;
  }
  const refusal = (r: unknown): string => {
    try {
      validateRecipe(r);
    } catch (err) {
      return (err as Error).message;
    }
    return '';
  };
  const AGENT = { contextBudgetTokens: 105_000, maxTokens: 16_384 };

  /** Without parts of a long window (window-compaction.ts) the Review has to hold it whole. */
  const WHOLE = { compaction: { enabled: false } };

  test('105k / maxTokens 16384 / Review ceiling 160k / lookup 10k loads (83366 + 2048 + 16384 + 10000 = 111798)', () => {
    expect(refusal(v1(AGENT, { ...WHOLE, reviewCeilingTokens: 160_000, lookupReserveTokens: 10_000 }))).toBe('');
    expect(v1ReviewRoom({ configuredLimitTokens: 105_000, maxTokens: 16_384, suffixReserveTokens: 2048, lookupReserveTokens: 10_000,
      reviewCeilingTokens: 160_000 })).toEqual({
      configuredLimitTokens: 105_000, admissionCapTokens: 83_366, suffixReserveTokens: 2048, outputReserveTokens: 16_384,
      responseAllowanceTokens: 16_384, lookupReserveTokens: 10_000, requiredTokens: 111_798, ceilingTokens: 160_000,
      ceilingSource: 'nativeReview.reviewCeilingTokens', fits: true,
    });
  });

  test('a ceiling below the limit that cannot hold the window is refused where it is not read in parts, naming every figure; no provider capacity is asserted', () => {
    const tight = { reviewCeilingTokens: 100_000, lookupReserveTokens: 10_000 };
    for (const compaction of [{ enabled: false }, { mode: 'ledger' }]) {
      const message = refusal(v1(AGENT, { ...tight, compaction }));
      // The hold is computed for a Review inside the limit: 105000 - 2048 - 10000 - 16384.
      expect(message).toContain('a message waits for the Review from 76568 tokens (computed from agent.contextBudgetTokens 105000 and agent.maxTokens 16384)');
      expect(message).toContain('+ suffix reserve 2048 (nativeReview.suffixReserveTokens default)');
      expect(message).toContain('+ output reserve 16384 (the larger of nativeReview.outputReserveTokens unset and the request\'s reply allowance agent.maxTokens 16384)');
      expect(message).toContain('+ lookup reserve 10000 (nativeReview.lookupReserveTokens) = 105000');
      expect(message).toContain('exceeds the Review ceiling 100000 (nativeReview.reviewCeilingTokens) by 5000');
      expect(message).toContain('it asserts no provider capacity');
      expect(message).not.toMatch(/provider (accepts|supports|allows)|model limit|endpoint/i);
    }
    expect(refusal(v1(AGENT, tight))).toBe('');
    // Equality fits; one token under is refused.
    expect(refusal(v1(AGENT, { ...WHOLE, ...tight, reviewCeilingTokens: 105_000 }))).toBe('');
    expect(refusal(v1(AGENT, { ...WHOLE, ...tight, reviewCeilingTokens: 104_999 }))).toContain('= 105000 exceeds the Review ceiling 104999');
  });

  test('without a ceiling, or with one at the limit or over it, a recipe is never refused for the room of its Review', () => {
    // The first figures loaded in every release; 160000 with the derived lookup reserve is the usual agent without the template's ceiling.
    for (const [contextBudgetTokens, maxTokens] of [[100_000, 8192], [105_000, 16_384], [160_000, 16_384], [200_000, 32_000]] as const) {
      for (const reviewCeilingTokens of [undefined, contextBudgetTokens, contextBudgetTokens + 1_000, 1_000_000]) {
        expect(refusal(v1({ contextBudgetTokens, maxTokens }, { ...WHOLE, ...(reviewCeilingTokens ? { reviewCeilingTokens } : {}) }))).toBe('');
      }
    }
  });

  test('defaults: the Host reply allowance, the effective output reserve, the derived lookup reserve', () => {
    const under = { ...WHOLE, reviewCeilingTokens: 104_999 };
    // maxTokens unset: the Host default reply allowance (16384) is the output reserve.
    expect(refusal(v1({ contextBudgetTokens: 105_000 }, { ...under, lookupReserveTokens: 10_000 })))
      .toContain('agent.maxTokens 16384) + lookup reserve 10000');
    // A configured output reserve below the allowance is raised to it; above it adds headroom. A suffix reserve counts in full.
    expect(refusal(v1(AGENT, { ...under, lookupReserveTokens: 10_000, outputReserveTokens: 1000 }))).toContain('output reserve 16384');
    expect(refusal(v1(AGENT, { ...under, lookupReserveTokens: 10_000, outputReserveTokens: 16_385 })))
      .toContain('output reserve 16385 (the larger of nativeReview.outputReserveTokens 16385 and');
    expect(refusal(v1(AGENT, { ...under, lookupReserveTokens: 10_000, suffixReserveTokens: 2049 })))
      .toContain('suffix reserve 2049 (nativeReview.suffixReserveTokens)');
    // lookupReserveTokens unset: derived from the Read-Before-Write caps, as the extension resolves it
    // (one search 2000 + one page 32000 / 2 + its step 1024 + the note of a fold 4000 = 23024 by default; 0 is an explicit value).
    const resolved = resolveBundleMemoryConfig({ bundlePath: '/tmp/b', dnaSha256: 'b'.repeat(64), readBeforeWrite: RBW,
      nativeReview: { ...V1 } }).nativeReview;
    expect(resolved.lookupReserveTokens).toBe(23_024);
    expect(resolved.suffixReserveTokens).toBe(2048);
    expect(refusal(v1(AGENT, under))).toContain('+ lookup reserve 23024 (nativeReview.lookupReserveTokens, derived from the readBeforeWrite caps) = 105000');
    const caps = { enabled: true, maxQueryTokens: 1000, maxShowChars: 4000 };
    expect(resolveBundleMemoryConfig({ bundlePath: '/tmp/b', dnaSha256: 'b'.repeat(64), readBeforeWrite: caps,
      nativeReview: { ...V1 } }).nativeReview.lookupReserveTokens).toBe(1000 + 2000 + 1024 + 4000);
    expect(refusal(v1(AGENT, under, caps))).toContain('+ lookup reserve 8024');
    expect(refusal(v1(AGENT, { ...WHOLE, lookupReserveTokens: 0, reviewCeilingTokens: 101_000 }))).toContain('lookup reserve 0');
    // The runtime and the preflight use one output-reserve rule.
    expect(effectiveNativeOutputReserveTokens(undefined, 16_384)).toBe(16_384);
    expect(effectiveNativeOutputReserveTokens(1000, 16_384)).toBe(16_384);
    expect(effectiveNativeOutputReserveTokens(20_000, 16_384)).toBe(20_000);
    expect(effectiveNativeOutputReserveTokens(undefined, undefined)).toBe(4096);
    const input = { configuredLimitTokens: 99_999, maxTokens: 1, suffixReserveTokens: 1, lookupReserveTokens: 0 };
    expect(v1ReviewRoom(input).admissionCapTokens).toBe(v1OrdinaryAdmissionCap(input));
  });

  test('the late-only ceiling may be smaller than the ordinary Review room, and neither tightens nor eases this check', () => {
    const late = { ...WHOLE, v1Timeline: true, v1GapReview: true, v1GapReviewProvider: 'openrouter', v1GapReviewModel: 'm' };
    for (const [contextBudgetTokens, shared, small] of [[200_000, 300_000, 128_000], [85_000, 130_000, 32_000]] as const) {
      const agent = { contextBudgetTokens, maxTokens: 16_000 };
      expect(refusal(v1(agent, { ...late, reviewCeilingTokens: small }))).toContain(`exceeds the Review ceiling ${small}`);
      expect(refusal(v1(agent, { ...late, reviewCeilingTokens: shared, v1GapReviewCeilingTokens: small }))).toBe('');
      const tight = refusal(v1(agent, { ...late, reviewCeilingTokens: small }));
      expect(refusal(v1(agent, { ...late, reviewCeilingTokens: small, v1GapReviewCeilingTokens: 900_000 }))).toBe(tight);
    }
  });

  test('unaffected: legacy and non-automatic native Review, no configured budget, and figures the extension itself refuses', () => {
    const tight = { ...WHOLE, reviewCeilingTokens: 50_000, lookupReserveTokens: 10_000 };
    for (const native of [undefined, { enabled: true, ...tight }, { enabled: true, v1Window: true, ...tight },
      { ...V1, enabled: false, ...tight }, { ...V1, v1AutoStart: false, ...tight }]) {
      const r = recipe(AGENT, native);
      (r.extensions['bundle-memory'].config as Record<string, unknown>).readBeforeWrite = RBW;
      expect(refusal(r)).toBe('');
    }
    expect(refusal(v1({ maxTokens: 16_384 }, tight))).toBe('');
    // nativeReview without Read-Before-Write, or an unreadable figure: the extension's own refusal, not this one.
    expect(refusal(v1(AGENT, tight, false))).toBe('');
    expect(refusal(v1(AGENT, { ...tight, reviewCeilingTokens: 'big' }))).toBe('');
    expect(refusal(v1(AGENT, { ...tight, lookupReserveTokens: -1 }))).toBe('');
    expect(refusal(v1(AGENT, { reviewCeilingTokens: 50_000 }, { enabled: true, maxShowChars: 1.5 }))).toBe('');
    // An extension found by its path is checked too.
    const byPath = recipe(AGENT, { ...V1, ...tight }, 'memory');
    (byPath.extensions.memory.config as Record<string, unknown>).readBeforeWrite = RBW;
    expect(refusal(byPath)).toContain('exceeds the Review ceiling 50000');
  });
});
