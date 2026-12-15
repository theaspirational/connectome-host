// Offline unit controls for the private-safe error form a private provider
// attempt's observers receive (src/private-provider-attempt.ts). Synthetic
// placeholder errors only: no provider, network or credential.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MembraneError, type ProviderAdapter, type ProviderRequest } from '@animalabs/membrane';
import { CredentialMonitor } from '../src/credential-state.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import {
  PRIVATE_COMPLETION_EVIDENCE, PRIVATE_RELEASE_ONLY_RETRY_AFTER_MS, privateSafeProviderError, privateSafeRetryAfterMs, runPrivateProviderAttempt,
} from '../src/private-provider-attempt.js';
// The pinned AF's own deadline rule, which records a stated wait (not part of
// AF's package exports, so read from its installed source).
import { waitDeadline } from '../node_modules/@animalabs/agent-framework/src/provider-waits.ts';

const ECHO = 'SYNTHETIC-PRIVATE-ECHO-PLACEHOLDER';
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function echoing(info: Partial<ConstructorParameters<typeof MembraneError>[0]> = {}): MembraneError {
  const e = new MembraneError({
    type: 'rate_limit', retryable: true, retryAfterMs: 5_000, httpStatus: 429,
    message: `echo: ${ECHO}`, providerErrorCode: ECHO, rawError: { body: ECHO }, rawRequest: { input: ECHO },
    ...info,
  });
  (e as Error & { cause?: unknown }).cause = new Error(ECHO);
  return e;
}

const everything = (e: Error) => JSON.stringify({ ...e, message: e.message, stack: e.stack, name: e.name, cause: String((e as Error & { cause?: unknown }).cause), str: String(e) });

describe('privateSafeProviderError', () => {
  test('a MembraneError keeps validated classification, status and retry delay; no text, raw body, request, code or cause', () => {
    const safe = privateSafeProviderError(echoing({ systemChangeRefused: true }));
    expect(everything(safe)).not.toContain(ECHO);
    expect(safe).toBeInstanceOf(MembraneError);
    expect(safe).toMatchObject({ name: 'MembraneError', type: 'rate_limit', retryable: true, retryAfterMs: 5_000, httpStatus: 429, systemChangeRefused: true });
    const m = safe as MembraneError;
    expect(m.rawError).toBeUndefined();
    expect(m.rawRequest).toBeUndefined();
    expect(m.providerErrorCode).toBeUndefined();
    expect((safe as Error & { cause?: unknown }).cause).toBeUndefined();
    expect(safe.message).toBe('private provider attempt failed (rate_limit, HTTP 429, retry-after 5000ms); provider text withheld');
    expect(privateSafeProviderError(safe)).toBe(safe);
  });

  test('invalid classification fields are dropped, not copied', () => {
    const e = echoing({ retryAfterMs: undefined, httpStatus: 9_999 });
    Object.assign(e, { type: ECHO, retryable: ECHO });
    const safe = privateSafeProviderError(e) as MembraneError;
    expect(everything(safe)).not.toContain(ECHO);
    expect(safe.type).toBe('unknown');
    expect(safe.retryable).toBe(false);
    expect(safe.retryAfterMs).toBeUndefined();
    expect(safe.httpStatus).toBeUndefined();
    // A non-number delay is no stated wait.
    const text = privateSafeProviderError(Object.assign(echoing(), { retryAfterMs: ECHO })) as MembraneError;
    expect(everything(text)).not.toContain(ECHO);
    expect(text.retryAfterMs).toBeUndefined();
  });

  test('the retry delay an observer gets is finite or absent, with AF\'s wait disposition unchanged', () => {
    const NOW = 1_700_000_000_000;
    const MAX_DATE_MS = 8.64e15;
    const cases: Array<[unknown, number | undefined]> = [
      [undefined, undefined],
      ['5000', undefined],
      [null, undefined],
      [0, 0],
      [-1, -1],
      [-0.5, -0.5],
      [1, 1],
      [1.5, 1.5],
      [5_000, 5_000],
      [3_600_000, 3_600_000],
      [3_600_001, 3_600_001],
      [7_200_000, 7_200_000],
      [MAX_DATE_MS - NOW, MAX_DATE_MS - NOW],
      [MAX_DATE_MS - NOW + 1, MAX_DATE_MS - NOW + 1],
      [Number.MAX_VALUE, Number.MAX_VALUE],
      [Number.NEGATIVE_INFINITY, 0],
      [Number.POSITIVE_INFINITY, PRIVATE_RELEASE_ONLY_RETRY_AFTER_MS],
      [Number.NaN, PRIVATE_RELEASE_ONLY_RETRY_AFTER_MS],
    ];
    for (const [input, expected] of cases) {
      const out = privateSafeRetryAfterMs(input);
      expect(out).toBe(expected);
      if (out !== undefined) expect(Number.isFinite(out)).toBe(true);
      // Absent stays absent (no wait recorded); any number keeps AF's
      // deadline: already over, a finite end, or held until released.
      if (typeof input === 'number') {
        expect(waitDeadline(out, NOW)).toBe(waitDeadline(input, NOW));
        expect(waitDeadline(out, 0)).toBe(waitDeadline(input, 0));
        expect(waitDeadline(out, MAX_DATE_MS)).toBe(waitDeadline(input, MAX_DATE_MS));
      }
      const safe = privateSafeProviderError(echoing({ retryAfterMs: input as number })) as MembraneError;
      expect(everything(safe)).not.toContain(ECHO);
      expect(safe.retryAfterMs).toBe(expected);
      expect(safe.message).not.toMatch(/Infinity|NaN/);
    }
    expect(waitDeadline(PRIVATE_RELEASE_ONLY_RETRY_AFTER_MS, NOW)).toBeNull();
    expect(waitDeadline(privateSafeRetryAfterMs(Number.NEGATIVE_INFINITY), NOW)).toBe(NOW);
  });

  test('a MembraneError from another membrane copy (recognised by name) and other thrown values', () => {
    const foreign = Object.assign(new Error(ECHO), { name: 'MembraneError', type: 'auth', retryable: false, httpStatus: 401, rawRequest: ECHO });
    const safe = privateSafeProviderError(foreign);
    expect(everything(safe)).not.toContain(ECHO);
    expect(safe).toMatchObject({ name: 'MembraneError', type: 'auth', httpStatus: 401, retryable: false });
    const plain = privateSafeProviderError(Object.assign(new Error(ECHO), { status: 403, body: ECHO }));
    expect(everything(plain)).not.toContain(ECHO);
    expect(plain).not.toBeInstanceOf(MembraneError);
    expect(plain).toMatchObject({ status: 403, httpStatus: 403 });
    expect(everything(privateSafeProviderError(ECHO))).not.toContain(ECHO);
    expect(everything(privateSafeProviderError({ message: ECHO }))).not.toContain(ECHO);
  });
});

