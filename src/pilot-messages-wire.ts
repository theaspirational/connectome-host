// This hook sees the SDK's final serialized request, not a Membrane
// onRequest estimate. It is not a generic fetch wrapper or an egress policy.
import { Buffer } from 'node:buffer';
import type { PilotMessagesPreview } from './pilot-messages-preview.js';

// The SDK appends /v1/messages to the literal Anthropic leg, not its origin.
export const PILOT_GATE_BASE_URL = 'http://127.0.0.1:8484/anthropic';
const MESSAGES_URL = PILOT_GATE_BASE_URL + '/v1/messages';
const BODY_KEYS = new Set(['model', 'stream', 'max_tokens', 'messages', 'system', 'thinking']);
export const PILOT_MAX_REQUEST_BYTES = 1024 * 1024;

export type PilotFetch = (input: unknown, init: RequestInit) => Promise<Response>;

export function pilotWireFailure(): Error {
  return new Error('Pilot Messages send refused or failed');
}

/** One process-local cap, shared by ordinary A/B and the native Review. */
export class PilotMessagesWire {
  private readonly abort = new AbortController();
  private sends = 0;

  get closed(): boolean { return this.abort.signal.aborted; }

  close(): void { this.abort.abort(pilotWireFailure()); }

  refuse(): never {
    this.close();
    throw pilotWireFailure();
  }

  // Slot and ownership are checked at fetch, not reserved on a build or
  // trace. Consume synchronously before calling even a synchronous transport.
  wrap(inner: typeof fetch, slot: 1 | 2 | 3, ownsAttempt: () => boolean, consumed: () => void, preview?: PilotMessagesPreview): PilotFetch {
    return async (input, init) => {
      try {
        if (this.closed || slot !== this.sends + 1 || !ownsAttempt()) return this.refuse();
        const url = input;
        const body = init.body;
        if (url !== MESSAGES_URL || init.method !== 'POST' || init.signal?.aborted ||
            Object.keys(init).some(key => !['body', 'method', 'headers', 'signal'].includes(key)) ||
            typeof body !== 'string' || body.length > PILOT_MAX_REQUEST_BYTES ||
            Buffer.byteLength(body, 'utf8') > PILOT_MAX_REQUEST_BYTES) return this.refuse();

        const parsed = JSON.parse(body);
        // SDK 0.52 uses JSON.stringify. Refuse ambiguous encodings (including
        // duplicate keys); never replace the inspected string with a rebuild.
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || JSON.stringify(parsed) !== body ||
            parsed.model !== 'claude-haiku-5-5' || parsed.stream !== true ||
            !Number.isInteger(parsed.max_tokens) || parsed.max_tokens < 1 || parsed.max_tokens > 1024 ||
            !Array.isArray(parsed.messages) || !Object.keys(parsed).every(key => BODY_KEYS.has(key))) return this.refuse();

        const headers = new Headers(init.headers);
        // Gate takes x-api-key as the token unless a higher-priority auth
        // header is present. Also prevent selecting a different Gate route.
        if (!headers.get('x-api-key') || headers.get('x-stainless-retry-count') !== '0' ||
            headers.get('content-type') !== 'application/json' ||
            ['host', 'authorization', 'x-gate-token', 'x-gate-route', 'content-encoding', 'content-length', 'transfer-encoding',
              'upgrade', 'proxy-authorization'].some(key => headers.has(key))) return this.refuse();
        headers.set('connection', 'close');
        const signal = init.signal ? AbortSignal.any([init.signal, this.abort.signal]) : this.abort.signal;
        this.sends++;
        consumed();
        // Read the validated, unchanged SDK serialization. Observation cannot grant admission.
        try { preview?.request(slot, parsed); } catch { /* Preview is best effort. */ }
        const response = await inner.call(undefined, url, {
          method: 'POST', body, headers, signal, redirect: 'error', keepalive: false,
        });
        if (this.closed || signal.aborted || response.status !== 200 || response.redirected ||
            (response.url !== '' && response.url !== url) || !response.body ||
            !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
          // Do not allow error/redirect bodies into the SDK or its logs.
          void response.body?.cancel().catch(() => {});
          return this.refuse();
        }
        return response;
      } catch {
        return this.refuse();
      }
    };
  }
}
