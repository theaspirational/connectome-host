// A small Host of the v1 window for the Bundle Memory tests: the real agent-framework, Chronicle and strategy,
// a scripted provider and an in-memory Review client. No network, provider or credentials.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentFramework, type Module, type ProcessEvent, type TraceEvent } from '@animalabs/agent-framework';
import {
  Membrane, type ContentBlock, type ProviderAdapter, type ProviderRequest, type ProviderResponse,
} from '@animalabs/membrane';
import {
  BundleMemoryCoordinator, BundleMemoryModule, BundleMemoryStrategy, resolveBundleMemoryConfig,
  type ReviewQueryResult, type ReviewShowResult,
} from '../../extensions/bundle-memory/index.js';
import { contextLimitsOf } from '../../extensions/bundle-memory/context-limits.js';
import { readDnaManifest } from '../../extensions/bundle-memory/dna-manifest.js';
import { ordinaryMemoryTools } from '../../extensions/bundle-memory/notes-scope.js';
import { digest, type ReviewMemory } from '../../extensions/bundle-memory/okfy.js';
import { withContextLimits } from '../../src/context-limits.js';
import { withToolIsolation } from '../../src/extensions.js';
import { extensionRequestHooks } from '../bundle-memory-host.js';
import { channelServer } from './channel-server.js';
import { buildFrameworkAgentConfig, membraneCachingOverride } from '../../src/framework-agent-config.js';
import { LoggingProviderAdapter } from '../../src/logging-provider-wrapper.js';
import {
  PRIVATE_COMPLETION_EVIDENCE, hostMembraneRegistry, registerPrivateAttemptView,
  type DeclaresPrivateCompletionEvidence, type PrivateCompletionEvidence,
} from '../../src/private-provider-attempt.js';
import { recipeFormatter } from '../../src/recipe-formatter.js';
import { validateRecipe } from '../../src/recipe.js';

export const AGENT = 'PilotAgent';
const MODEL = 'gpt-5.4';
const SUFFIX_MARK = '[Memory Review: private pass]';
const MEMORY_TOOLS = ['okfy_show', 'okfy_overview', 'okfy_query', 'okfy_propose', 'okfy_history'];
/** The configured limit whose admission cap (80%) is 70_000 tokens; the background Pressure Review starts at 52_500. */
export const LIMIT_70K = 87_500;
/** The longest reply beside which the hold (the limit less the reply and 5% of the limit) is 80% of the limit. */
export const replyFor = (limit: number) => limit - Math.ceil((limit * 5) / 100) - Math.floor((limit * 80) / 100);

const dirs: string[] = [];
const frameworks: AgentFramework[] = [];
/** For afterEach: every Host stopped, every directory removed. */
export async function closeHosts(): Promise<void> {
  try {
    while (frameworks.length) await frameworks.pop()!.stop();
  } finally {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  }
}

export type Reply = (request: ProviderRequest) => Promise<ContentBlock[]> | ContentBlock[];
export const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
export const json = (v: unknown): Reply => () => text(JSON.stringify(v));
export const noChange = (handoff?: string): Reply =>
  json({ action: 'no_change', summary: 'nothing durable', candidates: [], ...(handoff !== undefined ? { handoff } : {}) });
/** Prose the pinned estimator prices at about `tokens` tokens. */
export function prose(tokens: number): string {
  const unit = 'the harbor team keeps a steady weekly rhythm and writes it down ';
  return unit.repeat(Math.ceil((tokens * 2.9) / unit.length));
}

