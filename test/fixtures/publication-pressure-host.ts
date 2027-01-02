// The Host of test/bundle-memory-publication-pressure.test.ts and test/bundle-memory-reviewed-boundary.test.ts.
//
// A real framework, its budget hold and its own maintenance, a real Chronicle store that is reopened, a real Git bundle,
// and a scripted provider. The OKFy child is scripted (fixtures/okfy-plan-stdio.py): it keeps the plan contract
// (publication-plan.ts) over plain Git, and `okfy.locked` stands for another writer that holds OKFy's review lock. Fictional data only.
import { PROGRAMS, PYTHON as MACHINE } from './programs.js';
import { extensionRequestHooks } from '../bundle-memory-host.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AgentFramework, type Module, type ProcessEvent } from '@animalabs/agent-framework';
import { Membrane, type ProviderAdapter, type ProviderRequest, type ProviderResponse } from '@animalabs/membrane';
import { BundleMemoryCoordinator } from '../../extensions/bundle-memory/coordinator.js';
import { BundleMemoryModule } from '../../extensions/bundle-memory/module.js';
import { openReviewMemory } from '../../extensions/bundle-memory/okfy.js';
import { BundleMemoryWithSummariesStrategy } from '../../extensions/bundle-memory/with-summaries.js';
import { BundleMemoryStrategy } from '../../extensions/bundle-memory/strategy.js';
import { resolveBundleMemoryConfig, type ReviewWriteJournal, type V1TimelineCredited } from '../../extensions/bundle-memory/types.js';
import { readV1Timeline } from '../../extensions/bundle-memory/timeline-read.js';
import { buildFrameworkAgentConfig } from '../../src/framework-agent-config.js';
import { LoggingProviderAdapter } from '../../src/logging-provider-wrapper.js';
import {
  hostMembraneRegistry, PRIVATE_COMPLETION_EVIDENCE, registerPrivateAttemptView, type DeclaresPrivateCompletionEvidence, type PrivateCompletionEvidence,
} from '../../src/private-provider-attempt.js';
import { recipeFormatter } from '../../src/recipe-formatter.js';
import { validateRecipe } from '../../src/recipe.js';

const AGENT = 'Synthetic';
export const FAILED = 'bundle-native-review-failed';
export const page = (body: string) => `---\ntype: Memory\ntitle: Synthetic\ndescription: Synthetic.\n---\n${body}\n`;
/** About 38k tokens each as a request: two of them are over the 70k admission of a 100k context limit, one is well inside. */
export const long = (mark: string, chars = 105_000) => `${mark}: ` + 'the fictional team moved the weekly meeting to the north room. '.repeat(6_000).slice(0, chars);

