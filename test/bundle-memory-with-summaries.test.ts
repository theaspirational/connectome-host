// Bundle Memory together with the autobiographical strategy (extensions/bundle-memory/with-summaries.ts), read off the request
// bodies: the real agent-framework, context-manager, membrane and Host adapter over a scripted fetch. Fictional texts and key;
// nothing listens and nothing is sent.
import { bundleMemoryStartFault, extensionRequestHooks } from './bundle-memory-host.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, type Module, type ProcessEvent } from '@animalabs/agent-framework';
import type { AutobiographicalOptions } from '@animalabs/context-manager';
import { Membrane } from '@animalabs/membrane';
import { BundleMemoryCoordinator, BundleMemoryModule, resolveBundleMemoryConfig } from '../extensions/bundle-memory/index.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { digest, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import { ordinaryTool } from '../extensions/bundle-memory/notes-scope.js';
import { WITH_SUMMARIES } from '../extensions/bundle-memory/recipe-checks.js';
import { BundleMemoryWithSummariesStrategy } from '../extensions/bundle-memory/with-summaries.js';
import { emptyExtensionRegistry } from '../src/extensions.js';
import { buildFrameworkAgentConfig, membraneCachingOverride } from '../src/framework-agent-config.js';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { LoggingAnthropicAdapter } from '../src/logging-adapter.js';
import { supportsPrivateAttemptView } from '../src/private-attempt-view.js';
import { hostMembraneRegistry, registerPrivateAttemptView } from '../src/private-provider-attempt.js';
import { recipeFormatter } from '../src/recipe-formatter.js';
import { validateRecipe } from '../src/recipe.js';

type Json = Record<string, any>;
const AGENT = 'PilotAgent', MODEL = 'claude-haiku-5-5';
const SOFT = 24_000, HARD = 60_000, REPLY = 2_000;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const reply = (n: number, text: string): Json[] => [
  { type: 'message_start', message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } },
  { type: 'message_stop' },
];

/** What a request is, by its last words. */
type Kind = 'turn' | 'summary' | 'review';
const kindOf = (body: Json): Kind => {
  const said = JSON.stringify(body.messages.at(-1)), all = JSON.stringify(body.messages);
  if (all.includes('[Memory Review: private pass]')) return 'review';
  return /Write the memory of events since|Output only the memory body/u.test(said) ? 'summary' : 'turn';
};

