/**
 * The agent's context in two numbers (agent.contextSoftLimit, agent.contextHardLimit), the model's own limit above them and the
 * person's permission to pass the hard one: what a recipe may say, what every other figure of the Host becomes, and that a recipe
 * from before them loads as it did. Pure, offline.
 */
import { describe, expect, test } from 'bun:test';
import { bundleMemoryStartFault } from './bundle-memory-host.js';
import { contextLimitsOf, pastHardLimit, softLimitUnder } from '../extensions/bundle-memory/context-limits.js';
import { DEFAULT_READ_BEFORE_WRITE_LIMITS, defaultLookupReserveTokens, reviewCeilingPast, v1OrdinaryAdmissionCap, v1Starts, v1StartsOfSoft } from '../extensions/bundle-memory/review-room.js';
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
  const reserves = { configuredLimitTokens: hard, maxTokens: read.agent.maxTokens!, suffixReserveTokens: 2_048, lookupReserveTokens: defaultLookupReserveTokens(DEFAULT_READ_BEFORE_WRITE_LIMITS) };
  const ceiling = (nativeReview.reviewCeilingTokens as number | undefined) ?? reviewCeilingPast(limits, reserves);
  const hold = v1OrdinaryAdmissionCap({ ...reserves, ...(ceiling !== undefined ? { reviewCeilingTokens: ceiling } : {}) });
  return {
    ...(limits ? v1StartsOfSoft(softLimitUnder(limits, hard), hold)
      : v1Starts({ limitTokens: hard, pressurePercent: nativeReview.v1PressureStartPercent as number, earlyPercent: nativeReview.v1EarlyStartPercent as number })),
    hold, hard, ceiling: ceiling ?? hard, stream: read.agent.maxStreamTokens,
  };
}
const refusal = (agent: Record<string, unknown>) => {
  try { figures(agent); return ''; } catch (error) { return (error as Error).message; }
};

describe('every figure from two limits', () => {
  test('the figures of an agent from before them come out the same, but for the size at which a message waits: a Review folds under the hard limit now', () => {
    const old = figures({ contextBudgetTokens: 160_000, maxStreamTokens: 150_000 }, { ...REVIEW, v1EarlyStartPercent: 50, v1PressureStartPercent: 60, reviewCeilingTokens: 1_000_000 });
    expect(old).toEqual({ background: 96_000, pause: 80_000, hold: 135_616, hard: 160_000, ceiling: 1_000_000, stream: 150_000 });
    expect(figures({ contextSoftLimit: 96_000, contextHardLimit: 160_000, providerModelLimit: 1_000_000, mayPassHardLimit: true })).toEqual({ ...old, hold: 118_544, ceiling: 160_000 });
  });

  test('those of a new agent, which may not pass its hard limit: a Review of any window it lets grow fits under the same limit', () => {
    const figuresOfNew = figures({ contextSoftLimit: 160_000, contextHardLimit: 272_000, providerModelLimit: 872_000 });
    expect(figuresOfNew).toMatchObject({ background: 160_000, pause: 133_334, hard: 272_000, ceiling: 272_000, stream: 255_000 });
    expect(figuresOfNew.hold).toBeGreaterThan(220_000);
    expect(figuresOfNew.hold + 16_384 + 2_048 + 23_024).toBeLessThanOrEqual(272_000);
  });

  test('the soft one is 60% of the hard one where the recipe leaves it out', () => {
    expect(figures({ contextHardLimit: 200_000 })).toMatchObject({ background: 120_000, hard: 200_000 });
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
    // The extension goes by the same: the permission reaches as far as the Host knows, not as far as the recipe says.
    for (const providerModelLimit of [undefined, null, 1_000_000]) {
      const { agent } = validateRecipe(recipe({ provider: 'anthropic', model: 'claude-haiku-4-5', contextHardLimit: 160_000, providerModelLimit, mayPassHardLimit: true }));
      expect(pastHardLimit(contextLimitsOf(agent as never), 160_000)).toBe(200_000);
    }
    expect(figures({ model: 'some-new-model', contextHardLimit: 272_000, providerModelLimit: null, mayPassHardLimit: true })).toMatchObject({ hard: 272_000, ceiling: 272_000 });
  });

  test('is passed towards only with the permission', () => {
    const past = (model: number, mayPassHard: boolean) => pastHardLimit({ soft: 160_000, hard: 272_000, model, mayPassHard }, 272_000);
    expect(past(872_000, false)).toBeNull();
    expect(past(872_000, true)).toBe(872_000);
    expect(past(272_000, true)).toBeNull();
  });
});

describe('a soft limit too close to the hard one for a Review under it', () => {
  test('starts the Review below the size at which a message waits for it', () => {
    expect(figures({ contextSoftLimit: 250_000, contextHardLimit: 272_000 })).toMatchObject({ hold: 230_544, background: 192_120, pause: 160_100 });
    // A reply longer than the gap between them.
    expect(figures({ contextSoftLimit: 160_000, contextHardLimit: 272_000, maxTokens: 120_000 })).toMatchObject({ hold: 126_928, background: 105_773 });
    // An older agent of 60,000, with the start at 60 % that it always had.
    expect(figures({ contextSoftLimit: 36_000, contextHardLimit: 60_000 })).toMatchObject({ hold: 18_544, background: 15_453, ceiling: 60_000 });
  });

  test('with the permission leaves the Review the room past the hard limit that it needs, as the older ceiling did', () => {
    const small = { contextSoftLimit: 36_000, contextHardLimit: 60_000, mayPassHardLimit: true };
    expect(figures({ ...small, providerModelLimit: 872_000 })).toMatchObject({ background: 36_000, hold: 40_616, ceiling: 101_456 });
    expect(figures({ ...small, model: 'some-new-model' })).toMatchObject({ ceiling: 60_000, background: 15_453 }); // Nobody knows how far.
    expect(figures({ ...small, providerModelLimit: 64_000 })).toMatchObject({ ceiling: 64_000, background: 18_786 });
  });
});

describe('what a recipe may not say', () => {
  test('a soft limit that is not below the hard one, or the figures that follow from the two', () => {
    expect(refusal({ contextSoftLimit: 272_000, contextHardLimit: 272_000 })).toBe('Recipe agent.contextSoftLimit (272000) must be below agent.contextHardLimit (272000).');
    const beside = (figure: object) => { try { figures({ contextHardLimit: 272_000 }, { ...REVIEW, ...figure }); return ''; } catch (error) { return (error as Error).message; } };
    expect(beside({ v1PressureStartPercent: 60 })).toContain('nativeReview.v1PressureStartPercent belongs to agent.contextBudgetTokens. Beside agent.contextSoftLimit leave it out');
    expect(beside({ reviewCeilingTokens: 1_000_000 })).toContain('Beside agent.contextHardLimit leave it out');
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
