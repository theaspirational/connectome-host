/**
 * a Bundle Memory v1 automatic-start recipe whose
 * admission cap, floor(80% x agent.contextBudgetTokens), is not below the
 * ordinary room beside the reply (contextBudgetTokens - maxTokens) is refused
 * at start by the extension's recipe validator, naming both figures. Legacy Bundle Memory and recipes without a
 * configured budget are unaffected. Pure, offline.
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

describe('v1 admission cap vs the ordinary room at recipe load', () => {
  test('the 20k Pilot shape (maxTokens 16384) is refused with both figures', () => {
    let message = '';
    try {
      validateRecipe(recipe({ contextBudgetTokens: 20_000, maxTokens: 16_384 }, V1));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('the v1 admission cap 16000 (80% of agent.contextBudgetTokens 20000)');
    expect(message).toContain('is not below the ordinary room 3616 (agent.contextBudgetTokens 20000 - agent.maxTokens 16384)');
    // The Host default reply reserve (16384) counts when maxTokens is unset; an extension found by its path counts too.
    expect(() => validateRecipe(recipe({ contextBudgetTokens: 20_000 }, V1))).toThrow('ordinary room 3616');
    expect(() => validateRecipe(recipe({ contextBudgetTokens: 20_000, maxTokens: 16_384 }, V1, 'memory'))).toThrow('v1 admission cap 16000');
    // The configured hold is the one that counts, and it is named.
    expect(() => validateRecipe(recipe({ contextBudgetTokens: 100_000, maxTokens: 16_384 }, { ...V1, v1PressureHoldPercent: 83 }))).not.toThrow();
    expect(() => validateRecipe(recipe({ contextBudgetTokens: 100_000, maxTokens: 16_384 }, { ...V1, v1PressureHoldPercent: 84 })))
      .toThrow('the v1 admission cap 84000 (84% of agent.contextBudgetTokens 100000) is not below the ordinary room 83616');
    // Equal is refused: the cap must be below the room.
    expect(() => validateRecipe(recipe({ contextBudgetTokens: 10_000, maxTokens: 2_000 }, V1))).toThrow('cap 8000');
  });

  test('a cap below the room loads (50k / 8192), and so does every recipe without v1 automatic start or a configured budget', () => {
    expect(() => validateRecipe(recipe({ contextBudgetTokens: 50_000, maxTokens: 8_192 }, V1))).not.toThrow();
    expect(() => validateRecipe(recipe({ contextBudgetTokens: 10_000, maxTokens: 1_999 }, V1))).not.toThrow();
    for (const native of [undefined, { enabled: true }, { enabled: true, v1Window: true }, { ...V1, enabled: false },
      { ...V1, v1AutoStart: false }]) {
      expect(() => validateRecipe(recipe({ contextBudgetTokens: 20_000, maxTokens: 16_384 }, native))).not.toThrow();
    }
    expect(() => validateRecipe(recipe({ maxTokens: 16_384 }, V1))).not.toThrow();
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

  test('105k / maxTokens 16384 / Review ceiling 160k / lookup 10k loads (84000 + 2048 + 16384 + 10000 = 112432)', () => {
    expect(refusal(v1(AGENT, { reviewCeilingTokens: 160_000, lookupReserveTokens: 10_000 }))).toBe('');
    expect(v1ReviewRoom({ configuredLimitTokens: 105_000, maxTokens: 16_384, suffixReserveTokens: 2048, lookupReserveTokens: 10_000,
      reviewCeilingTokens: 160_000 })).toEqual({
      configuredLimitTokens: 105_000, admissionCapTokens: 84_000, suffixReserveTokens: 2048, outputReserveTokens: 16_384,
      responseAllowanceTokens: 16_384, lookupReserveTokens: 10_000, requiredTokens: 112_432, ceilingTokens: 160_000,
      ceilingSource: 'nativeReview.reviewCeilingTokens', fits: true,
    });
  });

  test('the too-tight 100k Review ceiling is refused, naming every figure; no provider capacity is asserted', () => {
    const message = refusal(v1(AGENT, { reviewCeilingTokens: 100_000, lookupReserveTokens: 10_000 }));
    expect(message).toContain('the v1 admission cap 84000 (80% of agent.contextBudgetTokens 105000)');
    expect(message).toContain('+ suffix reserve 2048 (nativeReview.suffixReserveTokens default)');
    expect(message).toContain('+ output reserve 16384 (the larger of nativeReview.outputReserveTokens unset and the request\'s reply allowance agent.maxTokens 16384)');
    expect(message).toContain('+ lookup reserve 10000 (nativeReview.lookupReserveTokens) = 112432');
    expect(message).toContain('exceeds the Review ceiling 100000 (nativeReview.reviewCeilingTokens) by 12432');
    expect(message).toContain('it asserts no provider capacity');
    expect(message).not.toMatch(/provider (accepts|supports|allows)|model limit|endpoint/i);
  });

  test('the room goes by the configured hold', () => {
    const at = (v1PressureHoldPercent: number) => refusal(v1(AGENT, { reviewCeilingTokens: 112_432, lookupReserveTokens: 10_000, v1PressureHoldPercent }));
    expect(at(80)).toBe('');
    expect(at(82)).toContain('the v1 admission cap 86100 (82% of agent.contextBudgetTokens 105000)');
    expect(at(60)).toBe('');
  });

  test('equality fits; one token over is refused', () => {
    expect(refusal(v1(AGENT, { reviewCeilingTokens: 112_432, lookupReserveTokens: 10_000 }))).toBe('');
    expect(refusal(v1(AGENT, { reviewCeilingTokens: 112_431, lookupReserveTokens: 10_000 }))).toContain('= 112432 exceeds the Review ceiling 112431');
  });

  test('defaults: the Host reply allowance, the effective output reserve, the derived lookup reserve, the configured limit as ceiling', () => {
    // maxTokens unset: the Host default reply allowance (16384) is the output reserve.
    expect(refusal(v1({ contextBudgetTokens: 105_000 }, { reviewCeilingTokens: 112_431, lookupReserveTokens: 10_000 })))
      .toContain('agent.maxTokens 16384) + lookup reserve 10000');
    // A configured output reserve below the allowance is raised to it; above it adds headroom.
    expect(refusal(v1(AGENT, { reviewCeilingTokens: 112_432, lookupReserveTokens: 10_000, outputReserveTokens: 1000 }))).toBe('');
    expect(refusal(v1(AGENT, { reviewCeilingTokens: 112_432, lookupReserveTokens: 10_000, outputReserveTokens: 16_385 })))
      .toContain('output reserve 16385 (the larger of nativeReview.outputReserveTokens 16385 and');
    // A configured suffix reserve counts in full.
    expect(refusal(v1(AGENT, { reviewCeilingTokens: 112_432, lookupReserveTokens: 10_000, suffixReserveTokens: 2049 })))
      .toContain('suffix reserve 2049 (nativeReview.suffixReserveTokens)');
    // lookupReserveTokens unset: derived from the Read-Before-Write caps, as the extension resolves it
    // (one search 2000 + one page 8000 / 2 + its step 1024 + the note of a fold 4000 = 11024 by default; 0 is an explicit value).
    const resolved = resolveBundleMemoryConfig({ bundlePath: '/tmp/b', dnaSha256: 'b'.repeat(64), readBeforeWrite: RBW,
      nativeReview: { ...V1 } }).nativeReview;
    expect(resolved.lookupReserveTokens).toBe(11_024);
    expect(resolved.suffixReserveTokens).toBe(2048);
    expect(refusal(v1(AGENT, { reviewCeilingTokens: 113_456 }))).toBe('');
    expect(refusal(v1(AGENT, { reviewCeilingTokens: 113_455 })))
      .toContain('+ lookup reserve 11024 (nativeReview.lookupReserveTokens, derived from the readBeforeWrite caps) = 113456');
    const caps = { enabled: true, maxQueryTokens: 1000, maxShowChars: 4000 };
    expect(resolveBundleMemoryConfig({ bundlePath: '/tmp/b', dnaSha256: 'b'.repeat(64), readBeforeWrite: caps,
      nativeReview: { ...V1 } }).nativeReview.lookupReserveTokens).toBe(1000 + 2000 + 1024 + 4000);
    expect(refusal(v1(AGENT, { reviewCeilingTokens: 84_000 + 2048 + 16_384 + 8024 }, caps))).toBe('');
    expect(refusal(v1(AGENT, { lookupReserveTokens: 0, reviewCeilingTokens: 102_431 }))).toContain('= 102432 exceeds');
    // No reviewCeilingTokens: the configured limit is the ceiling.
    expect(refusal(v1(AGENT, { lookupReserveTokens: 0 }))).toBe('');
    expect(refusal(v1(AGENT, {}))).toContain('exceeds the Review ceiling 105000 (agent.contextBudgetTokens) by 8456');
    // The compat fixture's live shape (100k, maxTokens 8192, lookup 0, no ceiling): 90240 <= 100000.
    expect(refusal(v1({ contextBudgetTokens: 100_000, maxTokens: 8192 }, { lookupReserveTokens: 0, v1PressureMaxAttempts: 3 }))).toBe('');
    // The runtime and the preflight use one output-reserve rule.
    expect(effectiveNativeOutputReserveTokens(undefined, 16_384)).toBe(16_384);
    expect(effectiveNativeOutputReserveTokens(1000, 16_384)).toBe(16_384);
    expect(effectiveNativeOutputReserveTokens(20_000, 16_384)).toBe(20_000);
    expect(effectiveNativeOutputReserveTokens(undefined, undefined)).toBe(4096);
    expect(v1ReviewRoom({ configuredLimitTokens: 99_999, maxTokens: 1, suffixReserveTokens: 1, lookupReserveTokens: 0 }).admissionCapTokens)
      .toBe(v1OrdinaryAdmissionCap(99_999));
  });

  test('the late-only ceiling may be smaller than the ordinary Review room, and neither tightens nor eases this check', () => {
    const late = { v1Timeline: true, v1GapReview: true, v1GapReviewProvider: 'openrouter', v1GapReviewModel: 'm' };
    for (const [contextBudgetTokens, shared, small] of [[200_000, 300_000, 128_000], [85_000, 130_000, 32_000]] as const) {
      const agent = { contextBudgetTokens, maxTokens: 16_000 };
      expect(refusal(v1(agent, { ...late, reviewCeilingTokens: small }))).toContain(`exceeds the Review ceiling ${small}`);
      expect(refusal(v1(agent, { ...late, reviewCeilingTokens: shared, v1GapReviewCeilingTokens: small }))).toBe('');
      const tight = refusal(v1(agent, { ...late, reviewCeilingTokens: small }));
      expect(refusal(v1(agent, { ...late, reviewCeilingTokens: small, v1GapReviewCeilingTokens: 900_000 }))).toBe(tight);
    }
  });

  test('unaffected: legacy and non-automatic native Review, no configured budget, and figures the extension itself refuses', () => {
    const tight = { reviewCeilingTokens: 50_000, lookupReserveTokens: 10_000 };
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
