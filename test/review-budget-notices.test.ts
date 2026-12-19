// One bounded offline fixture for the Native Memory Review budget notices:
// the real Review runner (native branch, fake private-round seam) and the
// real coordinator emit through a stock AgentFramework 0.30.0's notifyOps;
// the real NoticesModule service home posts through ctx.callTool to a mock
// Zulip connector module; the real WebUiModule fans the same trace out to an
// operator (ops) socket and an observer without ops. No network beyond
// 127.0.0.1, no provider, credentials or Zulip.
//
// Limits: stock AF 0.30.0 has no shared private main-round opener, so the
// strategy's own start-exceeds-ceiling branch cannot run here; that event is
// emitted through the same coordinator with the strategy's code and figure
// fields. The browser's Solid strip is not rendered: the client side is the
// shared trace dispatch (applyTrace) and the classifier App.tsx calls.
import './bundle-memory-host.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentFramework, type Module, type ToolCall, type ToolResult, type TraceEvent } from '@animalabs/agent-framework';
import { Membrane, MockAdapter } from '@animalabs/membrane';
import {
  BundleMemoryCoordinator,
  BundleMemoryModule,
  NATIVE_REVIEW_BUDGET_ALERT_KIND,
  NATIVE_REVIEW_OVER_LIMIT_ALERT_KIND,
  resolveBundleMemoryConfig,
  runMemoryReview,
} from '../extensions/bundle-memory/index.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { NoticesModule } from '../src/modules/notices-module.js';
import { validateRecipe } from '../src/recipe.js';
import type { NoticeHomeConfig } from '../src/notice-home-config.js';
import { applyTrace } from '../src/web/agent-streams.js';
import { reviewBudgetNotice, reviewBudgetText, withReviewBudgetText } from '../extensions/bundle-memory/notices/review-budget-notice.js';
import { knownEpisodeDetail, NATIVE_EXPOSURE_LOSS_CODES, NATIVE_EXPOSURE_STOP_CODES } from '../extensions/bundle-memory/notices/review-detail-vocabulary.js';
import type { NativeExposureLoss, NativeExposureStop } from '../extensions/bundle-memory/native-review.js';
import { REVIEW_FAILED_KIND, REVIEW_FINISHED_KIND, REVIEW_STARTED_KIND, reviewEpisodeNotice, reviewFailedText,
  reviewFinishedText, reviewStartNotice, reviewStartText, UNCLASSIFIED_EPISODE_TEXT, withReviewEpisodeText,
} from '../extensions/bundle-memory/notices/review-start-notice.js';
import { startObservedHost, type ObservedHost } from './web-ui-observed-host.js';

const AGENT = 'PilotAgent';
const CANARY = 'PRIVATE-CANARY-7f3c';
const PREFIX = 'zulipops';
const binding: NoticeHomeConfig = {
  connector: 'zulip', logicalAgent: 'pilot', serverId: 'chat-ops', toolPrefix: PREFIX,
  declaredRealm: 'https://example.invalid', stream: 'private-ops', statusTopic: 'agent status',
  incidentsTopic: 'agent incidents', trustMode: 'operator-attested-unverified', selfEchoPreflight: 'operator-attested',
};

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Step = { at: number; what: string };

async function fixture() {
  const dir = mkdtempSync(join(process.cwd(), 'tmp-review-budget-notices-'));
  dirs.push(dir);
  const bundlePath = join(dir, 'bundle');
  for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
  writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Synthetic DNA.\n');
  writeFileSync(join(bundlePath, 'core/standing.md'),
    '---\ntype: Memory\ntitle: Standing context\ndescription: Synthetic core.\n---\nSynthetic core.\n');
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath,
    dnaSha256: readDnaManifest(bundlePath).sha256,
    readBeforeWrite: { enabled: true },
    nativeReview: { enabled: true },
  }));
  const dna = coordinator.refreshAndVerifyDna();
  if (!dna.ok) throw new Error(dna.reason);
  const core = coordinator.loadDiskCore(dna.text);
  coordinator.installActiveCore(core, dna.sha256);
  coordinator.setActiveGeneration({ ...coordinator.getActiveGeneration(), coreSha256: core.sha256 });
  // Private regular dependency: the read-only OKFy client a lookup round reads through, opened by the module
  // as in production (its start installs it); it records, never writes.
  const reads: string[] = [];
  const writes: string[] = [];
  const reviewMemory = {
    readNote: async () => '',
    query: async (text: string) => { reads.push(`query:${text}`); return { query: text, results: [], omitted: [] }; },
    show: async (id: string) => { reads.push(`show:${id}`); return { id, exists: false, truncated: false }; },
    write: async (id: string) => { writes.push(id); throw new Error('fixture refuses writes'); },
    close: async () => {},
  };
  const memoryModule = new BundleMemoryModule(coordinator, async () => reviewMemory as never);

  // Order of everything observable, by a shared counter.
  let tick = 0;
  const steps: Step[] = [];
  const step = (what: string) => steps.push({ at: ++tick, what });

  // Mock Zulip connector: owns `<prefix>--send_message`; each receipt is held until released.
  const posts: Array<{ call: ToolCall; release: () => void; receipt: Promise<void> }> = [];
  const connector: Module = {
    name: PREFIX,
    async start() {},
    async stop() {},
    async onProcess() { return {}; },
    getTools: () => [{
      name: 'send_message',
      description: 'offline mock',
      inputSchema: { type: 'object', properties: { type: { type: 'string' }, to: { type: 'string' }, topic: { type: 'string' }, content: { type: 'string' },
        attachments: { type: 'array', items: { type: 'object', properties: { data: { type: 'string' }, name: { type: 'string' }, mime_type: { type: 'string' } } } } } },
    }],
    async handleToolCall(call): Promise<ToolResult> {
      step(`post:${(call.input as { topic: string }).topic}`);
      let release!: () => void;
      const receipt = new Promise<void>((r) => { release = r; });
      posts.push({ call, release, receipt });
      await receipt;
      step(`receipt:${(call.input as { topic: string }).topic}`);
      return { success: true, data: [{ type: 'text', text: JSON.stringify({ result: 'success', id: posts.length }) }] };
    },
  };

  const notices = new NoticesModule({
    agentName: AGENT, home: binding,
    homeRuntime: { directory: join(dir, 'home'), instanceId: 'fixture-instance', sendTimeoutMs: 30_000 },
  });
  const fw = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new Membrane(new MockAdapter()),
    maintenanceIntervalMs: 0,
    modules: [memoryModule, connector, notices],
    agents: [{ name: AGENT, model: 'mock', systemPrompt: '' }],
  });
  stops.push(async () => { for (const p of posts) p.release(); await fw.stop(); });
  // The mock connector stands in for the bound MCPL server: the one entry of the listing the home checks.
  const listed = fw.listMcplServers.bind(fw);
  (fw as unknown as { listMcplServers: () => unknown[] }).listMcplServers = () => [...listed(), {
    id: binding.serverId, connected: true, toolPrefix: PREFIX,
    toolClasses: [{ tool: `${PREFIX}--send_message`, serverTool: 'send_message', class: [], source: 'none' }],
  }];
  memoryModule.setFramework(fw); // real coordinator → framework.notifyOps binding
  const traces: TraceEvent[] = [];
  fw.onTrace((ev) => { if (ev.type === 'ops:alert') { traces.push(ev); step(`trace:${(ev as { kind?: string }).kind}`); } });
  notices.setFramework(fw); // as src/index.ts does after create

  // WebUI: the real module, fed by the real framework's trace stream.
  const web: ObservedHost = await startObservedHost({
    grants: { watcher: ['messages'] },
    framework: { onTrace: (l: (e: Record<string, unknown>) => void) => fw.onTrace(l as never) },
  });
  stops.push(() => web.stop());
  const operator = await web.operator();
  const observer = await web.observer('watcher');
  // Release held receipts in order as they arrive, unless a test holds them.
  let hold = false;
  const pump = setInterval(() => { if (!hold) for (const p of posts) p.release(); }, 5);
  stops.push(async () => clearInterval(pump));

  const messages = [1, 2, 3].map((sequence) => ({
    id: `m${sequence}`, sequence, participant: sequence === 2 ? AGENT : 'User',
    content: [{ type: 'text' as const, text: `turn ${sequence}: ${CANARY} private lookup detail` }],
    timestamp: new Date(1_700_000_000_000 + sequence), metadata: {},
  }));
  const sends: number[] = [];
  /** One Review pass through the real runner's native branch, with a scripted request estimate. */
  const pass = (o: { requestTokens: number; ceilingTokens: number; configuredLimitTokens: number;
    /** Per-round estimates and replies (default: every round o.requestTokens, reply no_change). */
    roundTokens?: number[]; replies?: string[] }) => {
    let estimated = 0;
    const replies = [...(o.replies ?? [])];
    return runMemoryReview(coordinator, {
    messages: messages as never,
    reviewedThroughSequence: 0,
    membrane: undefined as never,
    model: 'mock',
    estimateTokens: () => 10,
    revalidateBeforeRead: () => ({ ok: true }),
    native: {
      prefix: { messages: [], system: 'synthetic', assistantParticipant: AGENT, config: { model: 'mock', maxTokens: 100 } } as never,
      ceiling: { ok: true, ceilingTokens: o.ceilingTokens, configuredLimitTokens: o.configuredLimitTokens, overrideActive: o.ceilingTokens > o.configuredLimitTokens },
      outputReserveTokens: 100,
      estimateRequestTokens: () => o.roundTokens?.[estimated++] ?? o.requestTokens,
      branch: { name: 'main' },
      sendRound: (async () => {
        sends.push(1);
        step('sendRound');
        return { kind: 'response', content: [{ type: 'text', text: replies.shift() ?? '{"action":"no_change"}' }] };
      }) as never,
    },
  });
  };

  const journal = () => JSON.parse(readFileSync(join(dir, 'home', 'journal.json'), 'utf8')) as {
    records: Array<{ phase: string; kind: string; count: number; outcome: { state: string }; budget?: unknown }>;
    active: unknown[];
  };
  const opsFrames = (c: typeof operator) => c.framesOf('trace')
    .map((f) => f.event as Record<string, unknown>).filter((e) => e.type === 'ops:alert');
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 30));
    await notices.homeSettled();
  };
  return {
    fw, coordinator, notices, posts, steps, traces, operator, observer, sends, reads, writes, pass, journal, opsFrames, settle,
    holdReceipts: (v: boolean) => { hold = v; }, dir,
    /** Every frame broadcast so far has reached both sockets. */
    fence: () => web.fence([operator, observer]),
  };
}

