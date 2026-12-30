/**
 * The agent's context in two numbers (agent.contextSoftLimit, agent.contextHardLimit), the model's own limit above them and the
 * person's permission to pass the hard one: what a recipe may say, what every other figure of the Host becomes, and that a recipe
 * from before them loads as it did. Pure, offline.
 */
import { describe, expect, test } from 'bun:test';
import { bundleMemoryStartFault } from './bundle-memory-host.js';
import { contextLimitsOf, pastHardLimit, softLimitUnder } from '../extensions/bundle-memory/context-limits.js';
import { v1OrdinaryAdmissionCap, v1Starts } from '../extensions/bundle-memory/review-room.js';
import { limitsAt } from '../src/context-limits.js';
import { checkRecipe, validateRecipe } from '../src/recipe-schema.js';

const REVIEW = { enabled: true, v1Window: true, v1AutoStart: true, v1Snapshot: true, cacheTtlMs: 3_600_000, cacheTtlMarginMs: 900_000, v1EarlyIdleMs: 60_000 };
const recipe = (agent: Record<string, unknown>, nativeReview: Record<string, unknown> = REVIEW) => ({
  name: 'limits',
  agent: { name: 'Resident', provider: 'openai-codex', model: 'gpt-6.3-astra', systemPrompt: '', maxTokens: 16_384, strategy: { type: 'bundle-memory' }, ...agent },
  modules: { workspace: false },
  extensions: { 'bundle-memory': { kind: 'strategy', path: './extensions/bundle-memory/index.ts', config: { bundlePath: '/tmp/bundle', dnaSha256: 'b'.repeat(64), nativeReview } } },
});
/** Every figure that the Host takes from a recipe's limits. */
function figures(agent: Record<string, unknown>, nativeReview: Record<string, unknown> = REVIEW) {
  const read = validateRecipe(recipe(agent, nativeReview));
  const fault = bundleMemoryStartFault(read);
  if (fault !== undefined) throw new Error(fault);
  const limits = contextLimitsOf(read.agent as never);
  const hard = read.agent.contextBudgetTokens as number;
  const past = (nativeReview.reviewCeilingTokens as number | undefined) ?? pastHardLimit(limits, hard);
  return {
    ...v1Starts({ limitTokens: hard, ...(limits ? { soft: softLimitUnder(limits, hard) } : {}),
      ...(nativeReview.v1PressureStartPercent !== undefined ? { pressurePercent: nativeReview.v1PressureStartPercent as number } : {}),
      ...(nativeReview.v1EarlyStartPercent !== undefined ? { earlyPercent: nativeReview.v1EarlyStartPercent as number } : {}) }),
    hold: v1OrdinaryAdmissionCap({ configuredLimitTokens: hard, maxTokens: read.agent.maxTokens!, suffixReserveTokens: 2_048, lookupReserveTokens: 8_192,
      ...(past !== null ? { reviewCeilingTokens: past } : {}) }),
    hard, past, stream: read.agent.maxStreamTokens,
  };
}
const refusal = (agent: Record<string, unknown>) => {
  try { figures(agent); return ''; } catch (error) { return (error as Error).message; }
};

describe('every figure from two limits', () => {
  test('the figures of an agent from before them come out the same: 60% and 100% of its context, with the permission', () => {
    const old = figures({ contextBudgetTokens: 160_000, maxStreamTokens: 150_000 }, { ...REVIEW, v1EarlyStartPercent: 50, v1PressureStartPercent: 60, reviewCeilingTokens: 1_000_000 });
    expect(old).toEqual({ background: 96_000, pause: 80_000, hold: 135_616, hard: 160_000, past: 1_000_000, stream: 150_000 });
    expect(figures({ contextSoftLimit: 96_000, contextHardLimit: 160_000, providerModelLimit: 1_000_000, mayPassHardLimit: true })).toEqual(old);
  });

  test('those of a new agent, which may not pass its hard limit: a Review of any window it lets grow fits under the same limit', () => {
    const figuresOfNew = figures({ contextSoftLimit: 160_000, contextHardLimit: 272_000, providerModelLimit: 872_000 });
    expect(figuresOfNew).toMatchObject({ background: 160_000, pause: 133_334, hard: 272_000, past: null, stream: 255_000 });
    expect(figuresOfNew.hold).toBeGreaterThan(220_000);
    expect(figuresOfNew.hold + 16_384 + 2_048 + 8_192).toBeLessThanOrEqual(272_000);
  });

  test('the soft one is 60% of the hard one where the recipe leaves it out', () => {
    expect(figures({ contextHardLimit: 200_000 })).toMatchObject({ background: 120_000, hard: 200_000, past: null });
  });

  test('a stream beside the agent goes by the same two, in proportion where the agent lives under a smaller one', () => {
    const { agent } = validateRecipe(recipe({ contextSoftLimit: 160_000, contextHardLimit: 272_000 }));
    expect(limitsAt(agent, 272_000)).toEqual({ soft: 160_000, hard: 272_000 });
    expect(limitsAt(agent, 136_000)).toEqual({ soft: 80_000, hard: 136_000 });
    expect(limitsAt(validateRecipe(recipe({ contextBudgetTokens: 160_000 })).agent, 160_000)).toEqual({ soft: 96_000, hard: 160_000 });
  });
});

