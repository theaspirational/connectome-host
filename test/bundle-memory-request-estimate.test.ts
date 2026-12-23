/**
 * The bundle-memory request estimate (estimateNativeRequestTokens) against
 * membrane's own formatters: over a Responses provider each item the
 * formatter sends is counted once, its string at the pinned rate of its kind
 * (reasoning at a rate of its own), tool declarations likewise, whatever
 * stands beside it; every other route is counted as whole serialized JSON, and
 * what the formatter does not send or that has no measured rate, no lower.
 * Fictional text only.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultTokenEstimator, jsonTokenEstimator, MessageStore } from '@animalabs/context-manager';
import { OpenAIResponsesAPIAdapter, OpenAIResponsesFormatter, type ContentBlock, type NormalizedMessage, type NormalizedRequest } from '@animalabs/membrane';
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
/** Reasoning at 5.4 characters a token, the densest context-manager measured. */
const cipherPrice = (cipher: string) => Math.ceil(cipher.length / 5.4);
const asUser = (...content: unknown[]): NormalizedMessage => ({ participant: 'User', content: content as ContentBlock[] });
const result = (content: unknown, more: object = {}) => asUser({ type: 'tool_result', toolUseId: 'call_1', content, ...more });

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

/** What each item counts: its framing as JSON, and its string at the rate of its kind; a call's at the JSON rate, prose or not. */
const textPrice = (item: typeof textItem) => price({ ...item, content: item.content.map((part) => ({ ...part, text: '' })) }) +
  item.content.reduce((sum, { text }) => sum + defaultTokenEstimator(text), 0);
const reasoningPrice = price({ ...reasoningItem, encrypted_content: '' }) + cipherPrice(CIPHER);
const callPrice = price({ ...callItem, arguments: '' }) + jsonTokenEstimator(callItem.arguments);

describe('a message whose blocks carry Responses items', () => {
  const cases: Array<[string, NormalizedMessage, unknown[], number]> = [
    ['text', own(reply), [textItem], textPrice(textItem)],
    ['three parts sharing one item', own(...parts), [partsItem], textPrice(partsItem)],
    ['parts sharing an item by equal copies, as read back from a store', own(...parts.map((p) => structuredClone(p))), [partsItem], textPrice(partsItem)],
    ['encrypted reasoning', own(reasoning), [reasoningItem], reasoningPrice],
    ['reasoning, shared parts and a call', own(reasoning, ...parts, call), [reasoningItem, partsItem, callItem], reasoningPrice + textPrice(partsItem) + callPrice],
    ['an item with no field of its own (a zero-width carrier)', own({ type: 'text', text: '', rawItem: { type: 'compaction', encrypted_content: CIPHER } }),
      [{ type: 'compaction', encrypted_content: CIPHER }], price({ type: 'compaction', encrypted_content: CIPHER })],
    ['a second item under the same id, which the formatter does not send', own(reply, { ...reply, rawItem: messageItem('msg_1', 'changed') }), [textItem], textPrice(textItem)],
  ];
  for (const [name, message, items, tokens] of cases) {
    test(`${name}: each item the formatter sends is counted once, at its own rate`, () => {
      expect(wire(message)).toEqual(items);
      expect(responses(message)).toBe(tokens);
    });
  }

  test('the count drops by the copies only: the shared item twice over, and every normalized copy', () => {
    expect(whole(own(reply)) - responses(own(reply))).toBeGreaterThan(defaultTokenEstimator(PROSE) * 0.9);
    expect(whole(own(...parts))).toBeGreaterThan(3 * price(partsItem));
    expect(responses(own(...parts))).toBeLessThan(1.05 * price(partsItem));
  });

  test('blocks without an item stay counted beside the items, wherever they stand', () => {
    const plain = { type: 'text', text: `plain ${PROSE}` };
    const message = own(plain, reasoning, plain, reply);
    expect(wire(message)).toHaveLength(4);
    const plainItem = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: plain.text }] };
    expect(wire(message)[0]).toEqual(plainItem);
    expect(responses(message)).toBe(2 * textPrice(plainItem as never) + reasoningPrice + textPrice(textItem));
  });

  test('one item in two messages is sent, and counted, twice', () => {
    const messages = [own(reply), own(reply)];
    expect(estimateNativeRequestTokens({ messages }, { responsesInput: true })).toBe(2 * responses(own(reply)));
  });

  test('the request is read, not changed; system text is counted as before', () => {
    const request = { system: PROSE, tools: [{ name: 'lookup', description: PROSE, inputSchema: { type: 'object' as const, properties: {} } }],
      messages: [own(reasoning, ...parts, call)] };
    const before = structuredClone(request);
    const { messages, tools } = request;
    expect(estimateNativeRequestTokens(request, { responsesInput: true })).toBe(defaultTokenEstimator(PROSE) +
      estimateNativeRequestTokens({ tools, messages: [] }, { responsesInput: true }) + responses(messages[0]!));
    expect(request).toEqual(before);
  });
});

