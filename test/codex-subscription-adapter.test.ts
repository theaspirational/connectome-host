import { afterEach, describe, expect, test } from 'bun:test';
import { OpenAIResponsesAPIAdapter, type ProviderRequest } from '@animalabs/membrane';
import { CodexSubscriptionAdapter, codexGateAuth, parseCodexRequireExistingLogin } from '../src/codex-subscription-adapter.js';
import { isEmptyProviderTurn, LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';

const originalFetch = globalThis.fetch;
const originalBaseURL = process.env.CODEX_BASE_URL;
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalBaseURL === undefined) delete process.env.CODEX_BASE_URL;
  else process.env.CODEX_BASE_URL = originalBaseURL;
});
const request: ProviderRequest = { model: 'gpt-5.4', messages: [], maxTokens: 100 };
const completed = () => new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n');

describe('Codex host integration', () => {
  for (const prefix of ['', 'already visible']) {
    test(`blank completion is non-transient, wake only without visible deltas (${prefix || 'none'})`, async () => {
      const events = [
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: prefix },
        { type: 'response.completed', response: {
          status: 'completed', output: [
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '  \n' }] },
          ],
        } },
      ];
      globalThis.fetch = async () => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''));
      const wrapped = new LoggingProviderAdapter(new CodexSubscriptionAdapter({
        authProvider: { getAccessToken: async () => 'fixture' },
      }), '/dev/null');
      const observed: string[] = [];
      wrapped.onProviderSuccess = () => observed.push('success');
      let wakeEligible = false;
      wrapped.onProviderError = error => {
        wakeEligible = error instanceof Error && isEmptyProviderTurn(error);
        observed.push('error');
      };
      const turn = { ...request, messages: [{ role: 'user', content: 'Hello' }] };
      await expect(wrapped.stream(turn, { onChunk: chunk => observed.push(chunk) }))
        .rejects.toMatchObject({ type: 'server', providerErrorCode: 'empty_response', retryable: false });
      expect(wakeEligible).toBe(!prefix);
      expect(observed).toEqual(prefix ? [prefix, 'error'] : ['error']);
    });
  }

  test('a skip_reply function call alongside empty text is a deliberate action', async () => {
    const output = [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] },
      { type: 'function_call', name: 'skip_reply', call_id: 'skip1', arguments: '{}' },
    ];
    globalThis.fetch = async () => new Response('data: ' + JSON.stringify({
      type: 'response.completed', response: { status: 'completed', output },
    }) + '\n\n');
    const wrapped = new LoggingProviderAdapter(new CodexSubscriptionAdapter({
      authProvider: { getAccessToken: async () => 'fixture' },
    }), '/dev/null');
    const r = await wrapped.stream({ ...request, messages: [{ role: 'user', content: 'fixture' }] }, { onChunk() {} });
    expect(r.stopReason).toBe('tool_use');
    expect(r.content).toContainEqual(expect.objectContaining({ type: 'tool_use', name: 'skip_reply' }));
  });

  test('a blank answer after a tool result is not checked', async () => {
    globalThis.fetch = async () => new Response('data: ' + JSON.stringify({
      type: 'response.completed', response: { status: 'completed', output: [] },
    }) + '\n\n');
    const wrapped = new LoggingProviderAdapter(new CodexSubscriptionAdapter({
      authProvider: { getAccessToken: async () => 'fixture' },
    }), '/dev/null');
    const r = await wrapped.stream({ ...request, messages: [
      { role: 'user', content: 'fixture' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'echo', input: {} }] },
      { role: 'tool', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] },
    ] } as ProviderRequest, { onChunk() {} });
    expect(r.stopReason).toBe('end_turn');
  });

  test('bridges token refresh and the refreshed account ID to Membrane', async () => {
    const flags: boolean[] = [];
    const headers: Headers[] = [];
    let account = 'old-account';
    globalThis.fetch = async (_url, init) => {
      headers.push(new Headers(init?.headers));
      return headers.length === 1 ? new Response('expired', { status: 401 }) : completed();
    };
    const adapter = new CodexSubscriptionAdapter({ requireExistingLogin: true, authProvider: {
      getAccessToken: async (forceRefresh = false) => {
        flags.push(forceRefresh);
        if (forceRefresh) account = 'new-account';
        return forceRefresh ? 'fresh' : 'expired';
      },
      getAccountId: () => account,
    } });
    expect(adapter).toBeInstanceOf(OpenAIResponsesAPIAdapter);
    expect(adapter.usageCacheConvention).toBe('cache-inclusive');
    await adapter.complete(request);
    expect(flags).toEqual([false, true]);
    expect(headers[1]?.get('authorization')).toBe('Bearer fresh');
    expect(headers[1]?.get('chatgpt-account-id')).toBe('new-account');
  });

  test('preserves CODEX_BASE_URL, Fast controls and auth disposal', async () => {
    process.env.CODEX_BASE_URL = 'https://example.test/codex/';
    const calls: Array<{ url: string; body: any }> = [];
    let disposed = false;
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return completed();
    };
    const adapter = new CodexSubscriptionAdapter({ fastMode: true, authProvider: {
      getAccessToken: async () => 'token', dispose: () => { disposed = true; },
    } });
    expect(adapter.isFastMode()).toBe(true);
    await adapter.complete(request);
    adapter.setFastMode(false);
    await adapter.complete(request);
    expect(calls[0]?.url).toBe('https://example.test/codex/responses');
    expect(calls[0]?.body.service_tier).toBe('priority');
    expect(calls[1]?.body.service_tier).toBeUndefined();
    adapter.dispose();
    expect(disposed).toBe(true);
  });

  test('a gate token authenticates to the gate, with no login and no account id', async () => {
    expect(codexGateAuth({})).toBeUndefined();
    expect(codexGateAuth({ CODEX_GATE_TOKEN: '  ' })).toBeUndefined();
    expect(() => codexGateAuth({ CODEX_GATE_TOKEN: 'gt_x' })).toThrow(/CODEX_BASE_URL/);
    process.env.CODEX_BASE_URL = 'https://gate.test/codex';
    const auth = codexGateAuth({ CODEX_GATE_TOKEN: 'gt_devops', CODEX_BASE_URL: process.env.CODEX_BASE_URL })!;
    const seen: Array<{ url: string; headers: Headers }> = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), headers: new Headers(init?.headers) });
      return seen.length === 1 ? new Response('expired', { status: 401 }) : completed();
    };
    const adapter = new CodexSubscriptionAdapter({ requireExistingLogin: true, authProvider: auth });
    await adapter.complete(request);
    expect(seen.map((c) => c.url)).toEqual(['https://gate.test/codex/responses', 'https://gate.test/codex/responses']);
    expect(seen.every((c) => c.headers.get('authorization') === 'Bearer gt_devops')).toBe(true);
    expect(seen[0]!.headers.get('chatgpt-account-id')).toBeNull();
    expect(await adapter.readRateLimits()).toBeNull();
    const source = adapter.credentialSource();
    expect(source.provider).toBe('openai-codex via https://gate.test/codex');
    expect(source.canRefresh()).toBe(false);
    expect(source.refresh).toBeUndefined();
    expect(source.login).toBeUndefined();
    expect(source.setToken).toBeUndefined();
    expect(source.probe).toBeUndefined();
    adapter.dispose();
  });

  test('passes explicit endpoint configuration through the host wrapper', async () => {
    process.env.CODEX_BASE_URL = 'https://unused.test';
    let endpoint: string | undefined;
    globalThis.fetch = async url => { endpoint = String(url); return completed(); };
    await new CodexSubscriptionAdapter({ baseURL: 'https://explicit.test', authProvider: { getAccessToken: async () => 'token' } }).complete(request);
    expect(endpoint).toBe('https://explicit.test/responses');
  });
});

