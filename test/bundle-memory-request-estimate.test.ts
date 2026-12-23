/**
 * The bundle-memory request estimate (estimateNativeRequestTokens) against
 * membrane's own formatters: over a Responses provider a block's provider
 * item (`rawItem`) goes out in place of the block, once a message, and is
 * counted so; every other route, and everything the formatter does not send
 * as an item, is counted as the whole serialized message. Fictional text only.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultTokenEstimator } from '@animalabs/context-manager';
import { OpenAIResponsesFormatter, type ContentBlock, type NormalizedMessage } from '@animalabs/membrane';
import { estimateNativeRequestTokens, type BundleMemoryStrategy } from '../extensions/bundle-memory/index.js';
import type { Recipe } from '../src/recipe.js';
import { recipeFormatter } from '../src/recipe-formatter.js';
import { loadExtensionApi } from './bundle-memory-host.js';

const AGENT = 'Resident';
const PROSE = 'the fictional team keeps a shared calendar and meets in the north room. '.repeat(17);
const CIPHER = 'Zm9v'.repeat(500);

const price = (value: unknown) => defaultTokenEstimator(JSON.stringify(value));
const own = (...content: unknown[]): NormalizedMessage => ({ participant: AGENT, content: content as ContentBlock[] });
const whole = (m: NormalizedMessage) => estimateNativeRequestTokens({ messages: [m] });
const responses = (m: NormalizedMessage) => estimateNativeRequestTokens({ messages: [m] }, { responsesInput: true });
/** What membrane's formatter sends for the message. */
const wire = (m: NormalizedMessage): unknown[] =>
  new OpenAIResponsesFormatter().buildMessages([m], { participantMode: 'multiuser', assistantParticipant: AGENT }).messages;
const wirePrice = (m: NormalizedMessage) => wire(m).reduce<number>((sum, item) => sum + price(item), 0);

const messageItem = (id: string, ...parts: string[]) => ({
  type: 'message', id, role: 'assistant', status: 'completed', content: parts.map((text) => ({ type: 'output_text', text, annotations: [] })),
});
const reasoningItem = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: CIPHER };
const callItem = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: JSON.stringify({ q: PROSE }), status: 'completed' };
const textItem = messageItem('msg_1', PROSE);
const partsItem = messageItem('msg_2', `one ${PROSE}`, `two ${PROSE}`, `three ${PROSE}`);
const parts = partsItem.content.map(({ text }) => ({ type: 'text', text, rawItem: partsItem }));
const reasoning = { type: 'redacted_thinking', data: CIPHER, rawItem: reasoningItem };
const reply = { type: 'text', text: PROSE, rawItem: textItem };
const call = { type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: PROSE }, rawItem: callItem };

describe('a message whose blocks carry Responses items', () => {
  const cases: Array<[string, NormalizedMessage, unknown[]]> = [
    ['text', own(reply), [textItem]],
    ['three parts sharing one item', own(...parts), [partsItem]],
    ['parts sharing an item by equal copies, as read back from a store', own(...parts.map((p) => structuredClone(p))), [partsItem]],
    ['encrypted reasoning', own(reasoning), [reasoningItem]],
    ['reasoning, shared parts and a call', own(reasoning, ...parts, call), [reasoningItem, partsItem, callItem]],
    ['an item with no field of its own (a zero-width carrier)', own({ type: 'text', text: '', rawItem: { type: 'compaction', encrypted_content: CIPHER } }),
      [{ type: 'compaction', encrypted_content: CIPHER }]],
    ['a second item under the same id, which the formatter does not send', own(reply, { ...reply, rawItem: messageItem('msg_1', 'changed') }), [textItem]],
  ];
  for (const [name, message, items] of cases) {
    test(`${name}: each item the formatter sends is counted once, at its own rate`, () => {
      expect(wire(message)).toEqual(items);
      expect(responses(message)).toBe(price({ ...message, content: [] }) + wirePrice(message));
    });
  }

  test('the count drops by the copies only: the shared item twice over, and every normalized copy', () => {
    expect(whole(own(reply)) - responses(own(reply))).toBeGreaterThan(defaultTokenEstimator(PROSE) * 0.9);
    expect(whole(own(...parts))).toBeGreaterThan(3 * wirePrice(own(...parts)));
    expect(responses(own(...parts))).toBeLessThan(1.05 * wirePrice(own(...parts)));
  });

  test('blocks without an item stay counted beside the items, wherever they stand', () => {
    const plain = { type: 'text', text: `plain ${PROSE}` };
    const message = own(plain, reasoning, plain, reply);
    expect(wire(message)).toHaveLength(4);
    expect(responses(message)).toBe(price(own(plain, plain)) + price(reasoningItem) + price(textItem));
  });

  test('one item in two messages is sent, and counted, twice', () => {
    const messages = [own(reply), own(reply)];
    expect(estimateNativeRequestTokens({ messages }, { responsesInput: true })).toBe(2 * responses(own(reply)));
  });

  test('the request is read, not changed; system and tools are counted as before', () => {
    const request = { system: PROSE, tools: [{ name: 'lookup', description: PROSE, inputSchema: { type: 'object' as const, properties: {} } }],
      messages: [own(reasoning, ...parts, call)] };
    const before = structuredClone(request);
    const { messages, ...fixed } = request;
    expect(estimateNativeRequestTokens(request, { responsesInput: true }))
      .toBe(estimateNativeRequestTokens({ ...fixed, messages: [] }) + responses(messages[0]!));
    expect(request).toEqual(before);
  });
});