/** Fictional rows, dense and full of quotes: what a JSON tool returns. */
const DENSE = JSON.stringify(Array.from({ length: 40 }, (_, i) => ({ id: `ax-${i}-9f3c`, path: `/srv/fiction/${i}.json`, tags: ['tide'], note: 'a\n"b"' })));
const IMAGE = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: `iVBORw0KGgoAAAANSUhEUgAA${'QUJD'.repeat(800)}` } };

describe('what the wire carries a string in is not counted as the string', () => {
  const outputItem = (output: string) => ({ type: 'function_call_output', call_id: 'call_1', output });

  test('a JSON tool result is sent as a string: counted decoded at the JSON rate, as the store counts it, not with the escaping of its quotes', () => {
    const message = result(DENSE);
    expect(wire(message)).toEqual([outputItem(DENSE)]);
    expect(responses(message)).toBe(price(outputItem('')) + jsonTokenEstimator(DENSE));
    expect(responses(message)).toBeLessThan(0.88 * whole(message));
  });

  test('the same result in text blocks goes out serialized: that escaping reaches the model, and stays counted', () => {
    const blocks = [{ type: 'text', text: DENSE }];
    expect(wire(result(blocks))).toEqual([outputItem(JSON.stringify(blocks))]);
    expect(responses(result(blocks))).toBe(price(outputItem('')) + jsonTokenEstimator(JSON.stringify(blocks)));
    expect(responses(result(blocks))).toBeGreaterThan(1.1 * responses(result(DENSE)));
    // A block's own provider item goes out inside the string too.
    expect(responses(result([reply]))).toBeGreaterThan(defaultTokenEstimator(JSON.stringify([reply])));
  });

  test('a failed result counts the line the formatter puts before it', () => {
    expect(responses(result(DENSE, { isError: true })))
      .toBe(price(outputItem('')) + jsonTokenEstimator(`[tool call failed]\n${DENSE}`));
  });

  test('a call\'s arguments are counted as the string the model wrote', () => {
    const input = { rows: JSON.parse(DENSE) as unknown };
    const item = { ...callItem, arguments: JSON.stringify(input) };
    expect(responses(own({ ...call, input, rawItem: item }))).toBe(price({ ...item, arguments: '' }) + jsonTokenEstimator(item.arguments));
  });

  test('prose in a message stays at the prose rate; participant and metadata are not sent', () => {
    // The framing is the message's own, the shorter, at the JSON rate.
    const framing = price(asUser({ type: 'text', text: '' }));
    for (const text of [PROSE, 'yes', '']) {
      expect(responses(asUser({ type: 'text', text }))).toBe(defaultTokenEstimator(text) + framing);
      expect(responses(asUser({ type: 'text', text }))).toBeWithin(whole(asUser({ type: 'text', text })) - 1, whole(asUser({ type: 'text', text })) + 8);
    }
    const message = { ...asUser({ type: 'text', text: 'yes' }), metadata: { note: DENSE } };
    // Its item's framing, counted as an assistant's, the longer.
    expect(responses(message)).toBe(price({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] }) + defaultTokenEstimator('yes'));
  });

  test('prose in a tool result or a call is at the JSON rate, the one the store has for tool input and output', () => {
    expect(responses(result(PROSE))).toBe(price(outputItem('')) + jsonTokenEstimator(PROSE));
    expect(responses(own(call))).toBe(callPrice);
  });

  test('unicode is not discounted, and control characters keep their escapes', () => {
    for (const text of ['架空の港のチームは木曜日に北の部屋で会います。'.repeat(60), '🌊⚓️ é ñ '.repeat(150)]) {
      for (const message of [asUser({ type: 'text', text }), result(text)]) {
        expect(responses(message)).toBeGreaterThanOrEqual(defaultTokenEstimator(text));
        expect(responses(message)).toBeGreaterThan(0.95 * whole(message));
      }
    }
    for (const text of ['\u001b[32mok\u001b[0m\u0000 '.repeat(100), '\ud800'.repeat(500)]) {
      expect(responses(result(text))).toBeGreaterThan(0.95 * whole(result(text)));
    }
  });
});

