/**
 * The bundle-memory extension talks to the host only through ExtensionApi
 * (extensions/bundle-memory/host-api.ts holds structural copies of what it
 * uses). Here: the host's own types still fit those copies (checked by
 * tsconfig.bundle-memory.json), and register() asks the host for exactly the
 * hooks that replaced the host's bundle-memory code.
 */
import { describe, expect, test } from 'bun:test';
import type {
  ExtensionApi as HostExtensionApi,
  ModuleFactoryContext as HostModuleFactoryContext,
  PrivateProviderAttempts as HostPrivateProviderAttempts,
  RecipeValidatorContext as HostRecipeValidatorContext,
  StrategyFactoryContext as HostStrategyFactoryContext,
  TopicMemory as HostTopicMemory,
} from '../src/extensions.js';
import { GATE_VIOLATIONS } from '../src/private-messages-gate.js';
import { PRIVATE_CALL_CAUSE_TOKEN } from '../src/private-provider-attempt.js';
import type * as Ext from '../extensions/bundle-memory/host-api.js';
import { register } from '../extensions/bundle-memory/index.js';
import { READER_CLIENT_TOOL_CALL_CAUSE, PRIVATE_CALL_CAUSE_TOKEN as EXT_CAUSE_TOKEN } from '../extensions/bundle-memory/host-private-attempts.js';
import { withReviewBudgetText } from '../extensions/bundle-memory/notices/review-budget-notice.js';
import { REVIEW_HOLDS_ROUTE, REVIEW_RECONCILE_ROUTE } from '../extensions/bundle-memory/review-hold-routes.js';
import { hostPrivateAttempts } from './bundle-memory-host.js';

// What the host hands the extension fits what the extension reads of it (a type error here is drift).
export const fits = {
  api: (api: HostExtensionApi): Ext.ExtensionApi => api,
  module: (ctx: HostModuleFactoryContext): Ext.ModuleFactoryContext => ctx,
  strategy: (ctx: HostStrategyFactoryContext): Ext.StrategyFactoryContext => ctx,
  validator: (ctx: HostRecipeValidatorContext): Ext.RecipeValidatorContext => ctx,
  attempts: (attempts: HostPrivateProviderAttempts): Ext.PrivateProviderAttempts => attempts,
  topic: (memory: Ext.TopicMemory): HostTopicMemory => memory,
};

const CONFIG = {
  bundlePath: '/tmp/bundle', dnaSha256: 'b'.repeat(64), readBeforeWrite: { enabled: true },
  nativeReview: { enabled: true, v1Window: true, v1AutoStart: true },
};

function recordingApi() {
  const seen = {
    guards: 0, isolations: 0, storeChecks: 0, firstStartChecks: 0, validators: [] as Array<(ctx: Ext.RecipeValidatorContext) => string | undefined>,
    notices: new Map<string, { render: Ext.WebNoticeRenderer; clear: boolean }>(), strategies: [] as string[], modules: 0,
    routes: [] as string[], privateAttempts: 0, homeClasses: new Map<string, Ext.NoticeHomeClass>(),
  };
  const api: Ext.ExtensionApi = {
    registerRequestGuard: () => { seen.guards++; },
    registerToolIsolation: () => { seen.isolations++; },
    registerRecipeValidator: (validate) => { seen.validators.push(validate); },
    registerStoreCheck: () => { seen.storeChecks++; },
    registerFirstStartCheck: () => { seen.firstStartChecks++; },
    registerWebNotice: (kind, render, options) => { seen.notices.set(kind, { render, clear: options?.clear === true }); },
    registerStrategy: (type) => { seen.strategies.push(type); },
    registerModule: () => { seen.modules++; },
    registerWebRoute: (path) => { seen.routes.push(path); },
    registerNoticeHomeClass: (kind, homeClass) => { seen.homeClasses.set(kind, homeClass); },
    usePrivateProviderAttempts: () => { seen.privateAttempts++; return hostPrivateAttempts; },
  };
  return { api, seen };
}

test('register: /newtopic asks the memory of its own agent, and no other', () => {
  const { api } = recordingApi();
  let topics: Ext.TopicMemory | undefined;
  register({ ...api, registerTopicMemory: (memory) => { topics = memory; } }, CONFIG);
  // No strategy yet, and another agent of the Host: the command goes on as without the extension.
  expect(topics!.end('PilotAgent', {})).toBeNull();
});