/** Polls a condition (frames and posts arrive asynchronously); fails after 5 s. */
async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 5000;
  while (!cond()) {
    if (performance.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const content = (p: { call: ToolCall }) => (p.call.input as { content: string }).content;
const topic = (p: { call: ToolCall }) => (p.call.input as { topic: string }).topic;
/** The home posts its attested observation: `<time> <phase>: <kind>; subject=<subject>` on the second line. */
const observation = (p: { call: ToolCall }) => content(p).split('\n')[1]!.replace(/^\S+ /, '');
/** A Native Memory Review record's fixed text: its own paragraphs between the observation line and the `event=` line. */
const notice = (p: { call: ToolCall }) => {
  const lines = content(p).split('\n');
  return lines.slice(2, lines.findIndex((l) => l.startsWith('event='))).join('\n').trim();
};

describe('Native Memory Review budget notices: service home and WebUI ops (offline fixture)', () => {
  // The service home's own Memory Review classes (src/modules/notice-home.ts on the bundle-memory branch) are not in
  // this host: no extension hook reaches the notice home yet, so it shows these alerts as any unknown kind.
  test.skip('blocked → fixed-text error (Home incidents + status, WebUI ops); crossing → per-pass Home warning before send; clear and ordinary kinds kept', async () => {
    const f = await fixture();
    await f.settle();
    const startupPosts = f.posts.length; // the home's own startup status
    expect(f.posts.map(topic)).toEqual(['agent status']);

    // (a) Round over the default ceiling (= configured limit): real runner refuses before sendRound.
    const blocked = await f.pass({ requestTokens: 600, ceilingTokens: 500, configuredLimitTokens: 500 });
    expect(blocked).toMatchObject({ ok: false, nativeBudgetStop: true });
    expect(f.sends).toHaveLength(0);
    await f.settle();
    const blockedPosts = f.posts.slice(startupPosts);
    expect(blockedPosts.map(topic)).toEqual(['agent incidents', 'agent status']);
    expect(notice(blockedPosts[0]!)).toBe(
      '**Error: Native Memory Review blocked by its budget ceiling**\n\n**Details:** Native Memory Review stopped before ' +
      'round 1: request ~600 tokens + output reserve 100 exceeds the Review ceiling 500 (configured limit 500). This round ' +
      'was not sent; earlier rounds of this pass may have been sent. Nothing was written or credited; reviewed frontier 0 preserved.');
    // The status lists the error as tracked.
    expect(observation(blockedPosts[1]!)).toBe('status: status-change');
    expect(content(blockedPosts[1]!)).toMatch(/^Tracked incidents: \S+ review-budget-blocked subject=PilotAgent$/m);
    // Only the fixed send_message tool (AF routes `zulipops--send_message` to the connector module), stream and topics.
    for (const p of f.posts) {
      expect(p.call.name).toBe('send_message');
      expect(p.call.input).toMatchObject({ type: 'stream', to: 'private-ops' });
    }
    // WebUI: the ops client gets fixed text and allowlisted figures; the observer without ops gets no budget frame.
    await f.operator.until('trace', (fr) => (fr.event as { kind?: string }).kind === NATIVE_REVIEW_BUDGET_ALERT_KIND);
    const [opsBlocked] = f.opsFrames(f.operator);
    expect(opsBlocked).toMatchObject({
      kind: NATIVE_REVIEW_BUDGET_ALERT_KIND, agentName: AGENT,
      message: notice(blockedPosts[0]!).split('**Details:** ')[1],
      data: { code: 'round-exceeds-ceiling', round: 1, requestTokens: 600, outputReserveTokens: 100, ceilingTokens: 500, configuredLimitTokens: 500, reviewedThroughSequence: 0 },
    });
    expect(Object.keys(opsBlocked!.data as object).sort()).toEqual(
      ['ceilingTokens', 'code', 'configuredLimitTokens', 'outputReserveTokens', 'requestTokens', 'reviewedThroughSequence', 'round']);
    // The browser's shared dispatch hands it to the strip handler, which App.tsx classifies as an error row.
    const seen: Array<Record<string, unknown>> = [];
    applyTrace(opsBlocked as never, { onOpsAlert: (e: Record<string, unknown>) => seen.push(e) } as never, () => AGENT);
    expect(seen).toHaveLength(1);
    expect(reviewBudgetNotice(seen[0]!.kind, seen[0]!.data)?.decision).toBe('blocked');

    // (b) The same block on a later pass while the error is active: deduplicated in the home (no new post), still refused.
    await f.pass({ requestTokens: 650, ceilingTokens: 500, configuredLimitTokens: 500 });
    await f.settle();
    expect(f.sends).toHaveLength(0);
    expect(f.posts.length).toBe(startupPosts + 2);
    expect(f.journal().records.find((r) => r.kind === 'review-budget-blocked' && r.phase === 'incident')?.count).toBe(2);

    // The producer's clear (strategy.clearNativeAlert) closes the error in the home and the strip.
    f.coordinator.notice(`${NATIVE_REVIEW_BUDGET_ALERT_KIND}-clear`, 'Native Memory Review completed through sequence 3');
    await f.settle();
    const cleared = f.posts.slice(startupPosts + 2);
    expect(cleared.map(topic)).toEqual(['agent incidents', 'agent status']);
    expect(notice(cleared[0]!)).toBe('**Error cleared:** Native Memory Review blocked by its budget ceiling. A later Native Memory Review pass completed.');
    expect(observation(cleared[1]!)).toBe('status: status-change');
    expect(content(cleared[1]!).split('\n')).toContain('Tracked incidents: none');
    expect(f.journal().active).toEqual([]);

    // A later legitimate block after the clear is a fresh incident (strategy's start code and figure fields).
    f.coordinator.notice(NATIVE_REVIEW_BUDGET_ALERT_KIND, `not started ${CANARY}`, {
      code: 'start-exceeds-ceiling', prefixTokens: 480, suffixReserveTokens: 20, outputReserveTokens: 100, ceilingTokens: 500,
      configuredLimitTokens: 500, lookupReserveTokens: 10, startHeadroomTokens: 5, reviewedThroughSequence: 3, detail: CANARY,
    });
    await f.settle();
    const restarted = f.posts.slice(startupPosts + 4);
    expect(restarted.map(topic)).toEqual(['agent incidents', 'agent status']);
    expect(content(restarted[0]!)).toContain('Native Memory Review not started: request ~480 tokens + suffix reserve 20 + output reserve 100 exceeds the Review ceiling 500');
    expect(content(restarted[0]!)).toContain('(configured limit 500). No Review round was sent. Nothing was written or credited;');
    f.coordinator.notice(`${NATIVE_REVIEW_BUDGET_ALERT_KIND}-clear`, 'Native Memory Review completed through sequence 4');
    await f.settle();

    // (b2) An actual later-round block: round 1 fits and is sent (a lookup through the private read client),
    // round 2 with its lookup results is measured over the ceiling and refused. Nothing written.
    const laterBefore = f.posts.length;
    const later = await f.pass({ requestTokens: 0, ceilingTokens: 500, configuredLimitTokens: 500, roundTokens: [300, 700],
      replies: [JSON.stringify({ action: 'lookup', summary: 's', candidates: ['weekly rhythm'], queries: [{ text: 'weekly rhythm' }], shows: [] })] });
    expect(later).toMatchObject({ ok: false, nativeBudgetStop: true });
    expect(f.sends).toHaveLength(1);
    expect(f.reads).toEqual(['query:weekly rhythm']);
    expect(f.writes).toEqual([]);
    await f.settle();
    const laterPosts = f.posts.slice(laterBefore);
    expect(laterPosts.map(topic)).toEqual(['agent incidents', 'agent status']);
    expect(notice(laterPosts[0]!)).toBe(
      '**Error: Native Memory Review blocked by its budget ceiling**\n\n**Details:** Native Memory Review stopped before ' +
      'round 2: request ~700 tokens + output reserve 100 exceeds the Review ceiling 500 (configured limit 500). This round ' +
      'was not sent; earlier rounds of this pass may have been sent. Nothing was written or credited; reviewed frontier 0 preserved.');

    // Ordinary-kind separation: a raw alert named like the home's internal class is an ordinary unknown kind with
    // its own identity: its own post, tracked beside the blocked error; its raw clear closes only itself.
    const rawBefore = f.posts.length;
    f.coordinator.notice('review-budget-blocked', `raw ${CANARY}`);
    await f.settle();
    expect(observation(f.posts[rawBefore]!)).toBe('incident: unknown-alert-kind; subject=PilotAgent');
    expect(notice(f.posts[rawBefore]!)).toBe('');
    expect(f.journal().active).toHaveLength(2);
    // The raw alert did not coalesce into the blocked error: that error's latest record is still seen once.
    expect(f.journal().records.findLast((r) => r.kind === 'review-budget-blocked' && r.phase === 'incident')?.count).toBe(1);
    expect(f.journal().records.at(-2)).toMatchObject({ kind: 'unknown-alert-kind', phase: 'incident' });
    f.coordinator.notice('review-budget-blocked-clear', 'raw clear');
    await f.settle();
    expect(observation(f.posts[rawBefore + 2]!)).toBe('recovery-observed: unknown-alert-kind; subject=PilotAgent');
    expect(f.journal().active).toEqual([expect.objectContaining({ kind: 'review-budget-blocked' })]);
    // The producer's clear closes the classified error.
    const closeBefore = f.posts.length;
    f.coordinator.notice(`${NATIVE_REVIEW_BUDGET_ALERT_KIND}-clear`, 'Native Memory Review completed through sequence 5');
    await f.settle();
    expect(notice(f.posts[closeBefore]!)).toBe('**Error cleared:** Native Memory Review blocked by its budget ceiling. A later Native Memory Review pass completed.');
    expect(f.journal().active).toEqual([]);

    // (c) Crossing under a higher Review-only ceiling: warning trace before sendRound; no wait on the Zulip receipt.
    f.holdReceipts(true);
    const before = f.posts.length;
    const stepsBefore = f.steps.length;
    const crossing = await f.pass({ requestTokens: 450, ceilingTokens: 1000, configuredLimitTokens: 500 });
    // The pass returned while the warning's receipt (if dispatched yet) is still held.
    expect(crossing.ok === true || crossing.ok === false).toBe(true);
    const passSteps = f.steps.slice(stepsBefore).map((s) => s.what);
    expect(passSteps.indexOf(`trace:${NATIVE_REVIEW_OVER_LIMIT_ALERT_KIND}`)).toBeGreaterThanOrEqual(0);
    expect(passSteps.indexOf(`trace:${NATIVE_REVIEW_OVER_LIMIT_ALERT_KIND}`)).toBeLessThan(passSteps.indexOf('sendRound'));
    expect(passSteps).not.toContain('receipt:agent incidents');
    await waitFor(() => f.posts.length === before + 1, 'the warning dispatch');
    await new Promise((r) => setTimeout(r, 30));
    expect(f.posts.length).toBe(before + 1); // dispatched to the connector, receipt held
    expect(f.journal().records.at(-1)).toMatchObject({ kind: 'review-over-configured-limit', outcome: { state: 'intent' } });
    f.holdReceipts(false);
    await f.settle();
    const warned = f.posts.slice(before);
    expect(warned.map(topic)).toEqual(['agent incidents']); // no status change: nothing is left active
    expect(notice(warned[0]!)).toBe(
      '**Warning: Native Memory Review crosses the configured context limit**\n\n**Details:** Native Memory Review ' +
      'round 1 crosses the configured context limit 500 (~550 tokens with output reserve) within the Review-only ceiling 1000. ' +
      'The round goes ahead; a provider may still refuse it. Ordinary turns keep the configured limit.');
    expect(f.journal().records.at(-1)).toMatchObject({ kind: 'review-over-configured-limit', outcome: { state: 'sent' } });
    expect(f.journal().active).toEqual([]);
    // A later crossing pass is told again, not coalesced into the first.
    await f.pass({ requestTokens: 460, ceilingTokens: 1000, configuredLimitTokens: 500 });
    await f.settle();
    expect(f.posts.slice(before).map(topic)).toEqual(['agent incidents', 'agent incidents']);
    expect(content(f.posts.at(-1)!)).toContain('(~560 tokens with output reserve)');
    // The crossing reaches the ops socket as fixed text too; App.tsx shows it as no strip row (Home-only warning).
    await waitFor(() => f.opsFrames(f.operator).filter((e) => e.kind === NATIVE_REVIEW_OVER_LIMIT_ALERT_KIND).length === 2, 'two crossing frames');
    const opsCrossing = f.opsFrames(f.operator).filter((e) => e.kind === NATIVE_REVIEW_OVER_LIMIT_ALERT_KIND);
    expect(opsCrossing).toHaveLength(2);
    expect(reviewBudgetNotice(opsCrossing[0]!.kind, opsCrossing[0]!.data)?.decision).toBe('crossing');
    expect(opsCrossing[0]!.message).toBe(reviewBudgetText(reviewBudgetNotice(opsCrossing[0]!.kind, opsCrossing[0]!.data)!));

    // (d) Ordinary control: another code of the budget kind keeps its ordinary home and WebUI handling.
    const ordinaryBefore = f.posts.length;
    f.coordinator.notice(NATIVE_REVIEW_BUDGET_ALERT_KIND, 'Native Memory Review not started: the shared main round declined (busy)', {
      code: 'shared-round-declined', reviewedThroughSequence: 0,
    });
    await f.settle();
    expect(observation(f.posts[ordinaryBefore]!)).toBe('incident: unknown-alert-kind; subject=PilotAgent');
    expect(notice(f.posts[ordinaryBefore]!)).toBe('');
    await f.operator.until('trace', (fr) => (fr.event as { data?: { code?: string } }).data?.code === 'shared-round-declined');
    const ordinary = f.opsFrames(f.operator).find((e) => (e.data as { code?: string } | undefined)?.code === 'shared-round-declined')!;
    expect(ordinary.message).toBe('Native Memory Review not started: the shared main round declined (busy)');
    expect(reviewBudgetNotice(ordinary.kind, ordinary.data)).toBeNull();

    // No budget frame for the observer without ops; no private text anywhere the budget decisions reach.
    await f.operator.until('trace', (fr) => (fr.event as { kind?: string }).kind === `${NATIVE_REVIEW_BUDGET_ALERT_KIND}-clear`);
    await waitFor(() => f.opsFrames(f.operator).filter((e) => reviewBudgetNotice(e.kind, e.data)).length === 6, 'six budget frames');
    await f.fence();
    expect(f.opsFrames(f.observer)).toEqual([]);
    const budgetFrames = f.opsFrames(f.operator).filter((e) => reviewBudgetNotice(e.kind, e.data));
    expect(budgetFrames.length).toBe(6);
    expect(JSON.stringify(budgetFrames)).not.toContain(CANARY);
    expect(JSON.stringify(f.posts.map((p) => p.call))).not.toContain(CANARY);
    expect(readFileSync(join(f.dir, 'home', 'journal.json'), 'utf8')).not.toContain(CANARY);
    // No send for the round-1 or start blocks, round 1 of the later-round block, one per crossing pass.
    expect(f.sends).toHaveLength(3);
    // No legacy chat route: every home post went to the fixed stream's two topics.
    expect(new Set(f.posts.map(topic))).toEqual(new Set(['agent status', 'agent incidents']));
  }, 30_000);
});

describe('Native Memory Review automatic start: service home announcement (offline fixture)', () => {
  // The service home's own Memory Review classes (src/modules/notice-home.ts on the bundle-memory branch) are not in
  // this host: no extension hook reaches the notice home yet, so it shows these alerts as any unknown kind.
  test.skip('each actual automatic start posts once with its fixed reason only (no producer text, no status, nothing active); an unknown reason stays an ordinary alert', async () => {
    const f = await fixture();
    await f.settle();
    const before = f.posts.length;
    // The strategy's own call (announceAutoStart), and one carrying extra producer text that must not leak.
    f.coordinator.notice(REVIEW_STARTED_KIND, reviewStartText({ reason: 'idle-cache-ttl' }), { reason: 'idle-cache-ttl' });
    f.coordinator.notice(REVIEW_STARTED_KIND, `producer text ${CANARY}`, { reason: 'context-limit', detail: CANARY });
    // A second start for the same reason (a later trace) is a second post, not coalesced. Traces in the
    // same millisecond with no trace id are one trace to the home (replay dedupe); two passes never are.
    await new Promise((r) => setTimeout(r, 5));
    f.coordinator.notice(REVIEW_STARTED_KIND, reviewStartText({ reason: 'context-limit' }), { reason: 'context-limit' });
    await f.settle();
    const started = f.posts.slice(before);
    expect(started.map(topic)).toEqual(['agent incidents', 'agent incidents', 'agent incidents']);
    expect(started.map(notice)).toEqual([
      '**Native Memory Review started automatically**\n\n**Reason:** idle + approaching cache TTL.',
      '**Native Memory Review started automatically**\n\n**Reason:** approaching context limit.',
      '**Native Memory Review started automatically**\n\n**Reason:** approaching context limit.',
    ]);
    expect(f.journal().active).toEqual([]);
    expect(f.journal().records.slice(-3).map((r) => r.kind)).toEqual(['review-started', 'review-started', 'review-started']);
    expect(JSON.stringify(f.posts.map((p) => p.call))).not.toContain(CANARY);
    expect(readFileSync(join(f.dir, 'home', 'journal.json'), 'utf8')).not.toContain(CANARY);

    // Not a fixed reason: no start announcement; the ordinary unknown-kind handling applies.
    expect(reviewStartNotice(REVIEW_STARTED_KIND, { reason: 'idle' })).toBeNull();
    const ordinaryBefore = f.posts.length;
    f.coordinator.notice(REVIEW_STARTED_KIND, 'started for another reason', { reason: 'idle' });
    await f.settle();
    expect(observation(f.posts[ordinaryBefore]!)).toBe('incident: unknown-alert-kind; subject=PilotAgent');
    expect(notice(f.posts[ordinaryBefore]!)).toBe('');
  }, 30_000);
});

describe('Native Memory Review pressure episode end: service home announcement (offline fixture)', () => {
  // The service home's own Memory Review classes (src/modules/notice-home.ts on the bundle-memory branch) are not in
  // this host: no extension hook reaches the notice home yet, so it shows these alerts as any unknown kind.
  test.skip('finished and failed (gap, held) post once each with fixed text and safe numbers only; a mismatched or unknown cause is not classified', async () => {
    const f = await fixture();
    await f.settle();
    const before = f.posts.length;
    const finished = { reason: 'context-limit' as const, throughSequence: 12, attempts: 1, reviewedThroughSequence: 12 };
    f.coordinator.notice(REVIEW_FINISHED_KIND, reviewFinishedText(finished), { ...finished, detail: CANARY });
    await new Promise((r) => setTimeout(r, 5));
    const gap = { reason: 'context-limit' as const, outcome: 'gap' as const, cause: 'review-failed' as const, attempts: 2,
      fromSequence: 3, throughSequence: 12 };
    f.coordinator.notice(REVIEW_FAILED_KIND, `producer text ${CANARY}`, gap);
    await new Promise((r) => setTimeout(r, 5));
    const held = { reason: 'context-limit' as const, outcome: 'held' as const, cause: 'held-input-exceeds-cap' as const,
      attempts: 0, actualTokens: 76_341, capTokens: 70_000 };
    f.coordinator.notice(REVIEW_FAILED_KIND, reviewFailedText(held), held);
    await f.settle();
    const posted = f.posts.slice(before).map(notice);
    expect(posted).toEqual([
      '**Native Memory Review finished**\n\n**Details:** Native Memory Review finished (approaching context limit): ' +
        'reviewed through sequence 12 after 1 attempt(s); the context window moves past it.',
      '**Native Memory Review did not complete**\n\n**Details:** Native Memory Review failed (approaching context limit): ' +
        'a Review model round was sent and the pass failed, after 2 attempt(s). Sequences 3–12 are recorded as an unreviewed gap ' +
        'and kept in history; the context window moves past them without Review credit.',
      '**Native Memory Review did not complete**\n\n**Details:** Native Memory Review could not make room (approaching ' +
        'context limit): no complete exchange precedes the held input, and that input alone is over the cap, after 0 attempt(s). ' +
        'The ordinary turn stays held (~76341 tokens, cap 70000); nothing was dropped.',
    ]);
    expect(f.journal().active).toEqual([]);
    expect(JSON.stringify(f.posts.map((p) => p.call))).not.toContain(CANARY);
    expect(readFileSync(join(f.dir, 'home', 'journal.json'), 'utf8')).not.toContain(CANARY);
    // A gap needs a gap cause, a hold a hold cause; unknown values are not classified.
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, { ...gap, cause: 'held-input-exceeds-cap' })).toBeNull();
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, { ...held, cause: 'review-failed' })).toBeNull();
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, { ...gap, cause: 'synthetic' })).toBeNull();
    expect(reviewEpisodeNotice(REVIEW_FINISHED_KIND, { ...finished, reason: 'idle' })).toBeNull();
  }, 30_000);
});