/** An ordinary turn is answered 'Acknowledged.' unless a reply is scripted; a private or late Review takes the next scripted one. */
class ScriptedAdapter implements ProviderAdapter, DeclaresPrivateCompletionEvidence {
  readonly name = 'scripted-v1-host';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly calls: Array<{ kind: 'stream' | 'review' | 'late'; request: ProviderRequest }> = [];
  readonly reviews: Reply[] = [];
  readonly late: Reply[] = [];
  readonly ordinary: Reply[] = [];
  lastNormalized: unknown;
  estimate: (request: never) => number = () => 10;
  [PRIVATE_COMPLETION_EVIDENCE](response: ProviderResponse): PrivateCompletionEvidence | undefined {
    return typeof response.providerStopReason === 'string' ? { protocol: 'anthropic-messages', token: response.providerStopReason } : undefined;
  }
  supportsModel(): boolean { return true; }
  async complete(request: ProviderRequest, options?: Parameters<ProviderAdapter['complete']>[1]): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    this.calls.push({ kind: 'late', request });
    const next = this.late.shift();
    if (!next) throw new Error('no scripted late Review reply');
    return this.answer(request, await this.cut(next(request), options), 10);
  }
  async stream(request: ProviderRequest, callbacks: Parameters<ProviderAdapter['stream']>[1], options?: Parameters<ProviderAdapter['stream']>[2]): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    const review = JSON.stringify(request.messages).includes(SUFFIX_MARK);
    this.calls.push({ kind: review ? 'review' : 'stream', request });
    const next = review ? this.reviews.shift() : this.ordinary.shift() ?? (() => text('Acknowledged.'));
    if (!next) throw new Error('no scripted Review reply');
    // What an ordinary call reports as its input is the Host's own estimate of it.
    const input = !review && this.lastNormalized ? this.estimate(this.lastNormalized as never) : 10;
    const content = await this.cut(next(request), options);
    content.forEach((block, i) => {
      if (block.type === 'text') callbacks.onChunk?.(block.text);
      if (block.type === 'tool_use') callbacks.onContentBlock?.(i, block);
    });
    return this.answer(request, content, input);
  }
  /** As a real transport: a cancelled request ends at once. */
  private cut(content: ReturnType<Reply>, options: unknown): Promise<ContentBlock[]> {
    const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
    return Promise.race([Promise.resolve(content), new Promise<never>((_, reject) => {
      const cancel = () => reject(new Error('synthetic transport: request cancelled'));
      if (signal?.aborted) cancel();
      signal?.addEventListener('abort', cancel, { once: true });
    })]);
  }
  private answer(request: ProviderRequest, content: ContentBlock[], inputTokens: number): ProviderResponse {
    const stopReason = content.some((b) => b.type === 'tool_use') ? 'tool_use' as const : 'end_turn' as const;
    return { content, stopReason, providerStopReason: stopReason, usage: { inputTokens, outputTokens: 5 }, model: request.model, rawRequest: request, raw: {} };
  }
}

function fakeReviewMemory() {
  const writes: string[] = [];
  const memory: ReviewMemory & Required<Pick<ReviewMemory, 'show'>> = {
    async readNote() { return ''; },
    async query(query): Promise<ReviewQueryResult> {
      return { query, results: [{ id: 'notes/meetings', type: 'Memory', title: 'Meetings', description: 'Synthetic', score: 1 }], omitted: [] };
    },
    async show(id): Promise<ReviewShowResult> {
      const content = `Synthetic note ${id}.`;
      return { id, exists: true, content, sha256: digest(content), truncated: false };
    },
    async write(id) { writes.push(id); return { commit: 'c'.repeat(40), sha256: 'd'.repeat(64) }; },
    async close() {},
  };
  return { memory, writes };
}