async function harness(opts: { nativeReview?: Json; options?: AutobiographicalOptions; review?: () => Json | undefined; summary?: () => string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bundle-with-summaries-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const bundlePath = join(dir, 'bundle');
  for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
  writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Fictional DNA.\n');
  writeFileSync(join(bundlePath, 'core/standing.md'), '---\ntype: Memory\ntitle: Standing\ndescription: Fictional core.\n---\nA fictional team.\n');

  const sent: { kind: Kind; body: Json }[] = [];
  let summaries = 0;
  const realFetch = globalThis.fetch;
  cleanups.push(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    if (new URL(req.url).hostname !== 'mock.invalid') throw new Error('unexpected host');
    const body = JSON.parse(await req.text()) as Json, kind = kindOf(body);
    sent.push({ kind, body });
    const text = kind === 'summary' ? opts.summary?.() ?? `I remember stretch ${++summaries}.`
      : kind === 'review' ? JSON.stringify(opts.review?.() ?? (JSON.stringify(body.messages.at(-1)).includes('[Memory Review: private pass]')
        ? { action: 'lookup', summary: 's', candidates: ['boats'], queries: [{ text: 'boats' }], shows: [] }
        : { action: 'no_change', summary: 'covered', candidates: ['boats'] })) : `Answer ${sent.length}.`;
    if (body.stream !== true) return Response.json({ id: `msg_${sent.length}`, type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 100, output_tokens: 7 } });
    return new Response(reply(sent.length, text).map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;

  const config = {
    bundlePath, dnaSha256: readDnaManifest(bundlePath).sha256, readBeforeWrite: { enabled: true },
    nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, v1Snapshot: true, v1EarlyIdleMs: 60_000, v1Timeline: true, cacheTtlMs: 3_600_000, cacheTtlMarginMs: 60_000, startHeadroomTokens: 0, idleDelayMs: 0, ...opts.nativeReview },
  };
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig(config));
  coordinator.provider = 'anthropic';
  const recipe = validateRecipe({ name: 'with-summaries', agent: { name: AGENT, model: MODEL, provider: 'anthropic', systemPrompt: '', clock: false, maxTokens: REPLY,
    contextSoftLimit: SOFT, contextHardLimit: HARD, strategy: { type: WITH_SUMMARIES } },
    extensions: { 'bundle-memory': { kind: 'strategy', path: './index.ts', config } } });
  coordinator.contextLimits = { soft: SOFT, hard: HARD, mayPassHard: false };
  coordinator.recipeReplyTokens = REPLY;
  coordinator.recipeContextTokens = HARD;
  const registry = emptyExtensionRegistry();
  registry.strategies.set(WITH_SUMMARIES, (ctx) => new BundleMemoryWithSummariesStrategy(coordinator, ctx.model,
    { ...ctx.autobiographical(), maxMessageTokens: 0, minChunkCharsForLLM: 0, ...opts.options }, false) as never);
  const strategy = buildFrameworkStrategy(recipe, MODEL, 'UTC', registry, AGENT) as unknown as BundleMemoryWithSummariesStrategy;
  const reviewMemory: ReviewMemory = {
    async readNote() { return ''; },
    async query(query) { return { query, results: [], omitted: [] }; },
    async show(id) { return { id, exists: true, content: 'Fictional.', sha256: digest('Fictional.'), truncated: false }; },
    async write() { throw new Error('no write expected'); },
    async close() {},
  };
  const memoryModule = new BundleMemoryModule(coordinator, async () => reviewMemory);
  const formatter = recipeFormatter(recipe, 'anthropic', MODEL);
  const adapter = new LoggingAnthropicAdapter({ apiKey: 'fictional', baseURL: 'http://mock.invalid', cacheKeepalive: { enabled: false } }, join(dir, 'llm-calls.jsonl'));
  const membrane = new Membrane(adapter, {
    ...extensionRequestHooks({ modules: [], strategies: new Map(), requestGuards: [(raw, normalized) => coordinator.guardRequest(raw, normalized)] }),
    formatter, ...membraneCachingOverride(recipe, MODEL), assistantParticipant: AGENT, registry: hostMembraneRegistry(),
  });
  if (supportsPrivateAttemptView(adapter, formatter)) registerPrivateAttemptView(membrane);
  const inbox: Module = {
    name: 'inbox', async start() {}, async stop() {},
    async onProcess(event: ProcessEvent) {
      if (event.type !== 'external-message') return {};
      return { addMessages: [{ participant: 'User', content: [{ type: 'text', text: String((event as { content?: unknown }).content) }] }], requestInference: true };
    },
    getTools: () => [{ name: 'look', description: 'Fictional', inputSchema: { type: 'object', properties: {} } }],
    async handleToolCall() { return { success: false, error: 'none' }; },
  };
  const fw = await AgentFramework.create({
    storePath: join(dir, 'store'), membrane, maintenanceIntervalMs: 0, modules: [memoryModule, inbox],
    agents: [{ ...buildFrameworkAgentConfig(recipe, AGENT, MODEL, strategy as never), contextBudgetTokens: HARD }],
  });
  cleanups.push(() => fw.stop());
  memoryModule.setFramework(fw);
  fw.start();
  const cm = fw.getAgent(AGENT)!.getContextManager();
  const tick = async () => { for (let i = 0; i < 4; i++) { await fw.maintenanceTick(); await Bun.sleep(5); } };
  return {
    sent, coordinator, strategy, cm, bundlePath, config, tick,
    of: (kind: Kind) => sent.filter((one) => one.kind === kind).map((one) => one.body),
    /** One ordinary turn, and the work that is due after it. */
    turn: async (content: string, work = true) => {
      fw.pushEvent({ type: 'external-message', source: 'fixture', content } as ProcessEvent);
      await fw.runUntilIdle();
      if (work) await tick();
      return sent.findLast((one) => one.kind === 'turn')!.body;
    },
  };
}

const bare = (v: unknown): Json => JSON.parse(JSON.stringify(v, (k, x) => (k === 'cache_control' ? undefined : x))) as Json;
const words = (n: number, name: string) => `${name}: ` + Array.from({ length: n }, (_, i) => `herons and tides ${i}`).join(', ');
const systemOf = (body: Json) => JSON.stringify(body.system);
const said = (body: Json) => JSON.stringify(body.messages);

