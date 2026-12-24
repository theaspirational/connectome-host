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
import { MalformedContentError, MessageStore, type StoredMessage } from '@animalabs/context-manager';
import { OpenAIResponsesFormatter, type ContentBlock, type NormalizedMessage, type NormalizedRequest } from '@animalabs/membrane';
// Not in context-manager's exports: read from its source, to hold the Host's two blocks to it.
import { requestOverheadContent } from '../node_modules/@animalabs/context-manager/src/request-limit.js';
import { estimateNativeRequestTokens } from '../extensions/bundle-memory/index.js';
import { messagesAfter, sentRequest } from '../extensions/bundle-memory/request-prefix.js';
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

  test('a tool result whose content is a bare object, not text or blocks: the store\'s price of the text result holding its JSON', () => {
    const text = (content: unknown) => cm({ type: 'tool_result', toolUseId: 'call_1', content: JSON.stringify(content) });
    const said = { type: 'text', text: PROSE };
    for (const content of [{ rows: JSON.parse(DENSE) }, { note: PROSE }, said, {}]) {
      const malformed = { type: 'tool_result', toolUseId: 'call_1', content };
      expect(cm(malformed)).toBe(0);
      expect(text(content)).toBeGreaterThan(0);
      expect(count(own(malformed))).toBe(text(content));
      expect(count(own(said, malformed), own(said))).toBe(2 * cm(said) + text(content));
      expect(count(result([said, malformed]))).toBe(cm(said) + text(content));
      // The store keeps no such row: only a request can hold one.
      expect(() => messages.append(AGENT, [malformed] as unknown as ContentBlock[])).toThrow(MalformedContentError);
    }
    messages.setTokenCalibration(1.5);
    try {
      const block = { type: 'tool_result', toolUseId: 'call_1', content: JSON.stringify({ note: PROSE }) } as ContentBlock;
      expect(count(result({ note: PROSE }))).toBe(Math.round(messages.estimateBaseTokens([block]) * 1.5));
    } finally { messages.setTokenCalibration(1); }
    // No content is still nothing, and a well-formed result is not counted twice.
    expect(count(result(undefined), result(null))).toBe(0);
    expect(count(result(DENSE))).toBe(cm({ type: 'tool_result', toolUseId: 'call_1', content: DENSE }));
  });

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

describe('the rows of an over-cap request (v1NoteRequestBeside)', () => {
  type Inner = {
    state: { anchor: number }; lastStrategyCtx: unknown; v1RowExtra: WeakMap<StoredMessage, number>;
    v1NoteRequestBeside(estimate: number, request: { messages: NormalizedMessage[] }, limit: number | null): void;
  };
  const LIMIT = 1_000;
  const mystery = () => ({ type: 'mystery', blob: DENSE });
  const thought = (n: number, tokenEstimate: number) => ({ type: 'thinking', thinking: '', signature: `c2ln${n}`.repeat(200), tokenEstimate });

  /** The strategy over a history of its own that counts how often the whole of it is read. */
  function over(name: string) {
    MessageStore.register(chronicle, name);
    const history = new MessageStore(chronicle, { namespace: name });
    const view = history.createView();
    let walks = 0;
    const counted = { ...view, getAll: () => { walks++; return view.getAll(); } };
    const strategy = loadExtensionApi({ bundlePath: join(dir, 'bundle'), dnaSha256: 'b'.repeat(64), readBeforeWrite: { enabled: true },
      nativeReview: { enabled: true, v1Window: true, v1AutoStart: true } })
      .strategy({ config: { type: 'bundle-memory' }, model: 'fixture', timeZone: 'UTC' }) as unknown as Inner;
    strategy.state = { anchor: 0 };
    strategy.lastStrategyCtx = { messageStore: counted };
    /** One request replaying every row, noted; what each row was given, and the walks it took. */
    const note = (limit = LIMIT) => {
      const rows = view.getAll();
      const list = rows.map(({ participant, content }) => ({ participant, content }));
      walks = 0;
      const estimate = estimateNativeRequestTokens({ messages: list }, view);
      strategy.v1NoteRequestBeside(estimate, { messages: list }, limit);
      return { walks, extra: rows.map((row) => strategy.v1RowExtra.get(row) ?? 0),
        /** Each row priced as a request of its own, its reasoning looked up anew. */
        alone: rows.map((row, i) => Math.max(0, estimateNativeRequestTokens({ messages: [list[i]!] }, view) - view.estimateTokens(row))) };
    };
    return { history, note };
  }

  test('the history is walked for its reasoning once, however many rows replay some, and each row costs what it does alone', () => {
    for (const rows of [2, 12]) {
      const { history, note } = over(`walks-${rows}`);
      for (let i = 0; i < rows; i++) {
        history.append('User', [{ type: 'text', text: `${i}: ${PROSE}` }]);
        history.append(AGENT, [thought(i, 500 + i), mystery()] as unknown as ContentBlock[]);
      }
      const noted = note();
      // The window's rows, then the reasoning.
      expect(noted.walks).toBe(2);
      expect(noted.extra).toEqual(noted.alone);
      expect(noted.extra).toEqual(Array.from({ length: rows }, () => [0, asText(mystery())]).flat());
      // Within the cap no row is priced.
      expect(note(10_000_000)).toMatchObject({ walks: 1, extra: noted.extra.map(() => 0) });
    }
  });

  test('a stamp changed between two requests counts in the second: the lookup is not kept', () => {
    const { history, note } = over('edited');
    history.append(AGENT, [thought(1, 2_000)] as unknown as ContentBlock[]);
    const later = history.append(AGENT, [thought(1, 5_000)] as unknown as ContentBlock[]);
    const first = note();
    expect(first.extra).toEqual([3_000, 0]);
    expect(first.extra).toEqual(first.alone);
    history.edit(later.id, [thought(1, 7_000)] as unknown as ContentBlock[]);
    const second = note();
    expect(second.extra).toEqual([5_000, 0]);
    expect(second.extra).toEqual(second.alone);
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

test('a cache marker is no input: a request opens with the last one though the markers moved on, and not where its text differs', () => {
  const said = (text: string, marked = false) => ({ participant: 'User', content: [{ type: 'text', text }], ...(marked ? { cacheBreakpoint: true } : {}) }) as NormalizedMessage;
  const request = (...list: NormalizedMessage[]) => ({ system: PROSE, messages: list, assistantParticipant: AGENT, config: { model: 'fixture', maxTokens: 100 } }) as NormalizedRequest;
  for (const route of ['anthropic', 'bedrock', 'openai-responses']) {
    const last = request(said('one'), said('two', true));
    const raw = new OpenAIResponsesFormatter().buildMessages(last.messages, { participantMode: 'multiuser', assistantParticipant: AGENT });
    const sent = sentRequest(route, raw, last, true)!;
    const next = said('three', true);
    expect(messagesAfter(sent, route, request(said('one'), said('two', true), next))).toEqual([next]);
    expect(messagesAfter(sent, route, request(said('one', true), said('two'), next))).toEqual([next]);
    expect(messagesAfter(sent, route, request(said('one'), said('two')))).toEqual([]);
    expect(messagesAfter(sent, route, request(said('one'), said('two, edited', true), next))).toBeNull();
  }
});