describe('register: the hooks that replaced the host\'s bundle-memory code', () => {
  test('two strategies, one module, two request guards, a tool isolation, two recipe validators, a store check, the Memory Review notices and hold routes', () => {
    const { api, seen } = recordingApi();
    register(api, CONFIG);
    expect(seen).toMatchObject({ guards: 2, isolations: 1, storeChecks: 1, firstStartChecks: 0, strategies: ['bundle-memory', 'bundle-memory-autobiographical'], modules: 1, privateAttempts: 1 });
    expect(seen.validators).toHaveLength(2);
    expect(seen.routes).toEqual([REVIEW_HOLDS_ROUTE, REVIEW_RECONCILE_ROUTE]);
    expect([...seen.notices].map(([kind, { clear }]) => [kind, clear])).toEqual([
      ['bundle-native-review-budget', false],
      ['bundle-native-review-over-configured-limit', false],
      ['bundle-native-review-pass-failed', false],
      ['bundle-review-write-uncertain', true],
      ['bundle-native-review-started', false],
      ['bundle-native-review-finished', false],
      ['bundle-native-review-failed', false],
    ]);
    // The service home tells the same Review alerts, and the incomplete-evidence credit, under its Memory Review names.
    expect([...seen.homeClasses.keys()]).toEqual([
      'bundle-native-review-budget',
      'bundle-native-review-over-configured-limit',
      'bundle-native-review-pass-failed',
      'bundle-review-write-uncertain',
      'bundle-native-review-started',
      'bundle-native-review-finished',
      'bundle-native-review-failed',
      'bundle-native-review-evidence-incomplete',
      'bundle-dna-taken',
      'bundle-dna-unusable',
      'bundle-dna-uncommitted',
      'bundle-memory-uncommitted',
    ]);
  });

  test('on a host whose service home takes no classes, register() asks for none', () => {
    const { api, seen } = recordingApi();
    delete (api as { registerNoticeHomeClass?: unknown }).registerNoticeHomeClass;
    register(api, CONFIG);
    expect(seen.homeClasses.size).toBe(0);
    expect(seen.modules).toBe(1);
  });

  test('the Review budget notices show as the Web UI showed them: fixed text and figures, a crossing off the strip, a blocked Review as an error', () => {
    const { api, seen } = recordingApi();
    register(api, CONFIG);
    const budget = seen.notices.get('bundle-native-review-budget')!.render;
    const blocked = { kind: 'bundle-native-review-budget', agentName: 'a', message: 'PRODUCER TEXT', data: { code: 'start-exceeds-ceiling', ceilingTokens: 10 } };
    const rewritten = withReviewBudgetText({ type: 'ops:alert', ...blocked });
    expect(budget(blocked)).toEqual({ message: rewritten.message, data: rewritten.data, tone: 'error' });
    const crossing = { kind: 'bundle-native-review-over-configured-limit', agentName: 'a', message: 'PRODUCER TEXT', data: {} };
    expect(seen.notices.get(crossing.kind)!.render(crossing)).toMatchObject({ strip: false });
    expect(budget({ ...blocked, data: { code: 'assembly-failed' } })).toBeNull();
  });

  test('the recipe validator refuses the Pilot itinerary, whose host transport is not in this host', () => {
    const { api, seen } = recordingApi();
    register(api, CONFIG);
    const fault = seen.validators[0]!({
      recipe: { name: 'r', agent: { systemPrompt: '' } }, name: 'bundle-memory', model: 'm', maxTokens: 1, writtenConfig: undefined,
      config: { ...CONFIG, nativeReview: { enabled: true, pilotItinerary: true } },
    });
    expect(fault).toContain('pilotItinerary');
  });
});

test("the extension's copies of the host's private-attempt constants are the host's", () => {
  expect(String(EXT_CAUSE_TOKEN)).toBe(String(PRIVATE_CALL_CAUSE_TOKEN));
  expect(GATE_VIOLATIONS).toContain(READER_CLIENT_TOOL_CALL_CAUSE.slice('reader-'.length) as never);
});
