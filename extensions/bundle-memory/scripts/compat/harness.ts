// Bundle Memory state compatibility fixture: the in-process Host assembly.
//
// Every Host and stack module is imported from the materialized tree named
// by `host` (`Bun.resolveSync` from that tree), never from this checkout, so
// one copy of this file drives the pinned previous Host (to write state) and
// the candidate Host (to read it). The assembly is the one the closure's
// native-okfy gate runs: a real AgentFramework over a real Chronicle store,
// the real bundle-memory coordinator/strategy/module, pinned OKFy over stdio,
// and a scripted provider transport. Offline: no provider, network or
// credentials.
import { join } from 'node:path';

export const AGENT = 'PilotAgent';
export const MODEL = 'gpt-5.4';
export const SUFFIX_MARK = '[Memory Review: private pass]';
const MEMORY_TOOLS = ['okfy_show', 'okfy_overview', 'okfy_query', 'okfy_write', 'okfy_propose', 'okfy_history'];

/** The v1 configuration the fixture runs under (the shape a live v1 Pilot recipe carries). */
export const NATIVE_V1 = { enabled: true, v1Window: true, v1AutoStart: true, lookupReserveTokens: 0, v1PressureMaxAttempts: 3 };
export const CONTEXT_BUDGET = 100_000;

type Block = { type: string; text?: string; [k: string]: unknown };
type Req = { messages: unknown; system?: unknown; model?: string };
export type Reply = (request: Req) => Promise<Block[]> | Block[];
export const text = (t: string): Block[] => [{ type: 'text', text: t }];
export const json = (v: unknown): Reply => () => text(JSON.stringify(v));
export const isReview = (r: Req) => JSON.stringify(r.messages).includes(SUFFIX_MARK);

/** Load the Host modules of one materialized tree. */
export async function loadHost(host: string) {
  const imp = (p: string) => import(join(host, p));
  const pkg = (name: string) => import(Bun.resolveSync(name, host));
  const [af, membrane, bm, dna, dispatch, okfy, ext, fac, logging, priv, fmt, recipe] = await Promise.all([
    pkg('@animalabs/agent-framework'), pkg('@animalabs/membrane'),
    imp('extensions/bundle-memory/index.ts'), imp('extensions/bundle-memory/dna-manifest.ts'),
    imp('extensions/bundle-memory/dispatch.ts'), imp('extensions/bundle-memory/okfy.ts'),
    imp('src/extensions.ts'), imp('src/framework-agent-config.ts'), imp('src/logging-provider-wrapper.ts'),
    imp('src/private-provider-attempt.ts'), imp('src/recipe-formatter.ts'), imp('src/recipe.ts'),
  ]);
  return { host, af, membrane, bm, dna, dispatch, okfy, ext, fac, logging, priv, fmt, recipe };
}
export type HostModules = Awaited<ReturnType<typeof loadHost>>;

export interface OpenOptions {
  storePath: string;
  bundleDir: string;
  launcherPath: string;
  /** Environment the OKFy stdio servers run with. */
  env: Record<string, string>;
  callsLog: string;
  /** The strategy's clock (default Date.now): lets a fixture pass a retry backoff without waiting. */
  now?: () => number;
  /** Start the framework's loop (default true). False: created (startup ran), nothing processed. */
  start?: boolean;
  /** The recipe's pinned DNA manifest digest (default: the bundle's current one, i.e. a recipe that trusts it). */
  dnaSha256?: string;
}

/**
 * Open the Host assembly over an existing store and bundle. Throws whatever
 * the Host's own startup throws (AgentFramework.create runs the strategy's
 * initialize, which reads and validates the stored state).
 */
