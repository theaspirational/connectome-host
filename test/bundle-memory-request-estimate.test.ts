/**
 * The bundle-memory request estimate (estimateNativeRequestTokens) is
 * context-manager's own price of the request: its message store's price of
 * each block, and its price of a system prompt and tool list. The Host has no
 * rate of its own, and nothing sent is counted as nothing. A real
 * context-manager store over a scratch directory; fictional text only.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { MessageStore, type StoredMessage } from '@animalabs/context-manager';
import type { ContentBlock, NormalizedMessage } from '@animalabs/membrane';
// Not in context-manager's exports: read from its source, to hold the Host's two blocks to it.
import { requestOverheadContent } from '../node_modules/@animalabs/context-manager/src/request-limit.js';
import { estimateNativeRequestTokens } from '../extensions/bundle-memory/index.js';
import type { Recipe } from '../src/recipe.js';
import { loadExtensionApi } from './bundle-memory-host.js';

const AGENT = 'Resident';
const PROSE = 'the fictional team keeps a shared calendar and meets in the north room. '.repeat(17);
const DENSE = JSON.stringify(Array.from({ length: 40 }, (_, i) => ({ id: `ax-${i}-9f3c`, path: `/srv/fiction/${i}.json`, note: 'a\n"b"' })));
const CIPHER = 'Zm9v'.repeat(500);
const IMAGE = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: `iVBORw0KGgoAAAANSUhEUgAA${'QUJD'.repeat(800)}` } };

const dir = mkdtempSync(join(tmpdir(), 'request-estimate-'));
const chronicle = JsStore.openOrCreate({ path: join(dir, 'store') });
MessageStore.register(chronicle);
const messages = new MessageStore(chronicle);
const store = messages.createView();
afterAll(() => { chronicle.close(); rmSync(dir, { recursive: true, force: true }); });

const own = (...content: unknown[]): NormalizedMessage => ({ participant: AGENT, content: content as ContentBlock[] });
const result = (content: unknown) => own({ type: 'tool_result', toolUseId: 'call_1', content });
const count = (...list: NormalizedMessage[]) => estimateNativeRequestTokens({ messages: list }, store);
/** context-manager's own price of the blocks. */
const cm = (...content: unknown[]) => store.estimateTokens({ content } as unknown as StoredMessage);
const asText = (value: unknown) => cm({ type: 'text', text: JSON.stringify(value) });

describe('context-manager\'s price', () => {
  const messageItem = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: PROSE, annotations: [] }] };
  const cases: Array<[string, unknown]> = [
    ['prose', { type: 'text', text: PROSE }],
    ['dense text', { type: 'text', text: DENSE }],
    ['a reply holding its Responses item: counted once', { type: 'text', text: PROSE, rawItem: messageItem }],
    ['encrypted reasoning', { type: 'redacted_thinking', data: CIPHER, rawItem: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: CIPHER } }],
    ['signed thinking', { type: 'thinking', thinking: '', signature: 'c2ln'.repeat(900) }],
    ['a call', { type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: PROSE } }],
    ['a text result', { type: 'tool_result', toolUseId: 'call_1', content: DENSE }],
    ['a result of blocks, an image among them', { type: 'tool_result', toolUseId: 'call_1', content: [{ type: 'text', text: DENSE }, IMAGE] }],
    ['an image', IMAGE],
    ['a document', { type: 'document', source: { type: 'base64', mediaType: 'application/pdf', data: 'QUJD' } }],
  ];
  for (const [name, block] of cases) {
    test(`${name}: the block, and the stored row`, () => {
      const row = messages.append(AGENT, [block] as ContentBlock[]);
      expect(cm(block)).toBeGreaterThan(0);
      expect(count(own(block))).toBe(cm(block));
      expect(count(own(...row.content))).toBe(store.estimateTokens(row));
    });
  }

  test('the parts add up, in any order: prose does not discount dense content beside it', () => {
    const [prose, dense] = [{ type: 'text', text: PROSE.repeat(2) }, { type: 'tool_result', toolUseId: 'call_1', content: DENSE }];
    expect(count(own(prose, dense))).toBe(cm(prose) + cm(dense));
    expect(count(own(dense), own(prose))).toBe(cm(prose) + cm(dense));
  });

  test('system and tools are the blocks requestOverheadContent makes, at the store\'s price', () => {
    const tools = [{ name: 'lookup', description: PROSE, inputSchema: { type: 'object' as const, properties: { q: { type: 'string' as const } } } }];
    for (const overhead of [{ system: PROSE }, { tools }, { system: PROSE, tools }, { system: DENSE, tools: [...tools, ...tools] }]) {
      expect(estimateNativeRequestTokens(overhead, store)).toBe(cm(...requestOverheadContent(overhead)));
    }
    for (const nothing of [{}, { system: '', tools: [], messages: [] }]) expect(estimateNativeRequestTokens(nothing, store)).toBe(0);
    expect(estimateNativeRequestTokens({ system: PROSE, tools, messages: [own(IMAGE)] }, store))
      .toBe(cm(...requestOverheadContent({ system: PROSE, tools })) + cm(IMAGE));
  });

  test('the store\'s calibration applies to all of it', () => {
    const request = { system: PROSE, messages: [own({ type: 'text', text: DENSE })] };
    const before = estimateNativeRequestTokens(request, store);
    messages.setTokenCalibration(1.5);
    try {
      expect(estimateNativeRequestTokens(request, store)).toBe(Math.round(cmRaw(PROSE) * 1.5) + Math.round(cmRaw(DENSE) * 1.5));
      expect(estimateNativeRequestTokens(request, store)).toBeGreaterThan(before);
    } finally { messages.setTokenCalibration(1); }
  });
  const cmRaw = (text: string) => messages.estimateBaseTokens([{ type: 'text', text }]);

  test('replayed reasoning is priced as its stored block, which holds the tokens AF stamped; the request leaves the stamp out', () => {
    for (const block of [{ type: 'redacted_thinking', data: 'c3RhbXA='.repeat(300) }, { type: 'thinking', thinking: '', signature: 'c3RhbXBlZA'.repeat(90) }]) {
      expect(count(own(block))).toBe(cm(block));
      messages.append(AGENT, [{ ...block, tokenEstimate: 4_321 }] as ContentBlock[]);
      expect(count(own(block))).toBe(4_321);
    }
  });
});