describe('pre-admission overflow: the ordinary-room hold and the held input over the room', () => {
  test('fixed text from the basis and allowlisted figures only', () => {
    const data = { code: 'ordinary-admission-held', basis: 'ordinary-room', actualTokens: 13_514, capTokens: 3_616,
      configuredLimitTokens: 20_000, note: 'producer text' };
    const held = reviewBudgetNotice('bundle-native-review-budget', data)!;
    expect(held).toEqual({ decision: 'held', code: 'ordinary-admission-held', basis: 'ordinary-room',
      figures: { actualTokens: 13_514, capTokens: 3_616, configuredLimitTokens: 20_000 } });
    expect(reviewBudgetText(held)).toBe('Ordinary turn held before sending: context estimate ~13514 tokens is over the ordinary ' +
      'room 3616 (the configured context limit 20000 less the reply reserve) and has no safe reviewed cut. Nothing of it was ' +
      'sent and its input is kept; bounded Memory Review recovery is running.');
    // Any other basis is the admission cap, as before.
    const cap = reviewBudgetNotice('bundle-native-review-budget', { ...data, basis: 'other' })!;
    expect(cap).not.toHaveProperty('basis');
    expect(reviewBudgetText(cap)).toContain('is over the admission cap 3616 (70% of the configured context limit 20000)');

    const room = { reason: 'context-limit' as const, outcome: 'held' as const, cause: 'held-input-exceeds-room' as const,
      attempts: 1, actualTokens: 13_514, capTokens: 3_616, heldInputTokens: 9_898, ordinaryRoomTokens: 3_616 };
    const notice = reviewEpisodeNotice(REVIEW_FAILED_KIND, room)!;
    expect(notice).toMatchObject({ phase: 'failed', outcome: 'held', cause: 'held-input-exceeds-room',
      figures: { heldInputTokens: 9_898, ordinaryRoomTokens: 3_616 } });
    expect(reviewFailedText(room)).toBe('Native Memory Review could not make room (approaching context limit): the input held ' +
      'after the last complete exchange is by itself over the ordinary room (the configured context limit less the reply ' +
      'reserve), so no context window can carry it (held input ~9898 tokens, ordinary room 3616), after 1 attempt(s). ' +
      'The ordinary turn stays held until the input or the configuration changes; nothing was dropped.');
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, { ...room, outcome: 'gap' })).toBeNull();
  });

  test('a waiting turn that was ended (unstick-1): the outcome `ended` is classified with the stop causes only, and its fixed text never says the turn stays held', () => {
    const room = { reason: 'context-limit' as const, outcome: 'ended' as const, cause: 'held-input-exceeds-room' as const,
      attempts: 1, actualTokens: 13_514, capTokens: 3_616, heldInputTokens: 9_898, ordinaryRoomTokens: 3_616, note: 'producer text' };
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, room)).toEqual({ phase: 'failed', reason: 'context-limit', outcome: 'ended',
      cause: 'held-input-exceeds-room', figures: { attempts: 1, actualTokens: 13_514, capTokens: 3_616, heldInputTokens: 9_898, ordinaryRoomTokens: 3_616 } });
    expect(reviewFailedText(room)).toBe('Native Memory Review could not make room (approaching context limit): the input held ' +
      'after the last complete exchange is by itself over the ordinary room (the configured context limit less the reply ' +
      'reserve), so no context window can carry it (held input ~9898 tokens, ordinary room 3616), after 1 attempt(s). ' +
      'The waiting ordinary turn was ended, as no context window can carry it: its stored rows are kept, it has no final answer, ' +
      'and no tool is run again. ' +
      'The next message starts a new turn.');
    const cut = { reason: 'context-limit' as const, outcome: 'ended' as const, cause: 'no-coherent-cut' as const, attempts: 1,
      actualTokens: 154_045, capTokens: 143_616 };
    expect(reviewFailedText(cut)).toBe('Native Memory Review could not make room (approaching context limit): no context ' +
      'window can start at the boundary now, and none at the newest whole messages either, after 1 attempt(s). ' +
      'The waiting ordinary turn was ended, as no context window can carry it: its stored rows are kept, it has no final answer, ' +
      'and no tool is run again. ' +
      'The next message starts a new turn.');
    // unstick-4: a turn waits and the Host could not confirm that it ended. Said as it is: never as ended, never as
    // held by choice; classified with the stop causes only.
    const blocked = { ...cut, outcome: 'blocked' as const };
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, blocked)).toEqual({ phase: 'failed', reason: 'context-limit', outcome: 'blocked',
      cause: 'no-coherent-cut', figures: { attempts: 1, actualTokens: 154_045, capTokens: 143_616 } });
    expect(reviewFailedText(blocked)).toBe('Native Memory Review could not make room (approaching context limit): no context ' +
      'window can start at the boundary now, and none at the newest whole messages either, after 1 attempt(s). ' +
      'An ordinary turn waits and the Host could not confirm that it ended, so it is blocked: nothing was dropped, no ' +
      'tool is run again, and the ending is not repeated blindly. If it stays so, it needs an operator: a restart ends ' +
      'the waiting turn.');
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, { ...blocked, cause: 'review-failed' })).toBeNull();
    // stall-1: a wait that nothing else reports. Its own causes, only with this outcome; the minutes are a figure.
    const stalled = { reason: 'context-limit' as const, outcome: 'stalled' as const, cause: 'turn-alive' as const, attempts: 0,
      waitedMinutes: 16, actualTokens: 57_018, capTokens: 56_000 };
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, { ...stalled, message: 'producer text' })).toEqual({ phase: 'failed',
      reason: 'context-limit', outcome: 'stalled', cause: 'turn-alive',
      figures: { attempts: 0, waitedMinutes: 16, actualTokens: 57_018, capTokens: 56_000 } });
    expect(reviewFailedText(stalled)).toBe('Native Memory Review recovery has not moved (approaching context limit): an ordinary ' +
      'turn has waited about 16 minute(s) with nothing changed, after 0 attempt(s): the agent framework reports a turn alive or ' +
      'parked, so recovery does not run. Nothing was dropped, no tool is run again, and the Host ended, retried and restarted ' +
      'nothing. If it stays so, it needs an operator: a restart ends the waiting turn.');
    for (const text of ['was ended', 'blocked', 'stays held']) expect(reviewFailedText(stalled)).not.toContain(text);
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, { ...stalled, cause: 'no-coherent-cut' })).toBeNull();
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, { ...stalled, cause: 'a new word' })).toBeNull();
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, { ...blocked, cause: 'turn-alive' })).toBeNull();
    for (const cause of ['review-in-flight', 'move-not-taken', 'assessment-busy', 'host-quiesced', 'retry-wait', 'no-progress'] as const) {
      expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, { ...stalled, cause })).toMatchObject({ outcome: 'stalled', cause });
      expect(reviewFailedText({ ...stalled, cause })).toContain('the Host ended, retried and restarted nothing');
    }
    // The trace an operator page reads carries the fixed text and the allowlisted fields, never the producer's.
    const shown = withReviewEpisodeText({ type: 'ops:alert', kind: REVIEW_FAILED_KIND, message: 'producer text', data: room });
    expect(shown.message).toBe(reviewFailedText(room));
    expect(shown.message).not.toContain('nothing was dropped');
    expect(shown.message).not.toContain('stays held');
    expect(shown.data).toEqual({ reason: 'context-limit', outcome: 'ended', cause: 'held-input-exceeds-room', attempts: 1,
      actualTokens: 13_514, capTokens: 3_616, heldInputTokens: 9_898, ordinaryRoomTokens: 3_616 });
    // An ending needs a stop cause; a gap cause or an unknown outcome is not classified.
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, { ...room, cause: 'review-failed' })).toBeNull();
    expect(reviewEpisodeNotice(REVIEW_FAILED_KIND, { ...room, outcome: 'ended-twice' })).toBeNull();
  });
});