export async function openHost(m: HostModules, o: OpenOptions) {
  const { AgentFramework, HistoryModule } = m.af;
  const { Membrane } = m.membrane;
  const { BundleMemoryCoordinator, BundleMemoryModule, BundleMemoryStrategy, resolveBundleMemoryConfig, estimateNativeRequestTokens } = m.bm;
  const config = resolveBundleMemoryConfig({
    bundlePath: o.bundleDir,
    dnaSha256: o.dnaSha256 ?? m.dna.readDnaManifest(o.bundleDir).sha256,
    // Removed from the Host, which accepts and ignores it as false; a previous release's Host
    // (generate.ts --host) still needs it off.
    autoReviewOnBlockedRollover: false,
    readBeforeWrite: { enabled: true },
    nativeReview: { ...NATIVE_V1 },
  });
  const coordinator = new BundleMemoryCoordinator(config);
  coordinator.provider = 'anthropic';
  const strategy = new BundleMemoryStrategy(coordinator, MODEL, o.now);
  const recipe = m.recipe.validateRecipe({
    name: 'bundle-memory-compat-fixture',
    agent: { name: AGENT, model: MODEL, provider: 'anthropic', systemPrompt: '', clock: false, strategy: { type: 'bundle-memory' } },
    modules: { workspace: false },
    extensions: { 'bundle-memory': { kind: 'strategy', path: join(m.host, 'extensions/bundle-memory/index.ts'), config: {} } },
  });
  const isolated = m.dispatch.isolateMemoryTools(recipe, [{
    id: 'memory', toolPrefix: 'memory', command: o.launcherPath, args: ['serve', o.bundleDir], env: o.env, enabledTools: MEMORY_TOOLS,
  }], o.bundleDir, o.storePath);
  const memoryModule = new BundleMemoryModule(coordinator, () => m.okfy.openReviewMemory(isolated.reviewServer), () => isolated.reads);

  // Priced by the store the strategy was given. An earlier release's estimate takes options there and reads none of it.
  const scripted = new ScriptedAdapter(m, (n) => estimateNativeRequestTokens(n,
    (strategy as { lastStrategyCtx?: { messageStore: unknown } }).lastStrategyCtx?.messageStore));
  const adapter = new m.logging.LoggingProviderAdapter(scripted, o.callsLog);
  const guarded = m.ext.extensionRequestHooks({ modules: [], strategies: new Map(),
    requestGuards: [(raw: unknown, normalized: unknown) => coordinator.assertProviderPack(raw, normalized)] });
  const inner = (guarded as { hooks?: { beforeRequest(n: unknown, f: unknown): void } }).hooks;
  const membrane = new Membrane(adapter, {
    hooks: { beforeRequest(n: unknown, f: unknown) { scripted.lastNormalized = n; inner?.beforeRequest(n, f); } },
    formatter: m.fmt.recipeFormatter(recipe, 'anthropic', MODEL),
    ...m.fac.membraneCachingOverride(recipe, MODEL),
    assistantParticipant: AGENT,
    registry: m.priv.hostMembraneRegistry(),
  });
  m.priv.registerPrivateAttemptView(membrane);

  const inbox = {
    name: 'inbox',
    async start() {}, async stop() {},
    async onProcess(event: { type: string; content?: unknown }) {
      if (event.type !== 'external-message') return {};
      return { addMessages: [{ participant: 'User', content: [{ type: 'text', text: String(event.content) }] }], requestInference: true };
    },
    getTools: () => [],
    async handleToolCall() { return { success: false, error: 'inbox has no tools' }; },
  };
  const fw = await AgentFramework.create({
    storePath: o.storePath,
    membrane,
    maintenanceIntervalMs: 0,
    // AF's default error policy, as the Host's src/index.ts uses (the
    // pending-pack rollover is a retried select: 'Retry rollover with pending memory pack').
    modules: [memoryModule, inbox, new HistoryModule()],
    mcplServers: isolated.servers,
    channelTools: true,
    agents: [m.ext.withToolIsolation(
      { ...m.fac.buildFrameworkAgentConfig(recipe, AGENT, MODEL, strategy), contextBudgetTokens: CONTEXT_BUDGET },
      { denyToolsAtDispatch: isolated.denyToolsAtDispatch },
    )],
  });
  memoryModule.setFramework(fw);
  const notices: Array<{ kind: string; message: string; data?: unknown }> = [];
  const traces: Array<{ type: string; [k: string]: unknown }> = [];
  fw.onTrace((ev: { type: string }) => traces.push(ev as never));
  const sink = fw.notifyOps.bind(fw);
  fw.notifyOps = (kind: string, name: string, message: string, data?: unknown) => {
    notices.push({ kind, message, ...(data ? { data } : {}) });
    sink(kind, name, message, data);
  };
  const cm = fw.getAgent(AGENT)!.getContextManager();
  if (process.env.COMPAT_FIXTURE_DEBUG === '1') {
    // Diagnostic only: each native pass's settled outcome, reason first (fixture-local, synthetic content).
    const st = strategy as unknown as { startNativeReview: (...args: unknown[]) => Promise<{ started?: Promise<unknown> | null }> };
    const start = st.startNativeReview.bind(strategy);
    st.startNativeReview = async (...args: unknown[]) => {
      const r = await start(...args);
      r.started?.then((o) => console.warn(`[compat-debug] native pass outcome ${JSON.stringify(o).slice(0, 600)}`));
      return r;
    };
  }
  if (o.start !== false) fw.start();
  /** AF's inference:failed traces (each turn failure, retried or not). */
  const failures = () => traces.filter((t) => t.type === 'inference:failed').map((t) => String(t.error));
  return { fw, cm, coordinator, strategy, scripted, notices, traces, failures, agent: () => fw.getAgent(AGENT)! };
}
export type Opened = Awaited<ReturnType<typeof openHost>>;

/**
 * Scripted transport, as the closure's native tests use: an ordinary turn
 * streams the next scripted ordinary reply (default 'Acknowledged.'); a
 * request carrying the Host Review suffix is a private Review round and
 * takes the next scripted Review reply (none left: the round fails).
 */