export interface V1HostOptions {
  /** The bundle has no DNA, as that of a new agent. */
  noDna?: boolean;
  /** Texts of the recipe in place of the Host's own. */
  prompts?: Record<string, unknown>;
  now?: () => number;
  contextBudgetTokens?: number;
  /** The longest reply; replyFor of the limit unless set. */
  maxTokens?: number;
  nativeReview?: Record<string, unknown>;
  /** The recipe names its two context limits, in place of contextBudgetTokens, the percents of nativeReview and its Review ceiling. */
  limits?: { contextSoftLimit?: number; contextHardLimit: number; providerModelLimit?: number; mayPassHardLimit?: boolean };
  /** Beside the fixture's own, for example the workspace. */
  modules?: Module[];
  /** The recipe's agent.strategy.maxMessageTokens, as the Host sets it on the strategy. */
  maxMessageTokens?: number;
  /** The Host's folder for the whole text of cut tool results. */
  toolResultDirectory?: string;
  /** Open over this directory, its bundle and store as they are: a cold reopen. One that holds no bundle yet gets it. */
  reuseDir?: string;
  /** Messages come through this channel server: agent-framework then stores its own rows around a turn (a routing notice, the `[delivered]` receipt). */
  channel?: ReturnType<typeof channelServer>;
  /** A real provider adapter in place of the scripted one, and the requests it sent. */
  wire?: { provider: 'anthropic' | 'openai-responses' | 'openai-codex'; model: string; adapter: (logPath: string) => ProviderAdapter;
    requests: (kind: 'stream' | 'review' | 'late') => unknown[] };
}

/** The v1 window with the background Pressure Review, a Timeline record at each window's start and kept turns. */
export const V1_BACKGROUND = {
  v1Window: true, v1AutoStart: true, cacheTtlMs: 3_600_000, cacheTtlMarginMs: 900_000, v1EarlyStartPercent: 30, v1EarlyIdleMs: 30_000,
  lookupReserveTokens: 0, reviewCeilingTokens: 100_000, v1Snapshot: true, v1Handoff: true, v1CarryTurnsPercent: 10, v1Timeline: true,
};

