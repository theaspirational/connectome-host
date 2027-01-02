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
import { createBranchState, handleCommand } from '../src/commands.js';
import { emptyExtensionRegistry } from '../src/extensions.js';
import { buildFrameworkAgentConfig, membraneCachingOverride } from '../src/framework-agent-config.js';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { StreamCompaction } from '../src/strategies/stream-compaction.js';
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

const reply = (n: number, text: string, used: number): Json[] => [
  { type: 'message_start', message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: used, output_tokens: 1 } } },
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

async function harness(opts: { nativeReview?: Json; options?: AutobiographicalOptions; review?: () => Json | undefined; summary?: () => string; fail?: (kind: Kind) => boolean; dir?: string } = {}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'bundle-with-summaries-'));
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
    if (opts.fail?.(kind)) return Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'fictional' } }, { status: 529 });
    const used = Math.round(context(body) - Number(body.max_tokens));
    const text = kind === 'summary' ? opts.summary?.() ?? `I remember stretch ${++summaries}.`
      : kind === 'review' ? JSON.stringify(opts.review?.() ?? (JSON.stringify(body.messages.at(-1)).includes('[Memory Review: private pass]')
        ? { action: 'lookup', summary: 's', candidates: ['boats'], queries: [{ text: 'boats' }], shows: [] }
        : { action: 'no_change', summary: 'covered', candidates: ['boats'] })) : `Answer ${sent.length}.`;
    if (body.stream !== true) return Response.json({ id: `msg_${sent.length}`, type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: used, output_tokens: 7 } });
    return new Response(reply(sent.length, text, used).map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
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
    { ...ctx.autobiographical(), headWindowTokens: 0, minChunkCharsForLLM: 0, ...opts.options }, false) as never);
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
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await fw.stop(); } };
  cleanups.push(stop);
  memoryModule.setFramework(fw);
  fw.start();
  const cm = fw.getAgent(AGENT)!.getContextManager();
  const tick = async () => { for (let i = 0; i < 4; i++) { await fw.maintenanceTick(); await Bun.sleep(5); } };
  return {
    sent, coordinator, strategy, cm, bundlePath, config, tick, fw, stop, dir,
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
    expect(all).not.toContain('Message-0:');
    expect(h.sent.every(({ body }) => !/timeline/iu.test(systemOf(body)) || !said(body).includes('notes/timeline/'))).toBe(true);
    expect(existsSync(join(h.bundlePath, 'notes/timeline'))).toBe(false);
  });

  test('the summaries are written under the agent\'s own memory', async () => {
    const h = await harness();
    for (let i = 0; i < 10; i++) await h.turn(words(380, `Message-${i}`));
    const written = h.of('summary');
    expect(written.length).toBeGreaterThan(0);
    for (const body of written) {
      expect(systemOf(body)).toContain('Fictional DNA');
      expect(context(body)).toBeLessThan(HARD);
    }
    expect(() => h.coordinator.guardRequest({ system: 'no memory' }, {} as never)).toThrow('Verified memory pack missing');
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

  test('a fork whose window starts at a tool result has its call once, also where the opening has that call already', async () => {
    const h = await harness({ options: { toolUseInputMaxTokens: 50 } as AutobiographicalOptions });
    for (let i = 0; i < 14; i++) await h.turn(words(380, `Message-${i}`));
    h.cm.addMessage(AGENT, [{ type: 'tool_use', id: 'call-big', name: 'write', input: { path: 'a', text: words(120, 'File') } }]);
    h.cm.addMessage('User', [{ type: 'tool_result', toolUseId: 'call-big', content: 'written' }]);
    await h.turn('Thanks. Next?');
    const { anchor, opening } = h.coordinator.standingWindow();
    expect(JSON.stringify(opening)).toContain('call-big');
    const strategy = new StreamCompaction({ start: 20_000, ceiling: 40_000, beside: 5_000, compressionModel: 'm', summaryParticipant: AGENT, task: 'T', fork: true, from: { anchor, opening } });
    const fork = await h.fw.deriveAgent({ name: 'fork-1', from: AGENT, mode: 'shared', strategy, framing: [{ participant: 'user', content: [{ type: 'text', text: 'You are a fork. T' }] }] } as never);
    const { messages } = await fork.contextManager.compile({ maxTokens: 50_000, reserveForResponse: 2_000 });
    const tools = messages.flatMap(({ content }) => content.flatMap((block) => block.type === 'tool_use' || block.type === 'tool_result' ? [block.type] : []));
    expect(tools).toEqual(['tool_use', 'tool_result']);
    await h.fw.runEphemeralToCompletion(fork.agent, fork.contextManager);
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

const context = (body: Json) => (said(body).length + systemOf(body).length + JSON.stringify(body.tools ?? []).length) / 4 + Number(body.max_tokens);

describe('an agent that must go on', () => {
  test('after one message larger than its whole context: cut in the context, whole in its Review', async () => {
    const h = await harness();
    for (let i = 0; i < 4; i++) await h.turn(words(380, `Message-${i}`));
    await h.turn(words(11_000, 'Giant'));
    const next = await h.turn('And then?');
    expect(said(next)).toContain('And then?');
    for (const { body } of h.sent) expect(context(body)).toBeLessThan(HARD);
  });

  test('a turn held for a Review runs once that has ended, though the summaries wait for their provider', async () => {
    let down = false;
    const h = await harness({ fail: (kind) => down && kind === 'summary' });
    down = true;
    let i = 0;
    const answered = () => said(h.of('turn').at(-1)!).includes(`Message-${i}:`);
    for (; i < 24; i++) {
      await h.turn(words(380, `Message-${i}`), false);
      if (!answered()) break;
    }
    expect(h.strategy.memory.getLastOrdinaryAdmission()!.admitted).toBe(false);
    for (let n = 0; n < 100 && !answered(); n++) await h.tick();
    expect(answered()).toBe(true);
  }, 20_000);

  test('a budget or a tail that leaves no room is refused before it is in force, and a smaller budget that works is taken', async () => {
    const h = await harness();
    for (let i = 0; i < 8; i++) await h.turn(words(380, `Message-${i}`));
    const set = (update: object) => (h.fw as unknown as { updateAgentRuntimeSettings(agent: string, update: object): unknown }).updateAgentRuntimeSettings(AGENT, update);
    expect(() => set({ tailTokens: 70_000 })).toThrow(/tail_tokens can be 16800 at most/u);
    expect(h.strategy.getHotContextSettings().tailTokens).toBe(9_600);
    set({ tailTokens: 4_000 });
    expect(h.strategy.getHotContextSettings().tailTokens).toBe(4_000);
    set({ contextBudgetTokens: 40_000 });
    for (let i = 8; i < 12; i++) await h.turn(words(380, `Message-${i}`));
    expect(said(h.of('turn').at(-1)!)).toContain('Message-11:');
    expect(h.coordinator.getConfiguredContextLimitTokens()).toBe(40_000);
    // Opened again, as on another branch: the agent's own tail stays.
    await h.cm.setStrategy(h.cm.getStrategy());
    expect(h.strategy.getHotContextSettings().tailTokens).toBe(4_000);
  });

  test('after a restart a fork still starts from the whole conversation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bundle-with-summaries-'));
    const first = await harness({ dir });
    for (let i = 0; i < 14; i++) await first.turn(words(380, `Message-${i}`));
    await first.stop();
    const h = await harness({ dir });
    const { anchor, opening } = h.coordinator.standingWindow();
    expect(JSON.stringify(opening)).toContain('I remember stretch');
    expect(h.cm.getAllMessages().filter((m) => m.sequence >= anchor).length).toBeGreaterThan(4);
    expect(said(await h.turn('And then?'))).toContain('I remember stretch');
  });

  test('the note of a new topic is written under the agent\'s own memory', async () => {
    const h = await harness();
    for (let i = 0; i < 3; i++) await h.turn(words(380, `Message-${i}`));
    const { latest } = h.strategy as unknown as { latest: Parameters<typeof h.strategy.generateTransitionSummary>[0] };
    expect(await h.strategy.generateTransitionSummary(latest)).toContain('Answer');
    expect(systemOf(h.sent.at(-1)!.body)).toContain('Fictional DNA');
    expect(systemOf(h.sent.at(-1)!.body)).toContain('transition summary');
  });

  for (const [name, fails] of [['the head window starts anew, and the old topic is written into the memory', false], ['a Review that fails does not keep the new topic back', true]] as const) {
    test(`/newtopic: ${name}`, async () => {
      const h = await harness({ fail: (kind) => fails && kind === 'review' });
      for (let i = 0; i < 3; i++) await h.turn(words(380, `Message-${i}`), false);
      const app = { framework: h.fw, agentName: AGENT, branchState: createBranchState(),
        topicMemory: () => ({ end: (_name: string, topic: object) => h.coordinator.endTopic?.(topic) ?? null }) } as never;
      const before = h.strategy.getState().reviewedThroughSequence;
      const answer = (await handleCommand('/newtopic The harbor next.', app).asyncWork!).lines.map((l) => l.text);
      expect(answer.slice(0, 2)).toEqual(['Topic reset. Transition summary:', 'The harbor next.']);
      expect(answer).toHaveLength(3);
      expect(answer[2]).toStartWith(fails ? 'The old topic was not written into memory: ' : 'The old topic is in memory.');
      expect(answer.join(' ')).not.toMatch(/timeline|same window/iu);
      expect(h.strategy.getState().reviewedThroughSequence > before).toBe(!fails);
      const review = JSON.stringify(h.of('review')[0]!.messages);
      expect(review).toContain('wrote the command /newtopic ended this topic');
      expect(review).toContain('The harbor next.');
      expect(review).not.toContain('Your timeline record is all');
      const next = said(await h.turn('And then?', false));
      expect(next).toContain('The harbor next.');
      // Nothing of the conversation is gone: the memory's own window still waits for a Review of it.
      expect(h.cm.getAllMessages().filter((m) => JSON.stringify(m.content).includes('Message-'))).toHaveLength(3);
    });
  }

  test('/newtopic given twice, and a message meanwhile: one reset, and the message is of the new topic', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const h = await harness();
    for (let i = 0; i < 3; i++) await h.turn(words(380, `Message-${i}`), false);
    const app = { framework: h.fw, agentName: AGENT, branchState: createBranchState(),
      topicMemory: () => ({ end: (_name: string, topic: object) => h.coordinator.endTopic?.(topic) ?? null }) } as never;
    // The Review waits before it opens.
    const open = h.coordinator.privateMainRoundOpener!;
    Object.defineProperty(h.coordinator, 'privateMainRoundOpener', { value: async (...args: Parameters<typeof open>) => { await gate; return open(...args); } });
    const first = handleCommand('/newtopic The harbor next.', app).asyncWork!;
    const second = (await handleCommand('/newtopic Something else.', app).asyncWork!).lines.map((l) => l.text);
    expect(second).toEqual(['The old topic was not written into memory: another /newtopic is still at work.',
      'The topic was not reset, and your words were not stored.']);
    const asked = said(await h.turn('MEANWHILE?', false));
    expect(asked).toContain('The harbor next.');
    release();
    expect((await first).lines.map((l) => l.text)[2]).toStartWith('The old topic is in memory.');
    expect(JSON.stringify(h.of('review')[0]!.messages)).not.toContain('MEANWHILE?');
    const rows = h.cm.getAllMessages().map((m) => JSON.stringify(m.content));
    expect(rows.filter((r) => r.includes('Topic Transition'))).toHaveLength(1);
    expect(rows.findIndex((r) => r.includes('Topic Transition'))).toBeLessThan(rows.findIndex((r) => r.includes('MEANWHILE?')));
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
