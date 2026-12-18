import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentFramework,
  HistoryModule,
  resolveTimeZone,
  type Module,
  type ModuleContext,
  type ProcessEvent,
  type ToolCall,
} from '@animalabs/agent-framework';
import {
  Membrane,
  type ProviderAdapter,
  type ProviderRequest,
  type ProviderResponse,
} from '@animalabs/membrane';
import { loadRecipe } from '../src/recipe.js';
import { extensionRequestHooks, loadExtensions } from '../src/extensions.js';
import { composeMcplChildEnv, mergeRecipeServers } from '../src/mcpl-config.js';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import { NoticesModule } from '../src/modules/notices-module.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import {
  DEFAULT_REVIEW_WRITE_ALERT_KIND,
  OkfyWriteAmbiguousError,
  resolveBundleMemoryConfig,
  type BundleMemoryCoordinator,
  type BundleMemoryModule,
  type BundleMemoryStrategy,
  type ProactiveReviewConfig,
} from '../extensions/bundle-memory/index.js';
import { provisionBundleMemory } from '../scripts/pilot/provision-bundle-memory.js';

const OKFY_PYTHON = process.env.OKFY_PYTHON ?? '';
const OKFY_REPO = process.env.OKFY_REPO ?? '';
const HAS_PINNED_OKFY =
  OKFY_PYTHON.length > 0 &&
  existsSync(OKFY_PYTHON) &&
  OKFY_REPO.length > 0 &&
  existsSync(join(OKFY_REPO, '.git'));

const ORIGINATING_CODE = 'COBALT-PRISM-77';
const ORIGINATING_PIER = 'Pier Nine';
const ORIGINATING_DAY = 'Fridays';
const ORIGINATING_PHRASE = 'copper compass';
const ORIGINATING_TOKENS = [ORIGINATING_CODE, ORIGINATING_PIER, ORIGINATING_DAY, ORIGINATING_PHRASE] as const;

const SMALL_AGREEMENT_TEXT =
  `Synthetic agreement: Harbor Watch uses ${ORIGINATING_PHRASE} code ${ORIGINATING_CODE} ` +
  `and meets on ${ORIGINATING_DAY} at ${ORIGINATING_PIER}.`;
const PRESSURE_TURN_TEXT =
  'Under-budget pressure turn carrying watch log details: ' + 'harbor-signal-steady '.repeat(115);
const UNDER_BUDGET_FOLLOWUP_TEXT = 'Short under-budget follow-up question.';
const OVERFLOW_TURN_TEXT =
  'Overflow trigger turn pushing past usable budget: ' + 'tide-channel-overflow '.repeat(125);
const RECALL_TURN_TEXT = 'What compass code and meeting pier did we settle on for Harbor Watch?';
const REVIEW_NOTE_ID = 'notes/harbor-watch-proactive';

function systemTextOf(req: ProviderRequest): string {
  if (typeof req.system === 'string') return req.system;
  if (Array.isArray(req.system)) {
    return req.system
      .map((b) => (typeof b === 'string' ? b : (b as { text?: string }).text ?? ''))
      .join('\n');
  }
  return '';
}

function containsAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((needle) => haystack.includes(needle));
}

function extractToolResults(req: ProviderRequest): Array<{ toolUseId: string; isError: boolean; text: string }> {
  const out: Array<{ toolUseId: string; isError: boolean; text: string }> = [];
  for (const msg of req.messages as Array<{ content?: unknown }>) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content as Array<Record<string, unknown>>) {
      if (block?.type !== 'tool_result') continue;
      const toolUseId = String(block.toolUseId ?? block.tool_use_id ?? '');
      const isError = block.isError === true || block.is_error === true;
      const rawContent = block.content;
      const text = typeof rawContent === 'string'
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent
              .map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : ''))
              .join('\n')
          : JSON.stringify(rawContent ?? '');
      out.push({ toolUseId, isError, text });
    }
  }
  return out;
}

class ScriptedProactiveAdapter implements ProviderAdapter {
  readonly name = 'mock-proactive-review';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly streamRequests: ProviderRequest[] = [];
  readonly completeRequests: ProviderRequest[] = [];

  completeResponder: (req: ProviderRequest, index: number) => Promise<string> | string;
  beforeStream?: (req: ProviderRequest, index: number) => Promise<void>;

  constructor(
    completeResponder?: (req: ProviderRequest, index: number) => Promise<string> | string,
  ) {
    this.completeResponder =
      completeResponder ??
      (() =>
        JSON.stringify({
          updates: [
            {
              path: REVIEW_NOTE_ID,
              content: [
                '---',
                'type: Memory',
                'title: Harbor Watch Proactive Note',
                'description: Synthetic agreement captured by proactive background Review.',
                '---',
                '',
                '# Harbor Watch Proactive Note',
                '',
                `Harbor Watch uses ${ORIGINATING_PHRASE} code ${ORIGINATING_CODE} ` +
                  `and meets on ${ORIGINATING_DAY} at ${ORIGINATING_PIER}.`,
                '',
              ].join('\n'),
            },
          ],
        }));
  }

  supportsModel(_modelId: string): boolean {
    return true;
  }

  async complete(
    request: ProviderRequest,
    options?: Parameters<ProviderAdapter['complete']>[1],
  ): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    const idx = this.completeRequests.length;
    this.completeRequests.push(structuredClone(request));
    const reviewJson = await this.completeResponder(request, idx);
    return {
      content: [{ type: 'text', text: reviewJson }],
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 50 },
      model: request.model,
      rawRequest: request,
      raw: { mock: true },
    };
  }

  async stream(
    request: ProviderRequest,
    callbacks: Parameters<ProviderAdapter['stream']>[1],
    options?: Parameters<ProviderAdapter['stream']>[2],
  ): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    const idx = this.streamRequests.length;
    this.streamRequests.push(structuredClone(request));
    await this.beforeStream?.(request, idx);

    const serializedMessages = JSON.stringify(request.messages);
    const toolResults = extractToolResults(request);
    const toolResultById = new Map(toolResults.map((r) => [r.toolUseId, r]));

    const emitToolCalls = (calls: ToolCall[]): ProviderResponse => {
      const blocks = calls.map((call) => ({
        type: 'tool_use' as const,
        id: call.id,
        name: call.name,
        input: call.input as Record<string, unknown>,
      }));
      blocks.forEach((block, i) => callbacks.onContentBlock?.(i, block));
      return {
        content: blocks,
        stopReason: 'tool_use',
        usage: { inputTokens: 60, outputTokens: 20 },
        model: request.model,
        rawRequest: request,
        raw: { mock: true },
      };
    };

    const emitText = (text: string): ProviderResponse => {
      callbacks.onChunk(text);
      return {
        content: [{ type: 'text', text }],
        stopReason: 'end_turn',
        usage: { inputTokens: 60, outputTokens: 20 },
        model: request.model,
        rawRequest: request,
        raw: { mock: true },
      };
    };

    if (serializedMessages.includes(RECALL_TURN_TEXT)) {
      const showRes = toolResultById.get('proactive-recall-show');
      if (showRes) {
        const shown = JSON.parse(showRes.text) as { id?: string; content?: string };
        const body = shown.content ?? '';
        const codeMatch = body.match(/code ([A-Z0-9-]+)/);
        const pierMatch = body.match(/at (Pier [A-Za-z]+)/);
        return emitText(`Recalled from ${shown.id}: code ${codeMatch?.[1] ?? 'unknown'} at ${pierMatch?.[1] ?? 'unknown'}.`);
      }
      const queryRes = toolResultById.get('proactive-recall-query');
      if (queryRes) {
        const parsed = JSON.parse(queryRes.text) as { results?: Array<{ id: string }> };
        const discoveredId = parsed.results?.[0]?.id;
        if (!discoveredId) {
          throw new Error(`Expected memory--okfy_query to discover a note, got: ${queryRes.text}`);
        }
        return emitToolCalls([
          { id: 'proactive-recall-show', name: 'memory--okfy_show', input: { concept_id: discoveredId } },
        ]);
      }
      return emitToolCalls([
        { id: 'proactive-recall-query', name: 'memory--okfy_query', input: { text: 'Harbor Watch compass pier' } },
      ]);
    }

    return emitText(`Ordinary reply #${idx + 1}.`);
  }
}

