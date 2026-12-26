/**
 * Keeps late Reviews from starting while a scene is built, by the strategy's own pause before the next one. The pause
 * is always a second away on the strategy's clock: one far ahead of the clock reads as set before the clock was put
 * back, and ends. Any later assignment to `v1LateNotBefore`, the scene's or the strategy's, takes its place.
 */
export function holdLateReviews(strategy: unknown): void {
  const held = strategy as { now(): number };
  Object.defineProperty(held, 'v1LateNotBefore', {
    configurable: true, enumerable: true,
    get: () => held.now() + 1_000,
    set: (value: number) => Object.defineProperty(held, 'v1LateNotBefore', { configurable: true, enumerable: true, writable: true, value }),
  });
}