export let root: string;
export let bundle: string;
let clock = 0;
/** Time goes on for every Host started here. */
export const later = (ms: number) => { clock += ms; };
const open: Array<() => Promise<void>> = [];
const gitEnv = () => ({ ...PROGRAMS, HOME: root, LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
export const git = (args: string[], input?: string) => execFileSync('git', ['-C', bundle, ...args], { encoding: 'utf8', input,
  env: gitEnv(), stdio: ['pipe', 'pipe', 'pipe'] }).trim();
/** Over all branches: a fork of the conversation puts the memory on one of its own. */
export const commits = () => Number(git(['rev-list', '--count', '--branches']));

/** Outlives a Host start, as the bundle and OKFy's lock do. */
export const okfy = {
  /** One entry a publication: where it is interrupted, or null. */
  set faults(next: Array<'before-refs' | 'after-refs' | 'core-drifts' | 'step-refused' | 'step-refused-frontmatter' | 'refuse-after-ready' | null>) { writeFileSync(join(root, 'faults'), JSON.stringify(next)); },
  set locked(on: boolean) { if (on) writeFileSync(join(root, 'locked'), ''); else rmSync(join(root, 'locked'), { force: true }); },
  /** How many plans OKFy was asked to publish. */
  get writes() { return readFileSync(join(root, 'calls'), 'utf8').split('\n').filter(line => line.includes('"okfy_plan_publish"')).length; },
};

const PYTHON = process.env.OKFY_PUBLICATION_PYTHON ?? '';
const SERVER = join(import.meta.dir, 'okfy-publication-stdio.py');
let real = false;
const reviewClient = (coordinator: BundleMemoryCoordinator) => openReviewMemory(real ? {
  id: 'memory', command: PYTHON, args: ['-B', SERVER, 'serve', bundle],
  env: { ...gitEnv(), FAULT_FILE: join(root, 'fault'), HOST_LOG: join(root, 'host-log'), RECONCILE_LOG: join(root, 'reconciliations') }, requestTimeoutMs: 30_000,
} : {
  id: 'memory', command: MACHINE, args: ['-B', join(import.meta.dir, 'okfy-plan-stdio.py'), 'serve', bundle],
  env: { ...gitEnv(), FAULTS: join(root, 'faults'), LOCKED: join(root, 'locked'), CALLS: join(root, 'calls') }, requestTimeoutMs: 30_000,
}, { journal: () => coordinator.publications, scratch: join(root, 'scratch'), ledgerBeforeWrite: async () => await coordinator.ledgerBeforeWrite?.() ?? null });

/** Ordinary turns answer 'Acknowledged.'; a private Review round takes the next scripted reply. */
class Scripted implements ProviderAdapter, DeclaresPrivateCompletionEvidence {
  readonly name = 'scripted-publication-pressure';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly plans: string[] = [];
  readonly ordinary: ProviderRequest[] = [];
  reviews = 0;
  late = 0;
  /** The requests of the private Review rounds, and what a late pass is answered, first the next one. */
  readonly reviewed: ProviderRequest[] = [];
  readonly lateReplies: string[] = [];
  readonly lateRequests: ProviderRequest[] = [];
  /** The normalized request on its way: its own estimate is the usage reported, or AF would learn that requests are tiny. */
  normalized: unknown = null;
  /** The Host's own price of a request, once the Host is made. */
  estimate: (request: never) => number = () => 10;
  [PRIVATE_COMPLETION_EVIDENCE](response: ProviderResponse): PrivateCompletionEvidence | undefined {
    return typeof response.providerStopReason === 'string' ? { protocol: 'anthropic-messages', token: response.providerStopReason } : undefined;
  }
  supportsModel(): boolean { return true; }
  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.late++;
    this.lateRequests.push(request);
    return this.answer(request, this.lateReplies.shift() ?? JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: ['none'] }));
  }
  async stream(request: ProviderRequest, callbacks: Parameters<ProviderAdapter['stream']>[1], options?: Parameters<ProviderAdapter['stream']>[2]): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    let reply = 'Acknowledged.';
    if (JSON.stringify(request.messages).includes('[Memory Review: private pass]')) {
      this.reviews++;
      this.reviewed.push(request);
      reply = this.plans.shift() ?? JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: [] });
    } else this.ordinary.push(request);
    callbacks.onChunk?.(reply);
    return this.answer(request, reply);
  }
  private answer(request: ProviderRequest, reply: string): ProviderResponse {
    return { content: [{ type: 'text', text: reply }], stopReason: 'end_turn', providerStopReason: 'end_turn',
      usage: { inputTokens: this.normalized ? this.estimate(this.normalized as never) : 10, outputTokens: 10 }, model: request.model, rawRequest: request, raw: {} };
  }
  /** The Timeline record each plan of `creates` leaves. */
  record?: string;
  /** One Review that creates these pages: its read of them, then its plan. */
  creates(...ids: string[]): void {
    this.plans.push(
      JSON.stringify({ action: 'lookup', queries: [{ text: 'meetings' }], shows: ids }),
      JSON.stringify({ action: 'plan', summary: 'new notes', candidates: ['a fact'], ...(this.record ? { handoff: this.record } : {}),
        updates: ids.map(path => ({ path, mode: 'create', baseSha256: 'absent', content: page(`Fictional ${path}.`) })) }));
  }
}

export async function until(done: () => boolean, what: string, each: () => void = () => {}) {
  for (let i = 0; i < 1_500; i++) {
    if (done()) return;
    each();
    await Bun.sleep(10);
  }
  throw new Error(`it did not happen: ${what}`);
}

