// Offline positive and negative controls for v1 Native Memory Review exposure
// when real pinned CM 0.27.0 thinking binding omits ONLY the resident's own
// signed reasoning after identity changes (maxTokens, DNA/system, model),
// while keeping every visible block and complete tool exchange intact.
// No live stores, credentials, provider or network calls.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AgentFramework,
  HistoryModule,
  type Module,
  type ProcessEvent,
  type TraceEvent,
} from '@animalabs/agent-framework';
import type { Sequence } from '@animalabs/context-manager';
import {
  Membrane,
  type ContentBlock,
  type NormalizedMessage,
  type ProviderAdapter,
  type ProviderRequest,
  type ProviderResponse,
} from '@animalabs/membrane';
import {
  BundleMemoryCoordinator,
  BundleMemoryModule,
  BundleMemoryStrategy,
  resolveBundleMemoryConfig,
  type ReviewQueryResult,
  type ReviewShowResult,
} from '../extensions/bundle-memory/index.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import {
  compileReadDigest,
  nativeOpeningFingerprint,
  proveNativeExposure,
  proveOfferedBoundary,
  type CompileRead,
  type CompiledForBase,
  type NativeExposureLoss,
  type NativeExposureProof,
  type RoundFidelity,
} from '../extensions/bundle-memory/native-review.js';
import { digest, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import { extensionRequestHooks } from '../src/extensions.js';
import { buildFrameworkAgentConfig, membraneCachingOverride } from '../src/framework-agent-config.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import {
  PRIVATE_COMPLETION_EVIDENCE,
  hostMembraneRegistry,
  registerPrivateAttemptView,
  type DeclaresPrivateCompletionEvidence,
  type PrivateCompletionEvidence,
} from '../src/private-provider-attempt.js';
import { recipeFormatter } from '../src/recipe-formatter.js';
import { validateRecipe } from '../src/recipe.js';

const AGENT = 'PilotAgent';
const SUFFIX_MARK = '[Host Memory Review: private pass]';
const CORE_ID = 'core/standing';
const HAS_SHARED_ROUND =
  typeof (AgentFramework.prototype as unknown as { openPrivateMainRound?: unknown }).openPrivateMainRound === 'function';

const dirs: string[] = [];
const frameworks: AgentFramework[] = [];