class TestInboxModule implements Module {
  readonly name = 'test-inbox';
  async start(_ctx: ModuleContext) {}
  async stop() {}
  getTools() {
    return [];
  }
  async handleToolCall() {
    return { success: false, isError: true, error: 'no tools' };
  }
  async onProcess(event: ProcessEvent) {
    if (event.type !== 'external-message') return {};
    const content = String((event as { content?: unknown }).content ?? '');
    if (!content) return { requestInference: true };
    return {
      addMessages: [{ participant: 'User', content: [{ type: 'text' as const, text: content }] }],
      requestInference: true,
    };
  }
}

function cleanChildBaseEnv(homeDir: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: homeDir,
    TMPDIR: join(homeDir, 'tmp'),
    LANG: 'C.UTF-8',
  };
}

function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return out;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 15_000,
  pollMs = 20,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

/**
 * A row stored directly with `addMessage` is in the record but, on a context
 * manager that keeps a presented window (CM 0.27 with AF 0.34), not in the
 * window Memory Review reads until the host presents it, as the framework
 * does for a real inbound message. Present it so the fixture row is admitted
 * history. A context manager without `presentRows` (the legacy window)
 * already serves every stored row.
 */
function presented<Id>(cm: unknown, id: Id): Id {
  const window = cm as { presentRows?: (ids: readonly Id[]) => unknown };
  if (typeof window.presentRows === 'function') window.presentRows([id]);
  return id;
}

describe('Bundle Memory Proactive Background Review — Config Validation', () => {
  const validPin = 'a'.repeat(64);

  test('defaults to disabled (overflow-only) and strictly validates explicit pressure/idle options without inventing cache TTL', () => {
    const def = resolveBundleMemoryConfig({ bundlePath: '/tmp/bundle', dnaSha256: validPin });
    expect(def.proactiveReview).toEqual({ enabled: false });

    expect(
      resolveBundleMemoryConfig({ bundlePath: '/tmp/bundle', dnaSha256: validPin, proactiveReview: false }).proactiveReview,
    ).toEqual({ enabled: false });
    expect(
      resolveBundleMemoryConfig({ bundlePath: '/tmp/bundle', dnaSha256: validPin, proactiveReview: { enabled: false } }).proactiveReview,
    ).toEqual({ enabled: false });

    expect(
      resolveBundleMemoryConfig({
        bundlePath: '/tmp/bundle',
        dnaSha256: validPin,
        proactiveReview: { enabled: true, pressureRatio: 0.6 },
      }).proactiveReview,
    ).toEqual({ enabled: true, pressureRatio: 0.6 });

    expect(
      resolveBundleMemoryConfig({
        bundlePath: '/tmp/bundle',
        dnaSha256: validPin,
        proactiveReview: { enabled: true, idleDelayMs: 60_000 },
      }).proactiveReview,
    ).toEqual({ enabled: true, idleDelayMs: 60_000 });

    expect(
      resolveBundleMemoryConfig({
        bundlePath: '/tmp/bundle',
        dnaSha256: validPin,
        proactiveReview: { enabled: true, pressureRatio: 0.7, idleDelayMs: false },
      }).proactiveReview,
    ).toEqual({ enabled: true, pressureRatio: 0.7 });

    expect(
      resolveBundleMemoryConfig({
        bundlePath: '/tmp/bundle',
        dnaSha256: validPin,
        proactiveReview: { enabled: true, pressureRatio: 0.7, idleDelayMs: 0 },
      }).proactiveReview,
    ).toEqual({ enabled: true, pressureRatio: 0.7 });

    // Refuses enabled without any explicit trigger
    expect(() =>
      resolveBundleMemoryConfig({
        bundlePath: '/tmp/bundle',
        dnaSha256: validPin,
        proactiveReview: { enabled: true },
      }),
    ).toThrow(/requires pressureRatio and\/or positive idleDelayMs/);

    // Refuses invalid pressure ratios
    for (const bad of [0, 1, 1.1, -0.2, Number.NaN]) {
      expect(() =>
        resolveBundleMemoryConfig({
          bundlePath: '/tmp/bundle',
          dnaSha256: validPin,
          proactiveReview: { enabled: true, pressureRatio: bad },
        }),
      ).toThrow(/pressureRatio/);
    }

    // Refuses invalid idleDelayMs
    for (const bad of [-10, 1.5, Number.NaN, '5m' as unknown as number]) {
      expect(() =>
        resolveBundleMemoryConfig({
          bundlePath: '/tmp/bundle',
          dnaSha256: validPin,
          proactiveReview: { enabled: true, idleDelayMs: bad },
        }),
      ).toThrow(/idleDelayMs/);
    }

    // Refuses unknown / cache-TTL-like keys
    expect(() =>
      resolveBundleMemoryConfig({
        bundlePath: '/tmp/bundle',
        dnaSha256: validPin,
        proactiveReview: { enabled: true, idleDelayMs: 5000, cacheTtl: '5m' } as unknown as ProactiveReviewConfig,
      }),
    ).toThrow(/unknown option "cacheTtl"/);
  });
});