describe('LoggingProviderAdapter error observer (the credential monitor)', () => {
  function setup(error: Error) {
    const dir = mkdtempSync(join(tmpdir(), 'private-provider-error-'));
    dirs.push(dir);
    const inner = {
      name: 'synthetic', supportsModel: () => true,
      complete: async () => { throw error; },
      stream: async () => { throw error; },
      // Declares completion evidence, so a private attempt is honored (and fails here).
      [PRIVATE_COMPLETION_EVIDENCE]: () => undefined,
    } as unknown as ProviderAdapter;
    const adapter = new LoggingProviderAdapter(inner, join(dir, 'calls.jsonl'));
    const alerts: Array<{ kind: string; message: string }> = [];
    const monitor = new CredentialMonitor({
      source: { provider: 'synthetic', canRefresh: () => false },
      alert: (kind, message) => alerts.push({ kind, message }),
    });
    adapter.onProviderError = (e: unknown) => monitor.observeError(e);
    const request = { model: 'synthetic', messages: [], maxTokens: 1 } as unknown as ProviderRequest;
    return { adapter, alerts, monitor, request, log: () => readFileSync(join(dir, 'calls.jsonl'), 'utf8') };
  }

  test('a private attempt: same auth verdict, fixed text; the caller still gets the original error', async () => {
    const original = echoing({ type: 'auth', httpStatus: 401, retryable: false, retryAfterMs: undefined });
    const { adapter, alerts, monitor, request, log } = setup(original);
    const thrown = await runPrivateProviderAttempt('unit', () => adapter.stream(request, {}).then(() => null, (e: unknown) => e));
    expect(thrown).toBe(original);
    expect(monitor.snapshot().kind).toBe('auth-rejected');
    expect(JSON.stringify({ alerts, state: monitor.snapshot(), log: log() })).not.toContain(ECHO);
    expect(alerts.map((a) => a.kind)).toEqual(['auth-rejected']);
    monitor.dispose();
  });

  test('ordinary control: outside a private attempt the observer behaviour is unchanged', async () => {
    const { adapter, alerts, monitor, request } = setup(echoing({ type: 'auth', httpStatus: 401, retryable: false }));
    await adapter.stream(request, {}).catch(() => undefined);
    expect(monitor.snapshot().kind).toBe('auth-rejected');
    expect(alerts[0]!.message).toContain(ECHO);
    monitor.dispose();
  });
});
