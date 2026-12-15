import { expect, test } from 'bun:test';
import { ScreenedPilotHtml } from '../src/screened-pilot-html.js';

const secret = 'synthetic-omitted-canary';
const story = 'The <script>fictional archive</script> opens on Mars.';
const request = {
  system: [{ type: 'text', text: 'Synthetic core.' }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'runtime Zulip wrapper ' + secret + '\n' + story }] },
    { role: 'assistant', content: [
      { type: 'thinking', signature: secret, thinking: secret, text: story },
      { type: 'redacted_thinking', data: secret },
      { type: 'tool_use', id: secret, input: { input: secret } },
      { type: 'tool_result', content: [{ type: 'text', text: secret }] },
      { type: 'alien', nested: { content: secret } },
    ] },
    { role: secret, content: story }],
  tools: [{ name: 'zulip--send_message', description: 'Deliver a fictional message.', input_schema: {
    type: 'object', properties: { content: { type: 'string', enum: ['Fictional enum', secret], unknown: { nested: secret } },
      [secret]: { type: 'object', properties: { content: { type: 'string' } } } }, required: ['content', secret],
  } }, { name: secret, input_schema: { [secret]: secret } }],
  model: secret, maxTokens: 1024, extra: { headers: secret },
};
const response = {
  content: [{ type: 'text', text: 'Archive reply.' }, { type: 'thinking', thinking: secret },
    { type: 'text', text: 'Unapproved output ' + secret }],
  stopReason: 'end_turn', providerStopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 4 },
  raw: { body: secret },
};

test('actual approved ordinary and private text and known schema fields appear in the screened UI', () => {
  const preview = new ScreenedPilotHtml({
    system: ['Synthetic core.'], user: [story], ordinaryOutput: ['Archive reply.'],
    reviewUser: ['[Host Memory Review: private pass]'], reviewOutput: ['No fictional edit.'],
    toolDescription: ['Deliver a fictional message.'], schemaName: ['content'], schemaText: ['Fictional enum'],
  });
  preview.ordinary('stream', request)?.(response);
  preview.nativeReview({ ...request, messages: [...request.messages,
    { role: 'user', content: '[Host Memory Review: private pass] dynamic ' + secret }] })?.({
    ...response, content: [{ type: 'text', text: 'No fictional edit.' }],
  });
  const html = preview.html();
  expect(html).not.toContain(secret);
  expect(html).not.toContain('<script>');
  expect(html).toContain("default-src 'none'");
  expect(html).toContain('<meta name="viewport"');
  expect(html).toContain('&lt;script&gt;fictional archive&lt;/script&gt;');
  expect(html).toContain('Synthetic core.');
  expect(html).toContain('zulip--send_message');
  expect(html).toContain('Deliver a fictional message.');
  expect(html).toContain('"name": "content"');
  expect(html).toContain('"required"');
  expect(html).toContain('Fictional enum');
  expect(html).toContain('Archive reply.');
  expect(html).toContain('href="#call-2"');
  expect(html).toContain('id="call-2"');
  expect(html.indexOf('<h3>Tools')).toBeLessThan(html.indexOf('<h3>System'));
  expect(html.indexOf('<h3>System')).toBeLessThan(html.indexOf('<h3>Messages'));
  expect(html).toContain('Effects: unknown');
  const [ordinary, review] = html.split('<section id="call-2">') as [string, string];
  expect(ordinary).not.toContain('[Host Memory Review: private pass]');
  expect(ordinary).not.toContain('No fictional edit.');
  expect(ordinary).toContain('"inputTokens": 12');
  expect(review).toContain('private reader matched terminal');
  expect(review).toContain('[Host Memory Review: private pass]');
  expect(review).toContain('No fictional edit.');
  expect(review).toContain('Usage: unknown');
});

test('wrong surfaces, getters, and unapproved text (including reasoning) do not expose literals', () => {
  const approved = 'never show this literal';
  const preview = new ScreenedPilotHtml({ user: [approved], reviewOutput: [approved] });
  preview.ordinary('complete', {
    ...request,
    system: [{ type: 'text', text: approved }],
    messages: [{ role: 'assistant', content: [{ type: 'thinking', text: approved }] },
      { role: 'user', content: [{ type: 'text', get text() { throw new Error(secret); } }] },
      { role: 'other', content: approved }],
  })?.({ ...response, content: [{ type: 'text', text: approved }] });
  expect(preview.html()).not.toContain(approved);
  expect(preview.html()).not.toContain(secret);
});

test('no Review inferred; row and scan bounds, missing data and a failed projection are visible', () => {
  const preview = new ScreenedPilotHtml({});
  const huge = { model: secret, maxTokens: 1, system: 'x'.repeat(70 * 1024), messages: Array(1_000_000) };
  preview.ordinary('complete', huge)?.();
  preview.ordinary('stream', new Proxy(huge, { getOwnPropertyDescriptor() { throw new Error(secret); } }));
  for (let i = 0; i < 40; i++) preview.ordinary('complete', huge);
  const html = preview.html();
  expect(html.match(/<section /g)).toHaveLength(24);
  expect(html).toContain('[remaining entries omitted]');
  expect(html).toContain('[text scan limit]');
  expect(html).toContain('later rows were omitted');
  expect(html).toContain('adapter failed; details withheld');
  expect(html).toContain('request projection unavailable');
  expect(html).not.toContain('Native Review (');
  expect(html).not.toContain(secret);
  preview.nativeReview(request)?.();
  // Ordinary saturation must not hide a later private attempt.
  expect(preview.html()).toContain('Native Review (stream)</h2>');
});

test('private terminal failure reveals only a fixed reason and does not fabricate output', () => {
  const preview = new ScreenedPilotHtml({ reviewOutput: ['Archive reply.'] });
  preview.nativeReview(request)?.(undefined, secret as never);
  const html = preview.html();
  expect(html).toContain('"reason": "adapter-error"');
  expect(html).toContain('[not observed]');
  expect(html).not.toContain(secret);
  expect(html).not.toContain('Archive reply.');
});