/** What context-manager's store counts for the block: the rates this estimate has to hold to. */
function storePrice(block: Record<string, unknown>): number {
  switch (block.type) {
    case 'text': return defaultTokenEstimator(block.text as string);
    case 'thinking': return defaultTokenEstimator(block.thinking as string);
    case 'tool_use': return jsonTokenEstimator(JSON.stringify(block.input)) + 20;
    case 'tool_result': return typeof block.content === 'string' ? jsonTokenEstimator(block.content)
      : (block.content as Array<Record<string, unknown>>).reduce((sum, part) => sum + storePrice(part), 0);
    default: return 0;
  }
}

describe('dense content is not discounted for the prose beside it', () => {
  const ROWS = JSON.stringify(Array.from({ length: 1_000 }, (_, i) => ({ id: `ax-${i}-9f3c`, path: `/srv/fiction/${i}.json`, note: 'low water at the north pier, two boats out, back by the evening bell' })));
  const OPENING = PROSE.repeat(2); // more than the 2,000 characters the estimator's probe reads
  const rows = { type: 'tool_result', toolUseId: 'call_1', content: ROWS };
  const proseItem = { type: 'text', text: OPENING, rawItem: messageItem('msg_9', OPENING) };
  const plain = { type: 'text', text: OPENING };
  const thinking = { type: 'thinking', thinking: OPENING };
  /** The estimate before parts were counted apart (5bee699f3): provider items each as JSON, the other blocks together. */
  const base = (...blocks: Array<{ rawItem?: unknown }>) => price(own(...blocks.filter((b) => !b.rawItem))) +
    blocks.reduce((sum, b) => sum + (b.rawItem ? price(b.rawItem) : 0), 0);

  test('a prose provider item and a dense tool result, in both orders: the sum of the two, not the whole message at the prose rate', () => {
    const [item, dense] = [responses(own(proseItem)), responses(own(rows))];
    for (const blocks of [[proseItem, rows], [rows, proseItem]]) {
      expect(wire(own(...blocks))).toHaveLength(2);
      expect(responses(own(...blocks))).toBe(item + dense);
      // Above the store's rates; under the base figure only by the escaping of the result's quotes, which is not sent (and rounding).
      expect(responses(own(...blocks))).toBeGreaterThan(jsonTokenEstimator(ROWS) + storePrice(proseItem));
      expect(base(...blocks) - responses(own(...blocks))).toBeLessThanOrEqual(jsonTokenEstimator(JSON.stringify(ROWS)) - jsonTokenEstimator(ROWS) + 2);
    }
    // What this replaced: the whole message as JSON, item first, is under the result's own rate.
    expect(price(own(proseItem, rows))).toBeLessThan(jsonTokenEstimator(ROWS) + storePrice(proseItem));
  });

  test('adding prose to a dense result adds to the count: an item, plain text, reasoning or thinking, before it or after', () => {
    for (const more of [proseItem, plain, reasoning, thinking]) {
      for (const blocks of [[more, rows], [rows, more]]) {
        expect(responses(own(...blocks))).toBeGreaterThan(responses(own(rows)));
        expect(responses(own(...blocks))).toBeGreaterThanOrEqual(jsonTokenEstimator(ROWS) + storePrice(more));
      }
    }
  });

  test('prose at the start of a result, a call\'s arguments or a result\'s text blocks does not set the rate of the rows after it', () => {
    const text = `${OPENING}\n${ROWS}`;
    expect(defaultTokenEstimator(text)).toBeLessThan(jsonTokenEstimator(ROWS));
    expect(responses(result(text))).toBeGreaterThan(jsonTokenEstimator(text));
    const input = { note: OPENING, rows: ROWS };
    for (const more of [{}, { rawItem: { ...callItem, arguments: JSON.stringify(input) } }]) {
      const block = { type: 'tool_use', id: 'call_1', name: 'lookup', input, ...more };
      expect(responses(own(block))).toBeGreaterThan(storePrice(block));
    }
    const blocks = [plain, { type: 'text', text: ROWS }];
    expect(responses(result(blocks))).toBeGreaterThan(jsonTokenEstimator(JSON.stringify(blocks)));
  });

  test('nor does a prose text block set the rate of a dense one after it, plain or in one item', () => {
    const [prose, dense] = [OPENING, ROWS].map((text) => ({ type: 'text', text })) as [object, object];
    const item = messageItem('msg_9', OPENING, ROWS);
    for (const message of [asUser(prose, dense), asUser(dense, prose), own(...item.content.map(({ text }) => ({ type: 'text', text, rawItem: item })))]) {
      expect(responses(message)).toBeGreaterThan(jsonTokenEstimator(ROWS) + defaultTokenEstimator(OPENING));
    }
  });

  test('nor does prose before it set the rate of a result counted as JSON (beside an image), or of an imported item', () => {
    const shown = result([plain, { type: 'text', text: ROWS }, IMAGE]).content[0]!;
    for (const message of [own(shown), own(thinking, shown), own(proseItem, thinking, shown)]) {
      expect(responses(message)).toBeGreaterThan(jsonTokenEstimator(ROWS));
      expect(responses(message)).toBeGreaterThanOrEqual(price({ ...message, content: message.content.filter((b) => !(b as { rawItem?: unknown }).rawItem) }));
    }
    const imported = (items: unknown[]) => ({ ...own({ type: 'text', text: '' }), metadata: { openaiResponsesItems: items } }) as NormalizedMessage;
    const items = [messageItem('msg_9', OPENING), { type: 'function_call_output', call_id: 'call_1', output: `${OPENING}\n${ROWS}` }];
    expect(wire(imported(items))).toEqual(items);
    expect(responses(imported(items))).toBeGreaterThan(jsonTokenEstimator(`${OPENING}\n${ROWS}`));
    expect(responses(imported(items))).toBeGreaterThanOrEqual(price(imported(items)));
  });
});