describe('what context-manager counts as nothing is priced as the text of its JSON', () => {
  const server = { type: 'text', text: '', rawItem: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: PROSE } } };
  const mystery = { type: 'mystery', blob: DENSE };
  for (const [name, block] of [['a provider item carried as empty text', server], ['a block type it does not know', mystery]] as const) {
    test(`${name}, alone, beside text, and inside a tool result`, () => {
      expect(cm(block)).toBe(0);
      expect(asText(block)).toBeGreaterThan(300);
      const said = { type: 'text', text: PROSE };
      expect(count(own(block))).toBe(asText(block));
      expect(count(own(said, block))).toBe(cm(said) + asText(block));
      expect(count(result([said, block]))).toBe(cm(said) + asText(block));
    });
  }

  test('items imported in the metadata stand for the content: the larger of the two', () => {
    const items = [{ type: 'function_call_output', call_id: 'call_1', output: DENSE }];
    const imported = { ...own({ type: 'text', text: 'short' }), metadata: { openaiResponsesItems: items } } as NormalizedMessage;
    expect(count(imported)).toBe(asText(items));
    expect(count({ ...imported, content: [{ type: 'text', text: PROSE.repeat(9) }] })).toBe(cm({ type: 'text', text: PROSE.repeat(9) }));
  });

  test('an empty text, or an empty result, is nothing', () => {
    expect(count(own({ type: 'text', text: '' }), result(''), result([]))).toBe(0);
  });
});

test('the route a reading belongs to is the recipe\'s provider, the host\'s default where it names none', () => {
  const bundlePath = join(dir, 'bundle');
  mkdirSync(join(bundlePath, '.git'), { recursive: true });
  for (const provider of ['openai-codex', 'anthropic', 'openrouter', undefined]) {
    const { isolate, strategy } = loadExtensionApi({ bundlePath, dnaSha256: 'b'.repeat(64), readBeforeWrite: { enabled: true },
      nativeReview: { enabled: true, v1Window: true, v1AutoStart: true } });
    const { coordinator } = strategy({ config: { type: 'bundle-memory' }, model: 'fixture', timeZone: 'UTC' }) as unknown as { coordinator: { provider?: string } };
    expect(coordinator.provider).toBeUndefined();
    isolate({
      name: 'fixture', modules: { workspace: false }, extensions: { 'bundle-memory': { path: './extensions/bundle-memory/index.ts' } },
      agent: { name: AGENT, systemPrompt: '', strategy: { type: 'bundle-memory' }, ...(provider ? { provider } : {}) },
    } as unknown as Recipe, [{ id: 'memory', toolPrefix: 'memory', command: '/fixture/okfy', args: ['serve', bundlePath],
      enabledTools: ['okfy_show', 'okfy_query', 'okfy_write'] }], join(dir, 'state'));
    expect(coordinator.provider).toBe(provider ?? 'anthropic');
  }
});