class ScriptedAdapter {
  readonly name = 'scripted-compat-fixture';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly calls: Array<{ kind: 'stream' | 'review' | 'complete'; request: Req }> = [];
  readonly reviewReplies: Reply[] = [];
  readonly ordinaryReplies: Reply[] = [];
  lastNormalized: unknown;
  constructor(m: HostModules, private readonly estimate: (n: never) => number) {
    (this as Record<PropertyKey, unknown>)[m.priv.PRIVATE_COMPLETION_EVIDENCE] = (response: { providerStopReason?: unknown }) =>
      typeof response.providerStopReason === 'string' ? { protocol: 'anthropic-messages', token: response.providerStopReason } : undefined;
  }
  supportsModel(): boolean { return true; }
  async complete(request: Req, options?: { onRequest?(r: Req): void }): Promise<never> {
    options?.onRequest?.(request);
    this.calls.push({ kind: 'complete', request });
    throw new Error('the native pass must not use the auxiliary complete() path');
  }
  async stream(request: Req, callbacks: { onChunk?(t: string): void; onContentBlock?(i: number, b: Block): void }, options?: { onRequest?(r: Req): void }) {
    options?.onRequest?.(request);
    if (isReview(request)) {
      this.calls.push({ kind: 'review', request });
      const next = this.reviewReplies.shift();
      if (!next) throw new Error('no scripted Review reply');
      const content = await next(request);
      for (const b of content) if (b.type === 'text') callbacks.onChunk?.(b.text!);
      const stopReason = content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
      return { content, stopReason, providerStopReason: stopReason, usage: { inputTokens: 10, outputTokens: 10 }, model: request.model, rawRequest: request, raw: {} };
    }
    this.calls.push({ kind: 'stream', request });
    const reply = this.ordinaryReplies.shift();
    const content = reply ? await reply(request) : text('Acknowledged.');
    content.forEach((block, i) => {
      if (block.type === 'text') callbacks.onChunk?.(block.text!);
      if (block.type === 'tool_use') callbacks.onContentBlock?.(i, block);
    });
    const estimate = this.lastNormalized ? this.estimate(this.lastNormalized as never) : 10;
    return { content, stopReason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
      usage: { inputTokens: estimate, outputTokens: 5 }, model: request.model, rawRequest: request, raw: {} };
  }
}

export async function until(check: () => boolean, failure: string | (() => string), ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(typeof failure === 'string' ? failure : failure());
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Completed ordinary turns so far (AF's inference:completed traces). */
export const completedTurns = (h: Opened) => h.traces.filter((t) => t.type === 'inference:completed').length;

/** Wait until `turns` ordinary turns completed and the host is drained. */
export async function untilTurns(h: Opened, turns: number, ms = 60_000, step?: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(completedTurns(h) >= turns && h.fw.getHostModeStatus().drained)) {
    if (Date.now() > deadline) {
      throw new Error(`the turn did not complete: ${JSON.stringify({ calls: h.scripted.calls.map((c) => c.kind),
        notices: h.notices.map((n) => n.kind), recovery: h.strategy.getV1PressureRecovery?.(), completed: completedTurns(h), failures: h.failures(),
        last: h.cm.getAllMessages().slice(-3).map((r: { participant: string; sequence: number; content: unknown }) =>
          [r.participant, r.sequence, JSON.stringify(r.content).slice(0, 120)]) })}`);
    }
    if (step) await step();
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Push an external message and wait until its ordinary turn completed (AF's
 * routing may store its own rows after the reply, so the last row is not
 * required to be the resident's).
 */
export async function wake(h: Opened, content: string, ms = 60_000, step?: () => Promise<void>): Promise<void> {
  const turns = completedTurns(h) + 1;
  h.fw.pushEvent({ type: 'external-message', source: 'fixture', content });
  await untilTurns(h, turns, ms, step);
}

/** The resident's latest stored reply. */
export const lastReply = (h: Opened) => h.cm.getAllMessages().filter((r: { participant: string }) => r.participant === AGENT).at(-1);

/**
 * Answer `content` as an ordinary turn under a larger limit, then restore
 * the configured limit: the window ends over 70% without a held turn, so
 * the next maintenance tick starts a non-pressure (context-limit) pass.
 */
export async function answeredOver70(h: Opened, content: string): Promise<void> {
  const agent = h.agent();
  agent.contextBudgetTokens = 1_000_000;
  try { await wake(h, content); } finally { agent.contextBudgetTokens = CONTEXT_BUDGET; }
}

/** ~`tokens` tokens of unique synthetic prose (fictional; no real data). */
export function prose(tag: string, tokens: number): string {
  const unit = `${tag}: the fictional harbor team keeps a steady weekly rhythm and writes it down. `;
  return unit.repeat(Math.ceil((tokens * 2.9) / unit.length)).slice(0, Math.ceil(tokens * 2.9));
}

export const rowWith = (h: Opened, marker: string) =>
  h.cm.getAllMessages().find((m: { content: unknown }) => JSON.stringify(m.content).includes(marker));
