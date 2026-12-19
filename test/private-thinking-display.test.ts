// Benign in-memory transport only: real membrane + SDK serialization and
// private reader, no sockets, provider, credentials or private data.
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderRequest, ProviderRequestOptions } from '@animalabs/membrane';
import { LoggingAnthropicAdapter } from '../src/logging-adapter.js';
import { runPrivateProviderAttempt } from '../src/private-provider-attempt.js';

const BINDING = 'thinking-binding-controls-2026-08-01';
const UPDATES = 'thinking-display-updates-2026-08-18';
const drop = { prefix_mismatch_behavior: 'drop_block' };
const native = { requestContext: { formatterName: 'native', toolMode: 'native' } } as ProviderRequestOptions;
const request = (model = 'claude-opus-5-5'): ProviderRequest => ({
  model, maxTokens: 1024,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello.' }] }],
});
function reply(stream: boolean, model: string): Response {
  const message = {
    id: 'msg_fixture', type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (!stream) return Response.json({ ...message, content: [{ type: 'text', text: 'Hello.' }], stop_reason: 'end_turn' });
  const events = [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

test('private adaptive display is omitted; ordinary stream and complete retain their wire policy', async () => {
  const dir = mkdtempSync(join(process.cwd(), 'tmp-private-display-'));
  const originalFetch = globalThis.fetch;
  const sent: Array<{ body: Record<string, any>; headers: Headers }> = [];
  // Every fetch is answered in memory, even an unexpected URL. Never delegate.
  globalThis.fetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    sent.push({ body, headers: new Headers(init?.headers) });
    return reply(body.stream === true, body.model);
  }) as typeof fetch;
  const observed: unknown[] = [];
  const adapter = new LoggingAnthropicAdapter({
    apiKey: 'synthetic-test-key', baseURL: 'https://fixture.invalid',
    cacheKeepalive: { enabled: false }, defaultHeaders: { 'anthropic-beta': 'fixture-beta' },
  }, join(dir, 'calls.jsonl'), () => ({ enabled: false, budgetTokens: 0, effort: 'high' }), r => observed.push(r));
  const run = async (req: ProviderRequest) => runPrivateProviderAttempt('fixture', async attempt => {
    const result = await adapter.stream(req, { onChunk() {} }, native);
    expect(result.stopReason).toBe('end_turn');
    expect(attempt.completion).toEqual({ protocol: 'anthropic-messages', token: 'end_turn' });
    expect(attempt.honored).toBe(1);
    expect(attempt.unaccountedInput).toBe(0);
  });
  const betas = (i: number) => sent[i]!.headers.get('anthropic-beta')!.split(',');
  try {
    expect(adapter.supportsPrivateAttempts).toBe(true);
    const req = request();
    const before = JSON.stringify(req);
    await run(req);
    await adapter.stream(req, { onChunk() {} }, native);
    await adapter.complete(req);
    expect(JSON.stringify(req)).toBe(before);
    expect(sent[0]!.body.thinking).toEqual({ type: 'adaptive', display: 'omitted', block_binding: drop });
    expect(sent[1]!.body.thinking).toEqual({ type: 'adaptive', display: 'updates', block_binding: drop });
    expect(sent[2]!.body.thinking).toBeUndefined();
    expect(betas(0)).toEqual(['fixture-beta', BINDING]);
    expect(betas(1)).toEqual(['fixture-beta', BINDING, UPDATES]);
    expect(betas(2)).toEqual(['fixture-beta']);
    const ordinaryBody = { ...sent[1]!.body, thinking: { ...sent[1]!.body.thinking, display: 'omitted' } };
    expect(sent[0]!.body).toEqual(ordinaryBody);
    expect(sent[0]!.body.output_config).toEqual({ effort: 'high' });
    expect(observed).toHaveLength(2); // private call has no ledger observer
    const privateRow = JSON.parse(readFileSync(join(dir, 'calls.jsonl'), 'utf8').split('\n')[0]!);
    expect(Object.keys(privateRow).sort()).toEqual(['durationMs', 'kind', 'private', 'timestamp', 'type']);

    // Effective extra config wins; preserve binding and signed input carriers.
    const signed = { type: 'thinking', thinking: '', signature: 'synthetic-signature' };
    const explicit = { ...request(), extra: { thinking: { type: 'adaptive', display: 'updates', block_binding: drop } } };
    explicit.messages = [{ role: 'assistant', content: [signed] }, ...explicit.messages] as ProviderRequest['messages'];
    const original = JSON.stringify(explicit);
    await run(explicit);
    expect(sent[3]!.body.thinking).toEqual({ type: 'adaptive', display: 'omitted', block_binding: drop });
    expect(sent[3]!.body.messages[0].content).toEqual([signed]);
    expect(betas(3)).not.toContain(UPDATES);
    expect(JSON.stringify(explicit)).toBe(original);

    // Reasoning-setting adaptive config is also quiet without changing effort.
    const on = new LoggingAnthropicAdapter({ apiKey: 'synthetic-test-key', cacheKeepalive: { enabled: false } },
      join(dir, 'on.jsonl'), () => ({ enabled: true, budgetTokens: 0, display: 'summarized', effort: 'high' }));
    await runPrivateProviderAttempt('fixture-on', () => on.stream(req, { onChunk() {} }, native));
    await on.stream(req, { onChunk() {} }, native);
    await on.complete(req);
    expect(sent[4]!.body.thinking).toEqual({ type: 'adaptive', display: 'omitted', block_binding: drop });
    expect(betas(4)).toEqual([BINDING]);
    expect(sent[5]!.body.thinking).toEqual({ type: 'adaptive', display: 'summarized', block_binding: drop });
    expect(sent[6]!.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(sent[6]!.body.output_config).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('private display override preserves config fields and does not invent nonadaptive policy', () => {
  const adapter = new LoggingAnthropicAdapter({ apiKey: 'synthetic-test-key', cacheKeepalive: { enabled: false } }, '/dev/null');
  const apply = (r: ProviderRequest) => (adapter as unknown as {
    withPrivateThinkingDisplay(r: ProviderRequest): ProviderRequest;
  }).withPrivateThinkingDisplay(r);
  for (const thinking of [undefined, { type: 'enabled', budget_tokens: 128 }, { type: 'disabled' }]) {
    const req = { ...request(), extra: { thinking } };
    expect(apply(req)).toBe(req);
  }
  const req = {
    ...request(),
    thinking: { enabled: true, type: 'adaptive', display: 'summarized' },
    extra: { output_config: { effort: 'high' }, thinking: { type: 'adaptive', display: 'updates', block_binding: drop } },
  } as ProviderRequest;
  const before = JSON.stringify(req);
  expect(apply(req).extra).toEqual({
    output_config: { effort: 'high' }, thinking: { type: 'adaptive', display: 'omitted', block_binding: drop },
  });
  expect(JSON.stringify(req)).toBe(before);
});