describe('encrypted reasoning', () => {
  const bare = (data: string) => own({ type: 'redacted_thinking', data });

  test('counted above the store\'s median rate, and well below text, with or without its item', () => {
    expect(cipherPrice(CIPHER)).toBeGreaterThan(CIPHER.length / MessageStore.ENCRYPTED_CARRIER_CHARS_PER_TOKEN);
    for (const message of [bare(CIPHER), own(reasoning)]) {
      expect(responses(message)).toBeGreaterThan(cipherPrice(CIPHER));
      expect(responses(message)).toBeLessThan(0.65 * defaultTokenEstimator(CIPHER));
    }
  });

  test('the rate is for ciphertext alone: other data, a summary beside it and other encrypted items are counted as text', () => {
    const other = 'not base64! '.repeat(200);
    expect(responses(bare(other))).toBe(price({ type: 'reasoning', encrypted_content: other, summary: [] }));
    const summary = [{ type: 'summary_text', text: PROSE }];
    expect(responses(own({ ...reasoning, rawItem: { ...reasoningItem, summary } }))).toBe(
      price({ ...reasoningItem, summary, encrypted_content: '' }) + cipherPrice(CIPHER));
  });
});

describe('tool declarations', () => {
  const field = (i: number) => ({ type: 'string', description: `Field ${i} of the fictional ledger, left out for the north room and on Thursdays.` });
  const tool = (i: number, description = PROSE.slice(0, 213)) => ({ name: `ledger--tool_${i}`, description,
    inputSchema: { type: 'object' as const, properties: { description: { type: 'object', properties: {} }, ...Object.fromEntries(Array.from({ length: 20 }, (_, n) => [`f${n}`, field(n)])) } } });
  const count = (tools: unknown, responsesInput = true) =>
    estimateNativeRequestTokens({ tools: tools as NormalizedRequest['tools'], messages: [] }, { responsesInput });

  /** The declarations as the adapter sends them. */
  const declared = (tools: Array<ReturnType<typeof tool>>) =>
    JSON.stringify(tools.map(({ name, description, inputSchema }) => ({ type: 'function', name, description, parameters: inputSchema, strict: false })));

  test('the whole declaration as sent, descriptions too, at the JSON rate: never under the list as JSON', () => {
    const tools = [tool(0), tool(1)];
    expect(count(tools)).toBe(jsonTokenEstimator(declared(tools)));
    expect(count(tools)).toBeGreaterThanOrEqual(count(tools, false));
    expect(count([])).toBe(0);
  });

  test('a long prose description first does not lower the rate of the schemas after it', () => {
    const tools = [tool(0, PROSE.repeat(4)), tool(1), tool(2)];
    expect(count(tools, false)).toBeLessThan(jsonTokenEstimator(JSON.stringify(tools)));
    expect(count(tools)).toBe(jsonTokenEstimator(declared(tools)));
  });
});