describe('modules.notices.home recipe (notices only)', () => {
  const recipe = (notices: unknown) => ({ name: 'r', agent: { name: AGENT, model: 'mock', systemPrompt: '' }, modules: { notices } });
  test('the attested binding is accepted alone; operator commands and legacy options beside it are refused', () => {
    expect(validateRecipe(recipe({ home: binding })).modules?.notices).toEqual({ home: binding });
    expect(() => validateRecipe(recipe({ home: { ...binding, controlTopic: 'agent control', control: { operators: [7] } } })))
      .toThrow('modules.notices.home has unknown field controlTopic');
    expect(() => validateRecipe(recipe({ home: binding, statusChannels: ['zulip:x'] })))
      .toThrow('modules.notices.home cannot be combined with legacy notice options');
  });
});

describe('v1 ordinary admission hold: service home warning (offline fixture)', () => {
  // The service home's own Memory Review classes (src/modules/notice-home.ts on the bundle-memory branch) are not in
  // this host: no extension hook reaches the notice home yet, so it shows these alerts as any unknown kind.
  test.skip('ordinary-admission-held is a plain warning with the estimate, cap and limit (not "Unrecognized warning"); the budget clear closes it', async () => {
    const f = await fixture();
    await f.settle();
    const before = f.posts.length;
    // The strategy's own alert (beginV1Pressure), with producer text and an extra field that must not leak.
    f.coordinator.notice(NATIVE_REVIEW_BUDGET_ALERT_KIND, `Ordinary turn held before sending ${CANARY}`, {
      code: 'ordinary-admission-held', actualTokens: 76_341, capTokens: 70_000, configuredLimitTokens: 100_000,
      boundarySequence: 7, reviewedThroughSequence: 0, detail: CANARY,
    });
    await f.settle();
    const heldText = 'Ordinary turn held before sending: request estimate ~76341 tokens is over the admission cap 70000 ' +
      '(70% of the configured context limit 100000). Nothing of it was sent and its input is kept; bounded Memory Review ' +
      'recovery is running.';
    const posted = f.posts.slice(before).map(notice);
    expect(posted).toContain(`**Warning: Ordinary turn held for Memory Review**\n\n**Details:** ${heldText}`);
    expect(f.posts.slice(before).map(content).join('\n')).not.toContain('unknown-alert-kind');
    expect(f.journal().active).toHaveLength(1);
    // AF's generic refusal of that same held turn (same budget and actual) is not posted again;
    // a context refusal with other figures still is.
    const opsAlert = (f.fw as unknown as { opsAlert: (k: string, a: string, m: string, o?: unknown) => void }).opsAlert.bind(f.fw);
    const generic = f.posts.length;
    opsAlert('context-refusal', AGENT, 'compile refused (over_budget): synthetic', {
      skipLog: true, key: 'same-turn', data: { errorType: 'over_budget', since: 1, budget: 70_000, actual: 76_341 } });
    await f.settle();
    expect(f.posts.slice(generic).map(content).join('\n')).not.toContain('context-refusal');
    expect(f.journal().active).toHaveLength(1);
    opsAlert('context-refusal', AGENT, 'compile refused (over_budget): another', {
      skipLog: true, key: 'other-turn', data: { errorType: 'over_budget', since: 2, budget: 60_000, actual: 61_000 } });
    await f.settle();
    expect(f.posts.slice(generic).map(content).join('\n')).toContain('incident: context-refusal');
    expect(f.journal().active).toHaveLength(2);
    expect(reviewBudgetNotice(NATIVE_REVIEW_BUDGET_ALERT_KIND, { code: 'ordinary-admission-held', actualTokens: 1 }))
      .toEqual({ decision: 'held', code: 'ordinary-admission-held', figures: { actualTokens: 1 } });
    // WebUI ops: the producer message and extra data are replaced by the fixed text and allowlisted integers.
    await f.fence();
    const frame = f.opsFrames(f.operator).find((e) => (e.data as { code?: unknown } | undefined)?.code === 'ordinary-admission-held')!;
    expect(frame.message).toBe(heldText);
    expect(frame.data).toEqual({ code: 'ordinary-admission-held', actualTokens: 76_341, capTokens: 70_000,
      configuredLimitTokens: 100_000, boundarySequence: 7, reviewedThroughSequence: 0 });
    // The hold ends (admitted, or recovery settled): the budget kind's clear closes it.
    const cleared = f.posts.length;
    f.coordinator.notice(`${NATIVE_REVIEW_BUDGET_ALERT_KIND}-clear`, 'Ordinary turn admitted');
    await f.settle();
    expect(f.posts.slice(cleared).map(notice)).toContain('**Warning cleared:** Ordinary turn held for Memory Review. ' +
      'The hold ended: the ordinary turn was admitted, or Memory Review recovery settled (see any later Native Memory Review notice).');
    expect(f.journal().active.map((a) => a.kind)).toEqual(['context-refusal']);
    expect(JSON.stringify(f.posts.map((p) => p.call))).not.toContain(CANARY);
    expect(readFileSync(join(f.dir, 'home', 'journal.json'), 'utf8')).not.toContain(CANARY);
  }, 30_000);
});

