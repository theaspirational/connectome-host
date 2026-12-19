/**
 * The host's private provider attempts, as the native Review uses them
 * (host-api.ts PrivateProviderAttempts). The host's log wrappers read the
 * host's own attempt scope, so every attempt runs through what the host gave
 * `register` (bindHostPrivateAttempts); nothing here keeps a scope of its own.
 *
 * Until a host binds them (a host without private provider attempts, or a
 * caller that builds the strategy without registering the extension), no
 * Membrane is a supported view and an attempt is refused before it runs, so
 * the native Review declines before anything is sent.
 */
import type {
  PrivateProviderAttempt,
  PrivateProviderAttempts,
  ReportedInputTransformation,
} from './host-api.js';

export type {
  PrivateCompletionEvidence,
  PrivateProviderAttempt,
  ReportedInputTransformation,
} from './host-api.js';

let host: PrivateProviderAttempts | undefined;

/** The host's attempts, from ExtensionApi.usePrivateProviderAttempts. */
export function bindHostPrivateAttempts(attempts: PrivateProviderAttempts): void {
  host = attempts;
}

export function runPrivateProviderAttempt<T>(
  label: string,
  fn: (attempt: PrivateProviderAttempt) => Promise<T>,
): Promise<T> {
  if (!host) return Promise.reject(new Error('this host runs no private provider attempts; nothing was sent'));
  return host.run(label, fn);
}

export function currentPrivateProviderAttempt(): PrivateProviderAttempt | undefined {
  return host?.current();
}

export function isPrivateAttemptViewSupported(membrane: unknown): boolean {
  return host?.supportsView(membrane) ?? false;
}

export function privateSafeProviderError(error: unknown): Error {
  if (host) return host.safeError(error);
  const safe = new Error('private provider attempt failed; provider text withheld');
  safe.name = 'PrivateProviderAttemptError';
  return safe;
}

export function markPrivateSafe<E extends Error>(error: E): E {
  return host ? host.markSafe(error) : error;
}

/** A cause token's shape: lowercase, bounded, no content (the host's PRIVATE_CALL_CAUSE_TOKEN). */
export const PRIVATE_CALL_CAUSE_TOKEN = /^[a-z][a-z0-9-]{0,47}$/;

/** Whether every entry of `part` is in `whole`, as many times as `part` lists it. */
export function carriesEvery(whole: readonly ReportedInputTransformation[], part: readonly ReportedInputTransformation[]): boolean {
  const left = new Map<string, number>();
  for (const e of whole) left.set(transformationKey(e), (left.get(transformationKey(e)) ?? 0) + 1);
  for (const e of part) {
    const k = transformationKey(e);
    const n = left.get(k) ?? 0;
    if (n === 0) return false;
    left.set(k, n - 1);
  }
  return true;
}

function transformationKey(e: ReportedInputTransformation): string {
  return `${e.type}\u0000${e.path}`;
}

/** The cause the host's private Messages reader gives a call it failed at a client tool_use block. */
export const READER_CLIENT_TOOL_CALL_CAUSE = 'reader-client-tool-call';
