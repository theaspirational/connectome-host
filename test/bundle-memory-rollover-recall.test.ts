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
import type { BundleMemoryModule, BundleMemoryStrategy } from '../extensions/bundle-memory/index.js';
import { provisionBundleMemory } from '../scripts/pilot/provision-bundle-memory.js';

const OKFY_PYTHON = process.env.OKFY_PYTHON ?? '';
const OKFY_REPO = process.env.OKFY_REPO ?? '';
const HAS_PINNED_OKFY =
  OKFY_PYTHON.length > 0 &&
  existsSync(OKFY_PYTHON) &&
  OKFY_REPO.length > 0 &&
  existsSync(join(OKFY_REPO, '.git'));

const ORIGINATING_CODE = 'AMBER-QUARTZ-42';
const ORIGINATING_PIER = 'Pier Seven';
const ORIGINATING_DAY = 'Thursdays';
const ORIGINATING_PHRASE = 'brass lantern';
const ORIGINATING_TOKENS = [ORIGINATING_CODE, ORIGINATING_PIER, ORIGINATING_DAY, ORIGINATING_PHRASE] as const;

const AGREEMENT_TURN_TEXT =
  `Synthetic agreement: Harbor Watch uses ${ORIGINATING_PHRASE} code ${ORIGINATING_CODE} ` +
  `and meets on ${ORIGINATING_DAY} at ${ORIGINATING_PIER}. ` +
  'Shift ledger context: ' + 'quiet-berth-watch '.repeat(90);
const CHECK_NOTES_TURN_TEXT =
  'Before we move on, check whether any bundle notes currently exist for our shift roster.';
const OVERFLOW_FILLER_TURN_TEXT =
  'Routine tide log entry without special codes: ' + 'harbor-tide-steady '.repeat(135);
const RECALL_TURN_TEXT =
  'What lantern code and meeting pier did we settle on for Harbor Watch?';
const STEADY_FOLLOWUP_TEXT = 'Confirmed, thank you.';

const REVIEW_NOTE_ID = 'notes/harbor-watch-agreement';

interface TraceRecord {
  kind: 'stream' | 'complete';
  index: number;
  model: string;
  systemGeneration: string | null;
  systemHasVerifiedDna: boolean;
  systemHasOriginatingWords: boolean;
  messageCount: number;
  messagesHaveOriginatingWords: boolean;
  toolCount: number;
  emittedTools: Array<{ id: string; name: string; input: Record<string, unknown> }>;
  observedToolResults: Array<{ toolUseId: string; isError: boolean; snippet: string }>;
  responseSummary: string;
}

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

/** The generation tag a request names: a Review states it in its protocol; the ordinary pack carries none. */
function parseGenerationTag(text: string): string | null {
  const match = text.match(/Memory Review, generation (gen\.\d+)\./);
  return match ? match[1]! : null;
}

/**
 * Deterministic fake provider transport that inspects actual formatted
 * requests and tool results rather than hardcoding recalled note IDs or
 * pre-seeded answers.
 */
class ScriptedDirectLaneAdapter implements ProviderAdapter {
  readonly name = 'mock-direct-lane';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly streamRequests: ProviderRequest[] = [];
  readonly completeRequests: ProviderRequest[] = [];
  readonly trace: TraceRecord[] = [];

  constructor(private readonly expectedDnaPrefix: string) {}

  supportsModel(_modelId: string): boolean {
    return true;
  }

  private recordTrace(
    kind: 'stream' | 'complete',
    index: number,
    request: ProviderRequest,
    emittedTools: Array<{ id: string; name: string; input: Record<string, unknown> }>,
    responseSummary: string,
  ): void {
    const sys = systemTextOf(request);
    const serializedMessages = JSON.stringify(request.messages);
    const toolResults = extractToolResults(request);
    this.trace.push({
      kind,
      index,
      model: request.model,
      systemGeneration: parseGenerationTag(sys + serializedMessages),
      systemHasVerifiedDna: sys.trimStart().startsWith(this.expectedDnaPrefix),
      systemHasOriginatingWords: containsAny(sys, ORIGINATING_TOKENS),
      messageCount: request.messages.length,
      messagesHaveOriginatingWords: containsAny(serializedMessages, ORIGINATING_TOKENS),
      toolCount: Array.isArray(request.tools) ? request.tools.length : 0,
      emittedTools,
      observedToolResults: toolResults.map((r) => ({
        toolUseId: r.toolUseId,
        isError: r.isError,
        snippet: r.text.slice(0, 160),
      })),
      responseSummary,
    });
  }