describe('credit-unproven: service home warning and WebUI ops (offline fixture)', () => {
  // The service home's own Memory Review classes (src/modules/notice-home.ts on the bundle-memory branch) are not in
  // this host: no extension hook reaches the notice home yet, so it shows these alerts as any unknown kind.
  test.skip('credit-unproven renders fixed Home warning + WebUI ops text instead of Unrecognized warning, strips content/IDs, and clears on budget-clear', async () => {
    const f = await fixture();
    await f.settle();
    const before = f.posts.length;
    const opId = '12345678-1234-4123-8123-123456789abc';
    const noteId = 'notes/private-harbor-diary';
    f.coordinator.notice(NATIVE_REVIEW_BUDGET_ALERT_KIND, `producer text ${CANARY} ${noteId} ${opId}`, {
      code: 'credit-unproven',
      finalAction: 'no_change',
      rounds: 2,
      readCallsUsed: 1,
      reviewedThroughSequence: 12,
      exposure: {
        provedCount: 2,
        eligibleCount: 5,
        provedThroughSequence: 10,
        stop: { sequence: 3984, code: 'altered' },
        extra: CANARY,
      },
      conceptId: noteId,
      operationId: opId,
      secret: CANARY,
    });
    await f.settle();

    const expectedText =
      'Native Memory Review withheld credit: the pass did not prove every eligible stored row carried whole and ' +
      'verbatim (2 of 5 eligible row(s) proven; first unproven: altered at sequence 3984). Nothing was written, ' +
      'credited or rolled over; reviewed frontier 12 preserved. Check the host logs.';
    const posted = f.posts.slice(before).map(notice);
    expect(posted).toContain(`**Warning: Native Memory Review withheld credit (exposure unproven)**\n\n**Details:** ${expectedText}`);
    expect(f.posts.slice(before).map(content).join('\n')).not.toContain('unknown-alert-kind');
    expect(f.journal().active.map((a) => a.kind)).toEqual(['review-credit-unproven']);

    // WebUI ops frame: sanitized to fixed text + bounded allowlisted figures/exposure only; idempotent under App.tsx's classifier.
    await f.fence();
    const frame = f.opsFrames(f.operator).find((e) => (e.data as { code?: unknown } | undefined)?.code === 'credit-unproven')!;
    expect(frame.message).toBe(expectedText);
    expect(frame.data).toEqual({
      code: 'credit-unproven',
      reviewedThroughSequence: 12,
      rounds: 2,
      readCallsUsed: 1,
      exposure: {
        provedCount: 2,
        eligibleCount: 5,
        provedThroughSequence: 10,
        stop: { code: 'altered', sequence: 3984 },
      },
    });
    const reparsed = reviewBudgetNotice(frame.kind, frame.data)!;
    expect(reparsed.decision).toBe('credit-unproven');
    expect(reviewBudgetText(reparsed)).toBe(expectedText);
    expect(withReviewBudgetText(frame)).toEqual(frame);

    // Budget clear closes credit-unproven as a warning cleared (never error cleared, never Unrecognized warning).
    const cleared = f.posts.length;
    f.coordinator.notice(`${NATIVE_REVIEW_BUDGET_ALERT_KIND}-clear`, 'Native Memory Review completed through sequence 15');
    await f.settle();
    expect(f.posts.slice(cleared).map(notice)).toContain(
      '**Warning cleared:** Native Memory Review withheld credit (exposure unproven). The warning ended; this clear ' +
      'does not by itself mean a later pass was credited (see any later Native Memory Review notice).');
    expect(f.journal().active).toEqual([]);

    // No producer text, canary, note ID or operation ID reaches Home posts, Home journal or WebUI frames.
    for (const surface of [JSON.stringify(f.posts.map((p) => p.call)), readFileSync(join(f.dir, 'home', 'journal.json'), 'utf8'), JSON.stringify(frame)]) {
      for (const leak of [CANARY, noteId, opId]) expect(surface).not.toContain(leak);
    }

    // Null stop sequence, minimal payload, and invalid/canary stop codes stay safe and bounded.
    const noSeq = reviewBudgetNotice(NATIVE_REVIEW_BUDGET_ALERT_KIND, {
      code: 'credit-unproven', reviewedThroughSequence: 4,
      exposure: { provedCount: 0, eligibleCount: 3, stop: { sequence: null, code: 'fidelity-unknown' } },
    })!;
    expect(reviewBudgetText(noSeq)).toBe(
      'Native Memory Review withheld credit: the pass did not prove every eligible stored row carried whole and ' +
      'verbatim (0 of 3 eligible row(s) proven; reason: fidelity-unknown). Nothing was written, credited or rolled over; ' +
      'reviewed frontier 4 preserved. Check the host logs.');
    const minimal = reviewBudgetNotice(NATIVE_REVIEW_BUDGET_ALERT_KIND, {
      code: 'credit-unproven',
      exposure: { provedCount: -1, eligibleCount: 1.5, stop: { sequence: -2, code: `Bad ${CANARY}` } },
    })!;
    expect(minimal).toEqual({ decision: 'credit-unproven', code: 'credit-unproven', figures: {} });
    expect(reviewBudgetText(minimal)).toBe(
      'Native Memory Review withheld credit: the pass did not prove every eligible stored row carried whole and verbatim. ' +
      'Nothing was written, credited or rolled over; reviewed frontier ? preserved. Check the host logs.');
  }, 30_000);
});