afterEach(async () => {
  try {
    while (frameworks.length) await frameworks.pop()!.stop();
  } finally {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

type CompleteReply = (req: ProviderRequest) => Promise<ContentBlock[]> | ContentBlock[];
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const isDeepStrictEqualJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const json = (v: unknown): CompleteReply => () => text(JSON.stringify(v));

class ScriptedAdapter implements ProviderAdapter, DeclaresPrivateCompletionEvidence {
  readonly name = 'scripted-thinking-binding-exposure';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly calls: Array<{ kind: 'stream' | 'review'; request: ProviderRequest }> = [];
  readonly ordinaryReplies: CompleteReply[] = [];
  readonly reviewReplies: CompleteReply[] = [];

  [PRIVATE_COMPLETION_EVIDENCE](response: ProviderResponse): PrivateCompletionEvidence | undefined {
    return typeof response.providerStopReason === 'string'
      ? { protocol: 'anthropic-messages', token: response.providerStopReason }
      : undefined;
  }

  supportsModel(): boolean {
    return true;
  }

  async complete(): Promise<ProviderResponse> {
    throw new Error('native Review must not call complete()');
  }

  async stream(
    request: ProviderRequest,
    callbacks: Parameters<ProviderAdapter['stream']>[1],
    options?: Parameters<ProviderAdapter['stream']>[2],
  ): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    if (JSON.stringify(request.messages).includes(SUFFIX_MARK)) {
      this.calls.push({ kind: 'review', request });
      const next = this.reviewReplies.shift();
      if (!next) throw new Error('no scripted Review reply');
      const content = await next(request);
      for (const block of content) if (block.type === 'text') callbacks.onChunk?.(block.text);
      const stopReason = content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
      return {
        content,
        stopReason,
        providerStopReason: stopReason,
        usage: { inputTokens: 100, outputTokens: 20 },
        model: request.model,
        rawRequest: request,
        raw: {},
      };
    }
    this.calls.push({ kind: 'stream', request });
    const next = this.ordinaryReplies.shift();
    const content = next ? await next(request) : text('Acknowledged.');
    content.forEach((block, i) => {
      if (block.type === 'text') callbacks.onChunk?.(block.text);
      if (block.type === 'tool_use') callbacks.onContentBlock?.(i, block);
    });
    const stopReason = content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
    return {
      content,
      stopReason,
      providerStopReason: stopReason,
      usage: { inputTokens: 100, outputTokens: 20 },
      model: request.model,
      rawRequest: request,
      raw: {},
    };
  }
}

function fakeReviewMemory(bundlePath: string) {
  const calls: Array<{ op: string; arg: string }> = [];
  const corePath = join(bundlePath, 'core/standing.md');
  const memory: ReviewMemory = {
    async readNote() {
      return '';
    },
    async query(q): Promise<ReviewQueryResult> {
      calls.push({ op: 'query', arg: q });
      return { query: q, results: [], omitted: [] };
    },
    async show(id): Promise<ReviewShowResult> {
      calls.push({ op: 'show', arg: id });
      if (id === CORE_ID) {
        const content = readFileSync(corePath, 'utf8');
        return { id, exists: true, content, sha256: digest(content), truncated: false };
      }
      return { id, exists: false, truncated: false };
    },
    async write(id, content) {
      calls.push({ op: 'write', arg: id });
      if (id === CORE_ID) writeFileSync(corePath, content, 'utf8');
      return { commit: 'a'.repeat(40), sha256: digest(content) };
    },
    async close() {},
  };
  return { memory, calls, corePath };
}

interface E2EOptions {
  reuseDir?: string;
  model?: string;
  provider?: string;
  maxTokens?: number;
  ownerAdoption?: { generation: `gen.${number}`; dna?: { from: string; to: string } };
  reviewReady?: boolean;
}

async function openHarness(opts: E2EOptions = {}) {
  const model = opts.model ?? 'claude-opus-5-5';
  const provider = opts.provider ?? 'anthropic';
  const maxTokens = opts.maxTokens ?? 8192;
  const dir = opts.reuseDir ?? mkdtempSync(join(process.cwd(), 'tmp-thinking-binding-exp-'));
  if (!opts.reuseDir) dirs.push(dir);
  const bundlePath = join(dir, 'bundle');
  if (!opts.reuseDir) {
    for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
    writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Synthetic DNA v1.\n');
    writeFileSync(
      join(bundlePath, 'core/standing.md'),
      '---\ntype: Memory\ntitle: Standing\ndescription: Synthetic core.\n---\nTeam meets on Tuesdays.\n',
    );
  }
  const config = resolveBundleMemoryConfig({
    bundlePath,
    dnaSha256: readDnaManifest(bundlePath).sha256,
    autoReviewOnBlockedRollover: false,
    ...(opts.ownerAdoption ? { ownerAdoption: opts.ownerAdoption } : {}),
    readBeforeWrite: { enabled: true },
    nativeReview: {
      enabled: true,
      v1Window: true,
      startHeadroomTokens: opts.reviewReady ? 500_000 : 0,
    },
  });
  const coordinator = new BundleMemoryCoordinator(config);
  const strategy = new BundleMemoryStrategy(coordinator, model);
  const review = fakeReviewMemory(bundlePath);
  const memoryModule = new BundleMemoryModule(coordinator, async () => review.memory);
  const recipe = validateRecipe({
    name: 'thinking-binding-exposure',
    agent: {
      name: AGENT,
      model,
      provider,
      maxTokens,
      contextBudgetTokens: 200_000,
      systemPrompt: '',
      clock: false,
    },
  });

  const scripted = new ScriptedAdapter();
  const adapter = new LoggingProviderAdapter(scripted, join(dir, 'calls.jsonl'));
  const membrane = new Membrane(adapter, {
    ...extensionRequestHooks({
      modules: [],
      strategies: new Map(),
      requestGuards: [(raw) => coordinator.assertProviderPack(raw)],
    }),
    formatter: recipeFormatter(recipe, provider, model),
    ...membraneCachingOverride(recipe, model),
    assistantParticipant: AGENT,
    registry: hostMembraneRegistry(),
  });
  registerPrivateAttemptView(membrane);

  const fixtureTools: Module = {
    name: 'fixture',
    async start() {},
    async stop() {},
    async onProcess() {
      return {};
    },
    getTools: () => [
      {
        name: 'lookup_note',
        description: 'Synthetic tool for offline thinking+tool_use exchange.',
        inputSchema: { type: 'object', properties: { topic: { type: 'string' } } },
      },
    ],
    async handleToolCall(call) {
      return {
        success: true,
        data: { topic: (call.input as { topic?: string }).topic ?? 'none', result: 'synthetic-tool-output' },
      };
    },
  };

  const inbox: Module = {
    name: 'inbox',
    async start() {},
    async stop() {},
    async onProcess(event: ProcessEvent) {
      if (event.type !== 'external-message') return {};
      return {
        addMessages: [{ participant: 'User', content: text(String((event as { content?: unknown }).content)) }],
        requestInference: true,
      };
    },
    getTools: () => [],
    async handleToolCall() {
      return { success: false, error: 'none' };
    },
  };

  const agentCfg = buildFrameworkAgentConfig(recipe, AGENT, model, strategy);
  const fw = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane,
    maintenanceIntervalMs: 0,
    agents: [agentCfg],
    modules: [new HistoryModule(), memoryModule, fixtureTools, inbox],
  });
  frameworks.push(fw);
  memoryModule.setFramework(fw);

  const notices: Array<{ kind: string; message: string; data?: Record<string, unknown> }> = [];
  const outcomes: string[] = [];
  const origRecord = coordinator.recordNativeReviewPass.bind(coordinator);
  coordinator.recordNativeReviewPass = (code, pressure, stage) => {
    outcomes.push(code);
    origRecord(code, pressure, stage);
  };
  fw.onTrace((ev: TraceEvent) => {
    if (ev.type === 'ops:alert') {
      notices.push({
        kind: (ev as { kind?: string }).kind ?? '',
        message: (ev as { message?: string }).message ?? '',
        data: (ev as { data?: Record<string, unknown> }).data,
      });
    }
  });
  fw.start();

  const cm = fw.getAgent(AGENT)!.getContextManager();
  const say = async (userText: string) => {
    const before = scripted.calls.filter((c) => c.kind === 'stream').length;
    fw.pushEvent({ type: 'external-message', source: 'fixture', content: userText } as ProcessEvent);
    const deadline = Date.now() + 15_000;
    while (
      scripted.calls.filter((c) => c.kind === 'stream').length <= before ||
      !fw.getHostModeStatus().drained
    ) {
      if (Date.now() > deadline) throw new Error('ordinary turn did not settle');
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  const close = async () => {
    const idx = frameworks.indexOf(fw);
    if (idx !== -1) frameworks.splice(idx, 1);
    await fw.stop();
  };

  const readRawBinding = () => {
    const ns = (cm as unknown as { strategyNamespace?: string }).strategyNamespace ?? 'strategy';
    const store = (strategy as unknown as { store: { getStateJson(id: string): unknown } }).store;
    return store.getStateJson(`${ns}/thinking-binding`) as {
      without: string[];
      identity: { system: string; tools: string; model: string; request: string };
    } | null;
  };

  return { dir, bundlePath, fw, cm, strategy, coordinator, review, scripted, notices, outcomes, say, close, readRawBinding };
}

/** Seed an ordinary turn with Pilot's exact shape: own signed thinking + tool_use (like 3984), separate tool_result (like 3986), then final reply. */
async function seedSignedThinkingToolExchange(
  h: Awaited<ReturnType<typeof openHarness>>,
  opts: { thinkingText?: string; redacted?: boolean } = {},
) {
  const reasoningBlock: ContentBlock = opts.redacted
    ? ({ type: 'redacted_thinking', data: 'opaque-redacted-carrier-3984' } as ContentBlock)
    : ({ type: 'thinking', thinking: opts.thinkingText ?? '', signature: 'sig-synthetic-3984' } as ContentBlock);
  h.scripted.ordinaryReplies.push(
    () => [
      reasoningBlock,
      { type: 'tool_use', id: 'toolu_3984', name: 'fixture--lookup_note', input: { topic: 'schedule' } } as ContentBlock,
    ],
    () => [
      { type: 'thinking', thinking: '', signature: 'sig-synthetic-3988' } as ContentBlock,
      { type: 'text', text: 'Schedule confirmed: Thursdays.' },
    ],
  );
  await h.say('Check the schedule note.');
  const rows = h.cm.getAllMessages();
  const toolUseRow = rows.find((m) => m.participant === AGENT && m.content.some((b) => b.type === 'tool_use'))!;
  const toolResultRow = rows.find((m) => m.content.some((b) => b.type === 'tool_result'))!;
  expect(toolUseRow).toBeDefined();
  expect(toolResultRow).toBeDefined();
  expect(toolResultRow.sequence).toBeGreaterThan(toolUseRow.sequence);
  return { toolUseRow, toolResultRow, rowsSnapshot: structuredClone(rows) };
}

// ============================================================================
// 1. REAL PINNED CM 0.27.0 + AF 0.34.0 END-TO-END CONTROLS
// ============================================================================

describe.skipIf(!HAS_SHARED_ROUND)('v1 Native Review exposure across real CM thinking-binding identity changes', () => {
  test('positive control (Pilot maxTokens 8192->16384): both immediate dry-run Review and post-commit Review (record.without) credit the same visible tool exchange, write a validated plan, and preserve originals', async () => {
    for (const commitTurnFirst of [false, true]) {
      const h1 = await openHarness({ model: 'claude-opus-5-5', maxTokens: 8192 });
      const { toolUseRow, toolResultRow, rowsSnapshot } = await seedSignedThinkingToolExchange(h1, {
        thinkingText: 'Summarized reasoning before tool call.',
      });
      const recBefore = h1.readRawBinding();
      expect(recBefore).not.toBeNull();
      await h1.close();

      // Restart with maxTokens 8192 -> 16384 (changes identity.request, exact Pilot trigger).
      const h2 = await openHarness({ reuseDir: h1.dir, model: 'claude-opus-5-5', maxTokens: 16384, reviewReady: true });
      if (commitTurnFirst) {
        // Historical committing compile (like Pilot 4011): updates request identity and lists 3984 in without.
        h2.scripted.ordinaryReplies.push(() => text('Follow-up after maxTokens bump.'));
        await h2.say('Carry on.');
        const recAfter = h2.readRawBinding();
        expect(recAfter).not.toBeNull();
        expect(recAfter!.without).toContain(toolUseRow.id);
        expect(recAfter!.identity.request).not.toBe(recBefore!.identity.request);
      }

      const expectedThrough = h2.cm.getAllMessages().at(-1)!.sequence;
      const beforeCore = readFileSync(h2.review.corePath, 'utf8');
      h2.scripted.reviewReplies.push(
        json({ action: 'lookup', candidates: ['thursdays'], queries: [{ text: 'schedule' }], shows: [CORE_ID] }),
        json({
          action: 'plan',
          summary: 'update meeting day from verified visible exchange',
          candidates: ['thursdays'],
          updates: [
            {
              path: CORE_ID,
              mode: 'update',
              baseSha256: digest(beforeCore),
              content: beforeCore.replace('Tuesdays', 'Thursdays'),
            },
          ],
        }),
      );
      await h2.fw.maintenanceTick();

      const reviewCalls = h2.scripted.calls.filter((c) => c.kind === 'review');
      expect(reviewCalls.length).toBe(2);
      const sentMessages = JSON.stringify(reviewCalls[0]!.request.messages);
      // Signed thinking was omitted by CM (never reinserted), while tool_use + tool_result stayed verbatim.
      expect(sentMessages).not.toContain('sig-synthetic-3984');
      expect(sentMessages).toContain('toolu_3984');
      expect(sentMessages).toContain('synthetic-tool-output');
      expect(h2.outcomes).toEqual(['credited']);
      expect(h2.notices.some((n) => n.data?.code === 'credit-unproven')).toBe(false);
      expect(h2.strategy.getReviewedThroughSequence()).toBe(expectedThrough);
      expect(h2.strategy.getState().pendingGeneration?.gen).toBe(1);
      // Original Chronicle rows (including signed thinking on 3984) are untouched.
      expect(h2.cm.getMessage(toolUseRow.id)).toEqual(rowsSnapshot.find((r) => r.id === toolUseRow.id)!);
      expect(h2.cm.getMessage(toolResultRow.id)).toEqual(rowsSnapshot.find((r) => r.id === toolResultRow.id)!);
      await h2.close();
    }
  }, 60_000);

  test('positive control (owner-adopted DNA edit changing identity.system): credits both before and after committing compile, including redacted_thinking carrier', async () => {
    for (const commitTurnFirst of [false, true]) {
      const h1 = await openHarness({ model: 'claude-opus-5-5', maxTokens: 8192 });
      const oldDnaSha = readDnaManifest(h1.bundlePath).sha256;
      const { toolUseRow, rowsSnapshot } = await seedSignedThinkingToolExchange(h1, { redacted: true });
      await h1.close();

      writeFileSync(join(h1.bundlePath, 'dna/10-fixture.md'), 'Synthetic DNA v2 (owner-adopted).\n');
      const newDnaSha = readDnaManifest(h1.bundlePath).sha256;
      expect(newDnaSha).not.toBe(oldDnaSha);

      const h2 = await openHarness({
        reuseDir: h1.dir,
        model: 'claude-opus-5-5',
        maxTokens: 8192,
        ownerAdoption: { generation: 'gen.0', dna: { from: oldDnaSha, to: newDnaSha } },
        reviewReady: true,
      });
      if (commitTurnFirst) {
        h2.scripted.ordinaryReplies.push(() => text('Post-adoption reply.'));
        await h2.say('After DNA adoption.');
      }

      const expectedThrough = h2.cm.getAllMessages().at(-1)!.sequence;
      h2.scripted.reviewReplies.push(json({ action: 'no_change', summary: 'no durable change', candidates: [] }));
      await h2.fw.maintenanceTick();

      const reviewReq = h2.scripted.calls.find((c) => c.kind === 'review')!.request;
      expect(JSON.stringify(reviewReq.messages)).not.toContain('opaque-redacted-carrier-3984');
      expect(JSON.stringify(reviewReq.messages)).toContain('toolu_3984');
      expect(JSON.stringify(reviewReq.messages)).toContain('synthetic-tool-output');
      expect(h2.outcomes).toEqual(['credited']);
      expect(h2.strategy.getReviewedThroughSequence()).toBe(expectedThrough);
      expect(h2.cm.getMessage(toolUseRow.id)).toEqual(rowsSnapshot.find((r) => r.id === toolUseRow.id)!);
      await h2.close();
    }
  }, 60_000);

  test('positive control (3.4 model change: sonnet-5-5 -> opus-5-5 changing identity.model): credits both before and after committing compile', async () => {
    for (const commitTurnFirst of [false, true]) {
      const h1 = await openHarness({ model: 'claude-sonnet-5-5', maxTokens: 8192 });
      const { toolUseRow, rowsSnapshot } = await seedSignedThinkingToolExchange(h1);
      const recBefore = h1.readRawBinding();
      expect(recBefore).not.toBeNull();
      await h1.close();

      // Switch binding model sonnet-5-5 -> opus-5-5 (changes identity.model).
      const h2 = await openHarness({ reuseDir: h1.dir, model: 'claude-opus-5-5', maxTokens: 8192, reviewReady: true });
      if (commitTurnFirst) {
        h2.scripted.ordinaryReplies.push(() => text('Opus reply.'));
        await h2.say('Continue on Opus.');
        const recAfter = h2.readRawBinding();
        expect(recAfter).not.toBeNull();
        expect(recAfter!.without).toContain(toolUseRow.id);
        expect(recAfter!.identity.model).not.toBe(recBefore!.identity.model);
      }

      const expectedThrough = h2.cm.getAllMessages().at(-1)!.sequence;
      h2.scripted.reviewReplies.push(json({ action: 'no_change', summary: 'no durable change', candidates: [] }));
      await h2.fw.maintenanceTick();

      const reviewReq = h2.scripted.calls.find((c) => c.kind === 'review')!.request;
      expect(JSON.stringify(reviewReq.messages)).not.toContain('sig-synthetic-3984');
      expect(JSON.stringify(reviewReq.messages)).toContain('toolu_3984');
      expect(JSON.stringify(reviewReq.messages)).toContain('synthetic-tool-output');
      expect(h2.outcomes).toEqual(['credited']);
      expect(h2.strategy.getReviewedThroughSequence()).toBe(expectedThrough);
      expect(h2.cm.getMessage(toolUseRow.id)).toEqual(rowsSnapshot.find((r) => r.id === toolUseRow.id)!);
      await h2.close();
    }
  }, 60_000);

  test('positive control (3.4 non-binding -> binding model without dropBlock: claude-opus-5 -> claude-mythos-5-1, cause: first): credits dry-run Review immediately', async () => {
    const h1 = await openHarness({ model: 'claude-opus-5', maxTokens: 8192 });
    const { toolUseRow, rowsSnapshot } = await seedSignedThinkingToolExchange(h1);
    expect(h1.readRawBinding()).toBeNull();
    await h1.close();

    // Mythos binds with dropBlock=false: first compile strips pre-record own thinking (cause: 'first').
    const h2 = await openHarness({ reuseDir: h1.dir, model: 'claude-mythos-5-1', maxTokens: 8192, reviewReady: true });
    const expectedThrough = h2.cm.getAllMessages().at(-1)!.sequence;
    h2.scripted.reviewReplies.push(json({ action: 'no_change', summary: 'no durable change', candidates: [] }));
    await h2.fw.maintenanceTick();

    const reviewReq = h2.scripted.calls.find((c) => c.kind === 'review')!.request;
    expect(JSON.stringify(reviewReq.messages)).not.toContain('sig-synthetic-3984');
    expect(JSON.stringify(reviewReq.messages)).toContain('toolu_3984');
    expect(h2.outcomes).toEqual(['credited']);
    expect(h2.strategy.getReviewedThroughSequence()).toBe(expectedThrough);
    expect(h2.cm.getMessage(toolUseRow.id)).toEqual(rowsSnapshot.find((r) => r.id === toolUseRow.id)!);
    await h2.close();
  }, 30_000);

  // The pass pins signed A; inside the opener's own call the
  // row is edited in place (real cm.editMessage) to B, the opener's real
  // compile reads B and CM binding strips its thinking, then A is restored
  // before the opening returns. The compiled visible blocks and every
  // before/after span read look like A; only the compile's own read is B.
  async function openEditRestoreHarness(transient: ((saved: ContentBlock[]) => ContentBlock[]) | null) {
    const h1 = await openHarness({ model: 'claude-opus-5-5', maxTokens: 8192 });
    const { toolUseRow, rowsSnapshot } = await seedSignedThinkingToolExchange(h1, { thinkingText: 'Pinned reasoning.' });
    await h1.close();
    const h = await openHarness({ reuseDir: h1.dir, model: 'claude-opus-5-5', maxTokens: 16384, reviewReady: true });
    const orig = h.coordinator.privateMainRoundOpener!;
    const saved = structuredClone(h.cm.getMessage(toolUseRow.id)!.content);
    const observed: { compiledWithoutThinking?: boolean; missing?: unknown; transientInStore?: boolean } = {};
    Object.defineProperty(h.coordinator, 'privateMainRoundOpener', {
      configurable: true,
      get: () => async (opts?: Parameters<typeof orig>[0]) => {
        if (transient) h.cm.editMessage(toolUseRow.id, transient(saved));
        try {
          observed.transientInStore = transient
            ? !isDeepStrictEqualJson(h.cm.getMessage(toolUseRow.id)!.content, saved)
            : false;
          const o = await (opts ? orig(opts) : orig());
          if (o.ok && o.compiled) {
            const i = o.compiled.provenance!.messages.findIndex(
              (src) => src.kind === 'raw' && src.bodies.some((b) => b.messageId === toolUseRow.id),
            );
            const src = o.compiled.provenance!.messages[i] as { kind: 'raw'; bodies: Array<{ missing?: unknown }> };
            observed.missing = src.bodies[0]!.missing;
            observed.compiledWithoutThinking = !o.compiled.messages[i]!.content.some((b) => b.type === 'thinking');
          }
          return o;
        } finally {
          if (transient) h.cm.editMessage(toolUseRow.id, saved);
        }
      },
    });
    return { h, toolUseRow, rowsSnapshot, observed };
  }

  test('edit/restore around the opener (signed A -> unsigned B -> A): the compile read B, so no credit; no edit credits (red/green)', async () => {
    // Previously failed (credited, frontier advanced); green here.
    const red = await openEditRestoreHarness((saved) =>
      saved.map((b) => (b.type === 'thinking' ? ({ type: 'thinking', thinking: 'unsigned transient' } as ContentBlock) : b)),
    );
    red.h.scripted.reviewReplies.push(json({ action: 'no_change', summary: 'none', candidates: [] }));
    await red.h.fw.maintenanceTick();
    expect(red.observed).toEqual({ transientInStore: true, missing: ['content'], compiledWithoutThinking: true });
    expect(red.h.outcomes).toEqual(['credit-unproven']);
    expect(red.h.notices.find((n) => n.data?.code === 'credit-unproven')?.data).toMatchObject({
      exposure: { stop: { sequence: red.toolUseRow.sequence, code: 'changed' } },
    });
    expect(red.h.strategy.getReviewedThroughSequence()).toBe(0);
    // The pinned signed original is what remains stored.
    expect(red.h.cm.getMessage(red.toolUseRow.id)).toEqual(red.rowsSnapshot.find((r) => r.id === red.toolUseRow.id)!);
    await red.h.close();

    // Same wrapper, no edit: the compile read the pinned row, credited.
    const green = await openEditRestoreHarness(null);
    const expectedThrough = green.h.cm.getAllMessages().at(-1)!.sequence;
    green.h.scripted.reviewReplies.push(json({ action: 'no_change', summary: 'none', candidates: [] }));
    await green.h.fw.maintenanceTick();
    expect(green.observed).toEqual({ transientInStore: false, missing: ['content'], compiledWithoutThinking: true });
    expect(green.h.outcomes).toEqual(['credited']);
    expect(green.h.strategy.getReviewedThroughSequence()).toBe(expectedThrough);
    await green.h.close();
  }, 60_000);

  test('edit/restore around the opener with another signed carrier or a dropped carrier (A -> B -> A) is not credited either', async () => {
    for (const transient of [
      (saved: ContentBlock[]) =>
        saved.map((b) => (b.type === 'thinking' ? ({ type: 'thinking', thinking: '', signature: 'sig-other' } as ContentBlock) : b)),
      (saved: ContentBlock[]) => saved.filter((b) => b.type !== 'thinking'),
    ]) {
      const run = await openEditRestoreHarness(transient);
      run.h.scripted.reviewReplies.push(json({ action: 'no_change', summary: 'none', candidates: [] }));
      await run.h.fw.maintenanceTick();
      expect(run.observed.transientInStore).toBe(true);
      expect(run.h.outcomes).toEqual(['credit-unproven']);
      expect(run.h.strategy.getReviewedThroughSequence()).toBe(0);
      await run.h.close();
    }
  }, 60_000);

  test('negative control (cross-participant reasoning): foreign participant signed thinking stripped by real CM bindThinking is NEVER credited', async () => {
    const h = await openHarness({ model: 'claude-opus-5-5', maxTokens: 8192, reviewReady: true });
    await h.say('User prompt.');
    // Foreign participant carries a signed thinking block; real CM bindThinking always strips non-owner thinking.
    h.cm.presentRows([
      h.cm.addMessage('OtherAgent', [
        { type: 'thinking', thinking: '', signature: 'sig-foreign-other' } as ContentBlock,
        { type: 'text', text: 'Foreign visible message.' },
      ]),
    ]);
    const foreignSeq = h.cm.getAllMessages().at(-1)!.sequence;
    h.scripted.reviewReplies.push(json({ action: 'no_change', summary: 'none', candidates: [] }));
    await h.fw.maintenanceTick();

    expect(h.outcomes).toEqual(['credit-unproven']);
    const alert = h.notices.find((n) => n.data?.code === 'credit-unproven');
    expect(alert?.data).toMatchObject({
      exposure: { stop: { sequence: foreignSeq, code: 'incomplete' } },
    });
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    await h.close();
  }, 30_000);
});

// ============================================================================
// 2. UNIT / ADVERSARIAL NEGATIVE CONTROLS ON proveOfferedBoundary & proveNativeExposure
// ============================================================================

const ESTABLISHED: RoundFidelity = { established: true, altered: [] };
const BRANCH = { name: 'main', id: 'branch-1' };

interface SyntheticRow {
  id: string;
  sequence: Sequence;
  participant: string;
  content: ContentBlock[];
  bodyGroupId?: string;
}

function buildDirectFixture(opts: {
  stored: SyntheticRow[];
  compiledContents: ContentBlock[][];
  compiledParticipants?: string[];
  baseParticipants?: string[];
  bodies?: Array<{ messageId: string; sequence: Sequence; complete: boolean; missing?: Array<'shards' | 'content'> }[]>;
  recordedAfter?: Sequence;
  fidelity?: RoundFidelity;
  ownParticipant?: string | undefined;
  /** What the opening's own select read (CompileRead); default: every stored row as stored; null: absent. */
  compileRead?: CompileRead | null;
  /** The frozen offered request, from the compiled messages (default: carried one for one, in order). */
  mutateBase?: (base: NormalizedMessage[]) => NormalizedMessage[];
}) {
  const compiledMessages: NormalizedMessage[] = opts.compiledContents.map((content, idx) => ({
    participant: opts.compiledParticipants?.[idx] ?? opts.stored[idx]!.participant,
    content,
  }));
  const compiled: CompiledForBase = {
    messages: compiledMessages,
    ...(opts.recordedAfter !== undefined ? { recordedAfter: opts.recordedAfter } : {}),
    provenance: {
      compileId: 'c-review',
      namespace: 'strategy',
      branch: { name: BRANCH.name, id: BRANCH.id, created: 1 },
      layout: null,
      strategy: 'bundle-memory',
      messages: compiledMessages.map((_, idx) => ({
        kind: 'raw' as const,
        bodies: opts.bodies?.[idx] ?? [{ messageId: opts.stored[idx]!.id, sequence: opts.stored[idx]!.sequence, complete: true }],
      })),
    } as unknown as CompiledForBase['provenance'],
  };
  const assembled: NormalizedMessage[] = compiledMessages.map((m, idx) => ({
    participant: opts.baseParticipants?.[idx] ?? m.participant,
    content: [...m.content],
    metadata: m.metadata,
  }));
  const base = opts.mutateBase ? opts.mutateBase(assembled) : assembled;
  const openedFingerprint = nativeOpeningFingerprint(base, compiled);
  const compileRead =
    opts.compileRead === null ? undefined : (opts.compileRead ?? readOf(opts.stored));
  return proveOfferedBoundary({
    base,
    compiled,
    fidelity: opts.fidelity ?? ESTABLISHED,
    eligible: opts.stored,
    branch: BRANCH,
    openedFingerprint,
    ownParticipant: 'ownParticipant' in opts ? opts.ownParticipant : AGENT,
    ...(compileRead ? { compileRead } : {}),
  });
}

/** A select's read of `rows` exactly as given (CompileRead). */
function readOf(rows: ReadonlyArray<Pick<SyntheticRow, 'id' | 'participant' | 'content'>>): CompileRead {
  return new Map(rows.map((r) => [r.id, compileReadDigest(r)!]));
}

describe('proveOfferedBoundary adversarial controls (envelope, duplicates, mixed loss, unpaired exchange, witness)', () => {
  const signedThinking: ContentBlock = { type: 'thinking', thinking: '', signature: 'sig-3984' } as ContentBlock;
  const toolUse: ContentBlock = { type: 'tool_use', id: 'tu-1', name: 'lookup', input: { k: 'v' } } as ContentBlock;
  const toolResult: ContentBlock = { type: 'tool_result', toolUseId: 'tu-1', content: 'ok' } as ContentBlock;
  const visibleText: ContentBlock = { type: 'text', text: 'Important fact.' };

  const standardStored = (content3984: ContentBlock[]): SyntheticRow[] => [
    { id: 'm-3980', sequence: 3980, participant: 'User', content: text('Run lookup.') },
    { id: 'm-3984', sequence: 3984, participant: AGENT, content: content3984 },
    { id: 'm-3986', sequence: 3986, participant: 'User', content: [toolResult] },
  ];

  test('control baseline: binding compile omitting only own signed thinking with intact visible blocks and matched exchange proves', () => {
    const proof = buildDirectFixture({
      stored: standardStored([signedThinking, toolUse]),
      compiledContents: [text('Run lookup.'), [toolUse], [toolResult]],
      bodies: [
        [{ messageId: 'm-3980', sequence: 3980, complete: true }],
        [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }],
        [{ messageId: 'm-3986', sequence: 3986, complete: true }],
      ],
      recordedAfter: 3980,
    });
    expect(proof).toEqual({
      provedCount: 3,
      eligibleCount: 3,
      provedThroughSequence: 3986,
      ownSignedThinkingOmittedCount: 1,
    });
  });

  test('mixed loss: dropping/truncating text, mutating tool_use, partial thinking strip, unsigned thinking, Responses rawItem, or unknown block drop are all refused', () => {
    const cases: Array<{ label: string; stored: ContentBlock[]; compiled: ContentBlock[] }> = [
      { label: 'dropped text', stored: [signedThinking, visibleText, toolUse], compiled: [toolUse] },
      { label: 'truncated text', stored: [signedThinking, visibleText, toolUse], compiled: [{ type: 'text', text: 'Important' }, toolUse] },
      { label: 'mutated tool_use', stored: [signedThinking, toolUse], compiled: [{ type: 'tool_use', id: 'tu-1', name: 'lookup', input: { k: 'tampered' } } as ContentBlock] },
      { label: 'reordered blocks', stored: [signedThinking, visibleText, toolUse], compiled: [toolUse, visibleText] },
      { label: 'unsigned thinking', stored: [{ type: 'thinking', thinking: 'unsigned', signature: '' } as ContentBlock, toolUse], compiled: [toolUse] },
      { label: 'thinking with unknown key', stored: [{ type: 'thinking', thinking: '', signature: 'sig', extra: 1 } as unknown as ContentBlock, toolUse], compiled: [toolUse] },
      {
        label: 'Responses rawItem redacted_thinking',
        stored: [{ type: 'redacted_thinking', data: 'enc', rawItem: { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc' } } as ContentBlock, toolUse],
        compiled: [toolUse],
      },
      { label: 'unknown block dropped', stored: [signedThinking, { type: 'image', source: {} } as unknown as ContentBlock, toolUse], compiled: [toolUse] },
      { label: 'partial thinking strip', stored: [signedThinking, { type: 'thinking', thinking: '', signature: 'sig-2' } as ContentBlock, toolUse], compiled: [{ type: 'thinking', thinking: '', signature: 'sig-2' } as ContentBlock, toolUse] },
      { label: 'only whitespace text left', stored: [signedThinking, { type: 'text', text: '   ' }], compiled: [{ type: 'text', text: '   ' }] },
    ];
    for (const c of cases) {
      const proof = buildDirectFixture({
        stored: standardStored(c.stored),
        compiledContents: [text('Run lookup.'), c.compiled, [toolResult]],
        bodies: [
          [{ messageId: 'm-3980', sequence: 3980, complete: true }],
          [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }],
          [{ messageId: 'm-3986', sequence: 3986, complete: true }],
        ],
        recordedAfter: 3980,
      });
      expect(proof.stop, c.label).toEqual({ sequence: 3984, code: 'incomplete' });
    }
  });

  test('unpaired or duplicate tool exchange and tool_result loss are refused', () => {
    // Unmatched tool_use (3986 absent from eligible): stopped right at 3984.
    const unmatched = buildDirectFixture({
      stored: [
        { id: 'm-3980', sequence: 3980, participant: 'User', content: text('Run lookup.') },
        { id: 'm-3984', sequence: 3984, participant: AGENT, content: [signedThinking, toolUse] },
      ],
      compiledContents: [text('Run lookup.'), [toolUse]],
      bodies: [
        [{ messageId: 'm-3980', sequence: 3980, complete: true }],
        [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }],
      ],
      recordedAfter: 3980,
    });
    expect(unmatched.stop).toEqual({ sequence: 3984, code: 'incomplete' });

    // Duplicate tool_result for the same tool_use id: refused.
    const dupResult = buildDirectFixture({
      stored: [
        { id: 'm-3980', sequence: 3980, participant: 'User', content: text('Run lookup.') },
        { id: 'm-3984', sequence: 3984, participant: AGENT, content: [signedThinking, toolUse] },
        { id: 'm-3986', sequence: 3986, participant: 'User', content: [toolResult] },
        { id: 'm-3987', sequence: 3987, participant: 'User', content: [toolResult] },
      ],
      compiledContents: [text('Run lookup.'), [toolUse], [toolResult], [toolResult]],
      bodies: [
        [{ messageId: 'm-3980', sequence: 3980, complete: true }],
        [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }],
        [{ messageId: 'm-3986', sequence: 3986, complete: true }],
        [{ messageId: 'm-3987', sequence: 3987, complete: true }],
      ],
      recordedAfter: 3980,
    });
    expect(dupResult.stop).toEqual({ sequence: 3984, code: 'incomplete' });

    // tool_result 3986 truncated / incomplete: stopped at 3986, whole span unproven.
    const lostResult = buildDirectFixture({
      stored: standardStored([signedThinking, toolUse]),
      compiledContents: [text('Run lookup.'), [toolUse], [{ type: 'tool_result', toolUseId: 'tu-1', content: 'trun' } as ContentBlock]],
      bodies: [
        [{ messageId: 'm-3980', sequence: 3980, complete: true }],
        [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }],
        [{ messageId: 'm-3986', sequence: 3986, complete: false, missing: ['content'] }],
      ],
      recordedAfter: 3980,
    });
    expect(lostResult.stop).toEqual({ sequence: 3986, code: 'incomplete' });
    expect(lostResult.provedCount).toBeLessThan(lostResult.eligibleCount);
  });

  test('envelope/source identity, duplicate occurrence, non-binding compile, shards, composite/split, provider alteration, and prototype proof all fail closed', () => {
    const rows = standardStored([signedThinking, toolUse]);

    // Non-binding compile (recordedAfter absent): NEVER bless body.complete false!
    expect(
      buildDirectFixture({
        stored: rows,
        compiledContents: [text('Run lookup.'), [toolUse], [toolResult]],
        bodies: [
          [{ messageId: 'm-3980', sequence: 3980, complete: true }],
          [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }],
          [{ messageId: 'm-3986', sequence: 3986, complete: true }],
        ],
        recordedAfter: undefined,
      }).stop,
    ).toEqual({ sequence: 3984, code: 'incomplete' });

    // Missing ownParticipant, cross-participant compiled/base envelope, or sharded bodyGroupId: all refused.
    for (const variant of [
      { ownParticipant: undefined },
      { compiledParticipants: ['User', 'OtherAgent', 'User'] },
      { baseParticipants: ['User', 'OtherAgent', 'User'] },
      { stored: [rows[0]!, { ...rows[1]!, bodyGroupId: 'grp-1' }, rows[2]!] },
    ]) {
      expect(
        buildDirectFixture({
          stored: variant.stored ?? rows,
          compiledContents: [text('Run lookup.'), [toolUse], [toolResult]],
          ...(variant.compiledParticipants ? { compiledParticipants: variant.compiledParticipants } : {}),
          ...(variant.baseParticipants ? { baseParticipants: variant.baseParticipants } : {}),
          ...('ownParticipant' in variant ? { ownParticipant: variant.ownParticipant } : {}),
          bodies: [
            [{ messageId: 'm-3980', sequence: 3980, complete: true }],
            [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }],
            [{ messageId: 'm-3986', sequence: 3986, complete: true }],
          ],
          recordedAfter: 3980,
        }).stop,
      ).toEqual({ sequence: 3984, code: 'incomplete' });
    }

    // Missing shards alongside content, or empty missing array: refused.
    for (const missing of [['shards', 'content'], ['shards'], []] as Array<Array<'shards' | 'content'>>) {
      expect(
        buildDirectFixture({
          stored: rows,
          compiledContents: [text('Run lookup.'), [toolUse], [toolResult]],
          bodies: [
            [{ messageId: 'm-3980', sequence: 3980, complete: true }],
            [{ messageId: 'm-3984', sequence: 3984, complete: false, missing }],
            [{ messageId: 'm-3986', sequence: 3986, complete: true }],
          ],
          recordedAfter: 3980,
        }).stop,
      ).toEqual({ sequence: 3984, code: 'incomplete' });
    }

    // Duplicate eligible row id: refused as ambiguous.
    expect(
      buildDirectFixture({
        stored: [rows[0]!, rows[1]!, { ...rows[1]!, sequence: 3985 }, rows[2]!],
        compiledContents: [text('Run lookup.'), [toolUse], [toolResult]],
        compiledParticipants: ['User', AGENT, 'User'],
        bodies: [
          [{ messageId: 'm-3980', sequence: 3980, complete: true }],
          [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }],
          [{ messageId: 'm-3986', sequence: 3986, complete: true }],
        ],
        recordedAfter: 3980,
      }).stop,
    ).toEqual({ sequence: 3984, code: 'ambiguous' });

    // Composite body (source.bodies.length > 1) and split/duplicate compiled occurrence (at.length > 1): both refused.
    const compositeCompiled: CompiledForBase = {
      messages: [
        { participant: 'User', content: text('Run lookup.') },
        { participant: AGENT, content: [toolUse, toolResult] },
      ],
      recordedAfter: 3980,
      provenance: {
        compileId: 'c-comp',
        namespace: 'strategy',
        branch: { name: BRANCH.name, id: BRANCH.id, created: 1 },
        layout: null,
        strategy: 'bundle-memory',
        messages: [
          { kind: 'raw', bodies: [{ messageId: 'm-3980', sequence: 3980, complete: true }] },
          {
            kind: 'raw',
            bodies: [
              { messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] },
              { messageId: 'm-3986', sequence: 3986, complete: true },
            ],
          },
        ],
      } as unknown as CompiledForBase['provenance'],
    };
    const compositeBase = compositeCompiled.messages.map((m) => ({ participant: m.participant, content: [...m.content] }));
    expect(
      proveOfferedBoundary({
        base: compositeBase,
        compiled: compositeCompiled,
        fidelity: ESTABLISHED,
        eligible: rows,
        branch: BRANCH,
        openedFingerprint: nativeOpeningFingerprint(compositeBase, compositeCompiled),
        ownParticipant: AGENT,
      }).stop,
    ).toEqual({ sequence: 3984, code: 'incomplete' });

    const splitCompiled: CompiledForBase = {
      messages: [
        { participant: 'User', content: text('Run lookup.') },
        { participant: AGENT, content: [toolUse] },
        { participant: AGENT, content: [toolUse] },
        { participant: 'User', content: [toolResult] },
      ],
      recordedAfter: 3980,
      provenance: {
        compileId: 'c-split',
        namespace: 'strategy',
        branch: { name: BRANCH.name, id: BRANCH.id, created: 1 },
        layout: null,
        strategy: 'bundle-memory',
        messages: [
          { kind: 'raw', bodies: [{ messageId: 'm-3980', sequence: 3980, complete: true }] },
          { kind: 'raw', bodies: [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }] },
          { kind: 'raw', bodies: [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }] },
          { kind: 'raw', bodies: [{ messageId: 'm-3986', sequence: 3986, complete: true }] },
        ],
      } as unknown as CompiledForBase['provenance'],
    };
    const splitBase = splitCompiled.messages.map((m) => ({ participant: m.participant, content: [...m.content] }));
    expect(
      proveOfferedBoundary({
        base: splitBase,
        compiled: splitCompiled,
        fidelity: ESTABLISHED,
        eligible: rows,
        branch: BRANCH,
        openedFingerprint: nativeOpeningFingerprint(splitBase, splitCompiled),
        ownParticipant: AGENT,
      }).stop,
    ).toEqual({ sequence: 3984, code: 'incomplete' });

    // Provider-side thinking_dropped on base during Review round: refused with altered.
    expect(
      buildDirectFixture({
        stored: rows,
        compiledContents: [text('Run lookup.'), [toolUse], [toolResult]],
        bodies: [
          [{ messageId: 'm-3980', sequence: 3980, complete: true }],
          [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }],
          [{ messageId: 'm-3986', sequence: 3986, complete: true }],
        ],
        recordedAfter: 3980,
        fidelity: { established: true, altered: [1] },
      }).stop,
    ).toEqual({ sequence: 3980, code: 'altered' });

    // Prototype proof (proveNativeExposure) remains strict and refuses incomplete thinking-omitted rows.
    const protoCompiled: CompiledForBase = {
      messages: [
        { participant: 'User', content: text('Run lookup.') },
        { participant: AGENT, content: [toolUse] },
        { participant: 'User', content: [toolResult] },
      ],
      recordedAfter: 3980,
      provenance: {
        compileId: 'c1',
        namespace: 'strategy',
        branch: { name: BRANCH.name, id: BRANCH.id, created: 1 },
        layout: null,
        strategy: 'bundle-memory',
        messages: [
          { kind: 'raw', bodies: [{ messageId: 'm-3980', sequence: 3980, complete: true }] },
          { kind: 'raw', bodies: [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }] },
          { kind: 'raw', bodies: [{ messageId: 'm-3986', sequence: 3986, complete: true }] },
        ],
      } as unknown as CompiledForBase['provenance'],
    };
    const protoBase = protoCompiled.messages.map((m) => ({ participant: m.participant, content: [...m.content] }));
    expect(
      proveNativeExposure({
        base: protoBase,
        compiled: protoCompiled,
        fidelity: ESTABLISHED,
        eligible: rows,
        branch: BRANCH,
        openedFingerprint: nativeOpeningFingerprint(protoBase, protoCompiled),
      }).stop,
    ).toEqual({ sequence: 3984, code: 'incomplete' });
  });

  test('compile read: the omitted occurrence must be the pinned row as the same compile read it, opaque carrier included', () => {
    const rows = standardStored([signedThinking, toolUse]);
    const run = (compileRead: CompileRead | null) =>
      buildDirectFixture({
        stored: rows,
        compiledContents: [text('Run lookup.'), [toolUse], [toolResult]],
        bodies: [
          [{ messageId: 'm-3980', sequence: 3980, complete: true }],
          [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }],
          [{ messageId: 'm-3986', sequence: 3986, complete: true }],
        ],
        recordedAfter: 3980,
        compileRead,
      });
    // Honest read of the pinned rows: proved.
    expect(run(readOf(rows)).stop).toBeUndefined();
    // No read (not the opening's single select, or not captured): withheld.
    expect(run(null).stop).toEqual({ sequence: 3984, code: 'incomplete' });
    // The compile read another version: unsigned thinking, another signature,
    // or a pre-binding drop of the carrier (the select emitted [toolUse]).
    for (const read of [
      [{ type: 'thinking', thinking: 'unsigned transient' } as ContentBlock, toolUse],
      [{ type: 'thinking', thinking: '', signature: 'sig-other' } as ContentBlock, toolUse],
      [toolUse],
      [signedThinking, toolUse, visibleText],
    ]) {
      expect(run(readOf([rows[0]!, { ...rows[1]!, content: read }, rows[2]!])).stop).toEqual({ sequence: 3984, code: 'changed' });
    }
    // Read under another participant: not this occurrence.
    expect(run(readOf([rows[0]!, { ...rows[1]!, participant: 'OtherAgent' }, rows[2]!])).stop).toEqual({ sequence: 3984, code: 'changed' });
    // A read that does not name every raw body of the compile is not this compile's.
    expect(run(readOf([rows[1]!, rows[2]!])).stop).toEqual({ sequence: 3984, code: 'incomplete' });
    // Only the omission exception consults the read: a complete row is checked
    // against its compiled content as before.
    expect(run(readOf([{ ...rows[0]!, content: text('elsewhere') }, rows[1]!, rows[2]!])).stop).toBeUndefined();
  });

  test('presented exchange: call and result checked in the frozen offered order, unique, carried from the span', () => {
    const run = (mutateBase: (base: NormalizedMessage[]) => NormalizedMessage[], stored = standardStored([signedThinking, toolUse])) =>
      buildDirectFixture({
        stored,
        compiledContents: [text('Run lookup.'), [toolUse], [toolResult]],
        bodies: [
          [{ messageId: 'm-3980', sequence: 3980, complete: true }],
          [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }],
          [{ messageId: 'm-3986', sequence: 3986, complete: true }],
        ],
        recordedAfter: 3980,
        mutateBase,
      });
    // Control: offered in order.
    expect(run((b) => b).stop).toBeUndefined();
    // Reversed: the result is presented before the call.
    expect(run((b) => [b[0]!, b[2]!, b[1]!]).stop).toEqual({ sequence: 3984, code: 'incomplete' });
    // A competing request-only call with the same id between call and result.
    const competing: NormalizedMessage = {
      participant: AGENT,
      content: [{ type: 'tool_use', id: 'tu-1', name: 'lookup', input: { k: 'other' } } as ContentBlock],
    };
    expect(run((b) => [b[0]!, b[1]!, competing, b[2]!]).stop).toEqual({ sequence: 3984, code: 'incomplete' });
    // A competing same-id call after the result, or a second result: still not a unique correspondence.
    expect(run((b) => [...b, competing]).stop).toEqual({ sequence: 3984, code: 'incomplete' });
    expect(run((b) => [...b, { participant: 'User', content: [{ ...toolResult, content: 'other' } as ContentBlock] }]).stop)
      .toEqual({ sequence: 3984, code: 'incomplete' });
    // The result dropped from the offered request: the call row itself is withheld.
    expect(run((b) => [b[0]!, b[1]!]).stop).toEqual({ sequence: 3984, code: 'incomplete' });
    // The result offered only as a request-only stand-in (not carried from the span).
    expect(run((b) => [b[0]!, b[1]!, { participant: 'User', content: [{ ...toolResult }] }]).stop)
      .toEqual({ sequence: 3984, code: 'incomplete' });
  });

  test('presented exchange: a result carried from a row outside the reviewed span does not answer the call', () => {
    const rows = standardStored([signedThinking, toolUse]);
    const compiledContents = [text('Run lookup.'), [toolUse], [toolResult]];
    const compiled: CompiledForBase = {
      messages: [
        { participant: 'User', content: compiledContents[0]! },
        { participant: AGENT, content: compiledContents[1]! },
        { participant: 'User', content: compiledContents[2]! },
      ],
      recordedAfter: 3980,
      provenance: {
        compileId: 'c-out',
        namespace: 'strategy',
        branch: { name: BRANCH.name, id: BRANCH.id, created: 1 },
        layout: null,
        strategy: 'bundle-memory',
        messages: [
          { kind: 'raw', bodies: [{ messageId: 'm-3980', sequence: 3980, complete: true }] },
          { kind: 'raw', bodies: [{ messageId: 'm-3984', sequence: 3984, complete: false, missing: ['content'] }] },
          { kind: 'raw', bodies: [{ messageId: 'm-outside', sequence: 3990, complete: true }] },
        ],
      } as unknown as CompiledForBase['provenance'],
    };
    const base = compiled.messages.map((m) => ({ participant: m.participant, content: [...m.content] }));
    const eligible = rows.slice(0, 2).concat([{ ...rows[2]!, id: 'm-3986' }]);
    expect(
      proveOfferedBoundary({
        base,
        compiled,
        fidelity: ESTABLISHED,
        eligible,
        branch: BRANCH,
        openedFingerprint: nativeOpeningFingerprint(base, compiled),
        ownParticipant: AGENT,
        compileRead: new Map([...readOf(eligible), ['m-outside', compileReadDigest({ id: 'm-outside', participant: 'User', content: [toolResult] })!]]),
      }).stop,
    ).toEqual({ sequence: 3984, code: 'incomplete' });
  });
});


