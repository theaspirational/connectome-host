import { expect, test } from 'bun:test';
import { PILOT_MAX_REQUEST_BYTES, PilotMessagesWire } from '../src/pilot-messages-wire.js';

const url = 'http://127.0.0.1:8484/anthropic/v1/messages';
const token = 'synthetic-gate-token';
const payload = { model: 'claude-haiku-5-5', stream: true, max_tokens: 1024, messages: [] };
const body = JSON.stringify(payload);
const init: RequestInit = {
  method: 'POST', body, headers: { 'content-type': 'application/json', 'x-stainless-retry-count': '0', 'x-api-key': token },
};
const ok = () => new Response('synthetic', { headers: { 'content-type': 'text/event-stream' } });

test('A, B and Review consume once, synchronously before I/O, sending the exact string', async () => {
  const guard = new PilotMessagesWire();
  let used = 0, hits = 0;
  const minimumBody = JSON.stringify({ ...payload, max_tokens: 1 });
  const transport = ((input: unknown, options: RequestInit) => {
    hits++;
    expect(used).toBe(hits);
    expect(input).toBe(url);
    expect(options.body).toBe(hits === 3 ? minimumBody : body);
    expect(options.method).toBe('POST');
    expect(options.redirect).toBe('error');
    expect(options.keepalive).toBe(false);
    expect(new Headers(options.headers).get('connection')).toBe('close');
    expect(new Headers(options.headers).get('x-api-key')).toBe(token);
    return Promise.resolve(ok());
  }) as typeof fetch;
  for (const slot of [1, 2, 3] as const) {
    await guard.wrap(transport, slot, () => true, () => used++)(url, slot === 3 ? { ...init, body: minimumBody } : init);
  }
  await expect(guard.wrap(transport, 3, () => true, () => used++)(url, init)).rejects.toThrow();
  expect([used, hits, guard.closed]).toEqual([3, 3, true]);
});

const controls: Record<string, [unknown, RequestInit]> = {
  'different origin': ['https://elsewhere.invalid/v1/messages', init],
  'direct Anthropic': ['https://api.anthropic.com/v1/messages', init],
  'loopback hostname alias': [url.replace('127.0.0.1', 'localhost'), init],
  'different loopback port': [url.replace(':8484', ':8485'), init],
  'missing Gate leg': [url.replace('/anthropic', ''), init],
  'userinfo': [url.replace('://', '://test@'), init],
  'prefix or other endpoint': [url + '/count_tokens', init],
  'query': [url + '?', init],
  'fragment': [url + '#', init],
  'normalized alias': [url.replace('/messages', '/./messages'), init],
  'Request input': [new Request(url), init],
  'URL object input': [new URL(url), init],
  'unexpected fetch option': [url, { ...init, redirect: 'follow' }],
  'other verb': [url, { ...init, method: 'GET' }],
  'a non-string body': [url, { ...init, body: new Blob([body]) }],
  'invalid JSON': [url, { ...init, body: '{' }],
  'duplicate key': [url, { ...init, body: body.replace('{', '{"model":"other",') }],
  'character bound': [url, { ...init, body: JSON.stringify({ ...payload, pad: 'z'.repeat(PILOT_MAX_REQUEST_BYTES) }) }],
  'UTF-8 byte bound': [url, { ...init, body: JSON.stringify({ ...payload, pad: 'é'.repeat(PILOT_MAX_REQUEST_BYTES / 2) }) }],
  'SDK retry header': [url, { ...init, headers: { ...init.headers, 'x-stainless-retry-count': '1' } }],
  'missing Gate token': [url, { ...init, headers: { 'content-type': 'application/json', 'x-stainless-retry-count': '0' } }],
  'empty Gate token': [url, { ...init, headers: { ...init.headers, 'x-api-key': ' ' } }],
  'bearer override': [url, { ...init, headers: { ...init.headers, authorization: 'Bearer synthetic-override' } }],
  'Gate token override': [url, { ...init, headers: { ...init.headers, 'x-gate-token': 'synthetic-override' } }],
  'Gate route override': [url, { ...init, headers: { ...init.headers, 'x-gate-route': 'other' } }],
  'Host override': [url, { ...init, headers: { ...init.headers, host: 'other.invalid' } }],
  'already aborted': [url, { ...init, signal: AbortSignal.abort() }],
};
for (const [name, patch] of Object.entries({
  model: { model: 'not-haiku' }, stream: { stream: false }, zero: { max_tokens: 0 }, over: { max_tokens: 1025 },
  fractional: { max_tokens: 1.5 }, string: { max_tokens: '1' }, tools: { tools: [] }, choice: { tool_choice: null },
  'server-side MCP': { mcp_servers: [] },
})) controls[name] = [url, { ...init, body: JSON.stringify({ ...payload, ...patch }) }];