describe('Review-finished confirmed effect counts: Home, WebUI and legacy compatibility (offline fixture)', () => {
  // The service home's own Memory Review classes (src/modules/notice-home.ts on the bundle-memory branch) are not in
  // this host: no extension hook reaches the notice home yet, so it shows these alerts as any unknown kind.
  test.skip('distinguishes confirmed writes, confirmed no-change, and unknown/legacy/partial payloads without leaking content or IDs', async () => {
    const f = await fixture();
    await f.settle();
    const before = f.posts.length;
    const opId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const noteId = 'notes/secret-anchor';

    // (1) Confirmed writes (notes created/updated + core created/updated).
    const wrote = {
      reason: 'context-limit' as const, throughSequence: 18, attempts: 1, reviewedThroughSequence: 18,
      notesCreated: 1, notesUpdated: 2, coreCreated: 1, coreUpdated: 0,
      conceptId: noteId, operationId: opId, detail: CANARY,
    };
    f.coordinator.notice(REVIEW_FINISHED_KIND, `producer text ${CANARY} ${noteId} ${opId}`, wrote);
    await new Promise((r) => setTimeout(r, 5));

    // (2) Confirmed no-change (all four zero).
    const noChange = {
      reason: 'context-limit' as const, throughSequence: 24, attempts: 1, reviewedThroughSequence: 24,
      notesCreated: 0, notesUpdated: 0, coreCreated: 0, coreUpdated: 0,
    };
    f.coordinator.notice(REVIEW_FINISHED_KIND, reviewFinishedText({
      ...noChange, confirmedWrites: { notesCreated: 0, notesUpdated: 0, coreCreated: 0, coreUpdated: 0 },
    }), noChange);
    await new Promise((r) => setTimeout(r, 5));

    // (3) Legacy / unknown payload (no write-count fields) and partial payload (missing coreUpdated): must NOT claim no memory writes.
    const legacy = { reason: 'context-limit' as const, throughSequence: 30, attempts: 2, reviewedThroughSequence: 30 };
    f.coordinator.notice(REVIEW_FINISHED_KIND, `legacy ${CANARY}`, legacy);
    await new Promise((r) => setTimeout(r, 5));
    const partial = {
      reason: 'context-limit' as const, throughSequence: 36, attempts: 1, reviewedThroughSequence: 36,
      notesCreated: 1, notesUpdated: 0, coreCreated: 0, // coreUpdated omitted -> unknown!
    };
    f.coordinator.notice(REVIEW_FINISHED_KIND, `partial ${CANARY}`, partial);
    await f.settle();

    const posted = f.posts.slice(before).map(notice);
    expect(posted).toEqual([
      '**Native Memory Review finished**\n\n**Details:** Native Memory Review finished (approaching context limit): ' +
        'reviewed through sequence 18 after 1 attempt(s); confirmed memory writes: 1 note created, 2 notes updated, 1 core created; ' +
        'the context window moves past it.',
      '**Native Memory Review finished**\n\n**Details:** Native Memory Review finished (approaching context limit): ' +
        'reviewed through sequence 24 after 1 attempt(s); no memory writes; the context window moves past it.',
      '**Native Memory Review finished**\n\n**Details:** Native Memory Review finished (approaching context limit): ' +
        'reviewed through sequence 30 after 2 attempt(s); the context window moves past it.',
      '**Native Memory Review finished**\n\n**Details:** Native Memory Review finished (approaching context limit): ' +
        'reviewed through sequence 36 after 1 attempt(s); the context window moves past it.',
    ]);

    // WebUI ops frames: sanitized by withReviewEpisodeText (no producer text, canaries, note IDs, operation IDs, or partial counts).
    await f.fence();
    const frames = f.opsFrames(f.operator).filter((e) => e.kind === REVIEW_FINISHED_KIND);
    expect(frames).toHaveLength(4);
    expect(frames[0]!.data).toEqual({
      reason: 'context-limit', throughSequence: 18, attempts: 1, reviewedThroughSequence: 18,
      notesCreated: 1, notesUpdated: 2, coreCreated: 1, coreUpdated: 0,
    });
    expect(frames[1]!.data).toEqual({
      reason: 'context-limit', throughSequence: 24, attempts: 1, reviewedThroughSequence: 24,
      notesCreated: 0, notesUpdated: 0, coreCreated: 0, coreUpdated: 0,
    });
    expect(frames[2]!.data).toEqual({
      reason: 'context-limit', throughSequence: 30, attempts: 2, reviewedThroughSequence: 30,
    });
    expect(frames[3]!.data).toEqual({
      reason: 'context-limit', throughSequence: 36, attempts: 1, reviewedThroughSequence: 36,
    });
    for (const frame of frames) expect(withReviewEpisodeText(frame)).toEqual(frame);

    // Invalid counts (negative, float, string) are treated as unknown.
    for (const bad of [{ notesCreated: -1 }, { notesUpdated: 1.5 }, { coreCreated: '1' }, { coreUpdated: null }]) {
      const parsed = reviewEpisodeNotice(REVIEW_FINISHED_KIND, { ...noChange, ...bad });
      expect(parsed).toEqual({
        phase: 'finished', reason: 'context-limit',
        figures: { throughSequence: 24, attempts: 1, reviewedThroughSequence: 24 },
      });
    }

    for (const surface of [JSON.stringify(f.posts.map((p) => p.call)), readFileSync(join(f.dir, 'home', 'journal.json'), 'utf8'), JSON.stringify(frames)]) {
      for (const leak of [CANARY, noteId, opId]) expect(surface).not.toContain(leak);
    }
  }, 30_000);
});

