import { reviewHoldsRoute } from '../../extensions/bundle-memory/review-hold-routes.js';

/** The one hold as the operator's route answers it; read from the route's own Response, with no server. */
export function memoryReviewWire(strategy: unknown): Promise<Record<string, unknown>> {
  const agent = { name: 'Synthetic', getContextManager: () => ({ getStrategy: () => strategy }) };
  return reviewHoldsRoute({ framework: () => ({ getAllAgents: () => [agent], getAgent: () => agent }), operatorName: () => 'operator' })(
    new Request('http://localhost/review-holds')).json().then((answer: { holds: Array<Record<string, unknown>> }) => answer.holds[0]!);
}