describe('Bundle Memory beside summaries', () => {
  test('the context is DNA, core, the summaries, then the newest messages, and no timeline is written', async () => {
    const h = await harness();
    for (let i = 0; i < 14; i++) await h.turn(words(380, `Message-${i}`));
    const last = await h.turn('Message-last');
    expect(systemOf(last).indexOf('Fictional DNA')).toBeGreaterThan(-1);
    expect(systemOf(last).indexOf('A fictional team')).toBeGreaterThan(systemOf(last).indexOf('Fictional DNA'));
    const all = said(last);
    expect(all).toContain('I remember stretch');
    // Each message is there word for word or in a summary, the newest word for word and after every summary.
    expect(all.lastIndexOf('I remember stretch')).toBeLessThan(all.indexOf('Message-13:'));
    expect(all).toContain('Message-last');
    expect(all).not.toContain('Message-3:');
    expect(h.sent.every(({ body }) => !/timeline/iu.test(systemOf(body)) || !said(body).includes('notes/timeline/'))).toBe(true);
    expect(existsSync(join(h.bundlePath, 'notes/timeline'))).toBe(false);
  });

  test('the summaries are written under the agent\'s own memory, and a core that changed meanwhile does not stop one', async () => {
    const h = await harness();
    for (let i = 0; i < 10; i++) await h.turn(words(380, `Message-${i}`));
    const written = h.of('summary');
    expect(written.length).toBeGreaterThan(0);
    for (const body of written) expect(systemOf(body)).toContain('Fictional DNA');
    const by = (system: string) => () => h.coordinator.guardRequest({ system }, Object.assign({}, { origin: undefined }) as never);
    expect(by('no memory')).toThrow('Verified memory pack missing');
  });

  test('a Review is sent over the context that the agent\'s last request already holds', async () => {
    const h = await harness();
    let before: Json | undefined, review: Json | undefined;
    for (let i = 0; i < 12 && !review; i++) {
      before = await h.turn(words(380, `Message-${i}`));
      review = h.of('review')[0];
    }
    expect(review).toBeDefined();
    expect(bare(review!.system)).toEqual(bare(before!.system));
    expect(bare(review!.tools)).toEqual(bare(before!.tools));
    expect(bare(review!.messages.slice(0, before!.messages.length))).toEqual(bare(before!.messages));
    // It settled the window: the next one starts after it, and the agent's own context goes on as it was.
    const reviewed = h.strategy.memory.getReviewedThroughSequence();
    expect(reviewed).toBeGreaterThan(0);
    const next = await h.turn('And then?');
    expect(h.strategy.memory.getAnchor()).toBeGreaterThan(0);
    expect(said(next)).toContain('Message-0:');
  });

  test('where the agent\'s context holds a message of the window only as a summary, the Review gets the window itself, whole', async () => {
    // No Review is credited, so the window grows past what the context holds word for word.
    const h = await harness({ review: () => ({ action: 'nonsense' }) });
    let at = -1, i = 0;
    for (; i < 24 && at < 0; i++) {
      await h.turn(words(380, `Message-${i}`));
      const turn = h.sent.findLastIndex((one) => one.kind === 'turn');
      if (said(h.sent[turn]!.body).includes('I remember stretch')) at = h.sent.findIndex((one, n) => n > turn && one.kind === 'review');
    }
    expect(h.strategy.memory.getAnchor()).toBe(0);
    const review = said(h.sent[at]!.body);
    // The message that waits for this Review comes after it.
    for (let n = 0; n < i - 1; n++) expect(review).toContain(`Message-${n}: herons`);
    expect(review).not.toContain('I remember stretch');
  });

  test('a message waits for a Review by what is not reviewed yet, not by the size of the context', async () => {
    const h = await harness();
    for (let i = 0; i < 20; i++) await h.turn(words(380, `Message-${i}`));
    expect(h.strategy.memory.getLastOrdinaryAdmission()!.admitted).toBe(true);
    const context = h.of('turn').map((body) => said(body).length / 4);
    // The context stays near the soft limit, though the conversation is long past the hard one.
    expect(h.cm.getAllMessages().reduce((sum, m) => sum + JSON.stringify(m.content).length / 4, 0)).toBeGreaterThan(SOFT * 1.5);
    expect(Math.max(...context)).toBeLessThan(HARD - REPLY);
  });

  test('a fork of the agent starts from the summaries and the messages that the agent has', async () => {
    const h = await harness();
    for (let i = 0; i < 14; i++) await h.turn(words(380, `Message-${i}`));
    const { anchor, opening } = h.coordinator.standingWindow();
    expect(JSON.stringify(opening)).toContain('I remember stretch');
    const kept = h.cm.getAllMessages().filter((m) => m.sequence >= anchor);
    expect(kept.length).toBeGreaterThan(1);
    expect(JSON.stringify(opening)).not.toContain(JSON.stringify(kept[0]!.content).slice(1, 60));
  });
});

test('the memory tools of an agent without a timeline do not speak of one, and those of another are as they were', () => {
  const tools = (...flags: boolean[]) => ['okfy_query', 'okfy_show', 'okfy_overview'].map((name) => JSON.stringify(ordinaryTool({ name }, true, ...flags)));
  expect(tools(false, true).join('')).not.toMatch(/timeline/iu);
  expect(tools(false, true).join('')).not.toMatch(/  /u);
  expect(tools(true).join('')).toMatch(/For all that happened in a period you know, use memory--timeline/u);
  expect(tools(true)).toEqual(tools(true, false));
});

describe('the recipe', () => {
  const recipe = (type: string, nativeReview: Json, more: Json = {}) => validateRecipe({ name: 'r', agent: { name: AGENT, model: MODEL, systemPrompt: '', strategy: { type } },
    extensions: { 'bundle-memory': { kind: 'strategy', path: './index.ts', config: { bundlePath: '/b', dnaSha256: '0'.repeat(64), nativeReview, ...more } } } });

  test('beside summaries every option of the timeline is refused by name, and with Bundle Memory alone none is', () => {
    const on = { v1TimelineFiles: true, v1Handoff: true, v1IdleReview: { fold: true } };
    const fault = bundleMemoryStartFault(recipe(WITH_SUMMARIES, on, { facts: true }));
    expect(fault).toContain('nativeReview.v1TimelineFiles, nativeReview.v1Handoff, nativeReview.v1IdleReview.fold, facts are for a timeline');
    expect(bundleMemoryStartFault(recipe('bundle-memory', on))).toBeUndefined();
    expect(bundleMemoryStartFault(recipe(WITH_SUMMARIES, { v1Timeline: true, v1GapReview: true }))).toBeUndefined();
  });
});
