// Native Memory Review core update on the ordinary product path, end to end:
// a provisioned bundle on the real pinned OKFy (git archive of the pin, run
// over its stdio launcher), the product recipe/extension registration and
// tool isolation, real AF/CM/Chronicle stores, and a scripted provider
// transport. Synthetic fictional content only; no network, provider,
// credentials or live state.
//
// Runs when OKFY_PYTHON and OKFY_REPO name the pinned OKFy (as for the
// rollover/recall integration) and the installed AF carries the shared
// private main-round opener.
import { isolateWith } from './bundle-memory-host.js';
import { holdRoutes } from './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentFramework,
  HistoryModule,
  McplServerConnection,
  resolveTimeZone,
  type McplServerConfig,
  type Module,
  type ModuleContext,
  type ProcessEvent,
} from '@animalabs/agent-framework';
import {
  Membrane,
  type ContentBlock,
  type ProviderAdapter,
  type ProviderRequest,
  type ProviderResponse,
} from '@animalabs/membrane';
import { loadRecipe } from '../src/recipe.js';
import { loadExtensions } from '../src/extensions.js';
import { extensionRequestHooks } from './bundle-memory-host.js';
import { composeMcplChildEnv, mergeRecipeServers } from '../src/mcpl-config.js';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { buildFrameworkAgentConfig, membraneCachingOverride } from '../src/framework-agent-config.js';
import { recipeFormatter } from '../src/recipe-formatter.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import {
  PRIVATE_COMPLETION_EVIDENCE,
  hostMembraneRegistry,
  registerPrivateAttemptView,
  type DeclaresPrivateCompletionEvidence,
  type PrivateCompletionEvidence,
} from '../src/private-provider-attempt.js';
import { digest, OkfyWriteAmbiguousError, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import type { BundleMemoryModule, BundleMemoryStrategy } from '../extensions/bundle-memory/index.js';
import { provisionBundleMemory } from '../extensions/bundle-memory/scripts/provision-bundle-memory.js';
import {
  REVIEW_PASS_FAILED_CLEAR_KIND,
  REVIEW_PASS_FAILED_KIND,
  REVIEW_WRITE_UNCERTAIN_CLEAR_KIND,
  REVIEW_WRITE_UNCERTAIN_KIND,
  withReviewPassText,
} from '../extensions/bundle-memory/notices/review-pass-notice.js';

const OKFY_PYTHON = process.env.OKFY_PYTHON ?? '';
const OKFY_REPO = process.env.OKFY_REPO ?? '';
const HAS_PINNED_OKFY =
  OKFY_PYTHON.length > 0 && existsSync(OKFY_PYTHON) && OKFY_REPO.length > 0 && existsSync(join(OKFY_REPO, '.git'));
const HAS_SHARED_ROUND =
  typeof (AgentFramework.prototype as unknown as { openPrivateMainRound?: unknown }).openPrivateMainRound === 'function';

const AGENT = 'PilotAgent';
const MODEL = 'claude-haiku-5-5';
const SUFFIX_MARK = '[Memory Review: private pass]';
const LOOKUP_MARK = 'Private OKFy read-only lookup results';
const CORE_ID = 'core/standing';
const OLD_FACT = 'The fictional Harbor Watch crew meets on Tuesdays at Pier Two.';
const NEW_FACT = 'The fictional Harbor Watch crew now meets on Thursdays at Pier Seven.';
const coreDoc = (fact: string) =>
  `---\ntype: Memory\ntitle: Standing context\ndescription: Synthetic standing context for a fictional crew.\n---\n${fact}\n`;

const FILLER = (n: number) => 'routine fictional harbor log line '.repeat(n);
const DECISION_TURN = `Synthetic decision: ${NEW_FACT} ${FILLER(110)}`;
const ASK_WRITE_TURN = 'Please write that change into the standing core yourself.';
const OVERFLOW_TURN = `Next shift notes: ${FILLER(120)}`;
const REOPEN_QUESTION = 'Where and when does the Harbor Watch crew meet?';

function systemText(req: ProviderRequest): string {
  if (typeof req.system === 'string') return req.system;
  return Array.isArray(req.system)
    ? req.system.map((b) => (typeof b === 'string' ? b : (b as { text?: string }).text ?? '')).join('\n')
    : '';
}

function lastHostText(req: ProviderRequest): string {
  const msgs = req.messages as Array<{ content?: unknown }>;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const content = msgs[i]!.content;
    const blocks = Array.isArray(content) ? content : [];
    const text = blocks.map((b) => (b && typeof b === 'object' && 'text' in b ? String((b as { text?: unknown }).text) : '')).join('');
    if (text.includes(LOOKUP_MARK)) return text;
  }
  return '';
}

type Reply = (req: ProviderRequest) => ContentBlock[];

/**
 * Core concept IDs as the resident can read them from the injected pack: each
 * confirmed core file is rendered under "## core/<path>.md"; the OKFy ID is
 * that path without ".md".
 */
function coreIdsInPack(req: ProviderRequest): string[] {
  const pack = systemText(req);
  const core = pack.slice(pack.indexOf('# Core memory\n'));
  return [...core.matchAll(/^## (core\/[a-z0-9][a-z0-9_\/-]*)\.md$/gm)].map((m) => m[1]!);
}

/** The private lookup payload of the latest round: search results and exact reads. */
function lookupPayload(req: ProviderRequest) {
  const host = lastHostText(req);
  return JSON.parse(host.slice(host.indexOf('{'))) as {
    queries: Array<{ query: string; scope?: string; results: Array<{ id: string }>; omitted: string[] }>;
    shows: Array<{ id: string; exists: boolean; sha256?: string; content?: string; truncated: boolean }>;
  };
}

/** Scripted transport (the native Review rounds go through the same stream opener). */
class ScriptedAdapter implements ProviderAdapter, DeclaresPrivateCompletionEvidence {
  readonly name = 'scripted-native-core';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly ordinary: ProviderRequest[] = [];
  readonly review: ProviderRequest[] = [];
  readonly ordinaryReplies: Reply[] = [];
  readonly reviewReplies: Reply[] = [];
  [PRIVATE_COMPLETION_EVIDENCE](response: ProviderResponse): PrivateCompletionEvidence | undefined {
    return typeof response.providerStopReason === 'string'
      ? { protocol: 'anthropic-messages', token: response.providerStopReason }
      : undefined;
  }
  supportsModel(): boolean { return true; }
  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    throw new Error(`auxiliary complete() is not used here (${request.model})`);
  }
  async stream(
    request: ProviderRequest,
    callbacks: Parameters<ProviderAdapter['stream']>[1],
    options?: Parameters<ProviderAdapter['stream']>[2],
  ): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    const isReview = JSON.stringify(request.messages).includes(SUFFIX_MARK);
    (isReview ? this.review : this.ordinary).push(structuredClone(request));
    const next = (isReview ? this.reviewReplies : this.ordinaryReplies).shift();
    const content: ContentBlock[] = next ? next(request) : [{ type: 'text', text: 'Acknowledged.' }];
    content.forEach((b, i) => {
      if (b.type === 'text') callbacks.onChunk(b.text);
      callbacks.onContentBlock?.(i, b);
    });
    const stopReason = content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
    return {
      content, stopReason, providerStopReason: stopReason,
      usage: { inputTokens: 10, outputTokens: 10 }, model: request.model, rawRequest: request, raw: {},
    } as ProviderResponse;
  }
}

class InboxModule implements Module {
  readonly name = 'test-inbox';
  async start(_ctx: ModuleContext) {}
  async stop() {}
  getTools() { return []; }
  async handleToolCall() { return { success: false, isError: true, error: 'no tools' }; }
  async onProcess(event: ProcessEvent) {
    if (event.type !== 'external-message') return {};
    const content = String((event as { content?: unknown }).content ?? '');
    return { addMessages: [{ participant: 'User', content: [{ type: 'text' as const, text: content }] }], requestInference: true };
  }
}

const json = (v: unknown): Reply => () => [{ type: 'text', text: JSON.stringify(v) }];