  async complete(
    request: ProviderRequest,
    options?: Parameters<ProviderAdapter['complete']>[1],
  ): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    const idx = this.completeRequests.length;
    this.completeRequests.push(structuredClone(request));

    const promptText = JSON.stringify(request.messages);
    if (!promptText.includes(ORIGINATING_CODE) || !promptText.includes(ORIGINATING_PIER)) {
      throw new Error('Fake Review provider expected synthetic agreement in quoted transcript');
    }

    const reviewJson = JSON.stringify({
      updates: [
        {
          path: REVIEW_NOTE_ID,
          content: [
            '---',
            'type: Memory',
            'title: Harbor Watch Agreement',
            'description: Synthetic agreement captured by offline Memory Review.',
            '---',
            '',
            '# Harbor Watch Agreement',
            '',
            `Harbor Watch uses ${ORIGINATING_PHRASE} code ${ORIGINATING_CODE} ` +
              `and meets on ${ORIGINATING_DAY} at ${ORIGINATING_PIER}.`,
            '',
          ].join('\n'),
        },
      ],
    });

    this.recordTrace('complete', idx, request, [], `review-update:${REVIEW_NOTE_ID}`);
    return {
      content: [{ type: 'text', text: reviewJson }],
      stopReason: 'end_turn',
      usage: { inputTokens: 120, outputTokens: 60 },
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
      this.recordTrace(
        'stream',
        idx,
        request,
        blocks.map((b) => ({ id: b.id, name: b.name, input: b.input })),
        `tool_use:${blocks.map((b) => b.name).join(',')}`,
      );
      return {
        content: blocks,
        stopReason: 'tool_use',
        usage: { inputTokens: 80, outputTokens: 20 },
        model: request.model,
        rawRequest: request,
        raw: { mock: true },
      };
    };

    const emitText = (text: string): ProviderResponse => {
      callbacks.onChunk(text);
      this.recordTrace('stream', idx, request, [], text);
      return {
        content: [{ type: 'text', text }],
        stopReason: 'end_turn',
        usage: { inputTokens: 80, outputTokens: 25 },
        model: request.model,
        rawRequest: request,
        raw: { mock: true },
      };
    };

    // Turn 1: initial synthetic agreement (only when the originating user turn itself is in raw context)
    if (serializedMessages.includes(AGREEMENT_TURN_TEXT) && !serializedMessages.includes(CHECK_NOTES_TURN_TEXT)) {
      return emitText('Agreed and acknowledged.');
    }

    // Turn 2: pre-review read-only overview check (complete tool exchange in reviewed prefix)
    if (serializedMessages.includes(CHECK_NOTES_TURN_TEXT)) {
      const preOverview = toolResultById.get('pre-review-overview');
      if (!preOverview) {
        return emitToolCalls([
          { id: 'pre-review-overview', name: 'memory--okfy_overview', input: { listing: true } },
        ]);
      }
      const parsed = JSON.parse(preOverview.text) as { total?: number };
      return emitText(`Confirmed: bundle currently has ${parsed.total ?? -1} notes.`);
    }