describe('Bundle Memory Proactive Background Review — Pinned Local OKFy Integration', () => {
  let tmpRoot: string;
  let cleanHome: string;
  const frameworksToStop: AgentFramework[] = [];
  let savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-memory-proactive-')));
    cleanHome = join(tmpRoot, 'clean-home');
    mkdirSync(join(cleanHome, 'tmp'), { recursive: true });
    savedEnv = {
      HOME: process.env.HOME,
      MEMORY_BUNDLE_PATH: process.env.MEMORY_BUNDLE_PATH,
      OKFY_MEMORY_COMMAND: process.env.OKFY_MEMORY_COMMAND,
    };
  });

  afterEach(async () => {
    while (frameworksToStop.length > 0) {
      const fw = frameworksToStop.pop()!;
      await fw.stop().catch(() => {});
    }
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  interface BootedPilot {
    fw: AgentFramework;
    cm: ReturnType<NonNullable<ReturnType<AgentFramework['getAgent']>>['getContextManager']>;
    strategy: BundleMemoryStrategy;
    bundleMod: BundleMemoryModule;
    adapter: ScriptedProactiveAdapter;
    history: HistoryModule;
    alerts: Array<{ kind: string; message: string }>;
    failedInferences: string[];
    bundleDir: string;
    storeDir: string;
    recipePath: string;
    dnaPrefix: string;
    git: (...args: string[]) => string;
    sendUserTurn: (text: string) => Promise<void>;
  }

  async function bootPilot(opts: {
    proactiveReview?: ProactiveReviewConfig | false;
    contextBudgetTokens?: number;
    maxTokens?: number;
    maintenanceIntervalMs?: number;
    completeResponder?: (req: ProviderRequest, index: number) => Promise<string> | string;
    existing?: { bundleDir: string; storeDir: string; recipePath: string };
  }): Promise<BootedPilot> {
    let bundleDir: string;
    let storeDir: string;
    let recipePath: string;

    if (opts.existing) {
      ({ bundleDir, storeDir, recipePath } = opts.existing);
    } else {
      const agentDir = join(tmpRoot, `pilot-${Math.random().toString(36).slice(2, 8)}`);
      const provisioned = provisionBundleMemory({
        targetDir: agentDir,
        okfyPython: OKFY_PYTHON,
        okfyRepo: OKFY_REPO,
        hostEnv: cleanChildBaseEnv(cleanHome),
      });
      expect(provisioned.okfySourceMode).toBe('git-archive');
      expect(provisioned.okfyPin).toBe('ebb8827d0cfd587c01da666a8ad8864bf9df7d32');
      bundleDir = provisioned.bundleDir;
      storeDir = join(tmpRoot, `store-${Math.random().toString(36).slice(2, 8)}`);
      recipePath = provisioned.recipePath;

      const envMap = parseEnvFile(provisioned.envFilePath);
      process.env.HOME = cleanHome;
      process.env.MEMORY_BUNDLE_PATH = envMap.MEMORY_BUNDLE_PATH;
      process.env.OKFY_MEMORY_COMMAND = envMap.OKFY_MEMORY_COMMAND;

      if (opts.proactiveReview !== undefined) {
        const rawRecipe = JSON.parse(readFileSync(recipePath, 'utf8')) as {
          extensions: { 'bundle-memory': { config: Record<string, unknown> } };
        };
        rawRecipe.extensions['bundle-memory'].config.proactiveReview = opts.proactiveReview;
        writeFileSync(recipePath, JSON.stringify(rawRecipe, null, 2) + '\n', 'utf8');
      }
    }

    const git = (...args: string[]) =>
      execFileSync('git', ['-C', bundleDir, ...args], {
        env: cleanChildBaseEnv(cleanHome),
        encoding: 'utf8',
      }).trim();

    const recipe = await loadRecipe(recipePath);
    const registry = await loadExtensions(recipe);
    const timeZone = resolveTimeZone(recipe.agent.timezone);
    const finalServers = mergeRecipeServers(
      (recipe.mcpServers ?? {}) as unknown as Record<string, Record<string, unknown>>,
      [],
    ).map((server) => ({
      ...server,
      env: composeMcplChildEnv(server.env as Record<string, string> | undefined, timeZone),
    }));
    const isolated = registry.toolIsolation!(recipe, finalServers, storeDir);
    const model = recipe.agent.model!;
    const strategy = buildFrameworkStrategy(recipe, model, timeZone, registry, 'PilotAgent') as BundleMemoryStrategy;
    const bundleMod = registry.modules[0]!.factory({
      timeZone,
      storePath: storeDir,
      model,
      config: registry.modules[0]!.config,
      agentName: 'PilotAgent',
      strategyFactory: () => buildFrameworkStrategy(recipe, model, timeZone, registry, 'PilotAgent'),
    }) as BundleMemoryModule;

    const manifest = readDnaManifest(bundleDir);
    const adapter = new ScriptedProactiveAdapter(opts.completeResponder);
    const history = new HistoryModule();
    const notices = new NoticesModule({
      agentName: 'PilotAgent',
      statusChannels: ['ops-service'],
      kinds: {
        'bundle-rollover-blocked': 'status',
        'bundle-review-write-uncertain': 'status',
      },
      quietMs: 0,
    });

    const fw = await AgentFramework.create({
      storePath: storeDir,
      membrane: new Membrane(adapter, extensionRequestHooks(registry)),
      errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false }) },
      maintenanceIntervalMs: opts.maintenanceIntervalMs ?? 30,
      agents: [
        {
          ...buildFrameworkAgentConfig(recipe, 'PilotAgent', model, strategy),
          contextBudgetTokens: opts.contextBudgetTokens ?? 1600,
          maxTokens: opts.maxTokens ?? 100,
          denyToolsAtDispatch: isolated.denyToolsAtDispatch,
        },
      ],
      modules: [new TestInboxModule(), bundleMod, history, notices],
      mcplServers: isolated.servers,
    });
    frameworksToStop.push(fw);
    bundleMod.setFramework(fw);
    notices.setFramework(fw);
    const cm = fw.getAgent('PilotAgent')!.getContextManager();
    history.bind(cm);

    const alerts: Array<{ kind: string; message: string }> = [];
    const failedInferences: string[] = [];
    fw.onTrace((ev) => {
      const e = ev as unknown as Record<string, unknown>;
      if (e.type === 'ops:alert') {
        alerts.push({ kind: String(e.kind), message: String(e.message) });
      }
      if (e.type === 'inference:failed') {
        failedInferences.push(String(e.error ?? ''));
      }
    });

    fw.start();

    const sendUserTurn = async (text: string) => {
      fw.pushEvent({
        type: 'external-message',
        source: 'test',
        content: text,
      } as unknown as ProcessEvent);
      await fw.runUntilIdle();
    };

    return {
      fw,
      cm,
      strategy,
      bundleMod,
      adapter,
      history,
      alerts,
      failedInferences,
      bundleDir,
      storeDir,
      recipePath,
      dnaPrefix: manifest.text.trimStart(),
      git,
      sendUserTurn,
    };
  }

  test.skipIf(!HAS_PINNED_OKFY)(
    'under-budget proactive pressure Review writes real OKFy note, persists frontier across reopen, runs once per backlog, does not pause turns, and activates gen.1 only at safe cut',
    async () => {
      const pilot = await bootPilot({
        proactiveReview: { enabled: true, pressureRatio: 0.35 },
        contextBudgetTokens: 1600,
        maxTokens: 100,
        maintenanceIntervalMs: 30,
      });
      const headBefore = pilot.git('rev-parse', 'HEAD');

      // Turn 1: small agreement, well below 35% of usable budget (525 tokens).
      // Idle is OFF, so waiting multiple maintenance intervals must NOT trigger Review.
      await pilot.sendUserTurn(SMALL_AGREEMENT_TEXT);
      expect(pilot.adapter.streamRequests).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 150));
      await pilot.fw.maintenanceTick();
      expect(pilot.adapter.completeRequests).toHaveLength(0);
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(0);
      expect(pilot.strategy.getActiveGeneration().tag).toBe('gen.0');

      const agreementRow = pilot.cm
        .getAllMessages()
        .find((m) => m.content.some((b) => b.type === 'text' && b.text === SMALL_AGREEMENT_TEXT))!;
      expect(agreementRow).toBeDefined();

      // Turn 2: crosses 35% pressure ratio while staying strictly UNDER usable budget (1500 tokens).
      // Ordinary turn completes without pausing, then native AF maintenance triggers ONE background Review.
      await pilot.sendUserTurn(PRESSURE_TURN_TEXT);
      expect(pilot.adapter.streamRequests).toHaveLength(2);
      expect(pilot.failedInferences).toEqual([]);
      expect(pilot.alerts).toEqual([]);

      await waitForCondition(
        () =>
          pilot.adapter.completeRequests.length === 1 &&
          pilot.strategy.getReviewedThroughSequence() > 0 &&
          pilot.strategy.checkReadiness().ready,
        15_000,
        20,
        'proactive pressure Review completion',
      );

      const lastTurn2Seq = pilot.cm.getAllMessages().at(-1)!.sequence;
      const reviewCommit = pilot.git('rev-parse', 'HEAD');
      expect(reviewCommit).not.toBe(headBefore);
      expect(pilot.git('rev-list', '--count', `${headBefore}..HEAD`)).toBe('1');
      const changedFiles = pilot.git('diff', '--name-only', headBefore).split('\n').sort();
      expect(changedFiles).toEqual(['log.md', 'meta/memory.jsonl', `${REVIEW_NOTE_ID}.md`]);
      const noteBody = readFileSync(join(pilot.bundleDir, `${REVIEW_NOTE_ID}.md`), 'utf8');
      expect(noteBody).toContain(ORIGINATING_CODE);
      expect(noteBody).toContain(ORIGINATING_PIER);
      expect(noteBody).toContain(agreementRow.id);

      // Frontier persisted, gen.1 staged as pending ONLY — gen.0 stays active and anchor stays 0!
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(lastTurn2Seq);
      expect(pilot.strategy.getActiveGeneration().tag).toBe('gen.0');
      expect(pilot.strategy.getAnchor()).toBe(0);
      expect(pilot.strategy.getState().pendingGeneration).toMatchObject({
        gen: 1,
        tag: 'gen.1',
        gitCommit: reviewCommit,
        reviewedThroughSequence: lastTurn2Seq,
        sharedNote: { id: REVIEW_NOTE_ID },
      });

      // One Review per eligible backlog: further maintenance cycles trigger ZERO extra Reviews.
      await new Promise((r) => setTimeout(r, 120));
      await pilot.fw.maintenanceTick();
      expect(pilot.adapter.completeRequests).toHaveLength(1);

      // Turn 3: still under budget — runs on gen.0 without activating pending gen.1 or pausing!
      // (Note: Turn 3 adds new messages above pressureRatio, so return no-write on Review #2 if it triggers.)
      pilot.adapter.completeResponder = () => JSON.stringify({ updates: [] });
      await pilot.sendUserTurn(UNDER_BUDGET_FOLLOWUP_TEXT);
      expect(pilot.adapter.streamRequests).toHaveLength(3);
      expect(systemTextOf(pilot.adapter.streamRequests[2]!)).toContain('# Core memory\nYou change it only during Memory Review.');
      expect(pilot.strategy.getActiveGeneration().tag).toBe('gen.0');
      expect(pilot.strategy.getAnchor()).toBe(0);
      expect(pilot.strategy.getState().pendingGeneration?.tag).toBe('gen.1');

      // Wait for any maintenance pass to settle before cold reopen.
      await waitForCondition(() => pilot.strategy.checkReadiness().ready, 10_000, 20, 'readiness before reopen');
      const frontierBeforeReopen = pilot.strategy.getReviewedThroughSequence();
      const pendingBeforeReopen = pilot.strategy.getState().pendingGeneration;

      // Cold reopen: persisted frontier and pending gen.1 survive, no duplicate Review on same backlog.
      await pilot.fw.stop();
      frameworksToStop.pop();

      const reopened = await bootPilot({
        existing: { bundleDir: pilot.bundleDir, storeDir: pilot.storeDir, recipePath: pilot.recipePath },
        contextBudgetTokens: 1600,
        maxTokens: 100,
        maintenanceIntervalMs: 30,
        completeResponder: () => JSON.stringify({ updates: [] }),
      });
      expect(reopened.strategy.getReviewedThroughSequence()).toBe(frontierBeforeReopen);
      expect(reopened.strategy.getActiveGeneration().tag).toBe('gen.0');
      expect(reopened.strategy.getAnchor()).toBe(0);
      expect(reopened.strategy.getState().pendingGeneration).toEqual(pendingBeforeReopen);
      await new Promise((r) => setTimeout(r, 100));
      await reopened.fw.maintenanceTick();
      expect(reopened.adapter.completeRequests).toHaveLength(0);

      // Turn 4: crosses usableBudget -> safe cut activates pending gen.1 seamlessly without unreviewed cut!
      await reopened.sendUserTurn(OVERFLOW_TURN_TEXT);
      expect(reopened.strategy.getActiveGeneration().tag).toBe('gen.1');
      expect(reopened.strategy.getState().pendingGeneration).toBeNull();
      expect(reopened.strategy.getAnchor()).toBeGreaterThan(agreementRow.sequence);
      expect(reopened.alerts).toEqual([]);
      expect(reopened.failedInferences).toEqual([]);
      expect(systemTextOf(reopened.adapter.streamRequests[0]!)).toContain('# Core memory\nYou change it only during Memory Review.');
      expect(containsAny(JSON.stringify(reopened.adapter.streamRequests[0]!.messages), ORIGINATING_TOKENS)).toBe(false);

      // Let any proactive background Review of Turn 4 settle before recall.
      await waitForCondition(() => reopened.strategy.checkReadiness().ready, 10_000, 20, 'post-rollover readiness');

      // Turn 5: recall via read-only OKFy tools recovers the proactively written note!
      await reopened.sendUserTurn(RECALL_TURN_TEXT);
      const lastReply = reopened.cm
        .getAllMessages()
        .filter((m) => m.participant === 'PilotAgent')
        .at(-1)!;
      const replyText = JSON.stringify(lastReply.content);
      expect(replyText).toContain(ORIGINATING_CODE);
      expect(replyText).toContain(ORIGINATING_PIER);
      expect(reopened.git('rev-parse', 'HEAD')).toBe(reviewCommit);
    },
    120_000,
  );

  test.skipIf(!HAS_PINNED_OKFY)(
    'proactive Review never splits an incomplete tool exchange and reviews the complete exchange once its tool_result lands',
    async () => {
      const pilot = await bootPilot({
        proactiveReview: { enabled: true, idleDelayMs: 90 },
        contextBudgetTokens: 4000,
        maxTokens: 100,
        maintenanceIntervalMs: 30,
        completeResponder: () => JSON.stringify({ updates: [] }),
      });

      const userId = presented(pilot.cm, pilot.cm.addMessage('User', [{ type: 'text', text: SMALL_AGREEMENT_TEXT }]));
      const userSeq = pilot.cm.getMessage(userId)!.sequence;
      const toolUseId = presented(pilot.cm, pilot.cm.addMessage('PilotAgent', [
        { type: 'tool_use', id: 'unfinished-call-1', name: 'memory--okfy_overview', input: { listing: true } },
      ]));
      const toolUseSeq = pilot.cm.getMessage(toolUseId)!.sequence;

      // Idle fires: MUST review ONLY through userSeq and stop strictly before the incomplete tool_use!
      await waitForCondition(
        () =>
          pilot.adapter.completeRequests.length === 1 &&
          pilot.strategy.getReviewedThroughSequence() === userSeq &&
          pilot.strategy.checkReadiness().ready,
        15_000,
        20,
        'prefix review stopping before incomplete tool exchange',
      );
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(userSeq);
      expect(pilot.strategy.getReviewedThroughSequence()).toBeLessThan(toolUseSeq);

      // Waiting further while tool_use remains unanswered must NOT trigger another Review.
      await new Promise((r) => setTimeout(r, 200));
      await pilot.fw.maintenanceTick();
      expect(pilot.adapter.completeRequests).toHaveLength(1);

      // Once matching tool_result lands, the complete atomic exchange becomes eligible and is reviewed as one unit.
      const toolResId = presented(pilot.cm, pilot.cm.addMessage('User', [
        { type: 'tool_result', toolUseId: 'unfinished-call-1', content: '{"scope":"notes","concepts":[],"total":0}' },
      ]));
      const toolResSeq = pilot.cm.getMessage(toolResId)!.sequence;
      await waitForCondition(
        () =>
          pilot.adapter.completeRequests.length === 2 &&
          pilot.strategy.getReviewedThroughSequence() === toolResSeq &&
          pilot.strategy.checkReadiness().ready,
        15_000,
        20,
        'complete exchange review after tool_result',
      );
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(toolResSeq);
    },
    120_000,
  );

  test.skipIf(!HAS_PINNED_OKFY)(
    'explicit configured idleDelayMs runs no-write Review once per eligible backlog and persists frontier with zero OKFy writes',
    async () => {
      const pilot = await bootPilot({
        proactiveReview: { enabled: true, idleDelayMs: 120 },
        contextBudgetTokens: 4000,
        maxTokens: 100,
        maintenanceIntervalMs: 30,
        completeResponder: () => JSON.stringify({ updates: [] }),
      });
      const headBefore = pilot.git('rev-parse', 'HEAD');

      await pilot.sendUserTurn(SMALL_AGREEMENT_TEXT);
      expect(pilot.adapter.streamRequests).toHaveLength(1);
      // Immediately after turn (< idleDelayMs): not due yet.
      expect(pilot.strategy.checkReadiness().ready).toBe(true);
      expect(pilot.adapter.completeRequests).toHaveLength(0);

      // Wait for explicit idleDelayMs + native maintenance timer to fire ONE no-write Review.
      await waitForCondition(
        () =>
          pilot.adapter.completeRequests.length === 1 &&
          pilot.strategy.getReviewedThroughSequence() > 0 &&
          pilot.strategy.checkReadiness().ready,
        15_000,
        20,
        'idle no-write Review completion',
      );

      const turn1EndSeq = pilot.cm.getAllMessages().at(-1)!.sequence;
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(turn1EndSeq);
      expect(pilot.strategy.getState().pendingGeneration).toBeNull();
      expect(pilot.strategy.getActiveGeneration().tag).toBe('gen.0');
      expect(pilot.strategy.getAnchor()).toBe(0);
      expect(pilot.git('rev-parse', 'HEAD')).toBe(headBefore);
      const notesDir = join(pilot.bundleDir, 'notes');
      const noteFiles = existsSync(notesDir) ? readdirSync(notesDir).filter((f) => f.endsWith('.md')) : [];
      expect(noteFiles).toEqual([]);

      // One Review per eligible backlog: waiting > 2x idleDelayMs + manual maintenanceTick runs ZERO extra Reviews.
      await new Promise((r) => setTimeout(r, 260));
      await pilot.fw.maintenanceTick();
      expect(pilot.adapter.completeRequests).toHaveLength(1);

      // New eligible backlog arrives -> after idleDelayMs, runs ONE new Review for the new suffix only.
      await pilot.sendUserTurn(UNDER_BUDGET_FOLLOWUP_TEXT);
      await waitForCondition(
        () =>
          pilot.adapter.completeRequests.length === 2 &&
          pilot.strategy.getReviewedThroughSequence() > turn1EndSeq &&
          pilot.strategy.checkReadiness().ready,
        15_000,
        20,
        'second idle no-write Review completion',
      );
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(pilot.cm.getAllMessages().at(-1)!.sequence);
      await new Promise((r) => setTimeout(r, 200));
      await pilot.fw.maintenanceTick();
      expect(pilot.adapter.completeRequests).toHaveLength(2);
      expect(pilot.git('rev-parse', 'HEAD')).toBe(headBefore);
    },
    120_000,
  );

  test.skipIf(!HAS_PINNED_OKFY)(
    'race with under-budget ordinary turn never overlaps Review, never pauses the ordinary turn, and credits only the reviewed snapshot',
    async () => {
      const reviewStarted = Promise.withResolvers<void>();
      const releaseReview = Promise.withResolvers<void>();
      let completeCalls = 0;

      const pilot = await bootPilot({
        proactiveReview: { enabled: true, pressureRatio: 0.35 },
        contextBudgetTokens: 1600,
        maxTokens: 100,
        maintenanceIntervalMs: 30,
        completeResponder: async () => {
          completeCalls++;
          if (completeCalls === 1) {
            reviewStarted.resolve();
            await releaseReview.promise;
            return JSON.stringify({
              updates: [
                {
                  path: REVIEW_NOTE_ID,
                  content: `---\ntype: Memory\ntitle: Race Note\ndescription: Written during turn race.\n---\nCode ${ORIGINATING_CODE} at ${ORIGINATING_PIER}.\n`,
                },
              ],
            });
          }
          return JSON.stringify({ updates: [] });
        },
      });

      await pilot.sendUserTurn(`${SMALL_AGREEMENT_TEXT} ${PRESSURE_TURN_TEXT}`);
      const turn1EndSeq = pilot.cm.getAllMessages().at(-1)!.sequence;

      // Wait until native maintenance has entered background Review's provider call.
      await reviewStarted.promise;
      expect(pilot.strategy.checkReadiness().ready).toBe(false);
      expect(pilot.adapter.completeRequests).toHaveLength(1);

      // Concurrent maintenanceTick / triggerMemoryReview must NOT overlap a second Review.
      const overlappingTrigger = pilot.strategy.triggerMemoryReview();
      expect(pilot.adapter.completeRequests).toHaveLength(1);

      // While background Review is in flight, push a new under-budget ordinary turn!
      const turn2Promise = pilot.sendUserTurn(UNDER_BUDGET_FOLLOWUP_TEXT);
      // Let Turn 2 park on AF auxiliary admission, then release Review #1.
      await new Promise((r) => setTimeout(r, 40));
      releaseReview.resolve();

      await Promise.all([turn2Promise, overlappingTrigger]);
      await waitForCondition(() => pilot.strategy.checkReadiness().ready, 10_000, 20, 'post-race readiness');

      // Turn 2 succeeded without pausing or failing, on gen.0.
      expect(pilot.adapter.streamRequests).toHaveLength(2);
      expect(pilot.failedInferences).toEqual([]);
      expect(pilot.alerts).toEqual([]);
      expect(systemTextOf(pilot.adapter.streamRequests[1]!)).toContain('# Core memory\nYou change it only during Memory Review.');

      // Review #1 committed the real OKFy note and staged gen.1 without activating it.
      expect(pilot.strategy.getActiveGeneration().tag).toBe('gen.0');
      expect(pilot.strategy.getState().pendingGeneration?.tag).toBe('gen.1');
      expect(pilot.strategy.getReviewedThroughSequence()).toBeGreaterThanOrEqual(turn1EndSeq);
      expect(readFileSync(join(pilot.bundleDir, `${REVIEW_NOTE_ID}.md`), 'utf8')).toContain(ORIGINATING_CODE);
    },
    120_000,
  );

  test.skipIf(!HAS_PINNED_OKFY)(
    'host quiesce hold and compression hold block new Review and block stale pre-write/credit without mutating OKFy',
    async () => {
      let gate = Promise.withResolvers<void>();
      let entered = Promise.withResolvers<void>();
      let blockNextComplete = false;

      const pilot = await bootPilot({
        proactiveReview: { enabled: true, pressureRatio: 0.35 },
        contextBudgetTokens: 1600,
        maxTokens: 100,
        maintenanceIntervalMs: 30,
        completeResponder: async () => {
          if (blockNextComplete) {
            entered.resolve();
            await gate.promise;
          }
          return JSON.stringify({
            updates: [
              {
                path: REVIEW_NOTE_ID,
                content: `---\ntype: Memory\ntitle: Hold Guard Note\ndescription: Must not land under hold.\n---\nCode ${ORIGINATING_CODE}.\n`,
              },
            ],
          });
        },
      });
      const headBefore = pilot.git('rev-parse', 'HEAD');

      // 1) Host quiesced BEFORE backlog arrives: ZERO Review starts while quiesced.
      await pilot.fw.quiesce({ reason: 'test-hold-before' });
      pilot.cm.addMessage('User', [{ type: 'text', text: `${SMALL_AGREEMENT_TEXT} ${PRESSURE_TURN_TEXT}` }]);
      await new Promise((r) => setTimeout(r, 120));
      await pilot.fw.maintenanceTick();
      expect(pilot.adapter.completeRequests).toHaveLength(0);
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(0);
      expect(pilot.git('rev-parse', 'HEAD')).toBe(headBefore);

      // 2) Host quiesces WHILE background Review is mid-inference:
      //    post-inference revalidation MUST refuse OKFy write and refuse frontier credit!
      blockNextComplete = true;
      await pilot.fw.resume();
      await entered.promise;
      expect(pilot.adapter.completeRequests).toHaveLength(1);
      await pilot.fw.quiesce({ reason: 'test-hold-mid-flight' });
      gate.resolve();
      await waitForCondition(() => pilot.strategy.checkReadiness().ready, 10_000, 20, 'quiesce abort settle');
      expect(pilot.git('rev-parse', 'HEAD')).toBe(headBefore);
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(0);
      expect(pilot.strategy.getState().pendingGeneration).toBeNull();

      // 3) Compression hold placed WHILE background Review is mid-inference:
      //    post-inference revalidation MUST refuse OKFy write and refuse frontier credit!
      gate = Promise.withResolvers<void>();
      entered = Promise.withResolvers<void>();
      blockNextComplete = true;
      const firstMsg = pilot.cm.getAllMessages()[0]!;
      await pilot.fw.resume();
      await entered.promise;
      expect(pilot.adapter.completeRequests).toHaveLength(2);
      pilot.cm.holdCompression(firstMsg.id);
      gate.resolve();
      await waitForCondition(() => pilot.strategy.checkReadiness().ready, 10_000, 20, 'compression-hold abort settle');
      expect(pilot.git('rev-parse', 'HEAD')).toBe(headBefore);
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(0);
      expect(pilot.strategy.getState().pendingGeneration).toBeNull();

      // While compression hold remains active, further maintenance ticks run ZERO Reviews.
      await new Promise((r) => setTimeout(r, 100));
      await pilot.fw.maintenanceTick();
      expect(pilot.adapter.completeRequests).toHaveLength(2);

      // Once compression hold is released, native maintenance completes the Review cleanly.
      blockNextComplete = false;
      pilot.cm.releaseCompression([firstMsg.id]);
      await waitForCondition(
        () =>
          pilot.strategy.getReviewedThroughSequence() === firstMsg.sequence &&
          pilot.strategy.checkReadiness().ready,
        15_000,
        20,
        'post-release Review completion',
      );
      expect(pilot.adapter.completeRequests).toHaveLength(3);
      expect(pilot.git('rev-list', '--count', `${headBefore}..HEAD`)).toBe('1');
      expect(pilot.strategy.getState().pendingGeneration?.tag).toBe('gen.1');
    },
    120_000,
  );

  test.skipIf(!HAS_PINNED_OKFY)(
    'quiesce after OKFy write start finalizes confirmed real-local-OKFy commit without false latch, credits pending gen.1, runs no extra Review, and maintain waits for completion',
    async () => {
      const pilot = await bootPilot({
        proactiveReview: { enabled: true, pressureRatio: 0.35 },
        contextBudgetTokens: 1600,
        maxTokens: 100,
        maintenanceIntervalMs: 30,
      });
      const headBefore = pilot.git('rev-parse', 'HEAD');

      const coordinator = (pilot.bundleMod as unknown as { coordinator: BundleMemoryCoordinator }).coordinator;
      const reviewMem = coordinator.reviewMemory!;
      const origWrite = reviewMem.write.bind(reviewMem);
      const writeStarted = Promise.withResolvers<void>();
      const allowCommit = Promise.withResolvers<void>();
      let writeDispatches = 0;
      let writeSettled = false;

      reviewMem.write = async (id, content, base, evidence) => {
        writeDispatches++;
        writeStarted.resolve();
        await allowCommit.promise;
        try {
          return await origWrite(id, content, base, evidence);
        } finally {
          writeSettled = true;
        }
      };

      // Turn 1 crosses pressureRatio while staying under usableBudget.
      await pilot.sendUserTurn(`${SMALL_AGREEMENT_TEXT} ${PRESSURE_TURN_TEXT}`);
      const turn1EndSeq = pilot.cm.getAllMessages().at(-1)!.sequence;

      // Deterministic gate: wait until background Review passed pre-write revalidation
      // and dispatched the real OKFy write.
      await writeStarted.promise;
      expect(writeDispatches).toBe(1);
      expect(writeSettled).toBe(false);
      expect(pilot.adapter.completeRequests).toHaveLength(1);

      // Quiesce host AFTER write start: host reports quiesced+drained even while
      // maintenance / OKFy write is still in flight.
      const quiesceStatus = await pilot.fw.quiesce({ reason: 'probe-quiesce-after-write-start' });
      expect(quiesceStatus.quiesced).toBe(true);
      expect(quiesceStatus.drained).toBe(true);
      expect(writeSettled).toBe(false);
      expect(coordinator.isReviewInFlight()).toBe(true);
      expect(pilot.strategy.checkReadiness().ready).toBe(false);

      // Operator `maintain` (maintenanceTick) joins the running pass and MUST wait
      // until the in-flight OKFy write commits and finalizes.
      let maintainResolved = false;
      const maintainPromise = pilot.fw.maintenanceTick().then((snap) => {
        maintainResolved = true;
        return snap;
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(maintainResolved).toBe(false);
      expect(writeSettled).toBe(false);

      // Release the gated real-local-OKFy write so pinned OKFy commits and returns its native receipt.
      allowCommit.resolve();
      const maintainSnap = await maintainPromise;

      expect(maintainResolved).toBe(true);
      expect(writeSettled).toBe(true);
      expect(maintainSnap.ran).toBe(true);
      expect(maintainSnap.current).toBeNull();
      expect(maintainSnap.agents[0]?.ready).toBe(true);

      // Exactly one real OKFy write committed, pending gen.1 credited, ZERO false latch/alert.
      const reviewCommit = pilot.git('rev-parse', 'HEAD');
      expect(reviewCommit).not.toBe(headBefore);
      expect(writeDispatches).toBe(1);
      expect(pilot.git('rev-list', '--count', `${headBefore}..HEAD`)).toBe('1');
      expect(readFileSync(join(pilot.bundleDir, `${REVIEW_NOTE_ID}.md`), 'utf8')).toContain(ORIGINATING_CODE);
      expect(coordinator.hasUnreconciledWrite()).toBe(false);
      expect(pilot.alerts).toEqual([]);
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(turn1EndSeq);
      expect(pilot.strategy.getActiveGeneration().tag).toBe('gen.0');
      expect(pilot.strategy.getAnchor()).toBe(0);
      expect(pilot.strategy.getState().pendingGeneration).toMatchObject({
        gen: 1,
        tag: 'gen.1',
        gitCommit: reviewCommit,
        reviewedThroughSequence: turn1EndSeq,
        sharedNote: { id: REVIEW_NOTE_ID },
      });

      // No extra Review while still quiesced or after resume.
      await new Promise((r) => setTimeout(r, 100));
      await pilot.fw.maintenanceTick();
      expect(pilot.adapter.completeRequests).toHaveLength(1);
      expect(writeDispatches).toBe(1);

      await pilot.fw.resume();
      await new Promise((r) => setTimeout(r, 100));
      await pilot.fw.maintenanceTick();
      expect(pilot.adapter.completeRequests).toHaveLength(1);
      expect(writeDispatches).toBe(1);
      expect(pilot.git('rev-list', '--count', `${headBefore}..HEAD`)).toBe('1');

      // Rollover is not frozen: an overflow turn activates pending gen.1 cleanly.
      pilot.adapter.completeResponder = () => JSON.stringify({ updates: [] });
      await pilot.sendUserTurn(OVERFLOW_TURN_TEXT);
      expect(pilot.strategy.getActiveGeneration().tag).toBe('gen.1');
      expect(pilot.strategy.getState().pendingGeneration).toBeNull();
      expect(pilot.strategy.getAnchor()).toBeGreaterThan(0);
      expect(pilot.alerts).toEqual([]);
    },
    120_000,
  );

  test.skipIf(!HAS_PINNED_OKFY)(
    'genuine staleness (compression hold) and module-stop racing an in-flight OKFy write stay fenced without replay',
    async () => {
      // Sub-case 1: compression hold placed on a reviewed message after OKFy write start.
      {
        const pilot = await bootPilot({
          proactiveReview: { enabled: true, pressureRatio: 0.35 },
          contextBudgetTokens: 1600,
          maxTokens: 100,
          maintenanceIntervalMs: 30,
        });
        const headBefore = pilot.git('rev-parse', 'HEAD');
        const coordinator = (pilot.bundleMod as unknown as { coordinator: BundleMemoryCoordinator }).coordinator;
        const reviewMem = coordinator.reviewMemory!;
        const origWrite = reviewMem.write.bind(reviewMem);
        const writeStarted = Promise.withResolvers<void>();
        const allowCommit = Promise.withResolvers<void>();
        let writeDispatches = 0;

        reviewMem.write = async (id, content, base, evidence) => {
          writeDispatches++;
          writeStarted.resolve();
          await allowCommit.promise;
          return origWrite(id, content, base, evidence);
        };

        await pilot.sendUserTurn(`${SMALL_AGREEMENT_TEXT} ${PRESSURE_TURN_TEXT}`);
        await writeStarted.promise;

        // Place BOTH quiesce and a genuine compression hold on the reviewed prefix while write is in flight.
        await pilot.fw.quiesce({ reason: 'probe-stale-hold-during-write' });
        const firstMsg = pilot.cm.getAllMessages()[0]!;
        pilot.cm.holdCompression(firstMsg.id);
        allowCommit.resolve();

        await pilot.fw.maintenanceTick();

        // Real OKFy commit landed, so genuine staleness MUST stay fenced (latched, no credit, no replay).
        expect(writeDispatches).toBe(1);
        expect(pilot.git('rev-list', '--count', `${headBefore}..HEAD`)).toBe('1');
        expect(coordinator.hasUnreconciledWrite()).toBe(true);
        expect(pilot.strategy.getReviewedThroughSequence()).toBe(0);
        expect(pilot.strategy.getState().pendingGeneration).toBeNull();
        expect(pilot.alerts.filter((a) => a.kind === DEFAULT_REVIEW_WRITE_ALERT_KIND)).toHaveLength(1);

        // Releasing hold + resuming MUST NOT replay or clear the unreconciled-write fence.
        pilot.cm.releaseCompression([firstMsg.id]);
        await pilot.fw.resume();
        await new Promise((r) => setTimeout(r, 100));
        await pilot.fw.maintenanceTick();
        expect(pilot.adapter.completeRequests).toHaveLength(1);
        expect(writeDispatches).toBe(1);
        expect(coordinator.hasUnreconciledWrite()).toBe(true);

        await pilot.fw.stop();
        frameworksToStop.pop();
      }

      // Sub-case 2: module stop racing an already-dispatched OKFy write is NOT assumed safe to finalize.
      {
        const pilot = await bootPilot({
          proactiveReview: { enabled: true, pressureRatio: 0.35 },
          contextBudgetTokens: 1600,
          maxTokens: 100,
          maintenanceIntervalMs: 30,
        });
        const headBefore = pilot.git('rev-parse', 'HEAD');
        const coordinator = (pilot.bundleMod as unknown as { coordinator: BundleMemoryCoordinator }).coordinator;
        const reviewMem = coordinator.reviewMemory!;
        const origWrite = reviewMem.write.bind(reviewMem);
        const writeStarted = Promise.withResolvers<void>();
        const allowCommit = Promise.withResolvers<void>();
        let writeDispatches = 0;

        reviewMem.write = async (id, content, base, evidence) => {
          writeDispatches++;
          writeStarted.resolve();
          await allowCommit.promise;
          return origWrite(id, content, base, evidence);
        };

        await pilot.sendUserTurn(`${SMALL_AGREEMENT_TEXT} ${PRESSURE_TURN_TEXT}`);
        await writeStarted.promise;

        coordinator.setStopped(true);
        allowCommit.resolve();

        await waitForCondition(() => !coordinator.isReviewInFlight(), 15_000, 20, 'module-stopped write settle');

        expect(writeDispatches).toBe(1);
        expect(pilot.git('rev-list', '--count', `${headBefore}..HEAD`)).toBe('1');
        expect(coordinator.hasUnreconciledWrite()).toBe(true);
        expect(pilot.strategy.getReviewedThroughSequence()).toBe(0);
        expect(pilot.strategy.getState().pendingGeneration).toBeNull();
        expect(pilot.alerts.filter((a) => a.kind === DEFAULT_REVIEW_WRITE_ALERT_KIND)).toHaveLength(1);
        expect(pilot.adapter.completeRequests).toHaveLength(1);
      }
    },
    120_000,
  );

  test.skipIf(!HAS_PINNED_OKFY)(
    'shutdown stops new background Review cleanly without error alerts, writes, or frontier credit',
    async () => {
      const pilot = await bootPilot({
        proactiveReview: { enabled: true, idleDelayMs: 250 },
        contextBudgetTokens: 4000,
        maxTokens: 100,
        maintenanceIntervalMs: 30,
      });
      const headBefore = pilot.git('rev-parse', 'HEAD');

      await pilot.sendUserTurn(SMALL_AGREEMENT_TEXT);
      expect(pilot.adapter.completeRequests).toHaveLength(0);

      // Stop framework BEFORE idleDelayMs fires, then wait past idleDelayMs:
      // ZERO new Review work may run during or after shutdown.
      await pilot.fw.stop();
      frameworksToStop.pop();
      await new Promise((r) => setTimeout(r, 320));

      expect(pilot.adapter.completeRequests).toHaveLength(0);
      expect(pilot.git('rev-parse', 'HEAD')).toBe(headBefore);
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(0);
      expect(pilot.alerts).toEqual([]);
    },
    120_000,
  );

  test.skipIf(!HAS_PINNED_OKFY)(
    'ambiguous OKFy write preserves exact uncertain latch without automatic replay or premature clear under proactive mode',
    async () => {
      const pilot = await bootPilot({
        proactiveReview: { enabled: true, pressureRatio: 0.35 },
        contextBudgetTokens: 1600,
        maxTokens: 100,
        maintenanceIntervalMs: 30,
      });
      const headBefore = pilot.git('rev-parse', 'HEAD');

      // Intercept the direct review writer to simulate an ambiguous dispatched write outcome.
      const coordinator = (pilot.bundleMod as unknown as { coordinator: { reviewMemory?: { write: (...args: unknown[]) => Promise<unknown> }; hasUnreconciledWrite: () => boolean } }).coordinator;
      const originalReviewMem = coordinator.reviewMemory!;
      let writeAttempts = 0;
      originalReviewMem.write = async () => {
        writeAttempts++;
        throw new OkfyWriteAmbiguousError('11111111-2222-4333-8444-555555555555', new Error('simulated lost direct receipt'));
      };

      await pilot.sendUserTurn(`${SMALL_AGREEMENT_TEXT} ${PRESSURE_TURN_TEXT}`);
      await waitForCondition(
        () => writeAttempts === 1 && pilot.strategy.checkReadiness().ready,
        15_000,
        20,
        'ambiguous write latch',
      );

      expect(pilot.adapter.completeRequests).toHaveLength(1);
      expect(writeAttempts).toBe(1);
      expect(coordinator.hasUnreconciledWrite()).toBe(true);
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(0);
      expect(pilot.strategy.getState().pendingGeneration).toBeNull();
      expect(pilot.git('rev-parse', 'HEAD')).toBe(headBefore);
      expect(pilot.alerts.filter((a) => a.kind === DEFAULT_REVIEW_WRITE_ALERT_KIND)).toHaveLength(1);

      // Additional messages, maintenance intervals, maintenanceTick, and under-budget turns MUST NOT replay or clear the latch.
      await pilot.sendUserTurn(UNDER_BUDGET_FOLLOWUP_TEXT);
      await new Promise((r) => setTimeout(r, 150));
      await pilot.fw.maintenanceTick();

      expect(pilot.adapter.completeRequests).toHaveLength(1);
      expect(writeAttempts).toBe(1);
      expect(coordinator.hasUnreconciledWrite()).toBe(true);
      expect(pilot.alerts.filter((a) => a.kind === DEFAULT_REVIEW_WRITE_ALERT_KIND)).toHaveLength(1);
    },
    120_000,
  );

  test.skipIf(!HAS_PINNED_OKFY)(
    'default config (proactiveReview omitted) stays strictly overflow-only under high pressure and idle',
    async () => {
      const pilot = await bootPilot({
        contextBudgetTokens: 1600,
        maxTokens: 100,
        maintenanceIntervalMs: 30,
      });
      const headBefore = pilot.git('rev-parse', 'HEAD');

      // High under-budget usage (~70% of 1500) + idle wait: ZERO proactive Review when not opted in.
      await pilot.sendUserTurn(`${SMALL_AGREEMENT_TEXT} ${PRESSURE_TURN_TEXT}`);
      await new Promise((r) => setTimeout(r, 200));
      await pilot.fw.maintenanceTick();
      expect(pilot.adapter.completeRequests).toHaveLength(0);
      expect(pilot.strategy.getReviewedThroughSequence()).toBe(0);
      expect(pilot.git('rev-parse', 'HEAD')).toBe(headBefore);

      // Crossing usableBudget triggers the existing overflow Review path as before.
      await pilot.sendUserTurn(OVERFLOW_TURN_TEXT);
      expect(pilot.alerts.some((a) => a.kind === 'bundle-rollover-blocked')).toBe(true);
      const readiness = pilot.strategy.checkReadiness();
      if (!readiness.ready && readiness.pendingWork) {
        await readiness.pendingWork;
      }
      expect(pilot.adapter.completeRequests).toHaveLength(1);
      expect(pilot.git('rev-list', '--count', `${headBefore}..HEAD`)).toBe('1');
      expect(pilot.strategy.getState().pendingGeneration?.tag).toBe('gen.1');
    },
    120_000,
  );
});