for (const [name, [input, options]] of Object.entries(controls)) {
  test(`rejects ${name} before I/O and closes subsequent admission`, async () => {
    const guard = new PilotMessagesWire();
    let hits = 0, used = 0;
    const transport = (() => { hits++; return Promise.resolve(ok()); }) as typeof fetch;
    const send = guard.wrap(transport, 1, () => true, () => used++);
    await expect(send(input, options)).rejects.toThrow('Pilot Messages send refused or failed');
    await expect(send(url, init)).rejects.toThrow();
    expect([used, hits, guard.closed]).toEqual([0, 0, true]);
  });
}

for (const [name, slot, owns] of [['B before A', 2, true], ['Review before A/B', 3, true], ['foreign attempt', 1, false]] as const) {
  test(name, async () => {
    const guard = new PilotMessagesWire();
    let hits = 0, used = 0;
    const transport = (() => { hits++; return Promise.resolve(ok()); }) as typeof fetch;
    await expect(guard.wrap(transport, slot, () => owns, () => used++)(url, init)).rejects.toThrow('Pilot Messages');
    expect([used, hits, guard.closed]).toEqual([0, 0, true]);
  });
}

for (const [name, response] of [
  ['redirect', () => Response.redirect('https://other.invalid')],
  ['redirected success back to the same URL', () => Object.defineProperties(ok(), {
    redirected: { value: true }, url: { value: url },
  })],
  ['success with a different final URL', () => Object.defineProperty(ok(), 'url', { value: 'https://other.invalid' })],
  ['HTTP failure', () => new Response('not to be surfaced', { status: 429 })],
  ['network failure', () => { throw new Error('not to be surfaced'); }],
  ['partial response', () => new Response('synthetic', { status: 206, headers: { 'content-type': 'text/event-stream' } })],
  ['wrong response protocol', () => new Response('not to be surfaced')],
] as const) {
  test(`${name} burns A and does not allow reuse or B`, async () => {
    const guard = new PilotMessagesWire();
    let used = 0, hits = 0;
    const transport = (async () => {
      expect(used).toBe(++hits);
      return response();
    }) as typeof fetch;
    const attempt = guard.wrap(transport, 1, () => true, () => used++);
    await expect(attempt(url, init)).rejects.toThrow('Pilot Messages send refused or failed');
    await expect(attempt(url, init)).rejects.toThrow();
    await expect(guard.wrap(transport, 2, () => true, () => used++)(url, init)).rejects.toThrow();
    expect([used, hits, guard.closed]).toEqual([1, 1, true]);
  });
}

test('concurrent replay aborts the in-flight send and never reaches transport again', async () => {
  const guard = new PilotMessagesWire();
  let signal: AbortSignal | null | undefined;
  let finish!: (response: Response) => void;
  let hits = 0;
  const transport = ((_input: unknown, options: RequestInit) => {
    hits++;
    signal = options.signal;
    return new Promise<Response>(resolve => { finish = resolve; });
  }) as typeof fetch;
  const send = guard.wrap(transport, 1, () => true, () => {});
  const first = send(url, init);
  await expect(send(url, init)).rejects.toThrow();
  expect(signal?.aborted).toBe(true);
  finish(ok());
  await expect(first).rejects.toThrow();
  expect(hits).toBe(1);
});