    // Turn 4 (post-rollover recall): discover the note via read-only tools only
    if (serializedMessages.includes(RECALL_TURN_TEXT) && !serializedMessages.includes(STEADY_FOLLOWUP_TEXT)) {
      const showRes = toolResultById.get('recall-show');
      if (showRes) {
        const shown = JSON.parse(showRes.text) as { id?: string; content?: string };
        const body = shown.content ?? '';
        const codeMatch = body.match(/code ([A-Z0-9-]+)/);
        const pierMatch = body.match(/at (Pier [A-Za-z]+)/);
        const dayMatch = body.match(/on ([A-Za-z]+s)/);
        return emitText(
          `From note ${shown.id}: code ${codeMatch?.[1] ?? 'unknown'}, ` +
            `meeting on ${dayMatch?.[1] ?? 'unknown'} at ${pierMatch?.[1] ?? 'unknown'}.`,
        );
      }

      const queryRes = toolResultById.get('recall-query');
      if (queryRes) {
        const parsed = JSON.parse(queryRes.text) as { results?: Array<{ id: string }> };
        const discoveredId = parsed.results?.[0]?.id;
        if (!discoveredId) {
          throw new Error(`Expected memory--okfy_query to discover a note, got: ${queryRes.text}`);
        }
        return emitToolCalls([
          { id: 'recall-show', name: 'memory--okfy_show', input: { concept_id: discoveredId } },
        ]);
      }

      return emitToolCalls([
        { id: 'recall-overview', name: 'memory--okfy_overview', input: { listing: true } },
        { id: 'recall-query', name: 'memory--okfy_query', input: { text: 'Harbor Watch lantern pier' } },
      ]);
    }