describe('counted whole', () => {
  const cases: Array<[string, NormalizedMessage]> = [
    ['plain text', own({ type: 'text', text: PROSE })],
    ['encrypted reasoning with no item', own({ type: 'redacted_thinking', data: CIPHER })],
    ['plain thinking, which the formatter leaves out', own({ type: 'thinking', thinking: PROSE })],
    ['an item that is no object', own({ type: 'text', text: PROSE, rawItem: CIPHER })],
    ['an Anthropic server block, which the formatter leaves out',
      own({ type: 'text', text: '', rawItem: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: PROSE } } })],
    ['a tool result holding blocks with items, which goes out serialized',
      { participant: 'User', content: [{ type: 'tool_result', toolUseId: 'call_1', content: [reply] }] as ContentBlock[] }],
    ['imported items in the metadata', { ...own(reply), metadata: { openaiResponsesItems: [textItem] } } as NormalizedMessage],
  ];
  for (const [name, message] of cases) {
    test(`${name}: over a Responses provider too`, () => { expect(responses(message)).toBe(price(message)); });
  }

  test('any other route, or an unknown one, counts items beside the blocks, as before', () => {
    for (const message of [own(reply), own(...parts), own(reasoning, ...parts, call)]) {
      expect(whole(message)).toBe(price(message));
      expect(estimateNativeRequestTokens({ messages: [message] }, { responsesInput: false })).toBe(price(message));
    }
  });
});

describe('the route is the recipe\'s provider, as the host picks its formatter', () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

  /** What the registered strategy's ordinary admission counts, before and after the host's tool isolation. */
  function admitted(provider: string | undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'request-estimate-'));
    dirs.push(dir);
    const bundlePath = join(dir, 'bundle');
    mkdirSync(join(bundlePath, '.git'), { recursive: true });
    const recipe = {
      name: 'fixture', modules: { workspace: false }, extensions: { 'bundle-memory': { path: './extensions/bundle-memory/index.ts' } },
      agent: { name: AGENT, systemPrompt: '', strategy: { type: 'bundle-memory' }, ...(provider ? { provider } : {}) },
    } as unknown as Recipe;
    const { isolate, strategy } = loadExtensionApi({ bundlePath, dnaSha256: 'b'.repeat(64), readBeforeWrite: { enabled: true },
      nativeReview: { enabled: true, v1Window: true, v1AutoStart: true } });
    const resident = strategy({ config: { type: 'bundle-memory' }, model: 'fixture', timeZone: 'UTC' }) as BundleMemoryStrategy;
    const message = own(reasoning, ...parts, call);
    const count = () => {
      expect(resident.admitAssembledRequest({ messages: [message] })).toEqual({ admitted: true });
      return resident.getLastOrdinaryAdmission()!.actualTokens;
    };
    const before = count();
    isolate(recipe, [{ id: 'memory', toolPrefix: 'memory', command: '/fixture/okfy', args: ['serve', bundlePath],
      enabledTools: ['okfy_show', 'okfy_query', 'okfy_write'] }], join(dir, 'store'));
    return { before, after: count(), message, formatter: recipeFormatter(recipe, provider ?? 'anthropic', 'fixture').name };
  }

  for (const provider of ['openai-codex', 'openai-responses']) {
    test(`${provider}: items counted once`, () => {
      const { before, after, message, formatter } = admitted(provider);
      expect(formatter).toBe('openai-responses');
      expect(before).toBe(price(message));
      expect(after).toBe(responses(message));
      expect(after).toBeLessThan(before / 2);
    });
  }
  for (const provider of ['anthropic', 'bedrock', 'openrouter', 'openai-compatible', 'mock', undefined]) {
    test(`${provider ?? 'no provider named'}: counted whole`, () => {
      const { before, after, message, formatter } = admitted(provider);
      expect(formatter).not.toBe('openai-responses');
      expect([before, after]).toEqual([price(message), price(message)]);
    });
  }
});