/** A whole Host over the same store and bundle. Its ordinary requests hold 70,000 tokens: 80% of the limit. */
/** `config`: more of the extension's settings. `summaries`: the agent's older messages are folded into summaries (with-summaries.ts), and `strategy` is the memory beside them. */
export async function boot(nativeReview: Record<string, unknown> = {}, { summaries = false, config = {} as Record<string, unknown> } = {}) {
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath: bundle, gitPublication: true, readBeforeWrite: { enabled: true }, ...config,
    nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, v1Timeline: true, lookupReserveTokens: 0,
      reviewCeilingTokens: 100_000, ...nativeReview } }));
  const folding = summaries ? new BundleMemoryWithSummariesStrategy(coordinator, 'gpt-5.4', {}, false, () => Date.now() + clock) : null;
  coordinator.foldsIntoSummaries = summaries; // as the extension sets it from the recipe's strategy
  const strategy = folding?.memory ?? new BundleMemoryStrategy(coordinator, 'gpt-5.4', () => Date.now() + clock);
  const module = new BundleMemoryModule(coordinator, async () => reviewClient(coordinator));
  const inbox: Module = {
    name: 'inbox', start: async () => {}, stop: async () => {}, getTools: () => [],
    handleToolCall: async () => ({ success: false, error: 'none' }),
    onProcess: async (event: ProcessEvent) => (event.type as string) === 'fixture-edit'
      ? { editMessages: [{ messageId: (event as unknown as { id: string }).id as never, content: [{ type: 'text', text: 'Edited afterwards.' }] }] }
      : event.type !== 'external-message' ? {} : {
          addMessages: [{ participant: 'User', content: [{ type: 'text', text: String((event as { content?: unknown }).content) }] }],
          requestInference: true },
  };
  const recipe = validateRecipe({ name: 'publication-pressure', agent: { name: AGENT, model: 'gpt-5.4', provider: 'anthropic', systemPrompt: '', clock: false } });
  const adapter = new Scripted();
  adapter.estimate = request => (strategy as unknown as { nativeRequestEstimator: (r: never) => number }).nativeRequestEstimator(request);
  // As the extension sets it at tool isolation from the recipe's provider.
  coordinator.provider = 'anthropic';
  const guards = extensionRequestHooks({ requestGuards: [(raw, normalized) => summaries ? coordinator.guardRequest(raw, normalized) : coordinator.assertProviderPack(raw, normalized)] }) as
    { hooks: { beforeRequest(normalized: unknown, formatted: unknown): void } };
  const membrane = new Membrane(new LoggingProviderAdapter(adapter, join(root, 'calls.jsonl')), {
    hooks: { beforeRequest(normalized: unknown, formatted: unknown) { adapter.normalized = normalized; return guards.hooks.beforeRequest(normalized, formatted); } } as never,
    formatter: recipeFormatter(recipe, 'anthropic', 'gpt-5.4'), assistantParticipant: AGENT, registry: hostMembraneRegistry() });
  registerPrivateAttemptView(membrane);
  const errors: string[] = [];
  const fw = await AgentFramework.create({
    storePath: join(root, 'store'), membrane, maintenanceIntervalMs: 10, modules: [module, inbox],
    errorPolicy: { maxRetries: 0, onInferenceError: (e: Error) => { errors.push(e.message); return { retry: false as const }; } },
    agents: [{ ...buildFrameworkAgentConfig(recipe, AGENT, 'gpt-5.4', (folding ?? strategy) as never), contextBudgetTokens: 87_500, maxTokens: 13_125 }] });
  const notices: Array<{ kind: string; message: string; data?: Record<string, unknown> }> = [];
  const sink = fw.notifyOps.bind(fw);
  fw.notifyOps = (kind, agent, message, data) => { notices.push({ kind, message, ...(data ? { data } : {}) }); sink(kind, agent, message, data); };
  module.setFramework(fw);
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await fw.stop(); } };
  open.push(stop);
  const cm = fw.getAgent(AGENT)!.getContextManager();
  fw.start();
  const push = (event: Record<string, unknown>) => fw.pushEvent({ source: 'fixture', ...event } as unknown as ProcessEvent);
  const idle = () => fw.getHostModeStatus().activeTurns === 0;
  const say = async (content: string) => {
    const before = adapter.ordinary.length;
    push({ type: 'external-message', content });
    await until(() => adapter.ordinary.length > before && idle(), 'the turn was answered');
  };
  const row = (mark: string) => cm.getAllMessages().find(m => JSON.stringify(m.content).includes(`${mark}: `))!;
  return { coordinator, strategy, fw, cm, adapter, notices, errors, stop, push, say, row,
    journal: coordinator.publications!, held: () => coordinator.hasUnreconciledWrite(),
    gaps: () => strategy.getV1Gaps(), timeline: () => strategy.getV1Timeline(),
    credited: () => strategy.getV1Timeline().filter((e): e is V1TimelineCredited => e.kind === 'credited') };
}
export type Host = Awaited<ReturnType<typeof boot>>;