describe('the limit of the model', () => {
  test('lowers a hard limit over it, and the soft one with it, and the start says so', () => {
    const checked = checkRecipe(recipe({ contextSoftLimit: 160_000, contextHardLimit: 272_000, providerModelLimit: 128_000 }));
    expect(checked.ok && checked.recipe.agent).toMatchObject({ contextSoftLimit: 75_294, contextHardLimit: 128_000, contextBudgetTokens: 128_000 });
    expect(checked.ok && checked.lowered).toBe('agent.contextHardLimit is 272000, and gpt-6.3-astra takes 128000 at most, so 128000 is the hard limit.');
  });

  test("is the Host's own where the recipe's is higher, and none where nobody knows it", () => {
    expect(figures({ provider: 'anthropic', model: 'claude-haiku-4-5', contextHardLimit: 272_000, providerModelLimit: 1_000_000, mayPassHardLimit: true }).hard).toBe(200_000);
    expect(figures({ model: 'some-new-model', contextHardLimit: 272_000, providerModelLimit: null, mayPassHardLimit: true })).toMatchObject({ hard: 272_000, past: null });
  });

  test('is passed towards only with the permission', () => {
    expect(figures({ contextHardLimit: 272_000, providerModelLimit: 872_000, mayPassHardLimit: false }).past).toBeNull();
    expect(figures({ contextHardLimit: 272_000, providerModelLimit: 872_000, mayPassHardLimit: true }).past).toBe(872_000);
    expect(figures({ contextHardLimit: 272_000, providerModelLimit: 272_000, mayPassHardLimit: true }).past).toBeNull();
  });
});

describe('what a recipe may not say', () => {
  test('a soft limit that is not below the hard one, or too close to it for the reply and a Review', () => {
    expect(refusal({ contextSoftLimit: 272_000, contextHardLimit: 272_000 })).toBe('Recipe agent.contextSoftLimit (272000) must be below agent.contextHardLimit (272000).');
    expect(refusal({ contextSoftLimit: 250_000, contextHardLimit: 272_000 })).toContain('agent.contextSoftLimit: 250000 is too close to agent.contextHardLimit 272000');
    // A reply longer than the gap between them.
    expect(refusal({ contextSoftLimit: 160_000, contextHardLimit: 272_000, maxTokens: 120_000 })).toContain('too close to agent.contextHardLimit');
    expect(refusal({ contextSoftLimit: 160_000, contextHardLimit: 272_000, maxTokens: 64_000 })).toBe('');
  });

  test('a hard limit with no room for a conversation, a soft one or the permission alone, both names of the hard one', () => {
    expect(refusal({ contextSoftLimit: 5_000, contextHardLimit: 18_000 })).toContain('Raise contextHardLimit or lower maxTokens');
    expect(refusal({ contextSoftLimit: 100_000 })).toBe('Recipe agent.contextSoftLimit needs agent.contextHardLimit beside it.');
    expect(refusal({ mayPassHardLimit: true, contextBudgetTokens: 160_000 })).toBe('Recipe agent.mayPassHardLimit needs agent.contextHardLimit beside it.');
    expect(refusal({ contextHardLimit: 272_000, contextBudgetTokens: 160_000 })).toContain('the older name of agent.contextHardLimit');
  });
});

test('a recipe read twice, as the settings of the agent are laid over it, keeps its limits', () => {
  const once = validateRecipe(recipe({ contextSoftLimit: 160_000, contextHardLimit: 272_000, providerModelLimit: 200_000 }));
  expect(validateRecipe(structuredClone(once)).agent).toEqual(once.agent);
});
