import type { ExtensionApi, OpsAlertView, StrategyFactoryContext, WebNotice } from './host-api.js';
import type { McplServerConfig } from '@animalabs/agent-framework';
import { contextLimitsOf } from './context-limits.js';
import { refuseRemovedReviewModes, resolveBundleMemoryConfig, retiredLimitsOf } from './types.js';
import { BundleMemoryCoordinator, resolveLateReviewRoute } from './coordinator.js';
import { BundleMemoryStrategy } from './strategy.js';
import { BundleMemoryWithSummariesStrategy } from './with-summaries.js';
import { BundleMemoryModule } from './module.js';
import { isolateMemoryTools, offersHistorySearch } from './dispatch.js';
import { carryRenamedTools } from './agent-tool-names.js';
import type { MemoryReads } from './memory-tools.js';
import { openReviewMemory, publicationScratchPath, withFactsDeadline } from './okfy.js';
import { ownTypes } from './rules-language.js';
import { lostConversation } from './publication-link.js';
import { BundleStore } from './bundle-store.js';
import { guidePages } from './guides.js';
import { makeSessionBundle, sessionBundlePath, sessionBundles, sessionBundleRefusal } from './session-bundle.js';
import { refuseReviewRoundWithoutItsImages } from './native-review.js';
import { bindHostPrivateAttempts } from './host-private-attempts.js';
import { bundleMemoryRecipeFault, WITH_SUMMARIES } from './recipe-checks.js';
import { bundleMemoryStoreCheck } from './settled-state.js';
import { REVIEW_HOLDS_ROUTE, REVIEW_RECONCILE_ROUTE, reviewHoldsRoute, reviewReconcileRoute, type ReviewHoldFramework } from './review-hold-routes.js';
import { REVIEW_BUDGET_KIND, REVIEW_OVER_LIMIT_KIND, reviewBudgetNotice, withReviewBudgetText } from './notices/review-budget-notice.js';
import { REVIEW_PASS_FAILED_KIND, REVIEW_WRITE_UNCERTAIN_KIND, withReviewPassText } from './notices/review-pass-notice.js';
import { REVIEW_FAILED_KIND, REVIEW_FINISHED_KIND, REVIEW_STARTED_KIND, withReviewEpisodeText } from './notices/review-start-notice.js';
import { dnaHomeClasses } from './notices/dna-notice.js';
import { memoryReviewHomeClasses } from './notices/home-classes.js';

export { BundleMemoryCoordinator, DEFAULT_REVIEW_WRITE_ALERT_KIND, type UnreconciledReviewWrite } from './coordinator.js';
export {
  OkfyWriteAmbiguousError,
  OkfyWriteRefusedError,
  type ReviewQueryHit,
  type ReviewQueryResult,
  type ReviewShowResult,
} from './okfy.js';
export { BundleMemoryStrategy, DnaUnavailableError, type NativeReviewAssessment } from './strategy.js';
export {
  estimateNativeRequestTokens,
  NATIVE_CREDIT_UNPROVEN_REASON,
  NATIVE_REVIEW_BUDGET_ALERT_KIND,
  NATIVE_REVIEW_OVER_LIMIT_ALERT_KIND,
  resolveNativeCeiling,
} from './native-review.js';
export { BundleMemoryModule } from './module.js';
export { SHELL_TOOLS, SHELL_TRUST, ZULIP_TOOLS, type ResolvedOrdinaryConnectors } from './ordinary-connectors.js';
export { BundleStore } from './bundle-store.js';
// Dormant: called by nothing in the Host (initial-baseline.ts states the interface).
export {
  acceptInitialBaseline,
  storedBaselineState,
  type BaselineGeneration,
  type ConfirmedMainPrior,
  type InitialBaseline,
  type InitialBaselineResult,
  type InitialBaselineState,
} from './initial-baseline.js';
// Used only with the `gitPublication` option.
export {
  PublicationJournal,
  PublicationJournalError,
  publicationRecordType,
  type PublicationAttempt,
  type PublicationContradiction,
  type PublicationIntent,
  type PublicationOutcome,
  type PublicationPrefix,
} from './publication-journal.js';
// Used only with the `gitPublication` option as well, by the agent's memory tools (main-reads.ts).
export {
  bindConfirmedReads,
  type ConfirmedNote,
  type ConfirmedRead,
  type ConfirmedReads,
  type NoConfirmedAnswer,
} from './confirmed-reads.js';
export { checkCutAt, buildAtomicUnits } from './cut-planner.js';
export {
  runMemoryReview,
  parseReadBeforeWriteStep,
  findReviewableFrontier,
  type ReadBeforeWriteStep,
  type ReadBeforeWriteUpdate,
} from './review-runner.js';
export {
  resolveBundleMemoryConfig,
  retiredLimitsOf,
  DEFAULT_DNA_ALERT_KIND,
  DEFAULT_ROLLOVER_ALERT_KIND,
  DEFAULT_READ_BEFORE_WRITE_LIMITS,
  defaultLookupReserveTokens,
} from './types.js';
export type * from './types.js';