export async function v1Host(opts: V1HostOptions = {}) {
  const dir = opts.reuseDir ?? mkdtempSync(join(process.cwd(), 'tmp-v1-host-'));
  if (!dirs.includes(dir)) dirs.push(dir);
  const bundlePath = join(dir, 'bundle');
  if (!existsSync(bundlePath)) {
    for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
    if (opts.noDna) rmdirSync(join(bundlePath, 'dna'));
    else writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Synthetic DNA.\n');
    writeFileSync(join(bundlePath, 'core/standing.md'),
      '---\ntype: Memory\ntitle: Standing context\ndescription: Synthetic core.\n---\nSynthetic core: a fictional test team.\n');
  }
  const limited = opts.limits ? withContextLimits({ provider: 'openai-codex', ...opts.limits }) : undefined;
  if (limited && 'fault' in limited) throw new Error(limited.fault);
  const { v1EarlyStartPercent: _percent, reviewCeilingTokens: _ceiling, ...byLimits } = V1_BACKGROUND;
  const config = {
    bundlePath, dnaSha256: readDnaManifest(bundlePath).sha256, readBeforeWrite: { enabled: true },
    ...(opts.prompts && { prompts: opts.prompts }),
    nativeReview: { enabled: true, ...(limited ? byLimits : V1_BACKGROUND), ...(opts.nativeReview ?? {}) },
  };
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig(config));
  coordinator.recipeConfig = config;
  const provider = opts.wire?.provider ?? 'anthropic';
  const model = opts.wire?.model ?? MODEL;
  coordinator.provider = provider;
  if (opts.maxMessageTokens !== undefined) coordinator.config.maxMessageTokens = opts.maxMessageTokens;
  coordinator.contextLimits = limited ? contextLimitsOf(limited.agent) : null;
  const contextTokens = limited?.agent.contextBudgetTokens ?? opts.contextBudgetTokens ?? LIMIT_70K;
  coordinator.recipeContextTokens = contextTokens;
  coordinator.recipeReplyTokens = opts.maxTokens ?? replyFor(coordinator.recipeContextTokens);
  const strategy = new BundleMemoryStrategy(coordinator, model, opts.now);
  const review = fakeReviewMemory();
  const recipe = validateRecipe({ name: 'v1-host', agent: { name: AGENT, model, provider, systemPrompt: '', clock: false } });
  const memoryModule = new BundleMemoryModule(coordinator, async () => review.memory);
  const scripted = new ScriptedAdapter();
  scripted.estimate = (request) => (strategy as unknown as { nativeRequestEstimator: (r: never) => number }).nativeRequestEstimator(request);
  const guarded = extensionRequestHooks({ modules: [], strategies: new Map(),
    requestGuards: [(raw, normalized) => coordinator.assertProviderPack(raw, normalized)] }) as { hooks?: { beforeRequest(n: unknown, f: unknown): void } };
  const membrane = new Membrane(opts.wire?.adapter(join(dir, 'calls.jsonl')) ?? new LoggingProviderAdapter(scripted, join(dir, 'calls.jsonl')), {
    hooks: { beforeRequest(normalized: unknown, formatted: unknown) { scripted.lastNormalized = normalized; guarded.hooks?.beforeRequest(normalized, formatted); } } as never,
    formatter: recipeFormatter(recipe, provider, model), ...membraneCachingOverride(recipe, model), assistantParticipant: AGENT, registry: hostMembraneRegistry(),
  });
  registerPrivateAttemptView(membrane);
  const tools: Module = {
    name: 'memory', async start() {}, async stop() {}, async onProcess() { return {}; },
    getTools: () => MEMORY_TOOLS.map((name) => ({ name, description: `Synthetic ${name}`,
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, query: { type: 'string' } } as Record<string, { type: string }> } })),
    async handleToolCall() { return { success: true, data: { result: 'synthetic note text' } }; },
  };
  const inbox: Module = {
    name: 'inbox', async start() {}, async stop() {}, getTools: () => [],
    async handleToolCall() { return { success: false, error: 'inbox has no tools' }; },
    async onProcess(event: ProcessEvent) {
      if (event.type !== 'external-message') return {};
      return { addMessages: [{ participant: 'User', content: text(String((event as { content?: unknown }).content)) }], requestInference: true };
    },
  };
  const inferenceErrors: string[] = [];
  const fw = await AgentFramework.create({
    storePath: join(dir, 'store'), membrane, maintenanceIntervalMs: 0, modules: [memoryModule, inbox, tools, ...(opts.modules ?? [])], speechSurfaces: ['tui'],
    ...(opts.toolResultDirectory ? { toolResultFiles: { directory: opts.toolResultDirectory } } : {}),
    ...(opts.channel ? { mcplServers: [opts.channel.config] } : {}),
    errorPolicy: { maxRetries: 0, onInferenceError: (e: Error) => { inferenceErrors.push(e.message); return { retry: false as const }; } },
    agents: [withToolIsolation({ ...buildFrameworkAgentConfig(recipe, AGENT, model, strategy), contextBudgetTokens: contextTokens,
      maxTokens: opts.maxTokens ?? replyFor(contextTokens), ...(limited ? { maxStreamTokens: limited.agent.maxStreamTokens } : {}) },
      { denyToolsAtDispatch: MEMORY_TOOLS.filter((n) => !ordinaryMemoryTools.has(n)).map((n) => 'memory--' + n) })],
  });
  frameworks.push(fw);
  memoryModule.setFramework(fw);
  const traces: TraceEvent[] = [];
  fw.onTrace((ev) => { traces.push(ev); });
  const notices: Array<{ kind: string; message: string }> = [];
  const sink = fw.notifyOps.bind(fw);
  (fw as unknown as { notifyOps: typeof sink }).notifyOps = (kind, name, message, data) => { notices.push({ kind, message }); sink(kind, name, message, data); };
  const cm = fw.getAgent(AGENT)!.getContextManager();
  fw.start();
  if (opts.channel) await opts.channel.register();
  const requests = (kind: 'stream' | 'review' | 'late') => opts.wire ? opts.wire.requests(kind) as ProviderRequest[] : scripted.calls.filter((c) => c.kind === kind).map((c) => c.request);
  const host = {
    dir, fw, cm, coordinator, strategy, review, scripted, traces, notices, inferenceErrors, requests,
    push: (content: string) => {
      if (opts.channel) void opts.channel.incoming('team', content);
      else fw.pushEvent({ type: 'external-message', source: 'fixture', content } as ProcessEvent);
    },
    /** The stored state. */
    state: () => strategy.getState() as unknown as Record<string, any>,
    row: (marker: string) => cm.getAllMessages().find((m) => JSON.stringify(m.content).includes(marker)),
    /** Whether an ordinary request carried `marker`. */
    sent: (marker: string) => requests('stream').some((r) => JSON.stringify(r.messages).includes(marker)),
    /** A message, its turn run to its end; the turn's request. */
    async turn(content: string): Promise<ProviderRequest> {
      const before = requests('stream').length;
      host.push(content);
      const ended = () => cm.getAllMessages().at(-1)?.participant === AGENT ||
        (opts.channel !== undefined && (cm.getAllMessages().at(-1)?.metadata as { kind?: string } | undefined)?.kind === 'delivery-receipt');
      await until(() => requests('stream').length > before && ended() && !coordinator.isTurnActiveOrParked(),
        `the turn of ${content.slice(0, 20)} did not end`);
      return requests('stream').at(-1)!;
    },
    async tick(times = 1): Promise<void> { for (let i = 0; i < times; i++) { await fw.maintenanceTick(); await fw.runUntilIdle(); } },
    /** Change fields of the stored state as another moment, or another Host, would have left them. */
    save(change: (raw: Record<string, any>) => void): void {
      const inner = strategy as unknown as { state: Record<string, any>; persistState(): void };
      const next = { ...inner.state };
      change(next);
      inner.state = next;
      inner.persistState();
    },
  };
  return host;
}
export type V1Host = Awaited<ReturnType<typeof v1Host>>;