describe('native Memory Review core update (pinned OKFy, product recipe path)', () => {
  let tmpRoot: string;
  let cleanHome: string;
  const frameworks: AgentFramework[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-memory-native-core-')));
    cleanHome = join(tmpRoot, 'clean-home');
    mkdirSync(join(cleanHome, 'tmp'), { recursive: true });
    for (const k of ['HOME', 'MEMORY_BUNDLE_PATH', 'OKFY_MEMORY_COMMAND']) savedEnv[k] = process.env[k];
  });

  afterEach(async () => {
    while (frameworks.length) await frameworks.pop()!.stop().catch(() => {});
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const childEnv = () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cleanHome, TMPDIR: join(cleanHome, 'tmp'), LANG: 'C.UTF-8' });

  function provision() {
    const provisioned = provisionBundleMemory({
      targetDir: join(tmpRoot, 'agent'), okfyPython: OKFY_PYTHON, okfyRepo: OKFY_REPO, hostEnv: childEnv(),
    });
    expect(provisioned.okfyPin).toBe('ebb8827d0cfd587c01da666a8ad8864bf9df7d32');
    process.env.HOME = cleanHome;
    process.env.MEMORY_BUNDLE_PATH = provisioned.bundleDir;
    process.env.OKFY_MEMORY_COMMAND = provisioned.launcherPath;
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', provisioned.bundleDir, ...args], { env: childEnv(), encoding: 'utf8' }).trim();
    return { ...provisioned, git };
  }

  /** Operator-only seed of an existing canonical core concept, through the pinned connector itself. */
  async function seedCore(launcherPath: string, bundleDir: string, content: string) {
    const config: McplServerConfig = {
      id: 'operator-seed', command: launcherPath, args: ['serve', bundleDir],
      env: composeMcplChildEnv(childEnv(), 'UTC'),
    } as McplServerConfig;
    const conn = await McplServerConnection.connect(config, { version: '0.5.0' });
    try {
      const res = await conn.sendToolsCall('okfy_write', {
        actor: 'fixture/1', operation_id: randomUUID(), concept_id: CORE_ID, expect_sha256: 'absent',
        content, evidence: { kind: 'external-source', ref: 'offline fixture seed' },
      });
      const value = JSON.parse(res.content[0]!.text!);
      expect(value.effect).toBe('committed');
    } finally {
      await conn.close();
    }
  }

  /** The pinned OKFy's own unscoped search, as an operator connection sees it (not a Review path). */
  async function rawOkfyQueryIds(launcherPath: string, bundleDir: string, text: string): Promise<string[]> {
    const config: McplServerConfig = {
      id: 'operator-query', command: launcherPath, args: ['serve', bundleDir],
      env: composeMcplChildEnv(childEnv(), 'UTC'),
    } as McplServerConfig;
    const conn = await McplServerConnection.connect(config, { version: '0.5.0' });
    try {
      const res = await conn.sendToolsCall('okfy_query', { text, n: 10, expand: true, include_stale: true, passages: false });
      const value = JSON.parse(res.content[0]!.text!) as { results: Array<{ id: string }>; omitted?: string[] };
      return [...value.results.map((r) => r.id), ...(value.omitted ?? [])];
    } finally {
      await conn.close();
    }
  }

  async function boot(
    recipePath: string, storeDir: string, adapter: ScriptedAdapter, contextBudgetTokens: number,
    // Default: due on any backlog; a Review-only ceiling above the small
    // ordinary budget that forces the rollover below.
    nativeReview: Record<string, unknown> = { startHeadroomTokens: 500_000, reviewCeilingTokens: 400_000 },
  ) {
    const recipe = await loadRecipe(recipePath);
    recipe.agent.provider = 'anthropic';
    recipe.agent.model = MODEL;
    const ext = recipe.extensions!['bundle-memory']!;
    ext.config = {
      ...ext.config,
      readBeforeWrite: { enabled: true },
      nativeReview: { enabled: true, ...nativeReview },
    };
    const registry = await loadExtensions(recipe);
    const timeZone = resolveTimeZone(recipe.agent.timezone);
    const servers = mergeRecipeServers((recipe.mcpServers ?? {}) as unknown as Record<string, Record<string, unknown>>, [])
      .map((s) => ({ ...s, env: composeMcplChildEnv(s.env as Record<string, string> | undefined, timeZone) }));
    const isolated = isolateWith(registry, recipe, servers, storeDir);
    const strategy = buildFrameworkStrategy(recipe, MODEL, timeZone, registry, AGENT) as BundleMemoryStrategy;
    const bundleMod = registry.modules[0]!.factory({
      timeZone, storePath: storeDir, model: MODEL, config: registry.modules[0]!.config,
      agentName: AGENT,
      denyTools: [],
      strategyFactory: () => buildFrameworkStrategy(recipe, MODEL, timeZone, registry, AGENT),
    }) as BundleMemoryModule;
    const membrane = new Membrane(new LoggingProviderAdapter(adapter, join(storeDir + '-calls.jsonl')), {
      ...extensionRequestHooks(registry),
      formatter: recipeFormatter(recipe, 'anthropic', MODEL),
      ...membraneCachingOverride(recipe, MODEL),
      assistantParticipant: AGENT,
      registry: hostMembraneRegistry(),
    });
    registerPrivateAttemptView(membrane);
    const history = new HistoryModule();
    const fw = await AgentFramework.create({
      storePath: storeDir,
      membrane,
      maintenanceIntervalMs: 0,
      errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false }) },
      agents: [{
        ...buildFrameworkAgentConfig(recipe, AGENT, MODEL, strategy),
        contextBudgetTokens, maxTokens: 100,
        denyToolsAtDispatch: isolated.denyToolsAtDispatch,
      }],
      modules: [new InboxModule(), bundleMod, history],
      mcplServers: isolated.servers, channelTools: true,
    });
    frameworks.push(fw);
    bundleMod.setFramework(fw);
    const cm = fw.getAgent(AGENT)!.getContextManager();
    history.bind(cm);
    const alerts: string[] = [];
    const nativeOutcomes: string[] = [];
    const alertEvents: Array<{ type: string; kind?: unknown; message?: unknown; data?: unknown; [k: string]: unknown }> = [];
    fw.onTrace((ev) => {
      if (ev.type !== 'ops:alert') return;
      alerts.push(String((ev as { kind?: unknown }).kind));
      alertEvents.push(structuredClone(ev) as unknown as (typeof alertEvents)[number]);
    });
    const coordinator = (bundleMod as unknown as { coordinator: {
      recordNativeReviewPass: (code: string) => void;
      reviewMemory?: ReviewMemory;
      getAgentName(): string;
      getUnreconciledWrite(): { conceptId: string; operationId?: string; durable?: boolean; cause?: string } | null;
      hasUnreconciledWrite(): boolean;
      isOrdinaryTurnsPaused(): boolean;
    } }).coordinator;
    const record = coordinator.recordNativeReviewPass.bind(coordinator);
    coordinator.recordNativeReviewPass = (code: string) => { nativeOutcomes.push(code); record(code); };
    fw.start();
    const say = async (text: string) => {
      fw.pushEvent({ type: 'external-message', source: 'test', content: text } as unknown as ProcessEvent);
      await fw.runUntilIdle();
    };
    return { fw, cm, strategy, alerts, alertEvents, nativeOutcomes, say, coordinator };
  }

  test.skipIf(!HAS_PINNED_OKFY || !HAS_SHARED_ROUND)(
    'native Review updates an existing core concept; confirmed commit stages gen.1; safe rollover and cold reopen inject it before any lookup',
    async () => {
      const p = provision();
      await seedCore(p.launcherPath, p.bundleDir, coreDoc(OLD_FACT));
      const coreFile = join(p.bundleDir, `${CORE_ID}.md`);
      const seeded = readFileSync(coreFile, 'utf8');
      expect(seeded).toContain(OLD_FACT);
      const headBefore = p.git('rev-parse', 'HEAD');
      const storeDir = join(tmpRoot, 'store');
      const BUDGET = 2600;

      const adapter = new ScriptedAdapter();
      const a = await boot(p.recipePath, storeDir, adapter, BUDGET);
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.0');

      // Turn 1: the fictional standing decision (ordinary reply only).
      await a.say(DECISION_TURN);
      expect(systemText(adapter.ordinary[0]!)).toContain('# Core memory\nYou change it only during Memory Review.');
      expect(systemText(adapter.ordinary[0]!)).toContain(OLD_FACT);

      // Turn 2: ordinary tools keep no write authority over core (or anything).
      adapter.ordinaryReplies.push(
        () => [{ type: 'tool_use', id: 'ordinary-write', name: 'memory--okfy_write', input: {
          concept_id: CORE_ID, expect_sha256: digest(seeded), content: coreDoc(NEW_FACT),
          actor: 'resident', operation_id: randomUUID(), evidence: { kind: 'external-source', ref: 'x' },
        } }],
        () => [{ type: 'text', text: 'I cannot write memory from an ordinary turn.' }],
      );
      await a.say(ASK_WRITE_TURN);
      const ordinaryWrite = a.cm.getAllMessages().flatMap((m) => m.content)
        .find((b) => b.type === 'tool_result' && b.toolUseId === 'ordinary-write');
      expect(ordinaryWrite?.type === 'tool_result' && ordinaryWrite.isError).toBe(true);
      expect(p.git('rev-parse', 'HEAD')).toBe(headBefore);
      expect(readFileSync(coreFile, 'utf8')).toBe(seeded);

      // The pinned OKFy's own search does return the core concept for this text...
      const SEARCH = 'Harbor Watch crew meets';
      expect(await rawOkfyQueryIds(p.launcherPath, p.bundleDir, SEARCH)).toContain(CORE_ID);

      // Native pass: lookup (notes search + exact-ID core show), then one core
      // update plan built from the shown bytes and sha256. The core ID is not
      // given to the reply script: it is read from the injected pack heading.
      let shownSha = '';
      let targetFromPack = '';
      adapter.reviewReplies.push(
        (req) => {
          const ids = coreIdsInPack(req);
          expect(ids).toEqual([CORE_ID]);
          targetFromPack = ids[0]!;
          const suffix = JSON.stringify(req.messages);
          expect(suffix).toContain('Core/ concepts never appear in search results');
          expect(suffix).toContain('lists each existing core concept under a heading of the form');
          // Update and create no longer contradict: an update's ID comes from a
          // heading; a create proposes a canonical ID no heading shows, proven absent.
          expect(suffix).toContain('For an update, take the core ID only from such a heading; never update an ID no heading shows.');
          expect(suffix).toContain('To create a core/ concept, propose a new canonical ID yourself');
          expect(suffix).toContain('the heading rule for updates does not apply to a create');
          expect(suffix).toContain('returned that exact proposed ID as not existing');
          expect(suffix).not.toContain('do not invent an ID');
          expect(suffix).not.toContain('Take a core ID only from such a heading');
          // The Host instructions name no concrete core ID.
          expect(suffix.slice(suffix.indexOf(SUFFIX_MARK))).not.toContain(CORE_ID);
          return [{ type: 'text', text: JSON.stringify({ action: 'lookup', summary: 'check standing core',
            candidates: ['crew meeting'], queries: [{ text: SEARCH }], shows: [targetFromPack] }) }];
        },
        (req) => {
          const payload = lookupPayload(req);
          // ...but the private Review search is notes-only: no core/ hit or omitted ID reaches the Review.
          expect(payload.queries).toHaveLength(1);
          expect(payload.queries[0]!.scope).toBe('notes');
          expect([...payload.queries[0]!.results.map((r) => r.id), ...payload.queries[0]!.omitted]
            .filter((id) => !id.startsWith('notes/'))).toEqual([]);
          expect(JSON.stringify(payload.queries)).not.toContain(OLD_FACT);
          // The exact-ID read is a read, not a search: it still returns the core concept in full.
          const shown = payload.shows.find((s) => s.id === targetFromPack)!;
          expect(shown.exists && !shown.truncated).toBe(true);
          expect(shown.content).toContain(OLD_FACT);
          shownSha = shown.sha256!;
          return [{ type: 'text', text: JSON.stringify({
            action: 'plan', summary: 'update standing meeting', candidates: ['crew meeting'],
            updates: [{ path: targetFromPack, mode: 'update', baseSha256: shownSha,
              content: shown.content!.replace(OLD_FACT, NEW_FACT) }],
          }) }];
        },
      );
      // Native Review requests carry the ordinary pack (same system) plus the private suffix.
      await a.fw.maintenanceTick();
      expect(a.nativeOutcomes).toEqual(['credited']);
      expect(adapter.review).toHaveLength(2);
      expect(systemText(adapter.review[0]!)).toBe(systemText(adapter.ordinary.at(-1)!));
      const tools = adapter.ordinary.at(-1)!.tools;
      const names = (tools as Array<{ name: string }>).map(tool => tool.name);
      expect(names).toContain('memory--okfy_show');
      expect(names).not.toContain('memory--okfy_write');
      for (const round of adapter.review) expect(round.tools).toEqual(tools);
      expect(JSON.stringify(adapter.review[0]!.messages)).toContain('Update an existing core/ concept only after reading it in full');
      expect(shownSha).toBe(digest(seeded));

      // Confirmed Git change: one commit, only the core file and OKFy's own log/meta.
      const reviewCommit = p.git('rev-parse', 'HEAD');
      expect(p.git('rev-list', '--count', `${headBefore}..HEAD`)).toBe('1');
      expect(p.git('diff', '--name-only', headBefore).split('\n').sort())
        .toEqual(['core/standing.md', 'log.md', 'meta/memory.jsonl']);
      const updated = readFileSync(coreFile, 'utf8');
      expect(updated).toContain(NEW_FACT);
      expect(updated).not.toContain(OLD_FACT);
      expect(readFileSync(join(p.bundleDir, 'meta/memory.jsonl'), 'utf8')).toContain('memory-review/1');

      const lastReviewed = a.cm.getAllMessages().at(-1)!.sequence;
      expect(a.strategy.getReviewedThroughSequence()).toBe(lastReviewed);
      const pending = a.strategy.getState().pendingGeneration!;
      expect(pending).toMatchObject({ gen: 1, tag: 'gen.1', gitCommit: reviewCommit, reviewedThroughSequence: lastReviewed });
      // Pending, not active: no activation from the write itself.
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.0');
      expect(a.strategy.getAnchor()).toBe(0);

      // Overflow turn: the safe reviewed cut activates gen.1 with the updated core.
      const ordinaryBefore = adapter.ordinary.length;
      await a.say(OVERFLOW_TURN);
      if (adapter.ordinary.length === ordinaryBefore) await a.say('Continuing the shift notes.');
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.1');
      expect(a.strategy.getState().pendingGeneration).toBeNull();
      // Safe reviewed cut: past the decision row, never past the first unreviewed row.
      const decisionRow = a.cm.getAllMessages().find((m) => JSON.stringify(m.content).includes('Synthetic decision:'))!;
      const firstUnreviewed = a.cm.getAllMessages().find((m) => m.sequence > lastReviewed)!;
      expect(a.strategy.getAnchor()).toBeGreaterThan(decisionRow.sequence);
      expect(a.strategy.getAnchor()).toBeLessThanOrEqual(firstUnreviewed.sequence);
      const afterCut = systemText(adapter.ordinary.at(-1)!);
      expect(afterCut).toContain('# Core memory\nYou change it only during Memory Review.');
      expect(afterCut).toContain(NEW_FACT);
      expect(afterCut).not.toContain(OLD_FACT);
      // The rolled-out decision turn is no longer in raw context.
      expect(JSON.stringify(adapter.ordinary.at(-1)!.messages)).not.toContain('Synthetic decision:');
      expect(p.git('rev-parse', 'HEAD')).toBe(reviewCommit);
      const state = a.strategy.getState();
      await a.fw.stop();
      frameworks.splice(frameworks.indexOf(a.fw), 1);

      // Cold reopen: new registry, coordinator, AF, MCP and Membrane over the same store and bundle.
      const adapter2 = new ScriptedAdapter();
      adapter2.ordinaryReplies.push(() => [{ type: 'text', text: 'From standing core: Thursdays at Pier Seven.' }]);
      const b = await boot(p.recipePath, storeDir, adapter2, BUDGET);
      expect(b.strategy.getState()).toEqual(state);
      await b.say(REOPEN_QUESTION);
      // The first ordinary request after reopen, before any lookup, carries the updated core.
      const first = adapter2.ordinary[0]!;
      expect(systemText(first)).toContain('# Core memory\nYou change it only during Memory Review.');
      expect(systemText(first)).toContain(NEW_FACT);
      expect(systemText(first)).not.toContain(OLD_FACT);
      expect(JSON.stringify(first.messages)).not.toContain('tool_use');
      expect(adapter2.ordinary).toHaveLength(1);
      expect(adapter2.review).toHaveLength(0);
      expect(p.git('rev-parse', 'HEAD')).toBe(reviewCommit);
      console.info('native core update receipt:', JSON.stringify({
        okfyPin: p.okfyPin, headBefore, reviewCommit, pendingGen: pending.gen,
        activeAfterCut: state.activeGeneration.tag, anchor: state.anchor, reviewedThrough: state.reviewedThroughSequence,
        nativeOutcomes: a.nativeOutcomes, alerts: a.alerts,
      }));
    },
    180_000,
  );

  // Integration of the three native Review slices on one tree: configured
  // idle start (no pressure threshold reached), a refused core plan reported
  // to operators as a fixed-text notice, the same pass retried only once newer
  // history exists, the confirmed core update through the pinned OKFy, the
  // notice cleared by that credit, and the next ordinary rollover. Real wall
  // clock for the idle delay (the product strategy takes no test clock).
  test.skipIf(!HAS_PINNED_OKFY || !HAS_SHARED_ROUND)(
    'integrated: idle-started pass refused (operator notice) → newer history → idle core update credited (notice cleared) → safe rollover; ordinary write authority unchanged throughout',
    async () => {
      const IDLE_MS = 1_500;
      // Above the whole native request with every reserve (pack + lookup reserve ≈ 56k tokens), so the
      // pressure threshold is not reached by the first turns; small enough to overflow within a few turns.
      const BUDGET = 100_000;
      const idle = () => new Promise((resolve) => setTimeout(resolve, IDLE_MS + 150));
      const p = provision();
      await seedCore(p.launcherPath, p.bundleDir, coreDoc(OLD_FACT));
      const coreFile = join(p.bundleDir, `${CORE_ID}.md`);
      const seeded = readFileSync(coreFile, 'utf8');
      const headBefore = p.git('rev-parse', 'HEAD');
      const adapter = new ScriptedAdapter();
      // No start headroom: with the short first turns only the idle delay can start a pass.
      const a = await boot(p.recipePath, join(tmpRoot, 'store'), adapter, BUDGET,
        { idleDelayMs: IDLE_MS, reviewCeilingTokens: 400_000 });

      const ordinaryWriteRefused = async (id: string, base: string, content: string) => {
        const head = p.git('rev-parse', 'HEAD');
        const disk = readFileSync(coreFile, 'utf8');
        adapter.ordinaryReplies.push(
          () => [{ type: 'tool_use', id, name: 'memory--okfy_write', input: {
            concept_id: CORE_ID, expect_sha256: digest(base), content,
            actor: 'resident', operation_id: randomUUID(), evidence: { kind: 'external-source', ref: 'x' },
          } }],
          () => [{ type: 'text', text: 'I cannot write memory from an ordinary turn.' }],
        );
        await a.say(ASK_WRITE_TURN);
        const result = a.cm.getAllMessages().flatMap((m) => m.content)
          .find((b) => b.type === 'tool_result' && b.toolUseId === id);
        expect(result?.type === 'tool_result' && result.isError).toBe(true);
        expect(p.git('rev-parse', 'HEAD')).toBe(head);
        expect(readFileSync(coreFile, 'utf8')).toBe(disk);
      };

      await a.say(DECISION_TURN);
      await ordinaryWriteRefused('ordinary-write-1', seeded, coreDoc(NEW_FACT));

      // Below the start threshold and not yet idle: nothing is sent.
      await a.fw.maintenanceTick();
      expect(a.strategy.getLastNativeAssessment()).toMatchObject({ due: false, reason: 'below-start-threshold' });
      expect(adapter.review).toHaveLength(0);

      // Idle pass 1: a core update planned without reading the core in this pass is refused before any write.
      await idle();
      adapter.reviewReplies.push(
        json({ action: 'lookup', summary: 'check notes', candidates: ['crew meeting'], queries: [{ text: 'Harbor Watch crew meeting' }] }),
        json({ action: 'plan', summary: 'update standing meeting', candidates: ['crew meeting'],
          updates: [{ path: CORE_ID, mode: 'update', baseSha256: digest(seeded), content: coreDoc(NEW_FACT) }] }),
      );
      await a.fw.maintenanceTick();
      expect(a.strategy.getLastNativeAssessment()).toMatchObject({ due: true, trigger: 'idle' });
      expect(a.nativeOutcomes).toEqual(['plan-target-unread']);
      expect(adapter.review).toHaveLength(2);
      expect(a.strategy.getReviewedThroughSequence()).toBe(0);
      expect(a.strategy.getState().pendingGeneration).toBeNull();
      expect(p.git('rev-parse', 'HEAD')).toBe(headBefore);
      expect(readFileSync(coreFile, 'utf8')).toBe(seeded);

      // The operator notice: one, fixed text, as the WebUI ops strip receives it.
      const failed = a.alertEvents.filter((e) => e.kind === REVIEW_PASS_FAILED_KIND);
      expect(failed).toHaveLength(1);
      const shown = withReviewPassText(failed[0]!);
      expect(shown.data).toEqual({ code: 'plan-target-unread', category: 'plan-refused' });
      expect(shown.message).toBe(failed[0]!.message);
      expect(String(shown.message)).toStartWith('Native Memory Review pass failed (plan-target-unread): the proposed memory update (note or core) was refused before writing. No memory write was sent.');
      expect(String(shown.message)).toContain('once newer history becomes reviewable');
      expect(String(shown.message)).not.toContain(CORE_ID);
      expect(a.alerts).not.toContain('bundle-review-write-uncertain');

      // As the notice says: the same backlog is not retried, however long the resident stays idle.
      await idle();
      await a.fw.maintenanceTick();
      expect(adapter.review).toHaveLength(2);
      expect(a.nativeOutcomes).toHaveLength(1);

      // Newer history (an ordinary wake) makes a later pass eligible, again only once idle.
      await a.say('One more fictional detail: the Pier Seven gate opens at nine.');
      await a.fw.maintenanceTick();
      expect(adapter.review).toHaveLength(2);
      await idle();
      adapter.reviewReplies.push(
        json({ action: 'lookup', summary: 'check standing core', candidates: ['crew meeting'],
          queries: [{ text: 'Harbor Watch crew meeting' }], shows: [CORE_ID] }),
        (req) => {
          const host = lastHostText(req);
          const payload = JSON.parse(host.slice(host.indexOf('{'))) as {
            shows: Array<{ id: string; sha256?: string; content?: string }>;
          };
          const core = payload.shows.find((s) => s.id === CORE_ID)!;
          return [{ type: 'text', text: JSON.stringify({
            action: 'plan', summary: 'update standing meeting', candidates: ['crew meeting'],
            updates: [{ path: CORE_ID, mode: 'update', baseSha256: core.sha256, content: core.content!.replace(OLD_FACT, NEW_FACT) }],
          }) }];
        },
      );
      await a.fw.maintenanceTick();
      expect(a.strategy.getLastNativeAssessment()).toMatchObject({ due: true, trigger: 'idle' });
      expect(a.nativeOutcomes).toEqual(['plan-target-unread', 'credited']);
      expect(adapter.review).toHaveLength(4);
      // The refused pass left nothing in the stored history the second pass reads.
      expect(JSON.stringify(a.cm.getAllMessages())).not.toContain(SUFFIX_MARK);

      // One confirmed commit; the credit clears the notice exactly once.
      const reviewCommit = p.git('rev-parse', 'HEAD');
      expect(p.git('rev-list', '--count', `${headBefore}..HEAD`)).toBe('1');
      expect(p.git('diff', '--name-only', headBefore).split('\n').sort())
        .toEqual(['core/standing.md', 'log.md', 'meta/memory.jsonl']);
      const updated = readFileSync(coreFile, 'utf8');
      expect(updated).toContain(NEW_FACT);
      expect(a.alerts.filter((k) => k === REVIEW_PASS_FAILED_KIND)).toHaveLength(1);
      expect(a.alerts.filter((k) => k === REVIEW_PASS_FAILED_CLEAR_KIND)).toHaveLength(1);
      const lastReviewed = a.cm.getAllMessages().at(-1)!.sequence;
      expect(a.strategy.getReviewedThroughSequence()).toBe(lastReviewed);
      expect(a.strategy.getState().pendingGeneration).toMatchObject({ gen: 1, gitCommit: reviewCommit, reviewedThroughSequence: lastReviewed });
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.0');
      expect(a.strategy.getAnchor()).toBe(0);

      // Ordinary work continues. Each maintenance tick may start a pass on ordinary
      // pressure (credited no_change here); a tick is skipped on alternate turns so
      // an unreviewed tail exists when the window overflows. The pending generation
      // must survive those passes and activate only at the ordinary overflow's cut.
      const triggers: string[] = [];
      const noChange = json({ action: 'no_change', summary: 'nothing durable', candidates: [] });
      let turns = 0;
      while (a.strategy.getActiveGeneration().tag === 'gen.0' && turns < 16) {
        turns++;
        expect(a.strategy.getState().pendingGeneration).toMatchObject({ gen: 1, gitCommit: reviewCommit });
        await a.say(`Shift log ${turns}: ${FILLER(1400)}`);
        if (a.strategy.getActiveGeneration().tag !== 'gen.0' || turns % 2 === 0) continue;
        const sent = adapter.review.length;
        adapter.reviewReplies.push(noChange);
        await a.fw.maintenanceTick();
        if (adapter.review.length === sent) adapter.reviewReplies.pop();
        else triggers.push(String(a.strategy.getLastNativeAssessment()?.trigger));
      }
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.1');
      expect(a.strategy.getState().pendingGeneration).toBeNull();
      expect(triggers).toContain('pressure');
      expect(a.nativeOutcomes.slice(2).every((code) => code === 'credited')).toBe(true);
      expect(a.nativeOutcomes.length).toBe(2 + triggers.length);
      const reviewedAtCut = a.strategy.getReviewedThroughSequence();
      expect(reviewedAtCut).toBeGreaterThan(lastReviewed);
      const firstUnreviewed = a.cm.getAllMessages().find((m) => m.sequence > reviewedAtCut)!;
      expect(a.strategy.getAnchor()).toBeGreaterThan(0);
      expect(a.strategy.getAnchor()).toBeLessThanOrEqual(firstUnreviewed.sequence);
      const afterCut = systemText(adapter.ordinary.at(-1)!);
      expect(afterCut).toContain('# Core memory\nYou change it only during Memory Review.');
      expect(afterCut).toContain(NEW_FACT);
      expect(afterCut).not.toContain(OLD_FACT);

      // Ordinary authority is the same after activation; no stop was raised anywhere.
      await ordinaryWriteRefused('ordinary-write-2', updated, coreDoc(OLD_FACT));
      expect(p.git('rev-parse', 'HEAD')).toBe(reviewCommit);
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.1');
      expect(a.alerts).not.toContain('bundle-review-write-uncertain');
      console.info('native integration receipt:', JSON.stringify({
        okfyPin: p.okfyPin, headBefore, reviewCommit, anchor: a.strategy.getAnchor(), coreReviewedThrough: lastReviewed,
        reviewedAtCut, turns, triggers,
        nativeOutcomes: a.nativeOutcomes, alerts: a.alerts,
      }));
    },
    180_000,
  );

  test.skipIf(!HAS_PINNED_OKFY || !HAS_SHARED_ROUND)(
    'native Review multi-write on pinned OKFy: core update, note create and core create land as three receipts; a lost acknowledgement stops durably, survives cold reopen and reconciles from the real ledger without replay or credit',
    async () => {
      const p = provision();
      await seedCore(p.launcherPath, p.bundleDir, coreDoc(OLD_FACT));
      const coreFile = join(p.bundleDir, `${CORE_ID}.md`);
      const seeded = readFileSync(coreFile, 'utf8');
      const headBefore = p.git('rev-parse', 'HEAD');
      const storeDir = join(tmpRoot, 'store');
      const BUDGET = 60_000;
      const NEW_CORE = 'core/venue';
      const NEW_NOTE = 'notes/crew-meeting';
      const VENUE = 'Standing venue for the fictional Harbor Watch crew: Pier Seven.';
      const NOTE = 'Crew meeting moved to Thursdays at Pier Seven (User, this conversation).';
      const operations = () => p.git('log', '--format=%(trailers:key=Okfy-Operation,valueonly)', `${headBefore}..HEAD`)
        .split('\n').map((l) => l.trim()).filter(Boolean);
      type Shown = { id: string; exists: boolean; sha256?: string; content?: string; truncated: boolean };
      const shows = (req: ProviderRequest) => {
        const host = lastHostText(req);
        return (JSON.parse(host.slice(host.indexOf('{'))) as { shows: Shown[] }).shows;
      };

      const adapter = new ScriptedAdapter();
      const a = await boot(p.recipePath, storeDir, adapter, BUDGET);
      await a.say(`Synthetic decision: ${NEW_FACT}`);

      // Plan 1: three independent changes, each validated against this pass's own reads.
      adapter.reviewReplies.push(
        json({ action: 'lookup', summary: 'check existing memory', candidates: ['crew meeting', 'venue'],
          queries: [{ text: 'Harbor Watch crew meeting' }], shows: [CORE_ID, NEW_CORE] }),
        (req) => {
          const shown = shows(req);
          const standing = shown.find((s) => s.id === CORE_ID)!;
          // Real absence evidence from the pinned OKFy for the core concept to create.
          expect(shown.find((s) => s.id === NEW_CORE)).toMatchObject({ exists: false });
          return [{ type: 'text', text: JSON.stringify({
            action: 'plan', summary: 'independent changes', candidates: ['crew meeting', 'venue'],
            updates: [
              { path: CORE_ID, mode: 'update', baseSha256: standing.sha256, content: standing.content!.replace(OLD_FACT, NEW_FACT) },
              { path: NEW_NOTE, mode: 'create', baseSha256: 'absent', content: NOTE },
              { path: NEW_CORE, mode: 'create', baseSha256: 'absent', content: VENUE },
            ],
          }) }];
        },
      );
      await a.fw.maintenanceTick();
      expect(a.nativeOutcomes).toEqual(['credited']);
      // Three separate committed OKFy operations (no cross-write transaction is claimed).
      expect(p.git('rev-list', '--count', `${headBefore}..HEAD`)).toBe('3');
      const planOneOps = operations();
      expect(new Set(planOneOps).size).toBe(3);
      expect(p.git('diff', '--name-only', headBefore).split('\n').sort())
        .toEqual(['core/standing.md', 'core/venue.md', 'log.md', 'meta/memory.jsonl', 'notes/crew-meeting.md']);
      expect(readFileSync(coreFile, 'utf8')).toContain(NEW_FACT);
      expect(readFileSync(join(p.bundleDir, 'core/venue.md'), 'utf8')).toContain(VENUE);
      expect(readFileSync(join(p.bundleDir, 'notes/crew-meeting.md'), 'utf8')).toContain(NOTE);
      expect(a.strategy.getReviewWriteHold()).toBeNull();
      const creditedThrough = a.cm.getAllMessages().at(-1)!.sequence;
      expect(a.strategy.getReviewedThroughSequence()).toBe(creditedThrough);
      const pendingOne = a.strategy.getState().pendingGeneration!;
      expect(pendingOne).toMatchObject({ gen: 1, gitCommit: p.git('rev-parse', 'HEAD'), reviewedThroughSequence: creditedThrough });
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.0');
      expect(systemText(adapter.ordinary.at(-1)!)).not.toContain(VENUE);
      expect(seeded).toContain(OLD_FACT);

      // Plan 2: the second write commits in OKFy but its acknowledgement is lost.
      await a.say('Synthetic correction: the venue is now Pier Nine.');
      const memory = a.coordinator.reviewMemory!;
      const realWrite = memory.write.bind(memory);
      const dispatched: Array<{ id: string; operationId: string }> = [];
      memory.write = async (id, content, base, evidence, operationId) => {
        dispatched.push({ id, operationId: operationId! });
        const receipt = await realWrite(id, content, base, evidence, operationId);
        if (id === NEW_CORE) throw new OkfyWriteAmbiguousError(operationId!, 'synthetic lost acknowledgement');
        return receipt;
      };
      adapter.reviewReplies.push(
        json({ action: 'lookup', summary: 'check venue', candidates: ['venue'],
          queries: [{ text: 'Harbor Watch venue Pier' }], shows: [NEW_NOTE, NEW_CORE, CORE_ID] }),
        (req) => {
          const shown = shows(req);
          const note = shown.find((s) => s.id === NEW_NOTE)!;
          const venue = shown.find((s) => s.id === NEW_CORE)!;
          return [{ type: 'text', text: JSON.stringify({
            action: 'plan', summary: 'venue correction', candidates: ['venue'],
            updates: [
              { path: NEW_NOTE, mode: 'update', baseSha256: note.sha256, content: note.content!.replace('Pier Seven', 'Pier Nine') },
              { path: NEW_CORE, mode: 'update', baseSha256: venue.sha256, content: venue.content!.replace('Pier Seven', 'Pier Nine') },
            ],
          }) }];
        },
      );
      const headPlanOne = p.git('rev-parse', 'HEAD');
      await a.fw.maintenanceTick();
      expect(a.nativeOutcomes).toEqual(['credited', 'write-unconfirmed']);
      expect(dispatched.map((d) => d.id)).toEqual([NEW_NOTE, NEW_CORE]);
      // Both effects are in the bundle; neither is credited, staged or active.
      expect(p.git('rev-list', '--count', `${headPlanOne}..HEAD`)).toBe('2');
      const headLost = p.git('rev-parse', 'HEAD');
      expect(readFileSync(join(p.bundleDir, 'core/venue.md'), 'utf8')).toContain('Pier Nine');
      expect(a.strategy.getReviewedThroughSequence()).toBe(creditedThrough);
      expect(a.strategy.getState().pendingGeneration).toEqual(pendingOne);
      const hold = a.strategy.getReviewWriteHold()!;
      expect(hold).toMatchObject({ state: 'blocked', blockedReason: 'uncertain-effect', reviewedThroughSequence: creditedThrough });
      expect(hold.ops.map((op) => [op.conceptId, op.status, op.operationId])).toEqual([
        [NEW_NOTE, 'confirmed', dispatched[0]!.operationId],
        [NEW_CORE, 'uncertain', dispatched[1]!.operationId],
      ]);
      // The recorded IDs are exactly the operations OKFy committed.
      expect(operations().slice(0, 2).sort()).toEqual(dispatched.map((d) => d.operationId).sort());
      expect(JSON.stringify(hold)).not.toContain('Pier');
      expect(a.alerts).toContain('bundle-review-write-uncertain');
      await a.fw.stop();
      frameworks.splice(frameworks.indexOf(a.fw), 1);

      // Cold reopen: the on-disk core holds a write no generation confirms; the Host comes up stopped, not failed.
      const adapter2 = new ScriptedAdapter();
      const b = await boot(p.recipePath, storeDir, adapter2, BUDGET);
      expect(b.strategy.getReviewWriteHold()).toEqual(hold);
      expect(b.coordinator.getUnreconciledWrite()).toMatchObject({
        conceptId: NEW_CORE, operationId: dispatched[1]!.operationId, durable: true, cause: 'uncertain-effect' });
      await b.fw.maintenanceTick();
      await b.say('An ordinary question after the restart.');
      await b.fw.maintenanceTick();
      expect(adapter2.review).toHaveLength(0);
      expect(b.nativeOutcomes).toEqual([]);
      // Ordinary turns are served from the stored active generation.
      expect(systemText(adapter2.ordinary[0]!)).toContain('# Core memory\nYou change it only during Memory Review.');
      expect(systemText(adapter2.ordinary[0]!)).toContain(OLD_FACT);
      expect(p.git('rev-parse', 'HEAD')).toBe(headLost);

      const binding = {
        agentName: b.coordinator.getAgentName(),
        bundleDnaSha256: b.strategy.getState().dnaSha256,
        operationId: dispatched[1]!.operationId,
      };
      // Dirty receipt (the constructed pre-commit crash image of the pinned
      // `_write_direct`: concept, receipt row and log line written, commit
      // not made). In this disposable synthetic bundle only, the last commit
      // is taken away while its real bytes stay in the working tree.
      p.git('reset', '-q', '--mixed', 'HEAD^');
      expect(p.git('status', '--porcelain').split('\n').map((l) => l.trim()).sort())
        .toEqual(['M core/venue.md', 'M log.md', 'M meta/memory.jsonl']);
      const heldState = structuredClone(b.strategy.getState());
      const dirty = await b.strategy.reconcileReviewWriteHold(binding);
      expect(dirty.resolved).toBe(false);
      expect(dirty.ops.map((op) => [op.conceptId, op.recorded, op.outcome])).toEqual([
        [NEW_NOTE, 'confirmed', 'landed'], [NEW_CORE, 'uncertain', 'uncommitted'],
      ]);
      expect(b.strategy.getState()).toEqual(heldState);
      expect(b.strategy.getReviewWriteHold()).toEqual(hold);
      expect(b.coordinator.getUnreconciledWrite()).not.toBeNull();
      expect(b.strategy.getState().pendingGeneration).toEqual(pendingOne);
      await b.fw.maintenanceTick();
      expect(adapter2.review).toHaveLength(0);
      // The same bytes as OKFy's own commit again (index and working tree untouched otherwise).
      p.git('reset', '-q', '--mixed', headLost);
      expect(p.git('status', '--porcelain')).toBe('');
      // Any other agent, bundle or operation is refused before evidence is read.
      for (const wrong of [{ agentName: 'someone-else' }, { bundleDnaSha256: '0'.repeat(64) }, { operationId: dispatched[0]!.operationId }]) {
        expect(await b.strategy.reconcileReviewWriteHold({ ...binding, ...wrong })).toMatchObject({ resolved: false, ops: [] });
        expect(b.strategy.getReviewWriteHold()).toEqual(hold);
      }

      // Explicit reconciliation against OKFy's own committed operations: no write, no credit.
      // Both operations are proven by their commits, so no writer exit is needed across the restart.
      const reconciled = await b.strategy.reconcileReviewWriteHold(binding);
      expect(reconciled.bundleHead).toBe(headLost);
      expect(reconciled).toMatchObject({ resolved: true, pendingGeneration: 'gen.1', reviewedThroughSequence: creditedThrough });
      expect(reconciled.ops.map((op) => [op.conceptId, op.recorded, op.outcome])).toEqual([
        [NEW_NOTE, 'confirmed', 'landed'], [NEW_CORE, 'uncertain', 'landed'],
      ]);
      expect(p.git('rev-parse', 'HEAD')).toBe(headLost);
      expect(p.git('status', '--porcelain')).toBe('');
      expect(b.strategy.getReviewWriteHold()).toBeNull();
      expect(b.coordinator.getUnreconciledWrite()).toBeNull();
      const pendingTwo = b.strategy.getState().pendingGeneration!;
      expect(pendingTwo).toMatchObject({ gen: 1, reviewedThroughSequence: creditedThrough });
      expect(pendingTwo.coreSha256).not.toBe(pendingOne.coreSha256);
      expect(b.strategy.getReviewedThroughSequence()).toBe(creditedThrough);
      expect(b.strategy.getActiveGeneration().tag).toBe('gen.0');

      // The uncredited span is reviewed again; the fresh pass reads what landed and credits a no_change.
      adapter2.reviewReplies.push(
        json({ action: 'lookup', summary: 'check venue', candidates: ['venue'],
          queries: [{ text: 'Harbor Watch venue Pier' }], shows: [NEW_NOTE, NEW_CORE] }),
        (req) => {
          expect(shows(req).find((s) => s.id === NEW_CORE)!.content).toContain('Pier Nine');
          return [{ type: 'text', text: JSON.stringify({ action: 'no_change', summary: 'already recorded', candidates: ['venue'] }) }];
        },
      );
      await b.fw.maintenanceTick();
      expect(b.nativeOutcomes).toEqual(['credited']);
      expect(b.strategy.getReviewedThroughSequence()).toBe(b.cm.getAllMessages().at(-1)!.sequence);
      expect(p.git('rev-parse', 'HEAD')).toBe(headLost);

      // Writer fence on the real stack: a dispatch whose request never gets an
      // answer (here it is dropped before the wire, which the Host cannot tell
      // from a writer still holding it). Absence alone must not settle it: the
      // Host closes its own Review client, AF confirms the real OKFy child
      // exited, the evidence is read again, and a fresh client is opened.
      await b.say('Synthetic correction: the crew meeting note should say Pier Ten.');
      const fencedClient = b.coordinator.reviewMemory!;
      const fencedOps: string[] = [];
      fencedClient.write = async (_id, _content, _base, _evidence, operationId) => {
        fencedOps.push(operationId!);
        throw new OkfyWriteAmbiguousError(operationId!, 'synthetic: no answer from the writer');
      };
      const noteUpdate = (to: string) => (req: ProviderRequest): ContentBlock[] => {
        const note = shows(req).find((s) => s.id === NEW_NOTE)!;
        return [{ type: 'text', text: JSON.stringify({
          action: 'plan', summary: 'venue correction', candidates: ['venue'],
          updates: [{ path: NEW_NOTE, mode: 'update', baseSha256: note.sha256, content: note.content!.replace(/Pier (Nine|Ten)/, to) }],
        }) }];
      };
      const lookupNote = json({ action: 'lookup', summary: 'check note', candidates: ['venue'],
        queries: [{ text: 'Harbor Watch venue Pier' }], shows: [NEW_NOTE] });
      adapter2.reviewReplies.push(lookupNote, noteUpdate('Pier Ten'));
      await b.fw.maintenanceTick();
      expect(b.nativeOutcomes).toEqual(['credited', 'write-unconfirmed']);
      expect(fencedOps).toHaveLength(1);
      const frontierHeld = b.strategy.getReviewedThroughSequence();
      const fenced = await b.strategy.reconcileReviewWriteHold({ ...binding, operationId: fencedOps[0]! });
      expect(fenced).toMatchObject({ resolved: true, bundleHead: headLost, reviewedThroughSequence: frontierHeld });
      expect(fenced.ops.map((op) => [op.conceptId, op.recorded, op.outcome])).toEqual([[NEW_NOTE, 'uncertain', 'not-landed']]);
      expect(fenced.reviewClientClosed).toBeUndefined();
      // The old client is closed (its OKFy process confirmed exited) and a new one is open.
      expect(b.coordinator.reviewMemory).toBeDefined();
      expect(b.coordinator.reviewMemory).not.toBe(fencedClient);
      expect(p.git('rev-parse', 'HEAD')).toBe(headLost);
      expect(p.git('status', '--porcelain')).toBe('');
      expect(b.strategy.getReviewWriteHold()).toBeNull();
      expect(b.strategy.getReviewedThroughSequence()).toBe(frontierHeld);
      // No replay: the abandoned operation ID is never committed. A fresh pass decides again and
      // writes through the new client under a new operation.
      await b.say('Synthetic reminder: the crew meeting note should say Pier Ten.');
      adapter2.reviewReplies.push(lookupNote, noteUpdate('Pier Ten'));
      await b.fw.maintenanceTick();
      expect(b.nativeOutcomes).toEqual(['credited', 'write-unconfirmed', 'credited']);
      expect(p.git('rev-list', '--count', `${headLost}..HEAD`)).toBe('1');
      const fencedTrailer = p.git('log', '-1', '--format=%(trailers:key=Okfy-Operation,valueonly)').trim();
      expect(fencedTrailer).toMatch(/^[0-9a-f-]{36}$/);
      expect(fencedTrailer).not.toBe(fencedOps[0]);
      expect(p.git('log', '--format=%B', headBefore + '..HEAD')).not.toContain(fencedOps[0]!);
      expect(readFileSync(join(p.bundleDir, 'notes/crew-meeting.md'), 'utf8')).toContain('Pier Ten');
      expect(b.strategy.getReviewedThroughSequence()).toBe(b.cm.getAllMessages().at(-1)!.sequence);

      console.info('native multi-write receipt:', JSON.stringify({
        okfyPin: p.okfyPin, headBefore, headPlanOne, headLost, planOneOps,
        lostAck: hold.ops.map((op) => [op.conceptId, op.status]), dirtyReceipt: dirty.ops.map((op) => op.outcome), reconciled: reconciled.ops.map((op) => op.outcome),
        fenced: fenced.ops.map((op) => op.outcome), fencedOperationCommitted: false, writeAfterFence: fencedTrailer,
        nativeOutcomes: [...a.nativeOutcomes, ...b.nativeOutcomes],
      }));
    },
    180_000,
  );
  // The combined product path on one tree: the recovery slice's bounded
  // source, the writer's multi-write plan and durable hold, the typed operator
  // notice and the authenticated operator client, over the real pinned OKFy
  // and real Chronicle stores. Scripted provider transport, synthetic content.
  // Twice: with an inbound message stored while the stop is held (refused, not served, not cut), and with none, where
  // nothing but the reconciliation itself can make the blocked backlog assessable again.
  for (const inboundWhileHeld of [false, true]) test.skipIf(!HAS_PINNED_OKFY || !HAS_SHARED_ROUND)(
    `combined (${inboundWhileHeld ? 'an inbound message' : 'no inbound message'} while held): missed window → bounded recovery applies a three-write plan → safe rollover activates it → a second bounded recovery loses an acknowledgement → durable typed stop with no credit, cut or replay → the actual CLI reconciles from committed evidence → recovery resumes, reviews again, and the next rollover activates what landed`,
    async () => {
      const p = provision();
      await seedCore(p.launcherPath, p.bundleDir, coreDoc(OLD_FACT));
      const coreFile = join(p.bundleDir, `${CORE_ID}.md`);
      const headBefore = p.git('rev-parse', 'HEAD');
      const storeDir = join(tmpRoot, 'store');
      const BUDGET = 60_000;
      // No start by pressure or idle is wanted here: every pass below is the blocked-window recovery.
      const REVIEW = { lookupReserveTokens: 2_000 };
      const NEW_CORE = 'core/venue';
      const NEW_NOTE = 'notes/crew-meeting';
      const VENUE = 'Standing venue for the fictional Harbor Watch crew: Pier Seven.';
      const NOTE = 'Crew meeting moved to Thursdays at Pier Seven (User, this conversation).';
      const commits = (from: string) => Number(p.git('rev-list', '--count', `${from}..HEAD`));
      const operations = (from: string) => p.git('log', '--format=%(trailers:key=Okfy-Operation,valueonly)', `${from}..HEAD`)
        .split('\n').map((l) => l.trim()).filter(Boolean);
      type Shown = { id: string; exists: boolean; sha256?: string; content?: string; truncated: boolean };
      const shows = (req: ProviderRequest) => {
        const host = lastHostText(req);
        return (JSON.parse(host.slice(host.indexOf('{'))) as { shows: Shown[] }).shows;
      };
      const rows = (h: { cm: { getAllMessages(): Array<{ sequence: number }> } }) => h.cm.getAllMessages();
      /** Ordinary turns with no maintenance tick in between, until one is refused: over budget with nothing reviewed to cut. */
      const missWindow = async (h: Awaited<ReturnType<typeof boot>>, first: string) => {
        let turns = 0;
        while (!h.coordinator.isOrdinaryTurnsPaused() && turns < 14) {
          turns++;
          await h.say(`${turns === 1 ? first : `Shift log ${turns}:`} ${FILLER(1_000)}`);
        }
        expect(h.coordinator.isOrdinaryTurnsPaused()).toBe(true);
        return turns;
      };

      const adapter = new ScriptedAdapter();
      const a = await boot(p.recipePath, storeDir, adapter, BUDGET, REVIEW);
      const memory = a.coordinator.reviewMemory!;
      const realWrite = memory.write.bind(memory);
      const dispatched: Array<{ id: string; operationId: string }> = [];
      let loseAckFor: string | null = null;
      memory.write = async (id, content, base, evidence, operationId) => {
        dispatched.push({ id, operationId: operationId! });
        const receipt = await realWrite(id, content, base, evidence, operationId);
        if (id === loseAckFor) throw new OkfyWriteAmbiguousError(operationId!, 'synthetic lost acknowledgement');
        return receipt;
      };

      // 1. A missed window: the ordinary turn that overflows is refused; nothing is reviewed, so nothing is cut.
      await missWindow(a, `Synthetic decision: ${NEW_FACT}`);
      const ordinaryAtBlock = adapter.ordinary.length;
      expect(a.strategy.getReviewedThroughSequence()).toBe(0);
      expect(a.strategy.getAnchor()).toBe(0);
      const storedAtBlock = rows(a).map((m) => m.sequence);

      // 2. Bounded recovery with real memory writes: one plan, three independent updates.
      adapter.reviewReplies.push(
        json({ action: 'lookup', summary: 'check existing memory', candidates: ['crew meeting', 'venue'],
          queries: [{ text: 'Harbor Watch crew meeting' }], shows: [CORE_ID, NEW_CORE] }),
        (req) => {
          const shown = shows(req);
          const standing = shown.find((s) => s.id === CORE_ID)!;
          expect(shown.find((s) => s.id === NEW_CORE)).toMatchObject({ exists: false });
          return [{ type: 'text', text: JSON.stringify({
            action: 'plan', summary: 'independent changes', candidates: ['crew meeting', 'venue'],
            updates: [
              { path: CORE_ID, mode: 'update', baseSha256: standing.sha256, content: standing.content!.replace(OLD_FACT, NEW_FACT) },
              { path: NEW_NOTE, mode: 'create', baseSha256: 'absent', content: NOTE },
              { path: NEW_CORE, mode: 'create', baseSha256: 'absent', content: VENUE },
            ],
          }) }];
        },
      );
      await a.fw.maintenanceTick();
      const first = a.strategy.getLastNativeAssessment()!;
      expect(first).toMatchObject({ due: true, trigger: 'recovery', blocked: true, sourceFromSequence: storedAtBlock[0] });
      const firstSourceEnd = first.sourceThroughSequence!;
      // The source is bounded: it ends before the stored window does.
      expect(firstSourceEnd).toBeLessThan(storedAtBlock.at(-1)!);
      expect(a.nativeOutcomes).toEqual(['credited']);
      expect(dispatched.map((d) => d.id)).toEqual([CORE_ID, NEW_NOTE, NEW_CORE]);
      expect(commits(headBefore)).toBe(3);
      expect(new Set(operations(headBefore))).toEqual(new Set(dispatched.map((d) => d.operationId)));
      // Credit stops at the source's end; the rows after it stay unreviewed and stored.
      expect(a.strategy.getReviewedThroughSequence()).toBe(firstSourceEnd);
      expect(rows(a).map((m) => m.sequence)).toEqual(storedAtBlock);
      expect(a.strategy.getReviewWriteHold()).toBeNull();
      const headPlanOne = p.git('rev-parse', 'HEAD');
      expect(a.strategy.getState().pendingGeneration).toMatchObject({ gen: 1, gitCommit: headPlanOne, reviewedThroughSequence: firstSourceEnd });
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.0');
      expect(a.strategy.getAnchor()).toBe(0);
      expect(adapter.ordinary.length).toBe(ordinaryAtBlock);

      // 3. Safe ordinary rollover: the next ordinary turn cuts no later than the first unreviewed row and activates gen.1.
      await a.say('A short ordinary question after the recovery.');
      expect(a.coordinator.isOrdinaryTurnsPaused()).toBe(false);
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.1');
      expect(a.strategy.getState().pendingGeneration).toBeNull();
      const anchorOne = a.strategy.getAnchor();
      expect(anchorOne).toBeGreaterThan(0);
      expect(anchorOne).toBeLessThanOrEqual(rows(a).find((m) => m.sequence > firstSourceEnd)!.sequence);
      const afterCut = systemText(adapter.ordinary.at(-1)!);
      expect(afterCut).toContain('# Core memory\nYou change it only during Memory Review.');
      expect(afterCut).toContain(NEW_FACT);
      expect(afterCut).toContain(VENUE);
      expect(afterCut).not.toContain(OLD_FACT);
      expect(a.alerts).not.toContain(REVIEW_WRITE_UNCERTAIN_KIND);

      // 4. A second missed window, and a recovery plan whose second write commits in OKFy but loses its acknowledgement.
      await missWindow(a, 'Synthetic correction: the venue is now Pier Nine.');
      const storedAtSecondBlock = rows(a).map((m) => m.sequence);
      const ordinaryAtSecondBlock = adapter.ordinary.length;
      loseAckFor = NEW_CORE;
      adapter.reviewReplies.push(
        json({ action: 'lookup', summary: 'check venue', candidates: ['venue'],
          queries: [{ text: 'Harbor Watch venue Pier' }], shows: [NEW_NOTE, NEW_CORE, CORE_ID] }),
        (req) => {
          const shown = shows(req);
          const note = shown.find((s) => s.id === NEW_NOTE)!;
          const venue = shown.find((s) => s.id === NEW_CORE)!;
          return [{ type: 'text', text: JSON.stringify({
            action: 'plan', summary: 'venue correction', candidates: ['venue'],
            updates: [
              { path: NEW_NOTE, mode: 'update', baseSha256: note.sha256, content: note.content!.replace('Pier Seven', 'Pier Nine') },
              { path: NEW_CORE, mode: 'update', baseSha256: venue.sha256, content: venue.content!.replace('Pier Seven', 'Pier Nine') },
            ],
          }) }];
        },
      );
      await a.fw.maintenanceTick();
      loseAckFor = null;
      const second = a.strategy.getLastNativeAssessment()!;
      expect(second).toMatchObject({ due: true, trigger: 'recovery', blocked: true });
      expect(second.sourceFromSequence).toBeGreaterThan(firstSourceEnd);
      expect(a.nativeOutcomes).toEqual(['credited', 'write-unconfirmed']);
      expect(dispatched.map((d) => d.id)).toEqual([CORE_ID, NEW_NOTE, NEW_CORE, NEW_NOTE, NEW_CORE]);
      // Both effects are in the bundle; neither is credited, staged or active.
      expect(commits(headPlanOne)).toBe(2);
      const headLost = p.git('rev-parse', 'HEAD');
      expect(readFileSync(join(p.bundleDir, 'core/venue.md'), 'utf8')).toContain('Pier Nine');
      expect(a.strategy.getReviewedThroughSequence()).toBe(firstSourceEnd);
      expect(a.strategy.getState().pendingGeneration).toBeNull();
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.1');
      const hold = a.strategy.getReviewWriteHold()!;
      expect(hold).toMatchObject({ state: 'blocked', blockedReason: 'uncertain-effect', reviewedThroughSequence: firstSourceEnd });
      expect(hold.ops.map((op) => [op.conceptId, op.status, op.operationId])).toEqual([
        [NEW_NOTE, 'confirmed', dispatched[3]!.operationId],
        [NEW_CORE, 'uncertain', dispatched[4]!.operationId],
      ]);
      expect(JSON.stringify(hold)).not.toContain('Pier');

      // What operators are shown (service home and WebUI strip share it): the typed, saved stop, no ids.
      const stops = a.alertEvents.filter((e) => e.kind === REVIEW_WRITE_UNCERTAIN_KIND);
      expect(stops).toHaveLength(1);
      expect(stops[0]!.data).toMatchObject({ conceptId: NEW_CORE, operationId: dispatched[4]!.operationId, inMemoryOnly: false, cause: 'uncertain-effect' });
      const shownStop = withReviewPassText(stops[0]!);
      expect(shownStop.data).toEqual({ reviewedThroughSequence: firstSourceEnd, reconciliationRequired: true, inMemoryOnly: false, cause: 'uncertain-effect' });
      expect(String(shownStop.message)).toContain('whose outcome is unknown: it may or may not have landed');
      expect(String(shownStop.message)).toContain('kept across a restart; nothing is replayed');
      for (const leak of [NEW_CORE, dispatched[4]!.operationId, 'Pier']) expect(JSON.stringify(shownStop)).not.toContain(leak);
      // The stop has its own notice; no mirrored pass-failure notice.
      expect(a.alerts).not.toContain(REVIEW_PASS_FAILED_KIND);

      // 5. While unsettled: no Review, no credit, no cut, no ordinary turn over the blocked window, nothing re-sent.
      const reviewsAtHold = adapter.review.length;
      await a.fw.maintenanceTick();
      if (inboundWhileHeld) await a.say('An ordinary message while the stop is held.');
      await a.fw.maintenanceTick();
      expect(adapter.review.length).toBe(reviewsAtHold);
      expect(adapter.ordinary.length).toBe(ordinaryAtSecondBlock);
      expect(a.nativeOutcomes).toEqual(['credited', 'write-unconfirmed']);
      expect(a.strategy.getAnchor()).toBe(anchorOne);
      expect(a.strategy.getReviewedThroughSequence()).toBe(firstSourceEnd);
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.1');
      expect(a.coordinator.isOrdinaryTurnsPaused()).toBe(true);
      expect(dispatched).toHaveLength(5);
      expect(p.git('rev-parse', 'HEAD')).toBe(headLost);
      expect(rows(a).slice(0, storedAtSecondBlock.length).map((m) => m.sequence)).toEqual(storedAtSecondBlock);
      expect(rows(a).length > storedAtSecondBlock.length).toBe(inboundWhileHeld);

      // 6. The operator procedure: the actual client process over the authenticated Web UI routes of this Host.
      const log: Array<Record<string, unknown>> = [];
      // Loaded by a computed name so this file's type project does not take in the whole Web UI module.
      const { startObservedHost } = await import(['./web-ui-observed-host', 'js'].join('.')) as {
        startObservedHost(options: { grants: Record<string, string[]>; framework: Record<string, unknown>; config?: Record<string, unknown> }):
          Promise<{ port: number; stop(): Promise<void> }>;
      };
      const framework = {
        getAgent: (name: string) => a.fw.getAgent(name),
        getAllAgents: () => a.fw.getAllAgents(),
        recordOperatorAction: (entry: Record<string, unknown>) => { log.push(entry); },
        getOperatorLog: () => log.map((entry) => ({ at: '2000-01-01T00:00:00.000Z', ...entry })),
      };
      const observed = await startObservedHost({ grants: { viewer: ['ops'] }, framework, config: { extensionRoutes: holdRoutes(() => framework) } });
      const cli = async (argv: string[], credentials: { user: string; pass: string } = { user: 'admin', pass: 'pw' }) => {
        const child = Bun.spawn([process.execPath, 'extensions/bundle-memory/scripts/memory-review-hold.ts', ...argv], {
          // Only what the client reads: no inherited environment.
          env: { PATH: process.env.PATH ?? '', WEBUI_URL: `http://127.0.0.1:${observed.port}`, WEBUI_USER: credentials.user, WEBUI_PASS: credentials.pass },
          stdout: 'pipe', stderr: 'pipe',
        });
        const [text, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        return { status, text, stderr };
      };
      const binding = {
        agent: a.coordinator.getAgentName(),
        dna: a.strategy.getState().dnaSha256,
        operation: dispatched[4]!.operationId,
      };
      const reconcileArgs = (operation: string) =>
        ['reconcile', '--agent', binding.agent, '--bundle-dna-sha256', binding.dna, '--operation', operation];
      try {
        const listed = await cli(['list']);
        expect([listed.status, listed.stderr]).toEqual([0, '']);
        expect(listed.text).toContain(`agent ${binding.agent}`);
        expect(listed.text).toContain(`bundle DNA sha256  ${binding.dna}`);
        expect(listed.text).toContain(`open operation     ${binding.operation}`);
        expect(listed.text).not.toContain('Pier');
        // Refused credentials, and an operation that is not the hold's open one: nothing reaches the strategy.
        expect((await cli(['list'], { user: 'admin', pass: 'wrong' })).status).toBe(4);
        const stale = await cli(reconcileArgs(dispatched[3]!.operationId));
        expect(stale.status).toBe(3);
        expect(stale.text).toContain('NOT SENT');
        expect(log).toEqual([]);
        expect(a.strategy.getReviewWriteHold()).toEqual(hold);

        const settled = await cli(reconcileArgs(binding.operation));
        expect([settled.status, settled.stderr]).toEqual([0, '']);
        expect(settled.text).toContain('RECONCILED (reconciled)');
        expect(settled.text).toContain(`op ${dispatched[3]!.operationId}  recorded=confirmed  outcome=landed  ${NEW_NOTE}`);
        expect(settled.text).toContain(`op ${binding.operation}  recorded=uncertain  outcome=landed  ${NEW_CORE}`);
        expect(log).toHaveLength(1);
        expect(log[0]).toMatchObject({ kind: 'memory-review-reconcile', agent: binding.agent,
          result: { resolved: true, code: 'reconciled', outcomes: { landed: 2 }, bundleHead: headLost, pendingGeneration: 'gen.2' } });
        expect(JSON.stringify(log)).not.toContain('core/');
        expect(JSON.stringify(log)).not.toContain('notes/');
        // Settled once: the same request is no longer sent.
        const again = await cli(reconcileArgs(binding.operation));
        expect(again.status).toBe(3);
        expect(again.text).toContain('NOT SENT');
        expect(log).toHaveLength(1);
      } finally {
        await observed.stop();
      }

      // Reconciliation is not a replay, a credit or a cut: it stages what landed and lifts the stop.
      expect(a.strategy.getReviewWriteHold()).toBeNull();
      expect(a.coordinator.hasUnreconciledWrite()).toBe(false);
      expect(dispatched).toHaveLength(5);
      expect(p.git('rev-parse', 'HEAD')).toBe(headLost);
      expect(a.strategy.getReviewedThroughSequence()).toBe(firstSourceEnd);
      expect(a.strategy.getAnchor()).toBe(anchorOne);
      expect(a.nativeOutcomes).toEqual(['credited', 'write-unconfirmed']);
      expect(adapter.review.length).toBe(reviewsAtHold);
      const staged = a.strategy.getState().pendingGeneration!;
      expect(staged).toMatchObject({ gen: 2, tag: 'gen.2', gitCommit: headLost, reviewedThroughSequence: firstSourceEnd });
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.1');
      const clears = a.alertEvents.filter((e) => e.kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND);
      expect(clears).toHaveLength(1);
      const shownClear = withReviewPassText(clears[0]!);
      expect(shownClear.data).toEqual({ reviewedThroughSequence: firstSourceEnd });
      expect(String(shownClear.message)).toContain('No write was repeated and nothing was credited');
      for (const leak of [NEW_CORE, binding.operation]) expect(JSON.stringify(shownClear)).not.toContain(leak);

      // 7. Recovery resumes in the same Host process: the held span is reviewed again over a bounded source, reads
      // what landed, and is credited for exactly that source.
      const storedAtResume = rows(a).map((m) => m.sequence);
      let landedSeen = '';
      adapter.reviewReplies.push(
        json({ action: 'lookup', summary: 'check venue', candidates: ['venue'],
          queries: [{ text: 'Harbor Watch venue Pier' }], shows: [NEW_NOTE, NEW_CORE] }),
        (req) => {
          landedSeen = shows(req).map((s) => s.content ?? '').join('\n');
          return [{ type: 'text', text: JSON.stringify({ action: 'no_change', summary: 'already recorded', candidates: ['venue'] }) }];
        },
      );
      await a.fw.maintenanceTick();
      const third = a.strategy.getLastNativeAssessment()!;
      expect(third).toMatchObject({ due: true, trigger: 'recovery', blocked: true, sourceFromSequence: second.sourceFromSequence });
      expect(a.nativeOutcomes).toEqual(['credited', 'write-unconfirmed', 'credited']);
      expect(landedSeen).toContain('Pier Nine');
      const thirdSourceEnd = third.sourceThroughSequence!;
      expect(a.strategy.getReviewedThroughSequence()).toBe(thirdSourceEnd);
      expect(thirdSourceEnd).toBeLessThanOrEqual(storedAtResume.at(-1)!);
      expect(dispatched).toHaveLength(5);
      expect(p.git('rev-parse', 'HEAD')).toBe(headLost);
      // The no-change credit keeps the staged generation.
      expect(a.strategy.getState().pendingGeneration).toMatchObject({ gen: 2, gitCommit: headLost });
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.1');

      // 8. The next ordinary turn rolls over safely and activates what the reconciliation staged.
      await a.say('Where is the venue now?');
      expect(a.coordinator.isOrdinaryTurnsPaused()).toBe(false);
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.2');
      expect(a.strategy.getState().pendingGeneration).toBeNull();
      const anchorTwo = a.strategy.getAnchor();
      expect(anchorTwo).toBeGreaterThan(anchorOne);
      const firstUnreviewed = rows(a).find((m) => m.sequence > thirdSourceEnd);
      if (firstUnreviewed) expect(anchorTwo).toBeLessThanOrEqual(firstUnreviewed.sequence);
      const afterSecondCut = systemText(adapter.ordinary.at(-1)!);
      expect(afterSecondCut).toContain('# Core memory\nYou change it only during Memory Review.');
      expect(afterSecondCut).toContain('Pier Nine');
      expect(afterSecondCut).toContain(NEW_FACT);
      expect(readFileSync(coreFile, 'utf8')).toContain(NEW_FACT);
      await a.fw.stop();
      frameworks.splice(frameworks.indexOf(a.fw), 1);

      // 9. Cold reopen: no stop comes back, the activated generation is served, the bundle is as it was.
      const adapter2 = new ScriptedAdapter();
      const b = await boot(p.recipePath, storeDir, adapter2, BUDGET, REVIEW);
      expect(b.strategy.getReviewWriteHold()).toBeNull();
      expect(b.coordinator.getUnreconciledWrite()).toBeNull();
      expect(b.strategy.getActiveGeneration().tag).toBe('gen.2');
      expect(b.strategy.getAnchor()).toBe(anchorTwo);
      expect(b.strategy.getReviewedThroughSequence()).toBe(thirdSourceEnd);
      await b.say('And after the restart?');
      expect(systemText(adapter2.ordinary[0]!)).toContain('Pier Nine');
      expect(b.alerts).not.toContain(REVIEW_WRITE_UNCERTAIN_KIND);
      expect(p.git('rev-parse', 'HEAD')).toBe(headLost);
      expect(commits(headBefore)).toBe(5);
      console.info('native combined receipt:', JSON.stringify({
        okfyPin: p.okfyPin, headBefore, headPlanOne, headLost,
        sources: [first, second, third].map((s) => [s.sourceFromSequence, s.sourceThroughSequence, s.sourceUnits]),
        anchors: [anchorOne, anchorTwo], reviewedThrough: [firstSourceEnd, thirdSourceEnd],
        dispatched: dispatched.map((d) => d.id), nativeOutcomes: a.nativeOutcomes, alerts: a.alerts,
      }));
    },
    300_000,
  );

  // A real inbound wake (AF's public event queue, the framework's own loop)
  // while a real pinned-OKFy write of a native plan is in flight: the
  // ordinary turn runs to its end beside the write with its whole context;
  // the write already dispatched keeps its committed receipt; a later write
  // of the same plan is a new effect and is not sent (durable stop); a sole
  // write is credited for the span it reviewed and never for the late rows.
  for (const planWrites of [2, 1] as const) test.skipIf(!HAS_PINNED_OKFY || !HAS_SHARED_ROUND)(
    planWrites === 2
      ? 'real wake during the first real write of a two-write plan: one commit, its receipt recorded, the second write never sent, durable stop across a cold reopen, no replay'
      : 'real wake during the only real write of a plan: the confirmed commit is credited through the span it reviewed; a successor pass reviews the late rows; no replay',
    async () => {
      const p = provision();
      await seedCore(p.launcherPath, p.bundleDir, coreDoc(OLD_FACT));
      const coreFile = join(p.bundleDir, `${CORE_ID}.md`);
      const headBefore = p.git('rev-parse', 'HEAD');
      const storeDir = join(tmpRoot, 'store');
      const BUDGET = 60_000;
      const NEW_NOTE = 'notes/crew-meeting';
      const NOTE = 'Crew meeting moved to Thursdays at Pier Seven (User, this conversation).';
      const WAKE = 'A quick fictional question while memory is being written.';
      const adapter = new ScriptedAdapter();
      const a = await boot(p.recipePath, storeDir, adapter, BUDGET);
      await a.say(`Synthetic decision: ${NEW_FACT}`);
      const reviewedSpanEnd = a.cm.getAllMessages().at(-1)!.sequence;

      /** The wake's whole ordinary turn, taken up by the running framework; nothing stored or presented by the test. */
      const realWake = async (content: string): Promise<ProviderRequest> => {
        const sent = adapter.ordinary.length;
        const before = a.cm.getAllMessages().at(-1)!.sequence;
        a.fw.pushEvent({ type: 'external-message', source: 'test', content } as unknown as ProcessEvent);
        const deadline = Date.now() + 20_000;
        for (;;) {
          // Its request was sent, its reply is stored and no turn is alive.
          if (adapter.ordinary.length > sent && a.fw.getHostModeStatus().drained &&
              a.cm.getAllMessages().some((m) => m.sequence > before && m.participant === AGENT)) return adapter.ordinary.at(-1)!;
          if (Date.now() > deadline) throw new Error('the inbound wake did not run to its end');
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };

      const memory = a.coordinator.reviewMemory!;
      const realWrite = memory.write.bind(memory);
      const dispatched: string[] = [];
      let during: ProviderRequest | undefined;
      let headAtWake = '';
      memory.write = async (id, content, base, evidence, operationId) => {
        dispatched.push(id);
        if (dispatched.length === 1) {
          // The request has not left yet: nothing is committed when the wake's turn runs.
          during = await realWake(WAKE);
          headAtWake = p.git('rev-parse', 'HEAD');
        }
        return realWrite(id, content, base, evidence, operationId);
      };
      adapter.reviewReplies.push(
        json({ action: 'lookup', summary: 'check existing memory', candidates: ['crew meeting'],
          queries: [{ text: 'Harbor Watch crew meeting' }], shows: [CORE_ID] }),
        (req) => {
          const host = lastHostText(req);
          const shown = (JSON.parse(host.slice(host.indexOf('{'))) as { shows: Array<{ id: string; sha256?: string; content?: string }> })
            .shows.find((s) => s.id === CORE_ID)!;
          return [{ type: 'text', text: JSON.stringify({
            action: 'plan', summary: 'independent changes', candidates: ['crew meeting'],
            updates: [
              { path: CORE_ID, mode: 'update', baseSha256: shown.sha256, content: shown.content!.replace(OLD_FACT, NEW_FACT) },
              { path: NEW_NOTE, mode: 'create', baseSha256: 'absent', content: NOTE },
            ].slice(0, planWrites),
          }) }];
        },
      );
      if (planWrites === 1) adapter.reviewReplies.push(json({ action: 'no_change', summary: 'nothing durable', candidates: [] }));
      await a.fw.maintenanceTick();

      // The ordinary turn ran while the write was in flight, with its whole
      // context, the active (gen.0) pack and nothing of the private pass.
      expect(headAtWake).toBe(headBefore);
      const sentDuring = JSON.stringify(during!.messages);
      expect(sentDuring).toContain('Synthetic decision:');
      expect(JSON.stringify(during!.messages.at(-1))).toContain(WAKE);
      expect(sentDuring).not.toContain(SUFFIX_MARK);
      expect(sentDuring).not.toContain(LOOKUP_MARK);
      expect(systemText(during!)).toContain('# Core memory\nYou change it only during Memory Review.');
      expect(systemText(during!)).toContain(OLD_FACT);
      const lateEnd = a.cm.getAllMessages().at(-1)!.sequence;
      expect(lateEnd).toBeGreaterThan(reviewedSpanEnd);

      // Exactly the dispatched write landed: one real commit of the core concept.
      expect(dispatched).toEqual([CORE_ID]);
      expect(p.git('rev-list', '--count', `${headBefore}..HEAD`)).toBe('1');
      const commit = p.git('rev-parse', 'HEAD');
      expect(p.git('diff', '--name-only', headBefore).split('\n').sort())
        .toEqual(['core/standing.md', 'log.md', 'meta/memory.jsonl']);
      expect(readFileSync(coreFile, 'utf8')).toContain(NEW_FACT);
      expect(existsSync(join(p.bundleDir, `${NEW_NOTE}.md`))).toBe(false);

      if (planWrites === 2) {
        // The second write was a new effect after ordinary work: vetoed, never sent.
        expect(a.nativeOutcomes).toEqual(['write-incomplete']);
        const hold = a.strategy.getReviewWriteHold()!;
        expect(hold).toMatchObject({ state: 'blocked', blockedReason: 'incomplete-plan', reviewedThroughSequence: 0 });
        expect(hold.ops.map((op) => [op.conceptId, op.status])).toEqual([[CORE_ID, 'confirmed'], [NEW_NOTE, 'planned']]);
        expect(hold.ops[0]).toMatchObject({ commit });
        expect(a.coordinator.getUnreconciledWrite()).toMatchObject({ durable: true, cause: 'incomplete-plan' });
        expect(a.strategy.getReviewedThroughSequence()).toBe(0);
        expect(a.strategy.getState().pendingGeneration).toBeNull();
        expect(a.alerts.filter((k) => k === REVIEW_WRITE_UNCERTAIN_KIND)).toHaveLength(1);
        // Stopped: an ordinary turn under budget still runs; no pass continues or replays the plan.
        const reviews = adapter.review.length;
        const after = await realWake('One more fictional question after the stop.');
        expect(JSON.stringify(after.messages)).toContain(WAKE);
        expect(JSON.stringify(after.messages)).not.toContain(SUFFIX_MARK);
        await a.fw.maintenanceTick();
        expect(adapter.review).toHaveLength(reviews);
        expect(dispatched).toEqual([CORE_ID]);
        expect(p.git('rev-parse', 'HEAD')).toBe(commit);
        const state = a.strategy.getState();
        await a.fw.stop();
        frameworks.splice(frameworks.indexOf(a.fw), 1);
        // Cold reopen: the saved stop and its record are still there; nothing is sent or written.
        const adapter2 = new ScriptedAdapter();
        const b = await boot(p.recipePath, storeDir, adapter2, BUDGET);
        expect(b.strategy.getState()).toEqual(state);
        expect(b.strategy.getReviewWriteHold()).toEqual(hold);
        expect(b.coordinator.hasUnreconciledWrite()).toBe(true);
        await b.fw.maintenanceTick();
        expect(adapter2.review).toHaveLength(0);
        expect(b.strategy.getReviewedThroughSequence()).toBe(0);
        expect(p.git('rev-parse', 'HEAD')).toBe(commit);
        return;
      }

      // Sole write: its receipt is finalized for the span it reviewed, then a
      // fresh pass over the late rows credits those. One commit in all.
      expect(a.nativeOutcomes).toEqual(['credited', 'credited']);
      expect(a.strategy.getReviewWriteHold()).toBeNull();
      expect(a.coordinator.hasUnreconciledWrite()).toBe(false);
      expect(a.strategy.getState().pendingGeneration).toMatchObject({ gen: 1, gitCommit: commit, reviewedThroughSequence: reviewedSpanEnd });
      expect(adapter.review).toHaveLength(3);
      expect(JSON.stringify(adapter.review[1]!.messages)).not.toContain(WAKE);
      expect(JSON.stringify(adapter.review[2]!.messages)).toContain(WAKE);
      expect(JSON.stringify(adapter.review[2]!.messages.at(-1))).toContain(SUFFIX_MARK);
      expect(a.strategy.getReviewedThroughSequence()).toBe(lateEnd);
      expect(a.strategy.getActiveGeneration().tag).toBe('gen.0');
      expect(a.alerts).not.toContain(REVIEW_WRITE_UNCERTAIN_KIND);
      expect(a.alerts).not.toContain(REVIEW_PASS_FAILED_KIND);
      expect(p.git('rev-parse', 'HEAD')).toBe(commit);
    },
    180_000,
  );
});