/**
 * Connectome-host recipe extension entrypoint for the bundle
 * memory pilot.
 *
 * Registers both:
 *  - strategy `bundle-memory` (`BundleMemoryStrategy`)
 *  - module `bundle-memory` (`BundleMemoryModule`)
 * backed by a shared `BundleMemoryCoordinator` scoped to this extension load.
 */
export function register(api: ExtensionApi, rawConfig: Record<string, unknown>): void {
  const recipeBundle = resolveBundleMemoryConfig(rawConfig);
  // From here on the bundle is the session's: the recipe's, or the one that `/session new` made for it.
  const resolved = { ...recipeBundle, bundlePath: sessionBundlePath(recipeBundle.bundlePath, api.sessionMemory) };
  refuseRemovedReviewModes(resolved);
  const retired = retiredLimitsOf(rawConfig);
  if (retired.length > 0) {
    console.warn(`[bundle-memory] the recipe sets options that were removed and are not read: ${retired.join(', ')}. ` +
      'A Memory Review is bounded by its ceiling (nativeReview.reviewCeilingTokens) and folds its older rounds.');
  }
  const coordinator = new BundleMemoryCoordinator(resolved);
  coordinator.recipeConfig = rawConfig;

  // The native Review's rounds run as the host's private provider attempts. A host without them
  // leaves them unbound: no Membrane is then a supported view, and the Review declines before sending.
  if (resolved.nativeReview.enabled && typeof api.usePrivateProviderAttempts === 'function') {
    bindHostPrivateAttempts(api.usePrivateProviderAttempts());
  }
  api.registerRecipeValidator(bundleMemoryRecipeFault);
  // The operator's config passed this above. The agent's own settings change it too, and the Host asks before it uses one.
  api.registerRecipeValidator(({ config }) => {
    refuseRemovedReviewModes(resolveBundleMemoryConfig(config));
    return undefined;
  });
  api.registerStoreCheck?.(bundleMemoryStoreCheck(resolved));
  if (resolved.gitPublication) {
    // A conversation that is not here may have written to a bundle of its own.
    api.registerFirstStartCheck?.(() => [coordinator.store, ...sessionBundles(recipeBundle.bundlePath)
      .map(name => new BundleStore({ ...resolved, bundlePath: sessionBundlePath(recipeBundle.bundlePath, name) }))]
      .map(store => lostConversation(store)).find(reason => reason !== null) ?? null);
    api.registerBranchMemory?.({
      refusal: async to => await coordinator.branchMemory?.refusal(to) ?? null,
      told: () => coordinator.branchMemory?.told() ?? [],
    });
    // Without Git publication a bundle has no history that says what the agent started with: it then stays with one session.
    api.registerSessionMemory?.({
      folder: memory => sessionBundlePath(recipeBundle.bundlePath, memory),
      make: id => makeSessionBundle(recipeBundle.bundlePath, coordinator.store, id, resolved.rules ? guidePages : undefined),
      madeFor: id => sessionBundles(recipeBundle.bundlePath).find(name => name.endsWith(`-${id}`)),
      refusal: memory => sessionBundleRefusal(sessionBundlePath(recipeBundle.bundlePath, memory), coordinator.store, ownTypes(resolved)),
      rests: () => resolved.rules ? 'Reminders by rules come only from the memory in use: those of the conversation that is left wait until you go back, and what fell due more than a day before then is not told.' : null,
    });
  }
  api.registerTopicMemory?.({
    end: (agentName, topic) => (agentName === coordinator.getAgentName() ? coordinator.endTopic?.(topic) ?? null : null),
  });
  // Review budget/exposure, pass-failure and episode notices reach the Web UI's clients as fixed text, figures and codes only.
  for (const kind of [REVIEW_BUDGET_KIND, REVIEW_OVER_LIMIT_KIND]) {
    api.registerWebNotice(kind, (alert) => {
      const budget = reviewBudgetNotice(alert.kind, alert.data);
      // A Review pass crossing the configured limit is the service home's warning, not a strip row;
      // the ordinary admission hold and exposure-withheld credit are warnings; a blocked Review is an error.
      return rendered(alert, withReviewBudgetText, budget?.decision === 'crossing' ? { strip: false }
        : budget?.decision === 'blocked' ? { tone: 'error' } : {});
    });
  }
  api.registerWebNotice(REVIEW_PASS_FAILED_KIND, (alert) => rendered(alert, withReviewPassText));
  api.registerWebNotice(REVIEW_WRITE_UNCERTAIN_KIND, (alert) => rendered(alert, withReviewPassText), { clear: true });
  for (const kind of [REVIEW_STARTED_KIND, REVIEW_FINISHED_KIND, REVIEW_FAILED_KIND]) {
    api.registerWebNotice(kind, (alert) => rendered(alert, withReviewEpisodeText));
  }
  // The service home tells the same Review alerts under its own Memory Review names, with fixed text.
  if (typeof api.registerNoticeHomeClass === 'function') {
    for (const [kind, homeClass] of [...memoryReviewHomeClasses(), ...dnaHomeClasses()]) api.registerNoticeHomeClass(kind, homeClass);
  }

  api.registerRequestGuard((raw, normalized) => coordinator.guardRequest(raw, normalized));
  api.registerRequestGuard(refuseReviewRoundWithoutItsImages);
  const strategyFor = (summaries: boolean) => (ctx: StrategyFactoryContext) => {
    if (ctx.fork) {
      return ctx.fork({
        ...coordinator.standingWindow(),
        participant: coordinator.getAgentName(),
        // Without a limit of its own the agent has context-manager's default.
        limit: coordinator.getConfiguredContextLimitTokens() ?? 100_000,
        maxMessageTokens: coordinator.config.maxMessageTokens,
      });
    }
    // Allow strategy-level overrides (maxMessageTokens)
    // while keeping the shared coordinator from the extension config.
    if (typeof ctx.config.maxMessageTokens === 'number' && ctx.config.maxMessageTokens > 0) {
      coordinator.config.maxMessageTokens = ctx.config.maxMessageTokens;
    }
    coordinator.timeZone = ctx.timeZone;
    if (!summaries) return new BundleMemoryStrategy(coordinator, ctx.model);
    if (!ctx.autobiographical) throw new Error(`The strategy "${WITH_SUMMARIES}" needs a newer connectome-host`);
    return new BundleMemoryWithSummariesStrategy(coordinator, ctx.model, { ...ctx.autobiographical(), headWindowTokens: Number(ctx.config.headWindowTokens ?? 0) },
      ctx.config.recentWindowTokens !== undefined);
  };
  api.registerStrategy('bundle-memory', strategyFor(false), { subagents: 'compacting' });
  api.registerStrategy(WITH_SUMMARIES, strategyFor(true), { subagents: 'compacting' });

  let reviewServer: McplServerConfig | undefined;
  let memoryReads: MemoryReads | undefined;
  /** The Web UI's configured basicAuth user name, read from the recipe the host runs; undefined where none is configured. */
  let operatorName: string | undefined;
  api.registerToolIsolation((recipe, servers, storePath) => {
    const { reviewServer: config, reads, ...isolated } = isolateMemoryTools(recipe, servers, recipeBundle.bundlePath, storePath,
      resolved.ordinaryConnectors, resolved.gitPublication === true, resolved.bundlePath);
    reviewServer = config;
    memoryReads = reads;
    coordinator.foldsIntoSummaries = recipe.agent.strategy?.type === WITH_SUMMARIES;
    // The agent's config holds the recipe's own allowedTools list, so a name added to that list reaches it.
    isolated.denyToolsAtDispatch.push(...carryRenamedTools(recipe.agent));
    coordinator.historySearchAvailable = offersHistorySearch(recipe);
    coordinator.reviewRetry = recipe.agent.retry as typeof coordinator.reviewRetry;
    coordinator.recipeContextTokens = recipe.agent.contextBudgetTokens ?? undefined;
    coordinator.contextLimits = contextLimitsOf(recipe.agent);
    coordinator.recipeReplyTokens = recipe.agent.maxTokens;
    // The host's own default where the recipe names none (resolveProvider).
    coordinator.provider = recipe.agent.provider ?? 'anthropic';
    const webui = recipe.modules?.webui as { basicAuth?: { username?: unknown } | null } | undefined;
    operatorName = typeof webui === 'object' && webui !== null && typeof webui.basicAuth?.username === 'string'
      ? webui.basicAuth.username : undefined;
    return isolated;
  });
  let module: BundleMemoryModule | undefined;
  api.registerModule((ctx) => {
    coordinator.timeZone = ctx.timeZone;
    // nativeReview.v1GapReviewProvider / v1GapReviewModel: the Host opens the route; without the options it is not asked.
    coordinator.bindLateReviewRoute(resolveLateReviewRoute(resolved.nativeReview, ctx.providerRoute));
    module = new BundleMemoryModule(coordinator, () => {
      if (!reviewServer) throw new Error('bundle-memory requires a validated tool isolation configuration');
      const server = coordinator.facts ? withFactsDeadline(reviewServer) : reviewServer;
      if (!resolved.gitPublication) return openReviewMemory(server);
      return openReviewMemory(server, { journal: () => coordinator.publications, scratch: publicationScratchPath(resolved.bundlePath),
        head: () => coordinator.store.gitHead(),
        ledgerBeforeWrite: async () => await coordinator.ledgerBeforeWrite?.() ?? null });
    }, () => memoryReads && { ...memoryReads, ...(coordinator.facts ? { facts: coordinator.facts } : {}) }, ctx.agentName);
    return module;
  });
  // The operator's Memory Review write-hold workflow (review-hold-routes.ts).
  const holds = {
    framework: () => (module?.currentFramework ?? null) as ReviewHoldFramework | null,
    operatorName: () => operatorName,
  };
  api.registerWebRoute(REVIEW_HOLDS_ROUTE, reviewHoldsRoute(holds));
  api.registerWebRoute(REVIEW_RECONCILE_ROUTE, reviewReconcileRoute(holds));
}

/**
 * The Web UI notice for one alert: what `rewrite` makes of it as an `ops:alert` trace (fixed text and
 * allowlisted data), with `display`; null where `rewrite` leaves it as its producer sent it.
 */
function rendered(
  alert: OpsAlertView,
  rewrite: <E extends { type: string; [k: string]: unknown }>(event: E) => E,
  display: Pick<WebNotice, 'tone' | 'strip'> = {},
): WebNotice | null {
  const event = { type: 'ops:alert', kind: alert.kind, agentName: alert.agentName, message: alert.message, data: alert.data };
  const out = rewrite(event);
  if (out === event) return null;
  return {
    message: typeof out.message === 'string' ? out.message : '',
    ...(out.data !== undefined ? { data: out.data as Record<string, unknown> } : {}),
    ...display,
  };
}

export default register;
