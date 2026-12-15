import { expect, test } from 'bun:test';
import type { ProviderRequest, ProviderResponse } from '@animalabs/membrane';
import { FictionalPilotCapture } from '../src/fictional-pilot-capture.js';

const req = (content: unknown = 'synthetic prompt'): ProviderRequest => ({
  model: 'claude-haiku-5-5', maxTokens: 1024, messages: [{ role: 'user', content }],
});
const res = (content: unknown = [{ type: 'text', text: 'plain return' }],
  providerStopReason = 'end_turn'): ProviderResponse => ({
  content, stopReason: providerStopReason, providerStopReason, usage: { inputTokens: 1, outputTokens: 1 },
  raw: { rawResponse: 'raw-envelope-canary' },
});

test('capture copies only typed fields in order before any later mutation', () => {
  const capture = new FictionalPilotCapture();
  const visible = { type: 'text', text: '\nTwo <script> & moons 🌒\r\n', signature: 'signature-canary' };
  const schema = { type: 'object', properties: { coordinates: { enum: ['amber', null, false, 3] } },
    additionalProperties: false, required: ['coordinates'] };
  const request = {
    ...req([
      visible, { type: 'thinking', thinking: 'thinking-canary', signature: 'signature-canary' },
      { type: 'redacted_thinking', data: 'opaque-canary' },
      { type: 'tool_use', id: 'call-link-123', name: 'new-fiction-tool', input: { coordinates: ['amber', 16] } },
      { type: 'tool_result', tool_use_id: 'call-link-123', is_error: false, content: [
        { type: 'text', text: 'result-first' }, { type: 'text', text: 'result-second' },
      ] },
    ]),
    extra: { normalizedMessages: { content: 'normalized-canary' } },
    system: [{ type: 'text', text: 'synthetic system', cache_control: { value: 'cache-canary' } }],
    tools: [{ name: 'new-fiction-tool', description: 'new-fiction-description', input_schema: schema,
      headers: { Authorization: 'header-canary' } }],
    env: { TOKEN: 'env-canary' },
  };
  const ordinary = capture.start('Ordinary', 'stream', request)!;
  visible.text = 'mutated-canary';
  schema.properties.coordinates.enum.reverse();
  const privateReply = capture.start('Native Review', 'stream', req('private suffix phrase'))!;
  // Completion order must not reorder request rows.
  privateReply(res([
    { type: 'thinking', thinking: 'thinking-canary', signature: 'signature-canary' },
    { type: 'text', text: 'novel private reply' },
  ]));
  ordinary(res());
  const html = capture.html()!;
  let index = 0;
  for (const phrase of ['new-fiction-tool', 'new-fiction-description',
    '"amber",', 'synthetic system', '\nTwo &lt;script&gt; &amp; moons 🌒&#13;\n',
    'Tool invocation', 'call-link-123', 'Tool result', '"is_error": false', 'result-first', 'result-second',
    'plain return', 'private suffix phrase', 'novel private reply']) {
    index = html.indexOf(phrase, index) + 1;
    expect(index).toBeGreaterThan(0);
  }
  expect(html).not.toMatch(/-canary|\[withheld\]|<script>/);
  expect(html).toContain('formatted Host adapter entrance (pre-adapter/SDK)');
});

test('unsupported, incomplete, and over-limit runs never render a partial capture', () => {
  const successfulCalls = () => {
    const capture = new FictionalPilotCapture();
    capture.start('Ordinary', 'stream', req())!(res());
    capture.start('Native Review', 'stream', req())!(res());
    expect(capture.html()).toBeDefined();
    return capture;
  };
  for (const bad of [
    req([{ type: 'image', source: { data: 'not text' } }]),
    req([{ type: 'text', text: '', rawItem: { type: 'future_model_content', text: 'opaque' } }]),
    req([{ type: 'tool_use', id: 'i', name: 'n', input: { credentials: { token: 'no' } } }]),
    req([{ type: 'text', get text() { throw new Error('never invoke getter'); } }]),
    { ...req(), extra: { messages: [] } },
    req('🌒'.repeat(140_000)),
    req(Array(24_001).fill({ type: 'text', text: 'unsupported count' })),
  ]) {
    const capture = successfulCalls();
    expect(capture.start('Ordinary', 'stream', bad)).toBeUndefined();
    expect(capture.html()).toBeUndefined();
  }
  for (const reply of [undefined, res([], 'max_tokens'), res([{ type: 'tool_use',
    id: 'i', name: 'n', input: {}, unparseableInput: 'discarded invalid JSON' }], 'tool_use')]) {
    const capture = successfulCalls();
    capture.start('Ordinary', 'stream', req())!(reply);
    expect(capture.html()).toBeUndefined();
  }
  const calls = successfulCalls();
  for (let i = 1; i < 24; i++) calls.start('Ordinary', 'stream', req())!(res());
  expect(calls.html()).toBeDefined();
  expect(calls.start('Ordinary', 'stream', req())).toBeUndefined();
  expect(calls.html()).toBeUndefined();

  const pending = successfulCalls();
  pending.start('Native Review', 'stream', req());
  expect(pending.html()).toBeUndefined();
  const ordinaryOnly = new FictionalPilotCapture();
  ordinaryOnly.start('Ordinary', 'stream', req())!(res());
  expect(ordinaryOnly.html()).toBeUndefined();
});