export async function until(what: () => boolean, failed: string, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; !what();) {
    if (Date.now() > end) throw new Error(failed);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A Host on a clock of the test's own, and the same Host started again over its store. */
export async function clockedHost(opts: V1HostOptions = {}) {
  const clock = { now: 1_000_000 };
  const options = { ...opts, now: () => clock.now };
  const h = await v1Host(options);
  const reopen = async (from: V1Host, more: V1HostOptions = {}): Promise<V1Host> => {
    await from.fw.stop();
    return v1Host({ ...options, ...more, reuseDir: from.dir });
  };
  return { h, clock, reopen };
}

/** The bundle as a repository whose history proves a gap untouched: one ordinary Review commit of the rows before it, made before it was recorded. */
export function provenBundle(h: V1Host, gap: { fromSequence: number; at: string }): void {
  const at = `@${Math.floor(Date.parse(gap.at) / 1000) - 1} +0000`;
  const git = (...args: string[]) => execFileSync('git', ['-C', join(h.dir, 'bundle'), '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', ...args], {
    env: { PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at },
  });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'memory(manual): write: core/standing', '-m', `Okfy-Operation: synthetic-anchor\nOkfy-Review-Seq: 0-${Math.max(0, gap.fromSequence - 1)}`);
}

/** A message whose Reviews all fail: its window is recorded as a gap, and the message is answered. */
export async function gapFrom(h: V1Host, clock: { now: number }, wake: string): Promise<void> {
  h.scripted.reviews.length = 0;
  h.push(wake);
  for (let i = 0; i < 40 && !h.sent(wake.slice(0, 40)); i++) {
    await h.tick();
    await new Promise((r) => setTimeout(r, 10));
    clock.now += 61_000;
  }
  await until(() => h.sent(wake.slice(0, 40)) && !h.coordinator.isTurnActiveOrParked(), 'the message was not answered past the gap');
}
