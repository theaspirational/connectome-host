// Bundle Memory's conversation cache markers, read off the serialized request
// bodies: the real agent-framework, context-manager, membrane and Host
// adapters over a scripted fetch. Fictional texts and key; nothing listens
// and nothing is sent.
import { extensionRequestHooks } from './bundle-memory-host.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, type Module, type ProcessEvent } from '@animalabs/agent-framework';
import { planCacheMarkers, type ContextEntry, type ContextStrategy } from '@animalabs/context-manager';
import { Membrane, OpenAIResponsesAPIAdapter } from '@animalabs/membrane';
import {
  BundleMemoryCoordinator, BundleMemoryModule, BundleMemoryStrategy, resolveBundleMemoryConfig,
} from '../extensions/bundle-memory/index.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { estimateNativeRequestTokens } from '../extensions/bundle-memory/native-review.js';
import { digest, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import { buildFrameworkAgentConfig, membraneCachingOverride } from '../src/framework-agent-config.js';
import { LoggingAnthropicAdapter } from '../src/logging-adapter.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import { supportsPrivateAttemptView } from '../src/private-attempt-view.js';
import { hostMembraneRegistry, registerPrivateAttemptView } from '../src/private-provider-attempt.js';
import { recipeFormatter } from '../src/recipe-formatter.js';
import { validateRecipe } from '../src/recipe.js';

type Json = Record<string, any>;
type Route = 'anthropic' | 'openai-responses';
type Part = { text: string } | { tool: string; id: string };
type Select = Parameters<ContextStrategy['select']>;

const AGENT = 'PilotAgent';
const SUFFIX_MARK = '[Memory Review: private pass]';
const MODEL: Record<Route, string> = { anthropic: 'claude-haiku-5-5', 'openai-responses': 'gpt-5.4' };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** One scripted reply, as the route's own server-sent events. */
function replyEvents(route: Route, n: number, parts: Part[]): Json[] {
  if (route === 'openai-responses') {
    const output = parts.map((p, i) => 'text' in p
      ? { type: 'message', id: `msg_${n}_${i}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: p.text, annotations: [] }] }
      : { type: 'function_call', id: `fc_${p.id}`, call_id: p.id, name: p.tool, arguments: '{}', status: 'completed' });
    return [
      ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
      { type: 'response.completed', response: { id: `resp_${n}`, status: 'completed', model: MODEL[route], output, usage: { input_tokens: 100, output_tokens: 7 } } },
    ];
  }
  return [
    { type: 'message_start', message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: MODEL[route], content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } },
    ...parts.flatMap((p, index): Json[] => [
      { type: 'content_block_start', index, content_block: 'text' in p ? { type: 'text', text: '' } : { type: 'tool_use', id: p.id, name: p.tool, input: {} } },
      { type: 'content_block_delta', index, delta: 'text' in p ? { type: 'text_delta', text: p.text } : { type: 'input_json_delta', partial_json: '{}' } },
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason: parts.some((p) => 'tool' in p) ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: 'message_stop' },
  ];
}

async function harness(route: Route, opts: { nativeReview?: Json; strategyClass?: typeof BundleMemoryStrategy } = {}) {
  const model = MODEL[route];
  const dir = mkdtempSync(join(tmpdir(), 'bundle-cache-markers-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const bundlePath = join(dir, 'bundle');
  for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
  writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Fictional DNA.\n');
  writeFileSync(join(bundlePath, 'core/standing.md'), '---\ntype: Memory\ntitle: Standing\ndescription: Fictional core.\n---\nA fictional team.\n');

  // The adapters read the global fetch when they are built, or per call.
  const bodies: string[] = [];
  const replies: Part[][] = [];
  const realFetch = globalThis.fetch;
  cleanups.push(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    if (new URL(req.url).hostname !== 'mock.invalid') throw new Error('unexpected host');
    bodies.push(await req.text());
    const parts = replies.shift();
    if (!parts) throw new Error('no scripted reply');
    return new Response(
      replyEvents(route, bodies.length, parts).map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  }) as typeof fetch;

  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath, dnaSha256: readDnaManifest(bundlePath).sha256, readBeforeWrite: { enabled: true },
    nativeReview: { enabled: true, startHeadroomTokens: 64_000, ...opts.nativeReview },
  }));
  const strategy = new (opts.strategyClass ?? BundleMemoryStrategy)(coordinator, model);
  const reviewMemory: ReviewMemory = {
    async readNote() { return ''; },
    async query(query) { return { query, results: [], omitted: [] }; },
    async show(id) { return { id, exists: true, content: 'Fictional.', sha256: digest('Fictional.'), truncated: false }; },
    async write() { throw new Error('no write expected'); },
    async close() {},
  };
  const memoryModule = new BundleMemoryModule(coordinator, async () => reviewMemory);
  const recipe = validateRecipe({ name: 'cache-markers', agent: { name: AGENT, model, provider: route, systemPrompt: '', clock: false } });
  const formatter = recipeFormatter(recipe, route, model);
  const log = join(dir, 'llm-calls.jsonl');
  const adapter = route === 'anthropic'
    ? new LoggingAnthropicAdapter({ apiKey: 'fictional', baseURL: 'http://mock.invalid', cacheKeepalive: { enabled: false } }, log)
    : new LoggingProviderAdapter(new OpenAIResponsesAPIAdapter({ apiKey: 'fictional', baseURL: 'http://mock.invalid/v1' }), log);
  const membrane = new Membrane(adapter, {
    ...extensionRequestHooks({ modules: [], strategies: new Map(), requestGuards: [(raw) => coordinator.assertProviderPack(raw)] }),
    formatter, ...membraneCachingOverride(recipe, model), assistantParticipant: AGENT, registry: hostMembraneRegistry(),
  });
  if (supportsPrivateAttemptView(adapter, formatter)) registerPrivateAttemptView(membrane);
  const tools: Module = {
    name: 'memory',
    async start() {}, async stop() {}, async onProcess() { return {}; },
    getTools: () => ['okfy_show', 'okfy_query'].map((name) => ({ name, description: `Fictional ${name}`, inputSchema: { type: 'object', properties: {} } })),
    async handleToolCall() { return { success: true, data: 'fictional result' }; },
  };
  const inbox: Module = {
    name: 'inbox',
    async start() {}, async stop() {},
    async onProcess(event: ProcessEvent) {
      if (event.type !== 'external-message') return {};
      return { addMessages: [{ participant: 'User', content: [{ type: 'text', text: String((event as { content?: unknown }).content) }] }], requestInference: true };
    },
    getTools: () => [], async handleToolCall() { return { success: false, error: 'none' }; },
  };
  const fw = await AgentFramework.create({
    storePath: join(dir, 'store'), membrane, maintenanceIntervalMs: 0, modules: [memoryModule, inbox, tools],
    agents: [{ ...buildFrameworkAgentConfig(recipe, AGENT, model, strategy), contextBudgetTokens: 64_000 }],
  });
  cleanups.push(() => fw.stop());
  memoryModule.setFramework(fw);
  fw.start();
  const send = async (run: () => Promise<unknown>, ...scripted: Part[][]): Promise<Json[]> => {
    const from = bodies.length;
    replies.push(...scripted);
    await run();
    expect(replies).toHaveLength(0);
    return bodies.slice(from).map((b) => JSON.parse(b) as Json);
  };
  return {
    bodies, coordinator, strategy,
    cm: fw.getAgent(AGENT)!.getContextManager(),
    /** One ordinary turn: the requests it sent. */
    turn: (content: string, ...scripted: Part[][]) => send(async () => {
      fw.pushEvent({ type: 'external-message', source: 'fixture', content } as ProcessEvent);
      await fw.runUntilIdle();
    }, ...scripted),
    /** One private Review pass: the requests it sent. */
    review: (...scripted: Part[][]) => send(() => fw.maintenanceTick(), ...scripted),
  };
}

const say = (text: string): Part[] => [{ text }];
const call = (id: string): Part[] => [{ tool: 'memory--okfy_show', id }];
const LOOKUP = say(JSON.stringify({ action: 'lookup', summary: 's', candidates: ['boats'], queries: [{ text: 'boats' }], shows: [] }));
const NO_CHANGE = say(JSON.stringify({ action: 'no_change', summary: 'covered', candidates: ['boats'] }));

/** Indexes of the wire messages holding a cache marker. */
const markedAt = (body: Json): number[] =>
  body.messages.flatMap((m: Json, i: number) => (Array.isArray(m.content) && m.content.some((b: Json) => b.cache_control) ? [i] : []));
/** Every cache_control of the body: messages, system and tools. */
const markerCount = (body: Json): number => JSON.stringify(body).split('"cache_control"').length - 1;
const bare = (v: unknown): Json => JSON.parse(JSON.stringify(v, (k, x) => (k === 'cache_control' ? undefined : x))) as Json;
const last = (body: Json): number => body.messages.length - 1;

describe('Bundle Memory cache markers on the Anthropic wire', () => {
  test('the first request marks its end, and the next turn the previous end and its own', async () => {
    const h = await harness('anthropic');
    const [first] = await h.turn('one', say('reply one'));
    expect(markedAt(first!)).toEqual([0]);
    // Its one marker is on the conversation, which covers tools and system.
    expect(markerCount(first!)).toBe(1);

    const [second] = await h.turn('two', say('reply two'));
    expect(second!.messages).toHaveLength(3);
    expect(markedAt(second!)).toEqual([0, 2]);
    expect(markerCount(second!)).toBe(2);
    // The marked prefix is the one the first request ended with.
    expect(bare(second!.messages.slice(0, 1))).toEqual(bare(first!.messages));

    const [third] = await h.turn('three', say('reply three'));
    expect(markedAt(third!)).toEqual([2, 4]);
  });

  test('a long tool loop never sends more than four markers, and always marks its newest message', async () => {
    const h = await harness('anthropic');
    await h.turn('one', say('reply one'));
    const rounds = await h.turn('two', ...['a', 'b', 'c', 'd', 'e'].map((id) => call(`toolu_${id}`)), say('done'));
    expect(rounds).toHaveLength(6);
    expect(markedAt(rounds[0]!)).toEqual([0, 2]);
    for (const body of rounds) {
      expect(markerCount(body)).toBeLessThanOrEqual(4);
      expect(markedAt(body)).toContain(last(body));
    }
    expect(Math.max(...rounds.map(markerCount))).toBe(4);
    // The turn after the loop: the end of the last compiled request, and its own.
    const [next] = await h.turn('three', say('reply three'));
    expect(markedAt(next!)).toEqual([2, last(next!)]);
  });

  test('a Review marks the end of its base, not its suffix, and the next turn marks as if none had run', async () => {
    const h = await harness('anthropic');
    await h.turn('one', say('reply one'));
    const [ordinary] = await h.turn('two', say('reply two'));
    const [opening, round2] = await h.review(LOOKUP, NO_CHANGE);
    expect(opening).toBeDefined();
    expect(round2).toBeDefined();
    const suffixAt = opening!.messages.findIndex((m: Json) => JSON.stringify(m).includes(SUFFIX_MARK));
    // The base is the last ordinary request and its reply; both ends are marked, nothing after.
    expect(suffixAt).toBeGreaterThan(2);
    expect(markedAt(opening!)[0]).toBe(2);
    expect(markedAt(opening!)).toHaveLength(2);
    expect(JSON.stringify(opening!.messages[markedAt(opening!)[1]!].content.find((b: Json) => b.cache_control))).not.toContain(SUFFIX_MARK);
    expect(markedAt(round2!)).toEqual(markedAt(opening!));
    // Up to the first marker it is the ordinary request, tools and system included.
    expect(bare(opening!.messages.slice(0, 3))).toEqual(bare(ordinary!.messages));
    expect(bare(opening!.system)).toEqual(bare(ordinary!.system));
    expect(bare(opening!.tools)).toEqual(bare(ordinary!.tools));
    for (const body of [opening!, round2!]) expect(markerCount(body)).toBe(2);

    // Not the Review base's end (3): a private pass commits no keys.
    const [next] = await h.turn('three', say('reply three'));
    expect(markedAt(next!)).toEqual([2, 4]);
  });
});

describe('Bundle Memory cache markers on the OpenAI Responses wire', () => {
  /** The strategy without its markers: what these requests were before it placed any. */
  class Unmarked extends BundleMemoryStrategy {
    override select(...args: Select): ContextEntry[] {
      return super.select(...args).map(({ cacheMarker: _marker, ...entry }) => entry);
    }
  }

  test('turns, tool rounds and Review are byte for byte the requests sent without markers', async () => {
    const run = async (strategyClass: typeof BundleMemoryStrategy) => {
      const h = await harness('openai-responses', { strategyClass });
      await h.turn('one', say('reply one'));
      await h.turn('two', call('call_a'), say('reply two'));
      expect((await h.review(LOOKUP, NO_CHANGE)).length).toBe(2);
      await h.turn('three', say('reply three'));
      return h.bodies;
    };
    const marked = await run(BundleMemoryStrategy);
    expect(marked).toHaveLength(6);
    expect(marked.join('')).not.toMatch(/cache_control|cacheMarker|cacheBreakpoint/);
    expect(marked).toEqual(await run(Unmarked));
  });
});

describe('BundleMemoryStrategy.select: which selects mark, and which commit', () => {
  const marks = (entries: ContextEntry[]): number[] => entries.flatMap((e, i) => (e.cacheMarker ? [i] : []));

  /** Runs `select` on the store and log the strategy is given by a real compile. */
  async function selecting(h: Awaited<ReturnType<typeof harness>>) {
    let args: Select | undefined;
    const real = h.strategy.select;
    h.strategy.select = function (...given: Select) { args = given; return real.apply(this, given); };
    await h.cm.compile(undefined, undefined, { dryRun: true });
    h.strategy.select = real;
    const [store, log, budget] = args!;
    return (dryRun: boolean) => h.strategy.select(store, log, budget, { dryRun });
  }

  test('a Review assembly is marked and commits nothing; any other dry run is not marked', async () => {
    const h = await harness('anthropic');
    await h.turn('one', say('reply one'));
    const select = await selecting(h);
    const inReview = () => h.coordinator.withReviewAssembly(null, async () => select(true));

    // The first turn's request held entry 0; the reply is entry 1.
    for (let i = 0; i < 2; i++) expect(marks(await inReview())).toEqual([0, 1]);
    expect(marks(select(true))).toEqual([]);
    expect(marks(select(false))).toEqual([0, 1]);
    // Now committed through entry 1.
    expect(marks(await inReview())).toEqual([1]);
    expect(marks(select(false))).toEqual([1]);
  });

  test('entries handed out before keep their markers, and stored messages carry none', async () => {
    const h = await harness('anthropic');
    await h.turn('one', say('reply one'));
    const select = await selecting(h);
    const stored = JSON.stringify(h.cm.getAllMessages());
    const first = select(false);
    const before = JSON.stringify(first);
    const second = select(false);
    expect(marks(second)).not.toEqual(marks(first));
    expect(JSON.stringify(first)).toBe(before);
    expect(JSON.stringify(h.cm.getAllMessages())).toBe(stored);
  });

  test('the plan is over the final entries, the note that opens a window included', async () => {
    const h = await harness('anthropic', { nativeReview: { v1Window: true, v1AutoStart: true, v1Handoff: true, startHeadroomTokens: 0 } });
    await h.turn('one', say('reply one'));
    const select = await selecting(h);
    const before = planCacheMarkers(select(false), null).keys;
    const state = h.strategy as unknown as { state: Json };
    state.state = { ...state.state, v1Handoff: { anchor: state.state.anchor, text: 'fictional handoff' } };
    const opened = select(false);
    expect(JSON.stringify(opened[0])).toContain('fictional handoff');
    expect(marks(opened)).toEqual(planCacheMarkers(opened, before).markers);
    // The note changed the first entry: only the end is marked, then it is part of the prefix.
    expect(marks(opened)).toEqual([opened.length - 1]);
  });

  test('a marker is not counted as input: admission and Review sizing read the same figure with and without it', () => {
    const message = { participant: 'User', content: [{ type: 'text' as const, text: 'fictional' }] };
    expect(estimateNativeRequestTokens({ messages: [{ ...message, cacheBreakpoint: true }] })).toBe(estimateNativeRequestTokens({ messages: [message] }));
  });

  test('a reload starts from no previous request', async () => {
    const h = await harness('anthropic');
    await h.turn('one', say('reply one'));
    const select = await selecting(h);
    expect(marks(await h.coordinator.withReviewAssembly(null, async () => select(true)))).toEqual([0, 1]);
    await h.strategy.initialize((h.strategy as unknown as { lastStrategyCtx: Parameters<BundleMemoryStrategy['initialize']>[0] }).lastStrategyCtx);
    expect(marks(select(false))).toEqual([1]);
  });
});