describe('proveOfferedBoundary: a compiled message no request message carries (blank text, stamped copies, loss labels)', () => {
  const blank = (t = ''): ContentBlock => ({ type: 'text', text: t });
  const kept: ContentBlock = { type: 'text', text: 'Important fact.' };
  const toolUse: ContentBlock = { type: 'tool_use', id: 'tu-9', name: 'lookup', input: { k: 'v' } } as ContentBlock;
  const stamped = (sig: string): ContentBlock =>
    ({ type: 'thinking', thinking: '', signature: sig, tokenEstimate: 40 } as unknown as ContentBlock);
  const unstamped = (sig: string): ContentBlock => ({ type: 'thinking', thinking: '', signature: sig } as unknown as ContentBlock);
  const rows = (middle: ContentBlock[]): SyntheticRow[] => [
    { id: 'm-10', sequence: 10, participant: 'User', content: text('Before.') },
    { id: 'm-12', sequence: 12, participant: AGENT, content: middle },
    { id: 'm-14', sequence: 14, participant: 'User', content: text('After.') },
  ];
  /** The request as AF assembles it: the middle message left out, or replaced. */
  const prove = (middle: ContentBlock[], inRequest: ContentBlock[] | null) => {
    const stored = rows(middle);
    return buildDirectFixture({
      stored,
      compiledContents: stored.map((r) => r.content),
      mutateBase: (base) => inRequest === null
        ? [base[0]!, base[2]!]
        : [base[0]!, { participant: AGENT, content: inRequest, metadata: undefined }, base[2]!],
    });
  };
  const ALL = { provedCount: 3, eligibleCount: 3, provedThroughSequence: 14 };
  const lost = (loss: NativeExposureLoss): NativeExposureProof =>
    ({ provedCount: 1, eligibleCount: 3, provedThroughSequence: 10, stop: { sequence: 12, code: 'assembly-loss', loss } });

  test('every block is blank text and the request has no message for it: passed with nothing to carry, counted apart', () => {
    for (const middle of [[blank()], [blank('  \n')], [blank(), blank('\t')]]) {
      expect(prove(middle, null)).toEqual({ ...ALL, noContentCount: 1 });
    }
  });

  test('a request that does carry the blank text block is not the request AF assembles: ambiguous, as before', () => {
    const stored = rows([blank()]);
    const proof = buildDirectFixture({ stored, compiledContents: stored.map((r) => r.content) });
    expect(proof.stop).toEqual({ sequence: 12, code: 'ambiguous' });
    expect(proof.noContentCount).toBeUndefined();
  });

  test('negative controls: beside the blank text a non-blank text or a block of another kind is gone, so the row is lost', () => {
    expect(prove([blank(), kept], null)).toEqual(lost('no-block-in-request'));
    expect(prove([blank(), toolUse], null)).toEqual(lost('no-block-in-request'));
    expect(prove([kept], null)).toEqual(lost('no-block-in-request'));
    // The request holds equal text in another block object: a copy is not the stored block.
    expect(prove([blank(), kept], [{ type: 'text', text: 'Important fact.' }])).toEqual(lost('no-block-in-request'));
    // A text block whose text is not a string: the sanitizer leaves it out too, but a malformed block is no
    // proof of no content.
    expect(prove([{ type: 'text', text: 7 } as unknown as ContentBlock], null)).toEqual(lost('no-block-in-request'));
    expect(prove([{ type: 'text' } as unknown as ContentBlock], null)).toEqual(lost('no-block-in-request'));
    expect(prove([blank(), { type: 'text', text: null } as unknown as ContentBlock], null)).toEqual(lost('no-block-in-request'));
    // No block at all is not blank text.
    expect(prove([], null)).toEqual(lost('no-blocks'));
  });

  test('stamped-only is a label, not a match: signed reasoning the request carries as an unstamped copy is still not proven (object identity only), with or without the copy', () => {
    expect(prove([stamped('sig-A'), blank()], [unstamped('sig-A')])).toEqual(lost('stamped-only'));
    expect(prove([stamped('sig-A'), stamped('sig-B')], [unstamped('sig-A'), unstamped('sig-B')])).toEqual(lost('stamped-only'));
    expect(prove([stamped('sig-A'), blank()], null)).toEqual(lost('stamped-only'));
    expect(prove([stamped('sig-A'), blank()], [unstamped('sig-OTHER')])).toEqual(lost('stamped-only'));
    // A stamped block beside a text the sanitizer keeps is not stamped-only.
    expect(prove([stamped('sig-A'), kept], null)).toEqual(lost('no-block-in-request'));
  });

  test('shared-blocks: one block object in two compiled messages names no single owner', () => {
    const shared: ContentBlock = { type: 'text', text: 'Same object twice.' };
    const stored: SyntheticRow[] = [
      { id: 'm-10', sequence: 10, participant: 'User', content: [shared] },
      { id: 'm-12', sequence: 12, participant: 'User', content: [shared] },
    ];
    const proof = buildDirectFixture({ stored, compiledContents: stored.map((r) => r.content) });
    expect(proof).toEqual({ provedCount: 0, eligibleCount: 2, stop: { sequence: 10, code: 'assembly-loss', loss: 'shared-blocks' } });
  });
});
