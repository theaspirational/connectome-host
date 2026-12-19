import type { ExtensionApi } from '../../src/extensions.js';
import type { McplServerConfig } from '@animalabs/agent-framework';
import { refuseRemovedReviewModes, resolveBundleMemoryConfig } from './types.js';
import { BundleMemoryCoordinator, resolveLateReviewRoute } from './coordinator.js';
import { BundleMemoryStrategy } from './strategy.js';
import { BundleMemoryModule } from './module.js';
import { isolateMemoryTools } from './dispatch.js';
import { openReviewMemory } from './okfy.js';
import { refuseReviewRoundWithoutItsImages } from './native-review.js';

export { BundleMemoryCoordinator, DEFAULT_REVIEW_WRITE_ALERT_KIND, type UnreconciledReviewWrite } from './coordinator.js';
export {
  OkfyWriteAmbiguousError,
  OkfyWriteRefusedError,
  type ReviewQueryHit,
  type ReviewQueryResult,
  type ReviewShowResult,
} from './okfy.js';
export { BundleMemoryStrategy, DnaUnavailableError, RolloverBlockedError, type NativeReviewAssessment } from './strategy.js';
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
export { findSafeCoherentCut, buildAtomicUnits } from './cut-planner.js';
export {
  runMemoryReview,
  parseReadBeforeWriteStep,
  findReviewableFrontier,
  type ReadBeforeWriteStep,
  type ReadBeforeWriteUpdate,
} from './review-runner.js';
export {
  resolveBundleMemoryConfig,
  DEFAULT_DNA_ALERT_KIND,
  DEFAULT_ROLLOVER_ALERT_KIND,
  DEFAULT_READ_BEFORE_WRITE_LIMITS,
  defaultLookupReserveTokens,
} from './types.js';
export type * from './types.js';

/**
 * Connectome-host recipe extension entrypoint for the new-agent-only bundle
 * memory pilot.
 *
 * Registers both:
 *  - strategy `bundle-memory` (`BundleMemoryStrategy`)
 *  - module `bundle-memory` (`BundleMemoryModule`)
 * backed by a shared `BundleMemoryCoordinator` scoped to this extension load.
 */
export function register(api: ExtensionApi, rawConfig: Record<string, unknown>): void {
  const resolved = resolveBundleMemoryConfig(rawConfig);
  refuseRemovedReviewModes(resolved);
  const coordinator = new BundleMemoryCoordinator(resolved);

  api.registerRequestGuard(raw => coordinator.assertProviderPack(raw));
  api.registerRequestGuard(refuseReviewRoundWithoutItsImages);
  api.registerStrategy('bundle-memory', (ctx) => {
    // Allow strategy-level overrides (e.g. maxMessageTokens, rolloverKeepRatio)
    // while keeping the shared coordinator from the extension config.
    if (typeof ctx.config.maxMessageTokens === 'number' && ctx.config.maxMessageTokens > 0) {
      coordinator.config.maxMessageTokens = ctx.config.maxMessageTokens;
    }
    return new BundleMemoryStrategy(coordinator, ctx.model);
  });

  let reviewServer: McplServerConfig | undefined;
  api.registerToolIsolation((recipe, servers, storePath) => {
    const { reviewServer: config, ...isolated } = isolateMemoryTools(recipe, servers, resolved.bundlePath, storePath, resolved.ordinaryConnectors);
    reviewServer = config;
    coordinator.historySearchAvailable = Boolean(recipe.modules?.history);
    return isolated;
  });
  api.registerModule((ctx) => {
    // nativeReview.v1GapReviewProvider / v1GapReviewModel: the Host opens the route; without the options it is not asked.
    coordinator.bindLateReviewRoute(resolveLateReviewRoute(resolved.nativeReview, ctx.providerRoute));
    return new BundleMemoryModule(coordinator, () => {
      if (!reviewServer) throw new Error('bundle-memory requires a validated tool isolation configuration');
      return openReviewMemory(reviewServer);
    });
  });
}

export default register;