describe('a mixed request against the body the pinned adapter builds', () => {
  const tools = [{ name: 'lookup', description: PROSE, inputSchema: { type: 'object' as const, properties: { q: { type: 'string' as const, description: 'A "quoted" query.' } } } }];
  const messages = [asUser({ type: 'text', text: `# Plan\n- "north"\n${PROSE}` }), own(reasoning, ...parts, call), result(DENSE),
    own({ type: 'redacted_thinking', data: CIPHER }), asUser({ type: 'text', text: '架空の港' }, IMAGE), own(reply)];

  for (const mode of ['subscription', 'api'] as const) {
    test(`${mode}: every item and declaration of the body is what is counted, and the total is under the whole JSON`, async () => {
      const formatted = new OpenAIResponsesFormatter().buildMessages(messages, { participantMode: 'multiuser', assistantParticipant: AGENT, tools, systemPrompt: PROSE });
      let body: { input: Array<Record<string, unknown>>; tools: unknown[]; instructions: string } | undefined;
      const fetched = globalThis.fetch;
      globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
        body = JSON.parse(init.body) as never;
        return new Response('{}', { status: 400 });
      }) as never;
      try {
        const adapter = new OpenAIResponsesAPIAdapter({ mode, apiKey: 'fictional', credentials: (async () => ({ token: 'fictional' })) as never });
        await adapter.complete({ model: 'gpt-fictional', maxTokens: 10, messages: formatted.messages, system: formatted.systemContent, tools: formatted.nativeTools } as never)
          .then(() => { throw new Error('the stub answers 400'); }, () => undefined);
      } finally { globalThis.fetch = fetched; }
      // The estimate reads the formatter's items; the adapter sends them unchanged, and adds `strict` to each declaration.
      expect(body!.input).toEqual(formatted.messages as never);
      expect(body!.instructions).toBe(PROSE);
      expect(body!.tools).toEqual([{ type: 'function', name: 'lookup', description: PROSE, parameters: tools[0]!.inputSchema, strict: false }]);
      // Each message by itself, so nothing is lost or counted twice between them.
      const request = { system: PROSE, tools, messages };
      const total = estimateNativeRequestTokens(request, { responsesInput: true });
      expect(total).toBe(defaultTokenEstimator(PROSE) + estimateNativeRequestTokens({ tools, messages: [] }, { responsesInput: true }) +
        messages.reduce((sum, m) => sum + responses(m), 0));
      expect(total).toBeLessThan(0.75 * estimateNativeRequestTokens(request));
      // Every string of the body the model reads is in the count at the store's own rates or above.
      const text = body!.input.flatMap((item) => (item.type === 'message' ? item.content as Array<{ text?: string }> : [])).map((part) => part.text ?? '');
      expect(total).toBeGreaterThan(2 * CIPHER.length / MessageStore.ENCRYPTED_CARRIER_CHARS_PER_TOKEN + jsonTokenEstimator(DENSE) +
        text.reduce((sum, t) => sum + t.length / 2.9, 0) + PROSE.length / 2.9);
    });
  }
});

describe('counted whole', () => {
  const cases: Array<[string, NormalizedMessage]> = [
    ['plain thinking, which the formatter leaves out', own({ type: 'thinking', thinking: PROSE })],
    ['an Anthropic server block, which the formatter leaves out',
      own({ type: 'text', text: '', rawItem: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: PROSE } } })],
    ['an image', asUser(IMAGE)],
    ['a tool result holding an image beside text', result([{ type: 'text', text: DENSE }, IMAGE])],
    ['a tool result holding an unknown block', result([{ type: 'text', text: DENSE }, { type: 'mystery', blob: DENSE }])],
    ['a tool result with no content', result(undefined)],
    ['an unknown block', asUser({ type: 'mystery', blob: DENSE })],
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