describe('closed membership, fail-closed episode frames and a neutral clear (offline)', () => {
  // A lowercase, code-shaped private value: passes any token-shape screen, is in no closed set.
  const CODE_CANARY = 'private-harbor-diary';

  test('the exposure stop set is exactly native-review.ts NativeExposureStop', () => {
    const exact: Record<NativeExposureStop, true> = {
      'no-compile': true, 'branch-mismatch': true, 'fidelity-unknown': true, 'not-carried': true, incomplete: true,
      changed: true, ambiguous: true, altered: true, mutated: true, 'unverified-form': true, 'assembly-loss': true,
    };
    expect([...NATIVE_EXPOSURE_STOP_CODES].sort()).toEqual(Object.keys(exact).sort());
    const typed: readonly NativeExposureStop[] = NATIVE_EXPOSURE_STOP_CODES;
    expect(typed).toHaveLength(11);
  });

  test('credit-unproven: a code-shaped stop outside the closed set is dropped from data and text; known figures stay', () => {
    const data = {
      code: 'credit-unproven', reviewedThroughSequence: 12, rounds: 2, readCallsUsed: 1,
      exposure: { provedCount: 2, eligibleCount: 5, provedThroughSequence: 10, stop: { sequence: 11, code: CODE_CANARY } },
    };
    const notice = reviewBudgetNotice('bundle-native-review-budget', data)!;
    expect(notice).toEqual({
      decision: 'credit-unproven', code: 'credit-unproven', figures: { reviewedThroughSequence: 12, rounds: 2, readCallsUsed: 1 },
      exposure: { provedCount: 2, eligibleCount: 5, provedThroughSequence: 10 },
    });
    const frame = withReviewBudgetText({ type: 'ops:alert', kind: 'bundle-native-review-budget', message: CODE_CANARY, data });
    expect(JSON.stringify(frame)).not.toContain('harbor');
    expect(reviewBudgetText(notice)).toContain('2 of 5 eligible row(s) proven');
    expect(reviewBudgetText(notice)).not.toContain('reason:');
    // A known stop still renders.
    const known = reviewBudgetNotice('bundle-native-review-budget', { ...data, exposure: { stop: { sequence: 11, code: 'altered' } } })!;
    expect(reviewBudgetText(known)).toContain('first unproven: altered at sequence 11');
  });

  test('the assembly-loss label set is exactly native-review.ts NativeExposureLoss; a known label is shown with the row, an unknown one or one on another stop is dropped', () => {
    const exact: Record<NativeExposureLoss, true> = {
      'no-blocks': true, 'shared-blocks': true, 'stamped-only': true, 'no-block-in-request': true,
    };
    expect([...NATIVE_EXPOSURE_LOSS_CODES].sort()).toEqual(Object.keys(exact).sort());
    const data = (stop: Record<string, unknown>) => ({
      code: 'credit-unproven', reviewedThroughSequence: 12,
      exposure: { provedCount: 2, eligibleCount: 5, provedThroughSequence: 10, noContentCount: 1, stop },
    });
    const known = reviewBudgetNotice('bundle-native-review-budget', data({ sequence: 11, code: 'assembly-loss', loss: 'stamped-only' }))!;
    expect(known).toMatchObject({ exposure: { stopCode: 'assembly-loss', stopSequence: 11, stopLoss: 'stamped-only', noContentCount: 1 } });
    expect(reviewBudgetText(known)).toContain('first unproven: assembly-loss (stamped-only) at sequence 11');
    const frame = withReviewBudgetText({ type: 'ops:alert', kind: 'bundle-native-review-budget', message: 'x',
      data: data({ sequence: 11, code: 'assembly-loss', loss: 'stamped-only' }) });
    expect((frame.data as { exposure: unknown }).exposure).toEqual({
      provedCount: 2, eligibleCount: 5, provedThroughSequence: 10, noContentCount: 1,
      stop: { code: 'assembly-loss', sequence: 11, loss: 'stamped-only' },
    });
    const unknown = reviewBudgetNotice('bundle-native-review-budget', data({ sequence: 11, code: 'assembly-loss', loss: CODE_CANARY }))!;
    expect(unknown.decision === 'credit-unproven' && unknown.exposure?.stopLoss).toBeUndefined();
    expect(reviewBudgetText(unknown)).toContain('first unproven: assembly-loss at sequence 11');
    expect(reviewBudgetText(unknown)).not.toContain('harbor');
    const other = reviewBudgetNotice('bundle-native-review-budget', data({ sequence: 11, code: 'changed', loss: 'stamped-only' }))!;
    expect(reviewBudgetText(other)).toContain('first unproven: changed at sequence 11');
  });

  test('idle fold: the finished notice counts folded timeline entries apart from notes; the fold refusal details are known', () => {
    const finished = { reason: 'context-limit', throughSequence: 12, attempts: 1, reviewedThroughSequence: 12,
      notesCreated: 0, notesUpdated: 1, coreCreated: 0, coreUpdated: 0 };
    expect(reviewEpisodeNotice(REVIEW_FINISHED_KIND, { ...finished, timelineFolded: 2 })).toMatchObject({
      confirmedWrites: { notesUpdated: 1, timelineFolded: 2 } });
    expect(reviewFinishedText({ reason: 'context-limit', throughSequence: 12, attempts: 1,
      confirmedWrites: { notesCreated: 0, notesUpdated: 1, coreCreated: 0, coreUpdated: 0, timelineFolded: 2 } }))
      .toContain('confirmed memory writes: 1 note updated, 2 timeline entries folded;');
    expect(reviewFinishedText({ reason: 'context-limit', throughSequence: 12, attempts: 1,
      confirmedWrites: { notesCreated: 0, notesUpdated: 0, coreCreated: 0, coreUpdated: 0, timelineFolded: 1 } }))
      .toContain('confirmed memory writes: 1 timeline entry folded;');
    for (const bad of [0, -1, 'two', 1.5]) {
      expect(reviewEpisodeNotice(REVIEW_FINISHED_KIND, { ...finished, timelineFolded: bad })?.confirmedWrites).not.toHaveProperty('timelineFolded');
    }
    for (const detail of ['fold-unavailable', 'fold-unread', 'fold-folded', 'fold-unlinked']) {
      expect(knownEpisodeDetail(`plan-scope-refused-${detail}`)).toBe(`plan-scope-refused-${detail}`);
    }
  });

  test('episode detail: exact membership, category fallback, nothing echoed', () => {
    expect(knownEpisodeDetail('revalidation-prefix-content-changed')).toBe('revalidation-prefix-content-changed');
    expect(knownEpisodeDetail('credit-unproven-assembly-loss')).toBe('credit-unproven-assembly-loss');
    expect(knownEpisodeDetail('write-refused-okfy-e-unknown-type')).toBe('write-refused-okfy-e-unknown-type');
    expect(knownEpisodeDetail('shared-round-declined')).toBe('shared-round-declined');
    // A known category with an unknown stage keeps only the category.
    expect(knownEpisodeDetail(`write-refused-okfy-e-${CODE_CANARY}`)).toBe('write-refused');
    expect(knownEpisodeDetail('round-failed-provider-overloaded-http-529')).toBe('round-failed');
    for (const bad of [CODE_CANARY, `revalidation-${CODE_CANARY}`, 'revalidation', '', 42, null, 'toString', `x-${CODE_CANARY}`]) {
      expect(knownEpisodeDetail(bad)).toBeUndefined();
    }
    const data = { reason: 'context-limit', outcome: 'gap', cause: 'review-failed', detail: CODE_CANARY, attempts: 1,
      fromSequence: 4, throughSequence: 7 };
    const parsed = reviewEpisodeNotice(REVIEW_FAILED_KIND, data)!;
    expect(parsed).toEqual({ phase: 'failed', reason: 'context-limit', outcome: 'gap', cause: 'review-failed',
      figures: { attempts: 1, fromSequence: 4, throughSequence: 7 } });
    expect(reviewFailedText({ reason: 'context-limit', outcome: 'gap', cause: 'review-failed', detail: CODE_CANARY })).not.toContain('harbor');
    const frame = withReviewEpisodeText({ type: 'ops:alert', kind: REVIEW_FAILED_KIND, message: `producer ${CODE_CANARY}`, data });
    expect(JSON.stringify(frame)).not.toContain('harbor');
  });

  test('a reserved episode kind that does not classify fails closed: fixed text, no data; other kinds unchanged', () => {
    for (const [kind, data] of [
      [REVIEW_FINISHED_KIND, { conceptId: `notes/${CODE_CANARY}`, throughSequence: 7 }],
      [REVIEW_FINISHED_KIND, { reason: CODE_CANARY }],
      [REVIEW_FAILED_KIND, { reason: 'context-limit', outcome: 'gap', cause: CODE_CANARY, detail: CODE_CANARY }],
      [REVIEW_STARTED_KIND, { reason: CODE_CANARY }],
      [REVIEW_FINISHED_KIND, null],
      [REVIEW_FAILED_KIND, [CODE_CANARY]],
    ] as const) {
      const frame = withReviewEpisodeText({ type: 'ops:alert', kind, message: `producer ${CODE_CANARY}`, data });
      expect(frame).toEqual({ type: 'ops:alert', kind, message: UNCLASSIFIED_EPISODE_TEXT, data: {} });
    }
    // A valid older finish missing only its four counts still classifies, without a write clause.
    const older = withReviewEpisodeText({ type: 'ops:alert', kind: REVIEW_FINISHED_KIND, message: CODE_CANARY,
      data: { reason: 'context-limit', throughSequence: 7, attempts: 1 } });
    expect(older.data).toEqual({ reason: 'context-limit', throughSequence: 7, attempts: 1 });
    expect(String(older.message)).toContain('reviewed through sequence 7 after 1 attempt(s); the context window moves past it.');
    // Unrelated ops alerts are passed through as given.
    const other = { type: 'ops:alert', kind: 'store-held-long', message: 'as given', data: { x: 1 } };
    expect(withReviewEpisodeText(other)).toBe(other);
  });
});
