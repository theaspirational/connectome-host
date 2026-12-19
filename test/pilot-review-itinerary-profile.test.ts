import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { validatePilotReviewItinerary, wantsPilotReviewItinerary } from '../src/pilot-review-itinerary.js';
import { validateRecipe } from '../src/recipe.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/types.js';

const sample = JSON.parse(readFileSync(new URL(
  '../recipes/pilots/bundle-memory/haiku-native-recipe.sample.json', import.meta.url,
), 'utf8'));
const explicitlyOff = ['workspace', 'wake', 'channelMode', 'subscriptionGc'];

function itineraryRecipe() {
  const raw = structuredClone(sample);
  const native = raw.extensions['bundle-memory'].config.nativeReview;
  // The Pilot's single pass runs outside the v1 window.
  delete native.v1Window;
  delete native.v1AutoStart;
  native.pilotItinerary = true;
  Object.assign(raw.agent, { allowedTools: [], autoContinue: false });
  raw.modules = { history: false, ...Object.fromEntries(explicitlyOff.map(name => [name, false])) };
  return raw;
}

describe('opt-in Pilot Review profile', () => {
  test('the sample remains ordinary by default', () => {
    expect(wantsPilotReviewItinerary(validateRecipe(sample))).toBe(false);
  });

  test('admits explicit off switches and omitted default-off modules', () => {
    const recipe = validateRecipe(itineraryRecipe());
    expect(wantsPilotReviewItinerary(recipe)).toBe(true);
    expect(() => validatePilotReviewItinerary(recipe, true, 'anthropic', 'claude-haiku-5-5')).not.toThrow();
  });

  test.each(explicitlyOff)('rejects omitted modules.%s', (name) => {
    const raw = itineraryRecipe();
    delete raw.modules[name];
    const recipe = validateRecipe(raw);
    expect(() => validatePilotReviewItinerary(recipe, true, 'anthropic', 'claude-haiku-5-5'))
      .toThrow('Pilot Review itinerary requires');
  });

  test('still refuses an enabled optional module', () => {
    const raw = itineraryRecipe();
    raw.modules.history = true;
    const recipe = validateRecipe(raw);
    expect(() => validatePilotReviewItinerary(recipe, true, 'anthropic', 'claude-haiku-5-5'))
      .toThrow('optional modules off');
  });

  test('Zulip permits only the standard wake and one explicit ordinary connector', () => {
    const raw = itineraryRecipe();
    const config = raw.extensions['bundle-memory'].config;
    config.dnaSha256 = '1'.repeat(64);
    config.nativeReview.pilotZulip = { channelId: 'zulip:pilot', topic: 'Test topic' };
    expect(() => resolveBundleMemoryConfig(config)).toThrow('only the zulip ordinary connector');
    config.ordinaryConnectors = { zulip: { kind: 'zulip' } };
    expect(() => resolveBundleMemoryConfig(config)).not.toThrow();
    config.ordinaryConnectors.shell = { kind: 'shell' };
    expect(() => resolveBundleMemoryConfig(config)).toThrow('only the zulip ordinary connector');
    delete config.ordinaryConnectors.shell;
    expect(() => validatePilotReviewItinerary(validateRecipe(raw), true, 'anthropic', 'claude-haiku-5-5')).toThrow();
    raw.modules.wake = true;
    expect(validatePilotReviewItinerary(validateRecipe(raw), true, 'anthropic', 'claude-haiku-5-5'))
      .toEqual(config.nativeReview.pilotZulip);
    raw.modules.wake = { default: 'always' };
    expect(() => validatePilotReviewItinerary(validateRecipe(raw), true, 'anthropic', 'claude-haiku-5-5')).toThrow();
    config.nativeReview.pilotZulip.channelId = 'zulip:*';
    expect(() => resolveBundleMemoryConfig(config)).toThrow('literal Zulip stream');
  });
});