    // Turn 5: post-rollover steady-state follow-up
    return emitText('Standing by on the active generation.');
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

describe('Bundle Memory Direct Lane — Offline Rollover & Read-Only Recall', () => {
  let tmpRoot: string;
  let cleanHome: string;
  const frameworksToStop: AgentFramework[] = [];

  beforeEach(() => {
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-memory-rollover-recall-')));
    cleanHome = join(tmpRoot, 'clean-home');
    mkdirSync(join(cleanHome, 'tmp'), { recursive: true });
  });

  afterEach(async () => {
    while (frameworksToStop.length > 0) {
      const fw = frameworksToStop.pop()!;
      await fw.stop().catch(() => {});
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test.skipIf(!HAS_PINNED_OKFY)(
    'built-in overflow Review -> pinned OKFy ebb8827d note -> real next-turn rollover -> originating words absent from raw context, store retained, recall via read-only memory tools',
    async () => {
      const agentDir = join(tmpRoot, 'example-offline-pilot');
      const provisioned = provisionBundleMemory({
        targetDir: agentDir,
        okfyPython: OKFY_PYTHON,
        okfyRepo: OKFY_REPO,
        hostEnv: cleanChildBaseEnv(cleanHome),
      });
      expect(provisioned.okfySourceMode).toBe('git-archive');
      expect(provisioned.okfyPin).toBe('ebb8827d0cfd587c01da666a8ad8864bf9df7d32');

      const bundleDir = provisioned.bundleDir;
      const notesDir = join(bundleDir, 'notes');
      const initialNotes = existsSync(notesDir)
        ? readdirSync(notesDir).filter((name) => name.endsWith('.md'))
        : [];
      expect(initialNotes).toEqual([]);

      const git = (...args: string[]) =>
        execFileSync('git', ['-C', bundleDir, ...args], {
          env: cleanChildBaseEnv(cleanHome),
          encoding: 'utf8',
        }).trim();
      const headBeforeReview = git('rev-parse', 'HEAD');

      const envMap = parseEnvFile(provisioned.envFilePath);
      const savedEnv: Record<string, string | undefined> = {
        HOME: process.env.HOME,
        MEMORY_BUNDLE_PATH: process.env.MEMORY_BUNDLE_PATH,
        OKFY_MEMORY_COMMAND: process.env.OKFY_MEMORY_COMMAND,
      };
      process.env.HOME = cleanHome;
      process.env.MEMORY_BUNDLE_PATH = envMap.MEMORY_BUNDLE_PATH;
      process.env.OKFY_MEMORY_COMMAND = envMap.OKFY_MEMORY_COMMAND;

      try {
        const recipe = await loadRecipe(provisioned.recipePath);
        const registry = await loadExtensions(recipe);
        const timeZone = resolveTimeZone(recipe.agent.timezone);
        const storeDir = join(tmpRoot, 'session-store');
        const finalServers = mergeRecipeServers(
          (recipe.mcpServers ?? {}) as unknown as Record<string, Record<string, unknown>>,
          [],
        ).map((server) => ({
          ...server,
          env: composeMcplChildEnv(server.env as Record<string, string> | undefined, timeZone),
        }));
        const isolated = registry.toolIsolation!(recipe, finalServers, storeDir);
        const model = recipe.agent.model!;
        const strategy = buildFrameworkStrategy(
          recipe,
          model,
          timeZone,
          registry,
          'PilotAgent',
        ) as BundleMemoryStrategy;
        const bundleMod = registry.modules[0]!.factory({
          timeZone,
          storePath: storeDir,
          model,
          config: registry.modules[0]!.config,
          agentName: 'PilotAgent',
          strategyFactory: () => buildFrameworkStrategy(recipe, model, timeZone, registry, 'PilotAgent'),
        }) as BundleMemoryModule;

        const manifest = readDnaManifest(bundleDir);
        const adapter = new ScriptedDirectLaneAdapter('# DNA\n\n' + manifest.text.trimStart());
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
          agents: [
            {
              ...buildFrameworkAgentConfig(recipe, 'PilotAgent', model, strategy),
              contextBudgetTokens: 1600,
              maxTokens: 100,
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

        // Fresh state — no fabricated frontier or pre-staged generation.
        expect(strategy.getActiveGeneration().tag).toBe('gen.0');
        expect(strategy.getAnchor()).toBe(0);
        expect(strategy.getReviewedThroughSequence()).toBe(0);
        expect(strategy.getState().pendingGeneration).toBeNull();

        const sendUserTurn = async (text: string) => {
          fw.pushEvent({
            type: 'external-message',
            source: 'test',
            content: text,
          } as unknown as ProcessEvent);
          await fw.runUntilIdle();
        };

        // Turn 1: establish synthetic agreement under budget.
        await sendUserTurn(AGREEMENT_TURN_TEXT);
        expect(adapter.streamRequests).toHaveLength(1);
        expect(adapter.completeRequests).toHaveLength(0);

        const agreementRow = cm
          .getAllMessages()
          .find((m) => m.content.some((b) => b.type === 'text' && b.text === AGREEMENT_TURN_TEXT))!;
        expect(agreementRow).toBeDefined();

        // Turn 2: ordinary read-only overview check confirms 0 seeded notes and adds a complete tool exchange.
        await sendUserTurn(CHECK_NOTES_TURN_TEXT);
        expect(adapter.streamRequests).toHaveLength(3);
        expect(adapter.completeRequests).toHaveLength(0);
        const preReviewToolResult = cm
          .getAllMessages()
          .flatMap((m) => m.content)
          .find((b) => b.type === 'tool_result' && b.toolUseId === 'pre-review-overview');
        expect(preReviewToolResult).toBeDefined();
        expect(preReviewToolResult?.type === 'tool_result' && typeof preReviewToolResult.content === 'string').toBe(true);
        if (preReviewToolResult?.type === 'tool_result' && typeof preReviewToolResult.content === 'string') {
          expect(JSON.parse(preReviewToolResult.content)).toMatchObject({ scope: 'notes', concepts: [], total: 0 });
        }

        // Turn 3: ordinary message crosses usableBudget (1100 tokens).
        // Built-in BundleMemoryStrategy.select() blocks with RolloverBlockedError,
        // pauses ordinary turns, and automatically triggers Memory Review.
        const streamsBeforeOverflow = adapter.streamRequests.length;
        await sendUserTurn(OVERFLOW_FILLER_TURN_TEXT);
        expect(adapter.streamRequests).toHaveLength(streamsBeforeOverflow);
        expect(alerts.some((a) => a.kind === 'bundle-rollover-blocked')).toBe(true);
        expect(failedInferences.some((msg) => msg.includes('(unreviewed:'))).toBe(true);

        // Observe completion via built-in checkReadiness() — never call triggerMemoryReview() manually.
        const readiness = strategy.checkReadiness();
        if (!readiness.ready && readiness.pendingWork) {
          await readiness.pendingWork;
        }
        expect(strategy.checkReadiness().ready).toBe(true);
        expect(adapter.completeRequests).toHaveLength(1);

        const overflowRow = cm
          .getAllMessages()
          .find((m) => m.content.some((b) => b.type === 'text' && b.text === OVERFLOW_FILLER_TURN_TEXT))!;
        expect(overflowRow).toBeDefined();

        // Verify real OKFy direct write landed on disk & Git, while gen.1 stays pending until rollover.
        const reviewCommit = git('rev-parse', 'HEAD');
        expect(reviewCommit).not.toBe(headBeforeReview);
        expect(git('rev-list', '--count', `${headBeforeReview}..HEAD`)).toBe('1');
        const changedByReview = git('diff', '--name-only', headBeforeReview).split('\n').sort();
        expect(changedByReview).toEqual(['log.md', 'meta/memory.jsonl', `${REVIEW_NOTE_ID}.md`]);
        const writtenNote = readFileSync(join(bundleDir, `${REVIEW_NOTE_ID}.md`), 'utf8');
        expect(writtenNote).toContain(ORIGINATING_CODE);
        expect(writtenNote).toContain(ORIGINATING_PIER);
        expect(writtenNote).toContain(agreementRow.id);

        expect(strategy.getActiveGeneration().tag).toBe('gen.0');
        expect(strategy.getAnchor()).toBe(0);
        expect(strategy.getReviewedThroughSequence()).toBe(overflowRow.sequence);
        expect(strategy.getState().pendingGeneration).toMatchObject({
          gen: 1,
          tag: 'gen.1',
          gitCommit: reviewCommit,
          reviewedThroughSequence: overflowRow.sequence,
          sharedNote: { id: REVIEW_NOTE_ID },
        });

        // Turn 4: real supported next turn activates pending gen.1, rolls at a safe reviewed
        // complete boundary, omits originating agreement words from recent raw context, and
        // recovers the note through ordinary read-only memory tools.
        const streamsBeforeRecall = adapter.streamRequests.length;
        await sendUserTurn(RECALL_TURN_TEXT);
        expect(adapter.streamRequests).toHaveLength(streamsBeforeRecall + 3);
        expect(adapter.completeRequests).toHaveLength(1);

        const recallQuestionRow = cm
          .getAllMessages()
          .find((m) => m.content.some((b) => b.type === 'text' && b.text === RECALL_TURN_TEXT))!;
        expect(recallQuestionRow).toBeDefined();

        // Pending generation activated and anchor moved past the reviewed prefix (and past the agreement).
        expect(strategy.getActiveGeneration().tag).toBe('gen.1');
        expect(strategy.getState().pendingGeneration).toBeNull();
        expect(strategy.getAnchor()).toBeGreaterThan(agreementRow.sequence);
        expect(strategy.getAnchor()).toBeLessThanOrEqual(recallQuestionRow.sequence);
        expect(alerts.some((a) => a.kind === 'bundle-rollover-blocked-clear')).toBe(true);

        // Round 1 of Turn 4: originating agreement words MUST NOT be in system prompt or raw messages.
        const recallRound1 = adapter.streamRequests[streamsBeforeRecall]!;
        const recallRound1System = systemTextOf(recallRound1);
        const recallRound1Messages = JSON.stringify(recallRound1.messages);
        expect(recallRound1System.trimStart()).toStartWith('# DNA\n\n' + manifest.text.trimStart());
        expect(recallRound1System).toContain('# Core memory\nYou change it only during Memory Review.');
        expect(containsAny(recallRound1System, ORIGINATING_TOKENS)).toBe(false);
        expect(containsAny(recallRound1Messages, ORIGINATING_TOKENS)).toBe(false);
        expect(recallRound1Messages).toContain(RECALL_TURN_TEXT);

        // Original Chronicle store still retains the verbatim originating agreement and is searchable via HistoryModule.
        expect(cm.getMessage(agreementRow.id)?.content).toEqual(agreementRow.content);
        const historyHit = await history.handleToolCall({
          id: 'history-verify',
          name: 'search',
          input: { query: ORIGINATING_CODE },
        });
        expect(historyHit.success).toBe(true);
        expect(JSON.stringify(historyHit.data)).toContain(ORIGINATING_CODE);
        expect(JSON.stringify(historyHit.data)).toContain(ORIGINATING_PIER);

        // All three ordinary read-only memory tool calls succeeded without mutating the bundle.
        const allToolResults = cm
          .getAllMessages()
          .flatMap((m) => m.content)
          .filter((b) => b.type === 'tool_result');
        for (const callId of ['recall-overview', 'recall-query', 'recall-show']) {
          const res = allToolResults.find((r) => r.toolUseId === callId);
          expect(res, `missing tool_result for ${callId}`).toBeDefined();
          expect(res?.isError).not.toBe(true);
        }
        expect(JSON.stringify(allToolResults.find((r) => r.toolUseId === 'recall-overview'))).toContain(
          REVIEW_NOTE_ID,
        );
        expect(JSON.stringify(allToolResults.find((r) => r.toolUseId === 'recall-query'))).toContain(
          REVIEW_NOTE_ID,
        );
        expect(JSON.stringify(allToolResults.find((r) => r.toolUseId === 'recall-show'))).toContain(
          ORIGINATING_CODE,
        );

        const finalRecallReply = cm
          .getAllMessages()
          .filter((m) => m.participant === 'PilotAgent')
          .at(-1)!;
        const finalRecallText = JSON.stringify(finalRecallReply.content);
        expect(finalRecallText).toContain(ORIGINATING_CODE);
        expect(finalRecallText).toContain(ORIGINATING_PIER);
        expect(git('rev-parse', 'HEAD')).toBe(reviewCommit);

        // Turn 5: steady-state ordinary turn on gen.1 after rollover stays clean and omits rolled-out agreement.
        const anchorAfterRollover = strategy.getAnchor();
        const streamsBeforeSteady = adapter.streamRequests.length;
        await sendUserTurn(STEADY_FOLLOWUP_TEXT);
        expect(adapter.streamRequests).toHaveLength(streamsBeforeSteady + 1);
        expect(strategy.getAnchor()).toBe(anchorAfterRollover);
        expect(strategy.getActiveGeneration().tag).toBe('gen.1');
        expect(strategy.getState().pendingGeneration).toBeNull();
        expect(alerts.map((a) => a.kind)).toEqual(['bundle-rollover-blocked', 'bundle-rollover-blocked-clear']);
        expect(git('rev-parse', 'HEAD')).toBe(reviewCommit);

        const keptSequencesAfterRollover = cm
          .getAllMessages()
          .filter((m) => m.sequence >= anchorAfterRollover && m.sequence <= recallQuestionRow.sequence)
          .map((m) => ({ seq: m.sequence, participant: m.participant }));

        console.info(
          'Rollover + recall trace:',
          JSON.stringify({
            okfyPin: provisioned.okfyPin,
            okfySourceMode: provisioned.okfySourceMode,
            dnaSha256: provisioned.dnaSha256,
            headBeforeReview,
            reviewCommit,
            headAfterRecall: git('rev-parse', 'HEAD'),
            agreementSequence: agreementRow.sequence,
            overflowSequence: overflowRow.sequence,
            reviewedThroughSequence: strategy.getReviewedThroughSequence(),
            anchorAfterRollover,
            recallQuestionSequence: recallQuestionRow.sequence,
            keptAtRecallRound1: keptSequencesAfterRollover,
            activeGeneration: strategy.getActiveGeneration(),
            alerts: alerts.map((a) => a.kind),
            trace: adapter.trace,
          }),
        );
      } finally {
        for (const [key, val] of Object.entries(savedEnv)) {
          if (val === undefined) delete process.env[key];
          else process.env[key] = val;
        }
      }
    },
    120_000,
  );
});