/** One explicit Review, asked again while maintenance is assessing one of its own. */
export async function reviews(h: Host) {
  for (;;) {
    const outcome = await h.strategy.triggerMemoryReview();
    if (outcome.ok || !outcome.reason.includes('another native assessment is in progress')) return outcome;
    await Bun.sleep(10);
  }
}
/** Many maintenance passes at the present time, and as many after every pause of the Host is over. */
export async function passes() {
  await Bun.sleep(100);
  clock += 700_000;
  await Bun.sleep(150);
}
/** The lock is gone; time goes on until the Host has lifted its stop by itself. */
export async function settles(h: Host) {
  okfy.locked = false;
  await until(() => !h.held(), 'the stop was lifted', () => { clock += 1_000; });
}
/** The first long exchange, then a wake that does not fit beside it: the pressure Review's publication is interrupted. */
export async function interrupted(h: Host, faults: Array<'before-refs' | 'after-refs' | 'core-drifts' | null>, ids = ['notes/a']) {
  await h.say(long('HISTORY'));
  const reply = h.cm.getAllMessages().at(-1)!;
  okfy.locked = true;
  okfy.faults = faults;
  h.adapter.creates(...ids);
  await h.say(long('WAKE'));
  return { from: h.row('HISTORY').sequence, through: reply.sequence };
}
export const toldTimeline = (h: Host) => JSON.stringify(readV1Timeline({ entries: h.timeline(), paused: null }, { from: '2020-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' }));
export const planOf = (h: Host) => h.strategy.getReviewWriteHold() as ReviewWriteJournal;

/** A new store and bundle for each test; `timeline`: the bundle declares the type of the Host's timeline pages.
 *  `withOkfy`: the child is the real OKFy (OKFY_PUBLICATION_PYTHON) over the bundle it provisions, and `okfy` above is not used. */
export function provision(timeline = false, withOkfy = false) {
  clock = 0;
  real = withOkfy;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-publication-pressure-')));
  bundle = join(root, 'bundle');
  writeFileSync(join(root, 'calls'), '');
  if (real) {
    execFileSync(PYTHON, ['-B', SERVER, 'provision', bundle, resolve(import.meta.dir, '../../extensions/bundle-memory/pilots')], { env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    return;
  }
  for (const dir of ['dna', 'core', 'notes', 'meta']) mkdirSync(join(bundle, dir), { recursive: true });
  writeFileSync(join(bundle, 'dna/10-fixture.md'), 'Synthetic DNA.\n');
  writeFileSync(join(bundle, 'core/standing.md'), page('A fictional test team.'));
  writeFileSync(join(bundle, 'meta/memory.jsonl'), '');
  writeFileSync(join(bundle, 'log.md'), '# Log\n');
  if (timeline) writeFileSync(join(bundle, 'meta/extraction-plan.md'), '---\ntype: Meta\ntypes:\n- Memory\n- timeline\n---\nSynthetic.\n');
  git(['init', '-q', '-b', 'main']);
  git(['add', '-A']);
  git(['commit', '-qm', 'Synthetic seed']);
}
export async function dispose() {
  for (const stop of open.splice(0)) await stop().catch(() => {});
  rmSync(root, { recursive: true, force: true });
}