for (const mode of ['subscription', 'api'] as const) {
  for (const lane of ['complete', 'stream'] as const) {
    test(`logging wrapper preserves disjoint Membrane usage (${mode}/${lane})`, async () => {
      const { Membrane, OpenAIResponsesFormatter } = await import('@animalabs/membrane');
      const { LoggingProviderAdapter } = await import('../src/logging-provider-wrapper.js');
      const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const dir = mkdtempSync(`${tmpdir()}/codex-usage-`);
      try {
        const data = { status: 'completed', model: 'gpt-5.4', output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] },
        ], usage: { input_tokens: 100, output_tokens: 2, input_tokens_details: { cached_tokens: 80 } } };
        globalThis.fetch = async (_url, init) => JSON.parse(String(init?.body)).stream
          ? new Response(`data: ${JSON.stringify({ type: 'response.completed', response: data })}\n\n`)
          : new Response(JSON.stringify(data));
        const adapter = mode === 'subscription'
          ? new CodexSubscriptionAdapter({ authProvider: { getAccessToken: async () => 'token' } })
          : new OpenAIResponsesAPIAdapter({ apiKey: 'sk-fixture' });
        const wrapped = new LoggingProviderAdapter(adapter, `${dir}/calls.jsonl`);
        const membrane = new Membrane(wrapped, { formatter: new OpenAIResponsesFormatter() });
        const normalized = { messages: [{ participant: 'user', content: [{ type: 'text' as const, text: 'hello' }] }], config: { model: 'gpt-5.4', maxTokens: 100 } };
        const response = lane === 'complete' ? await membrane.complete(normalized) : await membrane.stream(normalized, { onChunk: () => {} });
        expect(response.usage.inputTokens).toBe(20);
        expect(response.usage.cacheReadTokens).toBe(80);
        const log = JSON.parse(readFileSync(`${dir}/calls.jsonl`, 'utf8').trim());
        expect(log.response.usage.inputTokens).toBe(100);
        expect(log.response.usage.cacheConvention).toBe('cache-inclusive');
        expect(log.provider).toBe(mode === 'subscription' ? 'openai-codex' : 'openai-responses-api');
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
}

test('wrapped subscription maintenance calls keep participant attribution', async () => {
  const { Membrane, OpenAIResponsesFormatter, NativeFormatter } = await import('@animalabs/membrane');
  const { LoggingProviderAdapter } = await import('../src/logging-provider-wrapper.js');
  let input: unknown;
  globalThis.fetch = async (_url, init) => { input = JSON.parse(String(init?.body)).input; return completed(); };
  const adapter = new LoggingProviderAdapter(new CodexSubscriptionAdapter({ authProvider: { getAccessToken: async () => 't' } }), '/dev/null');
  const membrane = new Membrane(adapter, { formatter: new OpenAIResponsesFormatter() });
  await membrane.complete({ messages: [
    { participant: 'Alice', content: [{ type: 'text', text: 'first' }] },
    { participant: 'Bob', content: [{ type: 'text', text: 'second' }] },
  ], config: { model: 'gpt-5.4', maxTokens: 100 } }, { formatter: new NativeFormatter({ participantMode: 'multiuser' }) });
  expect(JSON.stringify(input)).toContain('Alice: first');
  expect(JSON.stringify(input)).toContain('Bob: second');
  expect(adapter.requiresNativeResponsesInput).toBe(false);
});

describe('login policy of an adapter', () => {
  test('public flag parser preserves opt-in values and warns when an unknown value leaves login enabled', () => {
    const warnings: string[] = [];
    const parse = (value: string | undefined) => parseCodexRequireExistingLogin(value, message => warnings.push(message));
    for (const value of ['1', 'true', ' TRUE ', ' 1 ']) expect(parse(value)).toBe(true);
    for (const value of [undefined, '', ' ', '0', 'false', ' FALSE ']) expect(parse(value)).toBe(false);
    expect(warnings).toEqual([]);
    for (const value of ['yes', 'treu', 'synthetic-private-value']) expect(parse(value)).toBe(false);
    expect(warnings).toHaveLength(3);
    expect(warnings.every(message => message.includes('CODEX_REQUIRE_EXISTING_LOGIN') && message.includes('restriction is off'))).toBe(true);
    expect(warnings.join()).not.toContain('synthetic-private-value');
  });

  for (const requireExistingLogin of [undefined, false]) {
    test(`keeps explicit login when requireExistingLogin=${requireExistingLogin}`, async () => {
      const calls: string[] = [];
      const adapter = new CodexSubscriptionAdapter({
        requireExistingLogin,
        authProvider: {
          getAccessToken: async forceRefresh => { calls.push(`token:${forceRefresh}`); return 'token'; },
          logout: async () => { calls.push('logout'); },
        },
      });
      await adapter.credentialSource().login!();
      expect(calls).toEqual(['logout', 'token:true']);
    });
  }

  test('refuses explicit login before logout and keeps refresh available', async () => {
    let logouts = 0;
    const refreshes: boolean[] = [];
    const adapter = new CodexSubscriptionAdapter({
      requireExistingLogin: true,
      authProvider: {
        getAccessToken: async (forceRefresh = false) => { refreshes.push(forceRefresh); return 'existing-token'; },
        logout: async () => { logouts++; },
      },
    });
    await expect(adapter.login()).rejects.toThrow(/existing ChatGPT login/i);
    expect(logouts).toBe(0);
    expect(refreshes).toEqual([]);
    const source = adapter.credentialSource();
    expect(source.login).toBeUndefined();
    expect(source.canRefresh()).toBe(true);
    await source.refresh!();
    expect(refreshes).toEqual([true]);
  });
});
