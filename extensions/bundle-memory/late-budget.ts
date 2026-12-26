/**
 * nativeReview.v1GapReview: what one late Review may send on the route it really uses.
 *
 * A late Review builds its own request and may go to another provider or model than the agent's, so its
 * ceiling is its own: the smallest of the late-only ceiling (v1GapReviewCeilingTokens), the configured Review
 * ceiling and the window known for that route.
 * Every request of the pass (each round, a round sent again, each summary call of a fold) is measured as
 * assembled, with its output reserve, against it right before it is sent; one over it is not sent.
 *
 * A configured ceiling is a local operator bound. It says nothing of what a provider accepts: a request
 * under it can still be refused.
 */
import type { Membrane, NormalizedRequest, NormalizedResponse } from '@animalabs/membrane';
import type { LateReviewRoute } from './coordinator.js';
import type { RequestTokenEstimator } from './native-review.js';

/** The participant a late Review's own replies carry in its private conversation. */
export const LATE_REVIEW_ASSISTANT_PARTICIPANT = 'MemoryReviewAssistant';

/** No figure exists for the route itself: nothing is sent by it. */
export const LATE_BUDGET_UNKNOWN = 'route-budget-unknown';
/** The route's requests failed as often as one gap is tried (V1_LATE_REQUEST_ATTEMPTS). */
export const LATE_ROUTE_FAILED = 'requests-failed';

/**
 * The window known for the late route's model. The table (membrane's limits) holds Anthropic's own API:
 * the same ID at another provider can have another window, so there it is unknown.
 */
export function lateRouteWindowTokens(
  route: Exclude<LateReviewRoute, { kind: 'unavailable' }>,
  model: string,
  known: (model: string) => number | undefined,
): number | undefined {
  if (route.kind === 'own' && route.provider !== 'anthropic') return undefined;
  const window = known(model);
  return window !== undefined && Number.isSafeInteger(window) && window > 0 ? window : undefined;
}

/**
 * The ceiling of one late pass, or null when nothing bounds its route: the agent's context limit is a figure
 * for the agent's own route and model only. For another route it still caps the pass, but does not stand in
 * for a missing one; an explicit ceiling (v1GapReviewCeilingTokens, reviewCeilingTokens) or a known window does.
 * On the agent's own route it stands for a window that is not known, under a larger reviewCeilingTokens too.
 * Every figure only lowers the ceiling: the late-only one never lifts it over another.
 */
export function resolveLateCeiling(input: {
  /** The pass goes by the agent's own adapter, with the agent's own model. */
  agentRoute: boolean;
  /** The late Review's own (v1GapReviewCeilingTokens): it may be smaller than an ordinary Review has room in. */
  lateCeilingTokens?: number;
  reviewCeilingTokens?: number;
  configuredLimitTokens: number | null;
  routeWindowTokens?: number;
}): number | null {
  const { agentRoute, lateCeilingTokens, reviewCeilingTokens, configuredLimitTokens, routeWindowTokens } = input;
  if (lateCeilingTokens === undefined && reviewCeilingTokens === undefined && routeWindowTokens === undefined && !agentRoute) return null;
  const limit = configuredLimitTokens ?? undefined;
  const figures = [lateCeilingTokens, reviewCeilingTokens ?? limit, routeWindowTokens ?? (agentRoute ? limit : undefined)]
    .filter((figure): figure is number => figure !== undefined);
  return figures.length > 0 ? Math.min(...figures) : null;
}

/**
 * The summary calls of a late pass's fold: by the pass's own route, only while `proceed` holds (a held turn, a
 * stop or a detach ends the fold), and only a request that fits the pass's ceiling with its reply allowance.
 * One over it is refused here as too long, unsent, so that the chain shortens it.
 */
export function lateFoldComplete(input: {
  membrane: Pick<Membrane, 'complete'>;
  signal: AbortSignal;
  ceilingTokens: number;
  estimateRequestTokens: RequestTokenEstimator;
  proceed: () => boolean;
}): (request: NormalizedRequest) => Promise<NormalizedResponse> {
  return async (request) => {
    if (input.signal.aborted || !input.proceed()) {
      throw Object.assign(new Error('late Review fold withdrawn'), { name: 'AbortError' });
    }
    if (input.estimateRequestTokens(request) + (request.config.maxTokens ?? 0) > input.ceilingTokens) {
      throw Object.assign(new Error('late Review fold request over the route ceiling'), { type: 'context_length' });
    }
    return input.membrane.complete(request, { signal: input.signal });
  };
}
