import { expect, test } from 'bun:test';
import { PilotMessagesPreview, PILOT_PREVIEW_LIMITS } from '../src/pilot-messages-preview.js';
import { PilotMessagesWire, PILOT_GATE_BASE_URL } from '../src/pilot-messages-wire.js';
import { renderPilotPreview } from './fixtures/haiku-native-host/render-preview.js';

test('empty policy shows no unapproved text, reasoning, IDs or attacker-controlled keys', () => {
  const preview = new PilotMessagesPreview();
  preview.request(1, {
    stream: true, messages: [{
      content: [
        { type: 'text', text: 'never-show-secret-text', id: 'never-show-id' },
        { type: 'thinking', thinking: 'never-show-reasoning', signature: 'never-show-signature' },
        { type: 'redacted_thinking', data: 'never-show-opaque-data' },
        { type: 'image', source: 'never-show-image' },
        { type: 'never-show-type', text: 'never-show-block' },
      ],
      'never-show-key': 'never-show-value',
      role: 'user',
    }], max_tokens: 1024, model: 'claude-haiku-5-5',
  });
  preview.response(1, 'end_turn', [{ type: 'text', text: 'never-show-reply', id: 'never-show-response-id' }]);
  const snapshot = preview.snapshot();
  expect(snapshot[0]!.request!.filter(r => r.path.split('/').length === 3).map(r => r.path))
    .toEqual(['A/request/stream', 'A/request/messages', 'A/request/max_tokens', 'A/request/model']);
  const html = renderPilotPreview(snapshot);
  expect(html).not.toContain('never-show-');
  expect(html).toContain('A/request/messages/0/content/0/@field-2');
  expect(html).toContain('Omitted (opaque reasoning/signature)');
  expect(html).toContain('Omitted (unsupported shape)');
  expect(html).toContain('Omitted (not allowlisted)');
  expect(html).toContain('No admitted request observed.');
});

test('allowlist is path-specific, renders fixture bytes inertly and keeps only screened excerpts', () => {
  const literal = 'A <tag>&"\u202e fixture';
  const rules = {
    'B/request/system': { excerpt: literal },
    'B/response/content/0/text': literal,
  };
  const preview = new PilotMessagesPreview(rules);
  rules['B/request/system'].excerpt = 'unapproved';
  preview.request(1, { system: literal });
  preview.request(2, { system: 'unapproved leading and trailing ' + literal + ' unapproved' });
  preview.response(2, 'end_turn', [{ type: 'text', text: literal + ' unapproved' }]);
  const html = renderPilotPreview(preview.snapshot());
  expect(html.match(/A &lt;tag&gt;&amp;&quot;⟨U\+202E⟩ fixture/g)).toHaveLength(1);
  expect(html).toContain('Exact fixture excerpt; surrounding text omitted');
  expect(html).toContain('id="B/request/system"');
  expect(html).not.toContain('<tag>');
  expect(html).not.toContain('unapproved');
  expect(html).not.toMatch(/<script|<link|<img|https?:\/\//);
  expect(html).toContain('NOT APPROVED FOR PROMOTION');
});

test('bounded rows and text do not retain a partial over-budget block', () => {
  const text = 'a'.repeat(PILOT_PREVIEW_LIMITS.textBytes);
  const preview = new PilotMessagesPreview({
    'Review/request/system/0/text': text,
    'Review/request/system/1/text': 'would exceed total',
  });
  preview.request(3, {
    system: [{ type: 'text', text }, { type: 'text', text: 'would exceed total' }],
    messages: Array.from({ length: 1000 }, () => ({ role: 'assistant', content: '' })),
  });
  const rows = preview.snapshot()[2]!.request!;
  expect(rows).toHaveLength(PILOT_PREVIEW_LIMITS.rows);
  expect(rows.at(-1)?.value).toBe('Omitted (preview budget reached)');
  expect(rows.find(r => r.path === 'Review/request/system/1/text')?.value).toBe('Omitted (preview budget reached)');
});

test('a refused final body reaches neither transport nor preview; response needs an observed request', async () => {
  const preview = new PilotMessagesPreview();
  const wire = new PilotMessagesWire();
  const inner = (() => { throw new Error('unexpected transport'); }) as unknown as typeof fetch;
  const wrapped = wire.wrap(inner, 1, () => true, () => { throw new Error('unexpected admission'); }, preview);
  await expect(wrapped(PILOT_GATE_BASE_URL + '/v1/messages', {
    method: 'POST', headers: { 'x-api-key': 'synthetic-gate-key', 'x-stainless-retry-count': '0', 'content-type': 'application/json' },
    body: '{"model":"claude-haiku-5-5","stream":true,"max_tokens":1024,"messages":[],"tools":[]}',
  })).rejects.toThrow('Pilot Messages send refused');
  preview.response(1, 'end_turn', []);
  expect(preview.snapshot()[0]).toEqual({ lane: 'A' });
});
