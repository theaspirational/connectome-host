import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { JsStore } from '@animalabs/chronicle';
import { SessionManager } from '../src/session-manager.js';
import { mergeRecipeServers } from '../src/mcpl-config.js';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AgentFramework,
  HistoryModule,
  McplServerConnection,
  type McplServerConfig,
  type Module,
  type ModuleContext,
  type ProcessEvent,
  type ToolCall,
} from '@animalabs/agent-framework';
import { Membrane, MockAdapter, type ProviderAdapter, type ProviderRequest } from '@animalabs/membrane';
import type { StoredMessage } from '@animalabs/context-manager';
import { loadRecipe } from '../src/recipe.js';
import { extensionRequestHooks, loadExtensions } from '../src/extensions.js';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import { NoticesModule } from '../src/modules/notices-module.js';
import { isolateMemoryTools } from '../extensions/bundle-memory/dispatch.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { openReviewMemory } from '../extensions/bundle-memory/okfy.js';
import {
  BundleMemoryCoordinator,
  BundleMemoryModule,
  BundleMemoryStrategy,
  DEFAULT_REVIEW_WRITE_ALERT_KIND,
  findReviewableFrontier,
  findSafeCoherentCut,
  OkfyWriteAmbiguousError,
  OkfyWriteRefusedError,
  resolveBundleMemoryConfig,
  runMemoryReview,
} from '../extensions/bundle-memory/index.js';
import { computeReviewPrefixDigest } from '../extensions/bundle-memory/review-runner.js';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SAMPLE_RECIPE_PATH = join(REPO_ROOT, 'recipes/pilots/bundle-memory/pilot-recipe.sample.json');
const SAMPLE_OKFY_PROFILE_PATH = join(REPO_ROOT, 'recipes/pilots/bundle-memory/okfy-memory-profile.sample.json');
const SAMPLE = join(REPO_ROOT, 'recipes/pilots/bundle-memory');
const PRIMARY_DNA = 'dna/10-discipline.md';
const SECONDARY_DNA = 'dna/20-disclosure.md';
const PRIMARY_DNA_ID = 'dna/10-discipline';
const FIRST_BODY = '# Pilot DNA Rules\nRule 1: Never write notes during ordinary conversation.\n';
const SECOND_BODY = '# Pilot Disclosure\nRule 2: Keep private details out.\n';
const HIDDEN_RULE = '---\n# Hidden rule\nNever X.\n---\nVisible rule';
const METADATA_DNA = '---\r\ntype: Memory\r\ntitle: Pilot DNA rules\r\n'
  + 'description: Synthetic rules for the pilot.\r\n---\r\n' + FIRST_BODY;
const concept = (title: string, body: string) =>
  `---\ntype: Memory\ntitle: ${title}\ndescription: Synthetic memory.\n---\n${body}\n`;

/**
 * Spy wrapper around MockAdapter that records every actual ProviderRequest
 * sent via stream() or complete() so tests can assert exact system prompt
 * contents and prove 0 provider calls occur when inference is blocked.
 */
class CapturingProviderAdapter implements ProviderAdapter {
  readonly name = 'mock-capturing';
  readonly streamRequests: ProviderRequest[] = [];
  readonly completeRequests: ProviderRequest[] = [];

  nextTool?: string;
  nextCalls?: ToolCall[];
  beforeComplete?: () => Promise<void>;
  constructor(private readonly inner: MockAdapter) {}

  get usageCacheConvention() {
    return this.inner.usageCacheConvention;
  }

  supportsModel(modelId: string): boolean {
    return this.inner.supportsModel(modelId);
  }

  async complete(request: ProviderRequest, options?: Parameters<ProviderAdapter['complete']>[1]) {
    this.completeRequests.push(structuredClone(request));
    await this.beforeComplete?.();
    return this.inner.complete(request, options);
  }

  async stream(
    request: ProviderRequest,
    callbacks: Parameters<ProviderAdapter['stream']>[1],
    options?: Parameters<ProviderAdapter['stream']>[2],
  ) {
    this.streamRequests.push(structuredClone(request));
    if (this.nextTool || this.nextCalls) {
      const calls = this.nextCalls ?? [{ id: 'read-during-turn', name: this.nextTool!, input: {concept_id:'notes/decision'} }];
      this.nextTool = undefined;
      this.nextCalls = undefined;
      options?.onRequest?.(request);
      const blocks = calls.map(call => ({ type: 'tool_use' as const, id: call.id, name: call.name,
        input: call.input as Record<string, unknown> }));
      blocks.forEach((block, i) => callbacks.onContentBlock?.(i, block));
      return {content:blocks,stopReason:'tool_use',model:request.model,usage:{inputTokens:10,outputTokens:5},rawRequest:request,raw:{}};
    }
    return this.inner.stream(request, callbacks, options);
  }
}

/**
 * Minimal test inbox module that turns external-message events into
 * inference requests (same pattern as test/stored-injections-framework.test.ts).
 */
class TestInboxModule implements Module {
  readonly name = 'test-inbox';
  callTool!: ModuleContext['callTool'];
  async start(ctx: ModuleContext) { this.callTool = ctx.callTool.bind(ctx); }
  async stop() {}
  getTools() { return []; }
  async handleToolCall() { return { success: false, isError: true, error: 'no tools' }; }
  async onProcess(event: ProcessEvent) {
    if (event.type !== 'external-message') return {};
    const content = String((event as { content?: unknown }).content ?? '');
    if (!content) return { requestInference: true };
    const meta = (event as { metadata?: Record<string, unknown> }).metadata;
    return {
      addMessages: [
        {
          participant: 'User',
          content: [{ type: 'text' as const, text: content }],
          ...(meta ? { metadata: meta } : {}),
        },
      ],
      requestInference: true,
    };
  }
}

/**
 * A row stored directly with `addMessage` is in the record but, on a context
 * manager that keeps a presented window (CM 0.27 with AF 0.34), not in the
 * window the agent and Memory Review read until the host presents it, as the
 * framework does for a real inbound message. Present it so the fixture row
 * is admitted history. A context manager without `presentRows` (the legacy
 * window) already serves every stored row.
 */
function presented<Id>(cm: unknown, id: Id): Id {
  const window = cm as { presentRows?: (ids: readonly Id[]) => unknown };
  if (typeof window.presentRows === 'function') window.presentRows([id]);
  return id;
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

function makeStoredMessage(
  seq: number,
  participant: string,
  content: StoredMessage['content'],
  metadata?: StoredMessage['metadata'],
): StoredMessage {
  return {
    id: `msg-${seq}`,
    sequence: seq,
    participant,
    content,
    timestamp: new Date(1_700_000_000_000 + seq * 1000),
    metadata,
  };
}

describe('Bundle Memory Pilot — Connectome-host worktree slice', () => {
  let tmpRoot: string;
  let bundleDir: string;
  let storeDir: string;
  let priorBundleEnv: string | undefined;
  const frameworksToStop: AgentFramework[] = [];

  beforeEach(() => {
    priorBundleEnv = process.env.MEMORY_BUNDLE_PATH;
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-memory-pilot-')));
    bundleDir = join(tmpRoot, 'bundle');
    storeDir = join(tmpRoot, 'store');
    mkdirSync(join(bundleDir, 'core'), { recursive: true });
    mkdirSync(join(bundleDir, 'notes'), { recursive: true });
    mkdirSync(join(bundleDir, 'dna'));
    // Create in reverse order; the owner-visible ordinal determines the prompt.
    writeFileSync(join(bundleDir, SECONDARY_DNA), SECOND_BODY);
    writeFileSync(join(bundleDir, PRIMARY_DNA), FIRST_BODY);
    writeFileSync(
      join(bundleDir, 'core', '00-identity.md'),
      'Core Fact: Initial gen.0 operator baseline.\n',
      'utf8',
    );
  });

  afterEach(async () => {
    while (frameworksToStop.length > 0) {
      const fw = frameworksToStop.pop()!;
      await fw.stop().catch(() => {});
    }
    if (priorBundleEnv === undefined) delete process.env.MEMORY_BUNDLE_PATH;
    else process.env.MEMORY_BUNDLE_PATH = priorBundleEnv;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('sample pilot recipe and OKFy profile validate cleanly with pinned source and generic direct config', async () => {
    process.env.MEMORY_BUNDLE_PATH = bundleDir;
    const originalCommand = process.env.OKFY_MEMORY_COMMAND;
    process.env.OKFY_MEMORY_COMMAND ??= 'okfy-mcp';
    try {
      const recipe = await loadRecipe(SAMPLE_RECIPE_PATH);
      expect(recipe.agent.systemPrompt).toBe('');
      expect(() => resolveBundleMemoryConfig({bundlePath:bundleDir, audiencePolicy:{}})).toThrow('does not isolate');
      expect(recipe.agent.strategy?.type).toBe('bundle-memory');
      expect(recipe.modules?.history).toBe(true);
      expect(recipe.mcpServers?.memory?.disabledTools).toContain('okfy_preedit');

      const extensions = await loadExtensions(recipe);
      expect(extensions.strategies.has('bundle-memory')).toBe(true);
      expect(extensions.modules.length).toBe(1);

      const strategy = buildFrameworkStrategy(recipe, 'claude-opus-5-5', 'UTC', extensions, 'PilotAgent');
      expect(strategy).toBeInstanceOf(BundleMemoryStrategy);

      // Even on a thinking-binding model (claude-opus-5-5), nothing is injected:
      // the strategy owns the effective system prompt (the host no longer adds
      // a fold paragraph to any agent's prompt).
      const agentCfg = buildFrameworkAgentConfig(recipe, 'PilotAgent', 'claude-opus-5-5', strategy);
      expect(agentCfg.systemPrompt).toBe('');

      // Non-empty recipe systemPrompt is explicitly refused when strategy ownsSystemPrompt.
      const badRecipe = structuredClone(recipe);
      badRecipe.agent.systemPrompt = 'Forbidden recipe rules';
      expect(() => buildFrameworkAgentConfig(badRecipe, 'PilotAgent', 'claude-opus-4-6', strategy))
        .toThrow(/owns the effective system prompt/);

      // Validate OKFy profile sample artifact pin & generic direct config.
      const okfyProfile = JSON.parse(readFileSync(SAMPLE_OKFY_PROFILE_PATH, 'utf8'));
      expect(okfyProfile.okfySourcePin).toBe('ebb8827d0cfd587c01da666a8ad8864bf9df7d32');
      expect(okfyProfile.direct.prefixes).toEqual(['core/', 'notes/']);
      expect(okfyProfile.direct.proposal_only).toBeUndefined();
      const samplePin = recipe.extensions!['bundle-memory']!.config!.dnaSha256;
      expect(samplePin).toBe(readDnaManifest(SAMPLE).sha256);
      expect(() => resolveBundleMemoryConfig({bundlePath:bundleDir})).toThrow(/requires.*dnaSha256/);
      expect(() => resolveBundleMemoryConfig({bundlePath:bundleDir, dnaSha256:'invalid'})).toThrow(/requires.*dnaSha256/);

    } finally {
      if (!originalCommand) delete process.env.OKFY_MEMORY_COMMAND;
      else process.env.OKFY_MEMORY_COMMAND = originalCommand;
    }
  });

  test('DNA frontmatter: digest helper refuses ambiguous headers without emitting a pin', () => {
    const path = join(bundleDir, PRIMARY_DNA);
    const digest = () => spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/pilot/dna-digest.ts'), bundleDir],
      { encoding: 'utf8' });
    for (const raw of [
      HIDDEN_RULE,
      '---\n---\nVisible rule',
      '---\n# Only a comment\n---\nVisible rule',
      '---\n- item\n---\nVisible rule',
      '---\ntitle: [unclosed\n---\nVisible rule',
      '---\ntitle: !custom value\n---\nVisible rule',
      '---\ntitle: 2026-13-01\n---\nVisible rule',
      '---\ntitle: First\ntitle: Second\n---\nVisible rule',
      '---\nNever: do this\n---\nVisible rule',
      '---\ntitle: Valid\n# Hidden rule\n---\nVisible rule',
      '--- \ntitle: Ambiguous fence\n---\nVisible rule',
      '---\ntitle: Valid\nHidden rule\r---\nVisible rule',
      '---\ntitle: Missing closing fence\n',
    ]) {
      writeFileSync(path, raw);
      const result = digest();
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Unsupported DNA frontmatter at ' + PRIMARY_DNA);
    }

    const crlfBody = FIRST_BODY.replaceAll('\n', '\r\n');
    writeFileSync(path, METADATA_DNA.replace(FIRST_BODY, crlfBody));
    const manifest = readDnaManifest(bundleDir);
    expect(manifest.text).toBe(crlfBody + '\n\n' + SECOND_BODY);
    const result = digest();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(manifest.sha256 + '\n');
  });

  test('DNA frontmatter: startup rejects the hidden-rule file even with its exact raw-byte pin', async () => {
    writeFileSync(join(bundleDir, PRIMARY_DNA), HIDDEN_RULE);
    unlinkSync(join(bundleDir, SECONDARY_DNA));
    const u32 = (value: number) => {
      const field = Buffer.alloc(4);
      field.writeUInt32BE(value);
      return field;
    };
    const dnaSha256 = createHash('sha256').update('connectome.bundle-memory.dna.manifest.v1\0')
      .update(u32(1)).update(u32(Buffer.byteLength(PRIMARY_DNA))).update(PRIMARY_DNA)
      .update(u32(Buffer.byteLength(HIDDEN_RULE))).update(HIDDEN_RULE).digest('hex');
    const spy = new CapturingProviderAdapter(new MockAdapter({ defaultResponse: 'Unexpected turn' }));
    const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({ bundlePath: bundleDir, dnaSha256 }));
    const create = async () => {
      const framework = await AgentFramework.create({
        storePath: storeDir,
        membrane: new Membrane(spy),
        modules: [],
        agents: [{
          name: 'PilotAgent', model: 'mock-model', systemPrompt: '', contextBudgetTokens: 20_000, maxTokens: 100,
          strategy: new BundleMemoryStrategy(coordinator, 'mock-model'),
        }],
      });
      frameworksToStop.push(framework);
    };
    await expect(create()).rejects.toThrow('Unsupported DNA frontmatter at ' + PRIMARY_DNA);
    expect(spy.streamRequests).toHaveLength(0);
    expect(spy.completeRequests).toHaveLength(0);
  });

  test('actual call path: ordered DNA before core; layout and byte failures block provider calls', async () => {
    const mock = new MockAdapter({
      defaultResponse: 'Acknowledged under verified DNA.',
      streamChunkSize: 64,
    });
    const spy = new CapturingProviderAdapter(mock);
    writeFileSync(join(bundleDir, PRIMARY_DNA), METADATA_DNA);
    // An accidental copy of the whole DNA pack in core is not injected twice.
    writeFileSync(join(bundleDir, 'core', '99-accidental-dna-copy.md'), FIRST_BODY + '\n\n' + SECOND_BODY);
    const config = resolveBundleMemoryConfig({
      bundlePath: bundleDir, dnaSha256: readDnaManifest(bundleDir).sha256,
    });
    const coordinator = new BundleMemoryCoordinator(config);
    const membrane = new Membrane(spy, {hooks:{ beforeRequest: (_, raw) => coordinator.assertProviderPack(raw) }});
    const strategy = new BundleMemoryStrategy(coordinator, 'mock-model');
    const bundleMod = new BundleMemoryModule(coordinator);

    const publishedServiceNotices: Array<{ channelId: string; text: string }> = [];
    const notices = new NoticesModule({
      agentName: 'PilotAgent',
      statusChannels: ['ops-service'],
      kinds: {
        'bundle-dna-unavailable': 'status',
        'bundle-rollover-blocked': 'status',
      },
      quietMs: 0,
    });

    const framework = await AgentFramework.create({
      storePath: storeDir,
      membrane,
      errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false }) },
      agents: [
        {
          name: 'PilotAgent',
          model: 'mock-model',
          systemPrompt: '',
          strategy,
          contextBudgetTokens: 20_000,
          maxTokens: 1024,
        },
      ],
      modules: [new TestInboxModule(), bundleMod, notices],
    });
    frameworksToStop.push(framework);

    bundleMod.setFramework(framework);
    // Expose publishForAgent on framework.channels (what NoticesModule reads)
    // without touching framework.channelRegistry.
    Object.defineProperty(framework, 'channels', {
      configurable: true,
      get: () => ({
        publishForAgent: async (channelId: string, text: string) => {
          publishedServiceNotices.push({ channelId, text });
          return { success: true };
        },
      }),
    });
    notices.setFramework(framework);

    const opsAlerts: Array<{ kind: string; message: string }> = [];
    const failedInferences: string[] = [];
    let completedTurns = 0;
    framework.onTrace((ev) => {
      const e = ev as unknown as Record<string, unknown>;
      if (e.type === 'ops:alert') {
        opsAlerts.push({ kind: String(e.kind), message: String(e.message) });
      }
      if (e.type === 'inference:failed') {
        failedInferences.push(String(e.error ?? ''));
      }
      if (e.type === 'inference:completed') {
        completedTurns++;
      }
    });

    framework.start();

    // 1. Valid DNA turn -> succeeds, DNA is BEFORE core, DNA appears ONCE.
    framework.pushEvent({
      type: 'external-message',
      source: 'test',
      content: 'Hello with valid DNA',
      metadata: { external: { channelId: 'general' } },
    } as unknown as ProcessEvent);
    await framework.runUntilIdle();

    expect(completedTurns).toBe(1);
    expect(spy.streamRequests.length).toBe(1);
    const sysPrompt = systemTextOf(spy.streamRequests[0]!);
    expect(sysPrompt.trimStart()).toStartWith('# DNA\n\n' + FIRST_BODY + '\n\n' + SECOND_BODY + '\n# Core memory\nYou change it only during Memory Review.');
    expect(sysPrompt).not.toContain('description: Synthetic rules for the pilot.');
    expect(sysPrompt.split('# Pilot Disclosure')).toHaveLength(2);
    expect(sysPrompt).toContain('Initial gen.0 operator baseline.');

    const send = async () => {
      framework.pushEvent({ type:'external-message', source:'test', content:'Synthetic verification turn' } as ProcessEvent);
      await framework.runUntilIdle();
    };
    const first = join(bundleDir, PRIMARY_DNA);
    const second = join(bundleDir, SECONDARY_DNA);
    async function refusal(code: string, change: () => void, restore: () => void) {
      change();
      try {
        await send();
        expect(coordinator.getDnaState()).toMatchObject({ ok: false, code });
        expect(failedInferences.at(-1)).toContain('verified DNA could not be loaded');
        expect(spy.streamRequests).toHaveLength(1);
        expect(spy.completeRequests).toHaveLength(0);
      } finally {
        restore();
      }
    }

    // Exact bytes include trailing whitespace and non-injected metadata.
    await refusal('layout', () => writeFileSync(first, HIDDEN_RULE), () => writeFileSync(first, METADATA_DNA));
    await refusal('hash_mismatch', () => writeFileSync(first, METADATA_DNA + ' '), () => writeFileSync(first, METADATA_DNA));
    await refusal('hash_mismatch', () => writeFileSync(first, METADATA_DNA.replace('Pilot DNA rules', 'Changed')),
      () => writeFileSync(first, METADATA_DNA));
    await refusal('hash_mismatch', () => unlinkSync(first), () => writeFileSync(first, METADATA_DNA));
    const extra = join(bundleDir, 'dna/30-extra.md');
    await refusal('hash_mismatch', () => writeFileSync(extra, 'Surplus rules'), () => unlinkSync(extra));
    await refusal('hash_mismatch', () => renameSync(first, extra), () => renameSync(extra, first));
    if (process.getuid?.() !== 0)
      await refusal('unreadable', () => chmodSync(first, 0o000), () => chmodSync(first, 0o600));
    await refusal('layout', () => writeFileSync(first, Buffer.from([0xff])), () => writeFileSync(first, METADATA_DNA));
    await refusal('empty', () => writeFileSync(first, '---\ntitle: Metadata only\n---\n'), () => writeFileSync(first, METADATA_DNA));
    await refusal('empty', () => { unlinkSync(first); unlinkSync(second); },
      () => { writeFileSync(second, SECOND_BODY); writeFileSync(first, METADATA_DNA); });

    const outside = join(tmpRoot, 'outside-dna.md');
    writeFileSync(outside, METADATA_DNA);
    for (const link of [() => symlinkSync(outside, first), () => symlinkSync('missing.md', first),
      () => linkSync(outside, first)]) {
      await refusal('link', () => { unlinkSync(first); link(); },
        () => { unlinkSync(first); writeFileSync(first, METADATA_DNA); });
    }
    const dnaDir = join(bundleDir, 'dna');
    const moved = join(tmpRoot, 'verified-dna');
    await refusal('link', () => { renameSync(dnaDir, moved); symlinkSync(moved, dnaDir); },
      () => { unlinkSync(dnaDir); renameSync(moved, dnaDir); });
    for (const path of ['dna/.ignored.md', 'dna/README.MD', 'dna/10-tied.md', 'dna/30-unsupported.txt', 'dna.md', 'DNA.MD.']) {
      const bad = join(bundleDir, path);
      await refusal('layout', () => writeFileSync(bad, 'Unsupported'), () => unlinkSync(bad));
    }
    const nested = join(bundleDir, 'dna/30-nested.md');
    await refusal('layout', () => mkdirSync(nested), () => rmSync(nested, { recursive: true }));
    expect(opsAlerts.some(a => a.kind === 'bundle-dna-unavailable')).toBe(true);
    expect(publishedServiceNotices.some(n => n.channelId === 'ops-service' && n.text.includes('bundle-dna-unavailable'))).toBe(true);

    // Mutate after gather. A correct, already gathered pack doesn't make an
    // invalid disk manifest safe to send past the formatted request guard.
    const gather = bundleMod.gatherContext.bind(bundleMod);
    bundleMod.gatherContext = async agent => {
      const result = await gather(agent);
      writeFileSync(second, SECOND_BODY + 'Late change.');
      return result;
    };
    await send();
    expect(coordinator.getDnaState()).toMatchObject({ ok: false, code: 'hash_mismatch' });
    expect(spy.streamRequests).toHaveLength(1);
    expect(spy.completeRequests).toHaveLength(0);
    bundleMod.gatherContext = gather;
    writeFileSync(second, SECOND_BODY);
    await send();
    expect(spy.streamRequests).toHaveLength(2);
    expect(systemTextOf(spy.streamRequests[1]!)).toBe(sysPrompt);
    expect(opsAlerts.some(a => a.kind === 'bundle-dna-unavailable-clear')).toBe(true);
  }, 30000);

  test('safe coherent cut: never cuts unreviewed material, never crosses tool exchanges, never treats uncertain effects as reviewed', () => {
    const msgs: StoredMessage[] = [
      makeStoredMessage(1, 'User', [{ type: 'text', text: 'A'.repeat(200) }]),
      makeStoredMessage(2, 'PilotAgent', [
        { type: 'tool_use', id: 'tu-1', name: 'memory--okfy_show', input: { path: 'core/a.md' } },
      ]),
      makeStoredMessage(3, 'User', [
        { type: 'tool_result', toolUseId: 'tu-1', content: 'R'.repeat(200) },
      ]),
      makeStoredMessage(4, 'User', [{ type: 'text', text: 'B'.repeat(200) }]),
    ];
    const est = () => 100;

    // Case 1: Nothing reviewed -> refuses to cut unreviewed material.
    const unreviewed = findSafeCoherentCut(msgs, {
      reviewedThroughSequence: 0,
      usableBudgetTokens: 250,
      estimateTokens: est,
    });
    expect(unreviewed.ok).toBe(false);
    if (!unreviewed.ok) expect(unreviewed.blocker).toBe('unreviewed');

    // Case 2: Reviewed only through seq 2 (MID tool exchange!) -> CANNOT split tu-1 from its result at seq 3!
    const midTool = findSafeCoherentCut(msgs, {
      reviewedThroughSequence: 2,
      usableBudgetTokens: 250,
      estimateTokens: est,
    });
    expect(midTool.ok).toBe(false);
    if (!midTool.ok) expect(midTool.blocker).toBe('unreviewed');

    // Case 3: Reviewed through seq 3 (complete tool exchange!) -> CAN cut cleanly after seq 3!
    const afterTool = findSafeCoherentCut(msgs, {
      reviewedThroughSequence: 3,
      usableBudgetTokens: 250,
      estimateTokens: est,
    });
    expect(afterTool.ok).toBe(true);
    if (afterTool.ok) {
      expect(afterTool.cutThroughSequence).toBe(3);
      expect(afterTool.nextAnchorSequence).toBe(4);
      expect(afterTool.keptCount).toBe(1);
    }

    // Case 4: Uncertain effect at seq 2 -> CANNOT treat seq 2..3 as reviewed even if reviewedThrough=3!
    const uncertain = findSafeCoherentCut(msgs, {
      reviewedThroughSequence: 3,
      usableBudgetTokens: 250,
      estimateTokens: est,
      uncertainSequences: new Set([2]),
    });
    expect(uncertain.ok).toBe(false);
    if (!uncertain.ok) expect(uncertain.blocker).toBe('uncertain-effect');

    // Case 5: Incomplete / in-flight tool_use with no tool_result yet -> never cut or treated as reviewed!
    const inFlightMsgs: StoredMessage[] = [
      makeStoredMessage(1, 'PilotAgent', [
        { type: 'tool_use', id: 'tu-pending', name: 'memory--okfy_query', input: { query: 'x' } },
      ]),
      makeStoredMessage(2, 'User', [{ type: 'text', text: 'follow-up before result' }]),
    ];
    const inFlight = findSafeCoherentCut(inFlightMsgs, {
      reviewedThroughSequence: 2,
      usableBudgetTokens: 150,
      estimateTokens: est,
    });
    expect(inFlight.ok).toBe(false);
    if (!inFlight.ok) expect(inFlight.blocker).toBe('tool-exchange');

    // And review frontier MUST stop strictly before any incomplete tool exchange!
    const frontier = findReviewableFrontier(
      [
        makeStoredMessage(1, 'User', [{ type: 'text', text: 'safe message' }]),
        makeStoredMessage(2, 'PilotAgent', [
          { type: 'tool_use', id: 'tu-pending', name: 'memory--okfy_query', input: { query: 'x' } },
        ]),
      ],
      0,
      est,
    );
    expect(frontier.maxSafeSequence).toBe(1);
    expect(frontier.reviewableMessages.map((m) => m.sequence)).toEqual([1]);
  });

  test('review stops before the whole unit for unsupported, uncertain or unmatched results', () => {
    const before = makeStoredMessage(1, 'Alice', [{type:'text', text:'before'}]);
    const use = makeStoredMessage(2, 'PilotAgent', [{type:'tool_use', name:'show', id:'call', input:{}}]);
    const result = makeStoredMessage(3, 'Tool', [{type:'tool_result', toolUseId:'call', content:[
      {type:'text', text:'partial'}, {type:'image', source:{type:'url', url:'https://example.invalid/image'}},
    ]}]);
    const textual = makeStoredMessage(3, 'Tool', [{type:'tool_result', toolUseId:'call', content:[{type:'text', text:'ok'}]}]);
    const after = makeStoredMessage(4, 'Alice', [{type:'text', text:'after'}]);
    for (const rows of [[use, result], [use], [textual], [use, {...textual, bodyGroupId:'shard'}],
                        [use, {...textual, metadata:{inFlight:true}}]]) {
      const frontier = findReviewableFrontier([before, ...rows, after], 0, () => 1);
      expect(frontier.maxSafeSequence).toBe(before.sequence);
      expect(frontier.reviewableMessages).toEqual([before]);
    }
    expect(findReviewableFrontier([use, textual, after], 0, () => 1).maxSafeSequence).toBe(after.sequence);
  });

  test('an inline image is eligible in the v1 window only, and only as plain inline bytes', () => {
    const PNG = 'iVBORw0KGgo=';
    const before = makeStoredMessage(1, 'Alice', [{type:'text', text:'before'}]);
    const after = makeStoredMessage(3, 'Alice', [{type:'text', text:'after'}]);
    const row = (block: unknown) => makeStoredMessage(2, 'Alice', [{type:'text', text:'a photo'}, block] as never);
    const through = (rows: StoredMessage[], v1: boolean) => findReviewableFrontier(rows, 0, () => 1, undefined, v1).maxSafeSequence;
    const inline = {type:'image', source:{type:'base64', mediaType:'image/png', data:PNG}};
    // As the store hands an inline image back, with or without AF's pricing stamp; an image-only row too.
    expect(through([before, row(inline), after], true)).toBe(after.sequence);
    expect(through([before, row({...inline, tokenEstimate: 1200}), after], true)).toBe(after.sequence);
    expect(through([before, makeStoredMessage(2, 'Alice', [inline] as never), after], true)).toBe(after.sequence);
    // The projection carries the block as stored: it is in the span's digest, never rewritten.
    const projected = computeReviewPrefixDigest([before, row(inline), after], 0, 0, () => 1, undefined, undefined, true);
    expect(projected.projectedContents[1]).toEqual([{type:'text', text:'a photo'}, inline] as never);
    const otherBytes = computeReviewPrefixDigest(
      [before, row({...inline, source:{...inline.source, data:'iVBORw0KGgoA'}}), after], 0, 0, () => 1, undefined, undefined, true);
    expect(otherBytes.maxSafeSequence).toBe(after.sequence);
    expect(otherBytes.sourceDigest).not.toBe(projected.sourceDigest);
    // Outside the v1 window it is not eligible, as before.
    expect(through([before, row(inline), after], false)).toBe(before.sequence);
    // Every other form stops the frontier before the row, in the v1 window too.
    for (const block of [
      {type:'image', source:{type:'url', url:'https://example.invalid/north-room.png'}},
      {type:'image', source:{type:'base64', mediaType:'image/png', data:''}},
      {type:'image', source:{type:'base64', mediaType:'image/png'}},
      {type:'image', source:{type:'base64', mediaType:'image/png', data:PNG, detail:'high'}},
      {type:'image', source:{type:'base64', mediaType:7, data:PNG}},
      {...inline, sourceUrl:'https://example.invalid/north-room.png'},
      {...inline, rawItem:{type:'input_image', image_url:`data:image/png;base64,${PNG}`}},
      {...inline, cache_control:{type:'ephemeral'}},
      {type:'image', source:null},
      {type:'image'},
      {type:'generated_image', data:PNG, mimeType:'image/png'},
      {type:'document', source:{type:'base64', mediaType:'application/pdf', data:'JVBERi0xLjQK'}},
    ]) {
      expect(through([before, row(block), after], true)).toBe(before.sequence);
    }
    // An image inside a tool result is another form: still not eligible.
    const use = makeStoredMessage(2, 'PilotAgent', [{type:'tool_use', name:'show', id:'call', input:{}}]);
    const result = makeStoredMessage(3, 'Tool', [{type:'tool_result', toolUseId:'call', content:[{type:'text', text:'see'}, inline]}] as never);
    expect(through([before, use, result, makeStoredMessage(4, 'Alice', [{type:'text', text:'after'}])], true)).toBe(before.sequence);
  });

  const update = (path: string, content: string) => JSON.stringify({updates: [{path, content}]});

  function resolvedServers(recipe: Awaited<ReturnType<typeof loadRecipe>>): McplServerConfig[] {
    return mergeRecipeServers(Object.fromEntries(Object.entries(recipe.mcpServers!).map(([k,v])=>[k,{...v}])), [])
      .map(server => ({...server, env: Object.fromEntries(['PYTHONPATH','OKFY_PYTHON','PYTHONDONTWRITEBYTECODE',
        'HOME','GIT_CONFIG_NOSYSTEM','GIT_AUTHOR_NAME','GIT_AUTHOR_EMAIL','GIT_COMMITTER_NAME','GIT_COMMITTER_EMAIL']
        .map(k => [k,process.env[k]!]))}));
  }

  // Explicit operator-only access to the raw pinned connector in the fixture.
  async function operatorCall(recipe: Awaited<ReturnType<typeof loadRecipe>>, name: string, input: Record<string, unknown>) {
    const conn = await McplServerConnection.connect(resolvedServers(recipe)[0]!, { version: '0.5.0' });
    try {
      return await okfy(conn, name, input);
    } finally {
      await conn.close();
    }
  }

  async function okfy(conn: McplServerConnection, name: string, input: Record<string, unknown>) {
    const result = await conn.sendToolsCall(name, input);
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0]!.text!);
  }

  async function boot(responseQueue: string[], contextBudgetTokens = 50000, fault?: 'lost-receipt' | 'race-note',
                      baseline = false, extraTools: string[] = [], dnaSha256?: string) {
    const recipe = await loadRecipe(SAMPLE_RECIPE_PATH);
    if (dnaSha256 !== undefined) recipe.extensions!['bundle-memory']!.config!.dnaSha256 = dnaSha256;
    const registry = await loadExtensions(recipe);
    const rawServers = resolvedServers(recipe);
    rawServers[0]!.enabledTools = [...recipe.mcpServers!.memory!.enabledTools!, ...extraTools];
    const isolated = registry.toolIsolation!(recipe, rawServers, storeDir);
    const model = recipe.agent.model!;
    const strategy = buildFrameworkStrategy(recipe, model, 'UTC', registry, 'PilotAgent') as BundleMemoryStrategy;
    const bundleMod = registry.modules[0]!.factory({ timeZone:'UTC', storePath:storeDir, model, config: registry.modules[0]!.config, agentName: 'PilotAgent', strategyFactory: () => buildFrameworkStrategy(recipe, model, 'UTC', registry, 'PilotAgent') }) as BundleMemoryModule;
    const spy = new CapturingProviderAdapter(new MockAdapter({ responseQueue, defaultResponse: 'Acknowledged.' }));
    const history = new HistoryModule();
    const inbox = new TestInboxModule();
    if (fault) {
      const start = bundleMod.start.bind(bundleMod);
      bundleMod.start = async ctx => {
        await start(ctx);
        const review = (bundleMod as unknown as { coordinator: BundleMemoryCoordinator }).coordinator.reviewMemory!;
        const write = review.write;
        review.write = async (id, content, base, evidence) => {
          if (fault === 'race-note' && base !== 'absent') {
            const raced = await operatorCall(recipe, 'okfy_write', {
              actor:'fixture/1', operation_id:randomUUID(), concept_id:id, expect_sha256:base,
              content:'Newer external note.', evidence:{kind:'external-source',ref:'offline fixture race'},
            });
            expect(raced.effect).toBe('committed');
          }
          const result = await write(id, content, base, evidence);
          if (fault === 'lost-receipt') throw new Error('Synthetic receipt loss');
          return result;
        };
      };
    }
    const fw = await AgentFramework.create({
      storePath:storeDir, membrane:new Membrane(spy, extensionRequestHooks(registry)),
      agents:[{...buildFrameworkAgentConfig(recipe,'PilotAgent',model,strategy), contextBudgetTokens,maxTokens:100,
        ...(!baseline ? { denyToolsAtDispatch:isolated.denyToolsAtDispatch } : {})}],
      modules:[inbox, bundleMod, history],
      mcplServers:baseline ? rawServers : isolated.servers,
    });
    frameworksToStop.push(fw);
    bundleMod.setFramework(fw);
    const cm = fw.getAgent('PilotAgent')!.getContextManager();
    history.bind(cm);
    const alerts: string[] = [];
    fw.onTrace(e => { if (e.type === 'ops:alert') alerts.push(e.kind); });
    fw.start();
    return { recipe, model, strategy, bundleMod, spy, history, fw, cm, alerts, inbox };
  }

  function provision(extraSeed: Record<string, string> = {}) {
    rmSync(bundleDir, { recursive: true });
    execFileSync(process.env.OKFY_PYTHON!, [join(REPO_ROOT,'test/fixtures/provision-memory.py'), bundleDir, SAMPLE, JSON.stringify(extraSeed)]);
    process.env.MEMORY_BUNDLE_PATH = bundleDir;
  }

  test.skipIf(!process.env.OKFY_PIN)('pinned OKFy prefix lane protects DNA operands and implicit backlinks', async () => {
    // Seed backlinks in BOTH files. Structural mutation must refuse an
    // implicit DNA edit even if both explicit endpoints are in legal lanes.
    const withBacklink = (path: string) => readFileSync(join(SAMPLE, path), 'utf8') + '\n[Source](/notes/source.md)\n';
    provision({
      [PRIMARY_DNA]: withBacklink(PRIMARY_DNA),
      [SECONDARY_DNA]: withBacklink(SECONDARY_DNA),
      'notes/source.md': concept('Source', 'Initial source paragraph.'),
    });
    const git = (...args: string[]) => execFileSync('git', ['-C', bundleDir, ...args], { encoding: 'utf8' }).trim();
    const dnaIds = [PRIMARY_DNA_ID, SECONDARY_DNA.slice(0, -3)];
    const protectedIds = [...dnaIds, 'dna/30-new', 'dna/future/unknown'];
    const absent = 'absent';
    const notes = 'notes/source';
    const dest = 'core/destination';
    const split = 'Distinct extract.';
    const actor = 'fixture/1';
    const protocolPath = join(bundleDir, 'protocols/memory.md');
    const protocol = readFileSync(protocolPath);
    const pin = readDnaManifest(bundleDir).sha256;
    const recipe = await loadRecipe(SAMPLE_RECIPE_PATH);
    const conn = await McplServerConnection.connect(resolvedServers(recipe)[0]!, { version: '0.5.0' });
    try {
      const call = (name: string, args: Record<string, unknown>) => okfy(conn, name, { actor, ...args });
      const write = (id: string, base: string, content: string, args = {}) => call('okfy_write',
        { concept_id:id, expect_sha256:base, content, ...args });
      const show = (id: string) => okfy(conn, 'okfy_show', { concept_id:id });
      const restructure = (action: string, source: string, destination: string, bases: Record<string, string>) =>
        call('okfy_reorganize', { action, source, destination, bases, operation_id:randomUUID(),
          ...(action === 'split' ? { extract:split } : {}) });
      const note = await write(notes, (await show(notes)).sha256, 'Source paragraph.\n\n' + split, { operation_id:randomUUID() });
      const core = await write(dest, absent, 'Destination paragraph.', { operation_id:randomUUID() });
      expect(note).toMatchObject({ channel:'direct', effect:'committed' });
      expect(core).toMatchObject({ channel:'direct', effect:'committed' });
      const before = git('rev-parse', 'HEAD');
      const refused: string[] = [];
      function refusal(result: { error?: string; message?: string }, context: string) {
        expect(result.error, context).toBe('E_MEMORY_OPERATION');
        expect(result.message, context).toContain('not a direct-write concept under the configured prefixes');
        refused.push(context);
      }
      for (const id of protectedIds) {
        const exists = dnaIds.includes(id);
        const sha = exists ? (await show(id)).sha256 as string : absent;
        for (const args of [{ operation_id:randomUUID() }, {}])
          refusal(await write(id, sha, 'Must not land.', args), 'write:' + id);
        const doc = '---\ntype: Memory\ntitle: Fixture proposal\ndescription: Synthetic.\n---\nDo not land.\n';
        refusal(await call('okfy_propose', { target_id:id, action:exists ? 'update' : 'create', content:doc, note:'fixture' }),
          'propose:' + id);
        if (exists) {
          refusal(await call('okfy_propose', { target_id:id, action:'delete', note:'fixture' }), 'delete proposal:' + id);
          refusal(await call('okfy_propose', { target_id:notes, extends:id, action:'create', content:doc, note:'fixture' }),
            'extends proposal:' + id);
        } else {
          refusal(await call('okfy_propose', { target_id:notes, new_id:id, action:'supersede', content:doc, note:'fixture' }),
            'supersede proposal:' + id);
        }
        for (const action of ['move', 'split', 'merge']) {
          if (exists)
            refusal(await restructure(action, id, action === 'merge' ? dest : 'notes/new',
              { [id]:sha, [action === 'merge' ? dest : 'notes/new']:action === 'merge' ? core.sha256 : absent }),
              action + ' out:' + id);
          if (exists === (action === 'merge'))
            refusal(await restructure(action, notes, id, { [notes]:note.sha256, [id]:sha }), action + ' in:' + id);
        }
      }
      refusal(await restructure('move', notes, 'notes/moved', { [notes]:note.sha256, 'notes/moved':absent }),
        'implicit backlink on move');
      refusal(await restructure('merge', notes, dest, { [notes]:note.sha256, [dest]:core.sha256 }),
        'implicit backlink on merge');
      // Supplying a base doesn't confer permission to rewrite that backlink.
      refusal(await restructure('move', notes, 'notes/moved',
        { [notes]:note.sha256, 'notes/moved':absent, [PRIMARY_DNA_ID]:(await show(PRIMARY_DNA_ID)).sha256 }),
        'explicit protected backlink base');
      expect(git('rev-parse', 'HEAD')).toBe(before);
      expect(git('status', '--porcelain', '--untracked-files=all')).toBe('');
      expect(readDnaManifest(bundleDir).sha256).toBe(pin);
      expect(readFileSync(protocolPath)).toEqual(protocol);

      // Positive structural control: the same split stays inside the write
      // lane and retains the source ID, so the DNA backlinks are unchanged.
      const legal = await restructure('split', notes, 'notes/split', { [notes]:note.sha256, 'notes/split':absent });
      expect(legal).toMatchObject({ effect:'committed' });
      expect(git('diff', '--name-only', before)).not.toMatch(/^(dna|protocols)\//m);
      expect(readDnaManifest(bundleDir).sha256).toBe(pin);
      console.log('OKFy DNA prefix witness:', JSON.stringify({ pin:process.env.OKFY_PIN,
        refusals:refused, legalSplit:legal.commit, manifestUnchanged:pin }));
    } finally {
      await conn.close();
    }
  }, 120000);

  test.skipIf(!process.env.OKFY_PIN)('unchanged tool block; AF dispatch and connector guard refuse mutations during a real review', async () => {
    provision({
      'notes/seed.md':concept('Note', 'saffron ordinary public note'),
      'core/seed.md':concept('Core', 'saffron CORE-SCOPE-NEGATIVE'),
    });
    const git = (...args: string[]) => execFileSync('git', ['-C', bundleDir, ...args], { encoding: 'utf8' }).trim();
    linkSync(join(bundleDir, 'core', 'seed.md'), join(bundleDir, 'notes', 'alias.md'));
    const beforeHead = git('rev-parse', 'HEAD');
    function snapshot(dir = bundleDir): unknown {
      return readdirSync(dir).sort().map(name => {
        const path = join(dir, name);
        const stat = lstatSync(path);
        return [name, stat.isDirectory() ? snapshot(path) : stat.isSymbolicLink()
          ? readlinkSync(path) : createHash('sha256').update(readFileSync(path)).digest('hex')];
      });
    }
    const beforeFiles = snapshot();
    const extra = ['okfy_reorganize', 'okfy_links'];
    const original = await boot([], 50000, undefined, true, extra);
    const schema = original.fw.getAllTools();
    await turn(original);
    const toolBlock = JSON.stringify(original.spy.streamRequests[0]!.tools);
    await stop(original);
    rmSync(storeDir, { recursive: true });

    const app = await boot(['Synthetic ordinary reply.', 'Synthetic post-tool reply.',
      update('notes/confirmed', 'Trusted synthetic review write.')],
      50000, undefined, false, extra);
    const { fw, spy, strategy, cm, inbox } = app;
    expect(fw.getAllTools()).toEqual(schema);
    await turn(app);
    expect(JSON.stringify(spy.streamRequests[0]!.tools)).toBe(toolBlock);
    const call = (name: string, input: Record<string, unknown>): ToolCall => ({ id: randomUUID(), name, input });
    const asAgent = (name: string, input: Record<string, unknown>) => fw.executeToolCall({
      ...call(name, input), callerAgentName: 'PilotAgent',
    });
    const write = {
      concept_id: 'notes/ordinary-write', expect_sha256: 'absent', actor: 'memory-review/1',
      operation_id: randomUUID(), content: 'Untrusted bytes', evidence: { kind:'external-source', ref:'synthetic' },
    };
    const rename = {
      action:'move', source:'notes/seed', destination:'notes/moved', actor:'memory-review/1',
      bases: { 'notes/seed':createHash('sha256').update(readFileSync(join(bundleDir, 'notes/seed.md'))).digest('hex'),
               'notes/moved':'absent' }, operation_id:randomUUID(),
    };
    // The actual host toolset route must first move the full server to a tab.
    expect((await asAgent('toolsets--close', {server:'memory'})).success).toBe(true);
    expect((await asAgent('toolsets--open', {server:'memory'})).success).toBe(true);
    const act = (tool: string, args: Record<string, unknown>) => ({ server:'memory', tool, args });
    const read = await asAgent('toolsets--act', act('okfy_show', { concept_id:'notes/seed' }));
    expect(JSON.stringify(read.data)).toContain('saffron ordinary public note'); // resolved host tab, not a bogus act

    const denied = [
      call('memory--okfy_write', write),
      call('memory--okfy_reorganize', rename),
      call('memory--okfy_write', { ...write, concept_id:'dna/30-new' }),
      call('memory--okfy_reorganize', { ...rename, destination:'dna/30-new' }),
      call('memory--okfy_propose', { target_id:PRIMARY_DNA_ID, action:'delete', actor:'fixture/1', note:'fixture' }),
      call('memory--okfy_links', { concept_id:PRIMARY_DNA_ID }),
      call('toolsets--act', act('okfy_write', write)),
      call('memory--okfy_show', { concept_id:'notes/../core/seed' }),
      call('memory--okfy_show', { concept_id:'notes/alias' }),
      call('memory--okfy_show', { concept_ids:['notes/seed', PRIMARY_DNA_ID] }),
      call('memory--okfy_show', { concept_id:'core/seed' }),
      call('memory--okfy_show', { concept_id:PRIMARY_DNA_ID }),
    ];
    const allowed = [
      call('memory--okfy_show', { concept_id:'notes/seed' }),
      call('memory--okfy_query', { text:'saffron' }),
      call('memory--okfy_overview', { listing:true }),
      call('history--stats', {}),
    ];
    spy.nextCalls = [...denied, ...allowed];
    await turn(app);
    const results = cm.getAllMessages().flatMap(row => row.content).filter(b => b.type === 'tool_result');
    for (const tc of denied) {
      const result = results.find(r => r.toolUseId === tc.id);
      expect(result?.isError).toBe(true);
      expect(JSON.stringify(result?.content)).toMatch(/not available|scoped read refused|canonical notes|unsupported notes argument|not a plain bounded note/);
    }
    for (const tc of allowed) {
      const result = results.find(r => r.toolUseId === tc.id);
      expect(result).toBeDefined();
      expect(result?.isError).not.toBe(true);
    }
    expect(JSON.stringify(results.find(r => r.toolUseId === allowed[0]!.id))).toContain('saffron ordinary public note');
    const search = JSON.stringify(results.find(r => r.toolUseId === allowed[1]!.id));
    expect(search).toContain('notes/seed');
    expect(search).not.toMatch(/CORE-SCOPE-NEGATIVE|notes\/alias|core\/seed/);
    expect(JSON.stringify(results.find(r => r.toolUseId === allowed[2]!.id))).toContain('notes/seed');
    expect(snapshot()).toEqual(beforeFiles);

    // AF queues CM auxiliary inference behind an open resident turn. Use
    // the real resident, general public, and module dispatch paths while
    // the actual review is in flight; don't stub either permission check.
    const reviewing = Promise.withResolvers<void>();
    const finishReview = Promise.withResolvers<void>();
    spy.beforeComplete = async () => { reviewing.resolve(); await finishReview.promise; };
    shared(app, 'Synthetic reviewable input');
    const review = strategy.triggerMemoryReview();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        reviewing.promise,
        review.then(outcome => { throw new Error('Review ended before its mock response: ' + JSON.stringify(outcome)); }),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('Timed out waiting for review to pause')), 15000);
        }),
      ]);
      // No caller identity, an invented/review-looking caller identity, and
      // AF's actual module-origin path all go to the *ordinary* transport.
      const reviewRefusals = await Promise.all([
        asAgent('memory--okfy_write', write),
        asAgent('memory--okfy_reorganize', rename),
        asAgent('toolsets--act', act('okfy_write', write)),
        asAgent('memory--okfy_show', { concept_id:'notes/alias' }),
        fw.executeToolCall(call('memory--okfy_write', write)),
        fw.executeToolCall({ ...call('memory--okfy_reorganize', rename), callerAgentName:'memory-review/1' }),
        inbox.callTool(call('memory--okfy_write', write)),
        inbox.callTool({ ...call('toolsets--act', act('okfy_write', write)), callerAgentName:'PilotAgent' }),
        fw.executeToolCall(call('memory--okfy_links', { concept_id:PRIMARY_DNA_ID })),
        fw.executeToolCall(call('memory--okfy_missing', {})),
      ]);
      for (const result of reviewRefusals) expect(result.success).toBe(false);
      expect(reviewRefusals[2]!.error).toContain('memory--okfy_write is not available');
      for (const idx of [4, 5, 6, 7, 8]) expect(reviewRefusals[idx]!.error).toMatch(/Bundle memory.*not available/);
      expect(git('rev-parse', 'HEAD')).toBe(beforeHead);
      expect(snapshot()).toEqual(beforeFiles);
    } finally {
      clearTimeout(deadline);
      finishReview.resolve();
      await review;
    }
    const result = await review;
    expect(result.ok ? result.gitCommit : result.reason).toBe(git('rev-parse', 'HEAD'));
    expect(git('rev-list', '--count', beforeHead + '..HEAD')).toBe('1');
    expect(git('diff', '--name-only', beforeHead)).not.toMatch(/dna|notes\/(seed|moved|ordinary-write)\.md/);
    expect(readFileSync(join(bundleDir, 'notes/confirmed.md'), 'utf8')).toContain('Trusted synthetic review write.');
    console.log('Slice A witness:', JSON.stringify({
      toolBlockSha256: createHash('sha256').update(toolBlock).digest('hex'),
      toolCount: schema.length, ordinaryRefusals: denied.length,
      gitBefore: beforeHead, reviewCommit: git('rev-parse', 'HEAD'),
      changedByReview: git('diff', '--name-only', beforeHead).split('\n'),
    }));
    // Positive controls after the no-effect checks: the exact refused
    // arguments are valid and could mutate this bundle on a raw connector.
    for (const [name, args] of [['okfy_reorganize', rename], ['okfy_write', write]] as const) {
      const raw = await operatorCall(app.recipe, name, args);
      expect(raw).toMatchObject({ effect: 'committed' });
    }
  }, 120000);

  test.skipIf(!process.env.OKFY_PIN)('incompatible resolved configuration fails before starting connectors', async () => {
    provision();
    const recipe = await loadRecipe(SAMPLE_RECIPE_PATH);
    const servers = resolvedServers(recipe);
    expect(() => isolateMemoryTools({ ...recipe, modules: { ...recipe.modules, heartbeat: true } },
      servers, bundleDir, storeDir)).not.toThrow();
    expect(() => isolateMemoryTools({ ...recipe, modules: { ...recipe.modules, heartbeat: { statePath: bundleDir } } },
      servers, bundleDir, storeDir)).toThrow(/pilot configuration/);
    for (const key of ['workspace', 'mcplAdmin', 'subagents', 'fleet']) {
      expect(() => isolateMemoryTools({ ...recipe, modules: { ...recipe.modules, [key]: true } },
        servers, bundleDir, storeDir)).toThrow(/pilot configuration/);
    }
    for (const options of [{ codeExecution: { enabled:true } }, { conversations:{} }, { subconscious:{ reader:'persistent' as const, enabled:true, systemPrompt:'synthetic' } }]) {
      expect(() => isolateMemoryTools({ ...recipe, ...options }, servers, bundleDir, storeDir)).toThrow(/pilot configuration/);
    }
    expect(() => isolateMemoryTools(recipe, servers, bundleDir, join(bundleDir, 'state'))).toThrow(/must not overlap/);
    // Boot actual Host with a resolved second connector from the agent overlay,
    // not just a raw recipe check. The alias must not even be launched.
    const overlay = join(tmpRoot, 'overlay.json');
    const attempted = join(tmpRoot, 'spawned');
    const command = join(tmpRoot, 'alias');
    writeFileSync(command, `#!/bin/sh\ntouch "${attempted}"\n`, { mode: 0o700 });
    writeFileSync(overlay, JSON.stringify({ mcplServers:{ alias:{ command, args:['serve', bundleDir] } } }));
    const run = spawnSync(process.execPath, [join(REPO_ROOT,'src/index.ts'), SAMPLE_RECIPE_PATH], {
      cwd:tmpRoot, input:'must not reach mock adapter\n', timeout:60000, encoding:'utf8',
      env:{...process.env, DATA_DIR:join(tmpRoot, 'host-data'), MCPL_AGENT_OVERLAY_FILE:overlay},
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('requires exactly one resolved connector');
    expect(existsSync(attempted)).toBe(false);
    expect(run.stdout).not.toContain('Synthetic host turn complete.');
  }, 120000);

  test.skipIf(!process.env.OKFY_PIN)('pinned OKFy stdio through recipe, AF, CM and same-model review', async () => {
    provision();
    const hostLog = execFileSync(process.execPath, [join(REPO_ROOT,'src/index.ts'), SAMPLE_RECIPE_PATH], {
      cwd: tmpRoot, input: 'Synthetic host check\n', timeout: 60000, encoding:'utf8',
      env: {...process.env, DATA_DIR:join(tmpRoot,'host-data')},
    });
    expect(hostLog).toContain('Synthetic host turn complete.');
    const { recipe, model, strategy, bundleMod, spy, history, fw, cm, alerts } = await boot([
      'Synthetic ordinary reply.', 'Synthetic follow-up reply.', update('notes/decision', 'Shared decision.'),
      update('core/decision', 'Consolidated shared decision.'), 'Acknowledged.',
      update('core/readback', 'Reviewed the ordinary read.'),
    ], 2500);
    const call = (name:string, input:Record<string,unknown>) => fw.executeToolCall({id:randomUUID(), name:'memory--'+name, input});
    const read = (name:string,input:Record<string,unknown>) => operatorCall(recipe, name, input);
    expect(fw.getAllTools().map(t=>t.name).filter(n=>n.startsWith('memory--')).sort())
      .toEqual(recipe.mcpServers!.memory!.enabledTools!.map(n=>'memory--'+n).sort());
    for (const name of ['okfy_preedit','okfy_code_snapshot']) expect((await call(name,{})).success).toBe(false);
    const dna = await read('okfy_show',{concept_id:PRIMARY_DNA_ID});
    expect(dna.content).toContain('Memory Bundle Discipline');
    const stale = await read('okfy_write',{actor:'fixture/1',concept_id:'notes/not-created',expect_sha256:'0'.repeat(64),
      content:'Must be refused',operation_id:randomUUID()});
    expect(stale.error).toBeTruthy();
    expect(existsSync(join(bundleDir,'notes/not-created.md'))).toBe(false);
    const add = (text:string, channelId:string) => presented(cm, cm.addMessage('Alice',[{type:'text',text}],{external:{channelId, ...(channelId === 'dm' ? {isDm:true} : {})}}));
    const turn = async () => {
      fw.pushEvent({type:'external-message',source:'test',content:''} as ProcessEvent);
      await fw.runUntilIdle();
    };
    fw.pushEvent({type:'external-message', source:'test', content:'Synthetic private turn.',
      metadata:{external:{channelId:'dm', isDm:true}}} as ProcessEvent);
    await fw.runUntilIdle();
    fw.pushEvent({type:'external-message', source:'test', content:'Synthetic follow-up.'} as ProcessEvent);
    await fw.runUntilIdle();
    const stored = cm.getAllMessages();
    const privateTurn = stored.find(m => m.content.some(b => b.type === 'text' && b.text === 'Synthetic private turn.'))!;
    const reply = stored.find(m => m.participant === 'PilotAgent' &&
      m.content.some(b => b.type === 'text' && b.text === 'Synthetic ordinary reply.'))!;
    const followUp = stored.find(m => m.participant === 'PilotAgent' &&
      m.content.some(b => b.type === 'text' && b.text === 'Synthetic follow-up reply.'))!;
    expect(reply.sequence).toBeGreaterThan(privateTurn.sequence);
    expect(followUp.sequence).toBeGreaterThan(reply.sequence);
    add('Decision to remember '+ 'x'.repeat(12000),'general');
    const tags = () => execFileSync('git',['-C',bundleDir,'tag','--list'],{encoding:'utf8'});
    const originalTags = tags();
    const note = await strategy.triggerMemoryReview();
    expect(note.ok ? note.gitCommit : note.reason).toMatch(/^[0-9a-f]{40}$/);
    const reviewInput = JSON.stringify(spy.completeRequests[0]!.messages);
    for (const row of [privateTurn, reply, followUp]) {
      expect(reviewInput).toContain(row.id);
      expect(note.ok && note.pendingGeneration?.provenance.some(p => p.id === row.id)).toBe(true);
    }
    expect(reviewInput).toContain('Synthetic private turn.');
    expect(reviewInput).toContain('Synthetic ordinary reply.');
    // Observe, rather than initiate, the next review: the blocked select schedules it.
    let scheduled: ReturnType<typeof strategy.triggerMemoryReview> | undefined;
    const startReview = strategy.triggerMemoryReview.bind(strategy);
    strategy.triggerMemoryReview = () => {
      const result = startReview();
      scheduled ??= result;
      return result;
    };
    const lastShared = add('Further shared decision '+ 'y'.repeat(12000),'general');
    add('PRIVATE-DM-MARKER','dm');
    const lastReviewed = add('UNKNOWN-MARKER','somewhere');
    await turn();
    expect(alerts).toContain('bundle-rollover-blocked');
    expect(spy.streamRequests).toHaveLength(2);
    expect(scheduled).toBeDefined();
    const review = await scheduled!;
    expect(review.ok ? review.gitCommit : review.reason).toMatch(/^[0-9a-f]{40}$/);
    expect(JSON.stringify(spy.completeRequests[1]?.messages)).toContain('Prior confirmed note notes/decision');
    for (const req of spy.completeRequests) expect(req.model).toBe(model);
    expect(JSON.stringify(spy.completeRequests[1]!.messages)).toContain('UNKNOWN-MARKER');
    expect(JSON.stringify(spy.completeRequests[1]!.messages)).toContain('PRIVATE-DM-MARKER');
    const receipts: Record<string, string> = {};
    expect(strategy.getReviewedThroughSequence()).toBe(cm.getMessage(lastReviewed)!.sequence);
    for (const id of ['notes/decision','core/decision']) {
      const concept = await read('okfy_show',{concept_id:id});
      // The bounded evidence ref: Chronicle authority, no row text.
      expect(concept.content).toContain('"ns":"connectome-host/review-provenance/2","authority":"chronicle"');
      expect(concept.content).not.toMatch(/PRIVATE-DM-MARKER|UNKNOWN-MARKER/);
      receipts[id] = (await read('okfy_history',{concept_id:id})).events[0].receipt.id;
      expect(receipts[id]).toMatch(/^[0-9a-f-]{36}$/);
    }
    const head = () => execFileSync('git',['-C',bundleDir,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
    const beforeMain = head();
    const suffix = add('Unreviewed suffix','general');
    spy.nextTool = 'memory--okfy_show';
    await turn();
    expect(head()).toBe(beforeMain); // no ordinary-turn mutation
    expect(strategy.getActiveGeneration().tag).toBe('gen.1');
    expect(strategy.getAnchor()).toBeGreaterThan(cm.getMessage(lastShared)!.sequence);
    expect(strategy.getAnchor()).toBeLessThanOrEqual(cm.getMessage(suffix)!.sequence);
    expect(tags()).toBe(originalTags);
    expect(spy.completeRequests).toHaveLength(2);
    expect(spy.streamRequests).toHaveLength(4);
    expect(JSON.stringify(spy.streamRequests[3]!.messages)).toContain('Shared decision.');
    const system = systemTextOf(spy.streamRequests[2]!);
    const manifest = readDnaManifest(bundleDir);
    expect(system.trimStart()).toStartWith('# DNA\n\n' + manifest.text.trimStart());
    expect(manifest.files.map(f => f.path)).toEqual([PRIMARY_DNA, SECONDARY_DNA]);
    expect(systemTextOf(spy.completeRequests[0]!)).toStartWith('# DNA\n\n' + manifest.text.trimStart());
    expect(reviewInput).toContain('Memory Review: respond with only JSON');
    expect(manifest.text).not.toContain('JSON');
    expect(system).toContain('# Core memory\nYou change it only during Memory Review.');
    expect(system).toContain('Consolidated shared decision.');
    const result = await history.handleToolCall({id:'history',name:'search',input:{query:'Synthetic ordinary reply'}});
    expect(JSON.stringify(result.data)).toContain('Synthetic ordinary reply');
    for (const row of [privateTurn, reply, followUp]) {
      expect(row.sequence).toBeLessThan(strategy.getAnchor());
      expect(cm.getMessage(row.id)?.content).toEqual(row.content);
    }
    // Locate both sides in CM after AF dispatched the ordinary model's call.
    const use = cm.getAllMessages().find(m => m.content.some(b =>
      b.type === 'tool_use' && b.id === 'read-during-turn' && b.name === 'memory--okfy_show'))!;
    const toolResult = cm.getAllMessages().find(m => m.content.some(b =>
      b.type === 'tool_result' && b.toolUseId === 'read-during-turn'))!;
    expect(JSON.stringify(use.content)).toContain('notes/decision');
    expect(JSON.stringify(toolResult.content)).toContain('Shared decision.');
    expect(toolResult.sequence).toBeGreaterThan(use.sequence);

    const through = add('After read ' + 'z'.repeat(12000), 'general');
    const readback = await strategy.triggerMemoryReview();
    expect(readback.ok ? readback.gitCommit : readback.reason).toMatch(/^[0-9a-f]{40}$/);
    expect(strategy.getReviewedThroughSequence()).toBe(cm.getMessage(through)!.sequence);
    const [reviewMessage] = spy.completeRequests[2]!.messages as Array<{
      role: string; content: Array<{type: string; text: string}>;
    }>;
    expect(reviewMessage!.role).toBe('user');
    expect(reviewMessage!.content.map(b => b.type)).toEqual(['text']);
    const quotedRows = reviewMessage!.content[0]!.text.split('\n')
      .filter(line => line.startsWith('{"sequence":')).map(line => JSON.parse(line));
    for (const row of [use, toolResult]) {
      expect(quotedRows.find(r => r.id === row.id)).toMatchObject({
        sequence:row.sequence, participant:row.participant, content:row.content,
      });
      expect(readback.ok && readback.pendingGeneration?.provenance).toContainEqual({
        sourceType:'chronicle-message', id:row.id, sequence:row.sequence,
      });
    }
    const tail = add('Retain this unreviewed row', 'general');
    await turn();
    expect(strategy.getActiveGeneration().tag).toBe('gen.2');
    expect(strategy.getAnchor()).toBe(cm.getMessage(tail)!.sequence);
    for (const row of [use, toolResult]) {
      expect(row.sequence).toBeLessThan(strategy.getAnchor());
      expect(cm.getMessage(row.id)?.content).toEqual(row.content);
    }
    const activeSystem = systemTextOf(spy.streamRequests.at(-1)!);
    expect(activeSystem).toContain('# Core memory\nYou change it only during Memory Review.');
    const streamsBeforeOmission = spy.streamRequests.length;
    // The first DNA file and core survive. Dropping only the second file
    // must still fail at the guard before the provider sees the pack.
    bundleMod.gatherContext = async () => [{
      namespace: 'bundle-memory', position: 'system',
      content: [{ type:'text', text:activeSystem.replace(manifest.files[1]!.body, '') }],
    }];
    await turn();
    expect(spy.streamRequests).toHaveLength(streamsBeforeOmission);
    expect(alerts).toContain('bundle-request-dna-missing');
    console.info('Synthetic memory witness:', JSON.stringify({
      pin: process.env.OKFY_PIN, dnaManifestSha256: manifest.sha256, dnaFiles: manifest.files.map(f => f.path),
      staleWrite: stale.error, receipts, active: strategy.getActiveGeneration(),
      retainedTurnSequences: [privateTurn.sequence, reply.sequence, followUp.sequence],
      anchor: strategy.getAnchor(), firstUnreviewed: cm.getMessage(tail)!.sequence,
      toolRows: [use.sequence, toolResult.sequence], readbackFrontier: strategy.getReviewedThroughSequence(), streamsAfterOmission: spy.streamRequests.length,
    }));
  }, 120000);

  const shared = (app: Awaited<ReturnType<typeof boot>>, text: string) =>
    presented(app.cm, app.cm.addMessage('Alice', [{type:'text', text}], {external:{channelId:'general'}}));
  const turn = async (app: Awaited<ReturnType<typeof boot>>) => {
    app.fw.pushEvent({type:'external-message',source:'test',content:''} as ProcessEvent);
    await app.fw.runUntilIdle();
  };
  async function stop(app: Awaited<ReturnType<typeof boot>>) {
    await app.fw.stop();
    expect(frameworksToStop.pop()).toBe(app.fw);
  }

  test.skipIf(!process.env.OKFY_PIN)('confirmed bases and provenance through four real writes to the same note and core', async () => {
    provision();
    const a = await boot([
      update('notes/decision', 'Note one.'), update('notes/decision', 'Note two.'),
      update('core/decision', 'Core one.'), update('core/decision', 'Core two.'),
    ]);
    const ids = [];
    for (let i = 0; i < 4; i++) {
      ids.push(shared(a, 'Shared decision ' + i + 'x'.repeat(4500)));
      const result = await a.strategy.triggerMemoryReview();
      expect(result.ok ? result.gitCommit : result.reason).toMatch(/^[0-9a-f]{40}$/);
    }
    const pending = a.strategy.getState().pendingGeneration!;
    expect(JSON.stringify(a.spy.completeRequests[3]!.messages)).toContain('Core one.');
    expect(pending.provenance.filter(p => p.sourceType === 'chronicle-message').map(p => p.id)).toEqual(ids);
    expect(pending.reviewedThroughSequence).toBe(a.cm.getMessage(ids[3]!)!.sequence);
    expect(readFileSync(join(bundleDir,'notes/decision.md'),'utf8')).toContain('Note two.');
  }, 120000);

  test.skipIf(!process.env.OKFY_PIN)('cold reopen serves original active pack to review and ordinary turn; safe rollover activates newer core', async () => {
    provision({ 'core/decision.md':concept('Seed decision', 'Original active decision.') });
    const data = join(tmpRoot, 'host-data');
    const sessions = new SessionManager(data);
    storeDir = sessions.getStorePath(sessions.createSession().id);
    const a = await boot([update('core/decision', 'Core two.')]);
    shared(a, 'Shared decision ' + 'x'.repeat(14000));
    expect((await a.strategy.triggerMemoryReview()).ok).toBe(true);
    const oldPack = systemTextOf(a.spy.completeRequests[0]!);
    const state = a.strategy.getState();
    const pending = state.pendingGeneration!;
    expect(oldPack).toContain('gen.0');
    expect(oldPack).toContain('Original active decision.');
    await stop(a);

    // Same Chronicle and bundle, new registry, coordinator, AF, MCP and Membrane.
    const b = await boot([JSON.stringify({updates:[]})]);
    expect(b.strategy.getState()).toEqual(state);
    shared(b, 'Shared since reopen');
    expect((await b.strategy.triggerMemoryReview()).ok).toBe(true);
    expect(systemTextOf(b.spy.completeRequests[0]!)).toEqual(oldPack);
    await turn(b);
    expect(systemTextOf(b.spy.streamRequests[0]!).trim()).toEqual(oldPack.trim());
    expect(b.strategy.getAnchor()).toBe(state.anchor);
    expect(b.strategy.getState().pendingGeneration).toEqual(pending);
    // DNA is present, but substituting the newer generation before a cut
    // must still fail the host's formatted-request guard, not blame DNA.
    const gather = b.bundleMod.gatherContext.bind(b.bundleMod);
    b.bundleMod.gatherContext = async agent => (await gather(agent)).map(inj => ({...inj,
      content:[{type:'text', text:oldPack.replace('(gen.0)', '(gen.1)')}]}));
    await turn(b);
    expect(b.alerts).toContain('bundle-pack-unavailable');
    expect(b.alerts).not.toContain('bundle-dna-unavailable');
    expect(b.spy.streamRequests).toHaveLength(1);
    await stop(b);

    // Reopen that very session via the host entry point in another process.
    const host = execFileSync(process.execPath, [join(REPO_ROOT,'src/index.ts'), SAMPLE_RECIPE_PATH], {
      cwd:tmpRoot, input:'Cold host check\n', timeout:60000, encoding:'utf8', env:{...process.env,DATA_DIR:data},
    });
    expect(host).toContain('Synthetic host turn complete.');
    const c = await boot([], 2500);
    expect(c.strategy.getState().pendingGeneration).toEqual(pending);
    // An oversized reviewable prefix is required for a useful safe cut. Here
    // force a cut of already reviewed rows, retaining the small unreviewed tail.
    const frontier = c.strategy.getReviewedThroughSequence();
    const firstUnreviewed = c.cm.getAllMessages().find(m => m.sequence > frontier)!;
    await turn(c);
    if (!c.spy.streamRequests.length) await turn(c);
    expect(c.strategy.getActiveGeneration().tag).toBe('gen.1');
    expect(c.strategy.getState().pendingGeneration).toBeNull();
    expect(systemTextOf(c.spy.streamRequests.at(-1)!)).toContain('Core two.');
    expect(c.strategy.getAnchor()).toBeLessThanOrEqual(firstUnreviewed.sequence);
  }, 120000);

  test.skipIf(!process.env.OKFY_PIN)('new manifest cannot rotate the running or persisted generation', async () => {
    provision();
    const app = await boot([update('core/decision','Pending decision.'), update('core/refused','Must not be written.')]);
    shared(app, 'Synthetic reviewable decision');
    expect((await app.strategy.triggerMemoryReview()).ok).toBe(true);
    shared(app, 'Do not review against altered DNA.');
    const state = app.strategy.getState();
    expect(state.pendingGeneration).not.toBeNull();
    const id = app.fw.getStore().listStates().find(s => s.id.endsWith('/bundle-memory:okfy-state'))!.id;
    const path = join(bundleDir, SECONDARY_DNA);
    const saved = readFileSync(path);
    app.spy.beforeComplete = async () =>
      writeFileSync(path, Buffer.concat([saved, Buffer.from('Owner fixture: new rules.\n')]));
    const dnaUnavailable = { ok:false, reason:expect.stringContaining('DNA unavailable') };
    expect(await app.strategy.triggerMemoryReview()).toMatchObject(dnaUnavailable);
    expect(existsSync(join(bundleDir, 'core/refused.md'))).toBe(false);
    const changed = readDnaManifest(bundleDir).sha256;
    await turn(app);
    expect(app.spy.streamRequests).toHaveLength(0);
    expect(await app.strategy.triggerMemoryReview()).toMatchObject(dnaUnavailable);
    expect(app.spy.completeRequests).toHaveLength(2);
    expect(app.strategy.getState()).toEqual(state);
    await stop(app);

    await expect(boot([])).rejects.toThrow(/manifest mismatch/);
    await expect(boot([], 50000, undefined, false, [], changed)).rejects.toThrow(/Incompatible stored generation or DNA binding/);
    const db = JsStore.open({ path:storeDir });
    try { expect(db.getStateJson(id)).toEqual(state); } finally { db.close(); }
    expect(readDnaManifest(bundleDir).sha256).toBe(changed);

    writeFileSync(path, saved);
    const restored = await boot([]);
    expect(restored.strategy.getState()).toEqual(state);
    await turn(restored);
    expect(systemTextOf(restored.spy.streamRequests[0]!)).toContain('# Core memory\nYou change it only during Memory Review.');
    expect(restored.strategy.getState().pendingGeneration).toEqual(state.pendingGeneration);
  }, 120000);

  test.skipIf(!process.env.OKFY_PIN)('stale confirmed note refuses raced replacement and retry without refreshing its base', async () => {
    provision();
    const a = await boot([update('notes/decision','First note.'), update('notes/decision','Stale replacement.')], 50000, 'race-note');
    shared(a, 'Shared one');
    expect((await a.strategy.triggerMemoryReview()).ok).toBe(true);
    const state = a.strategy.getState();
    shared(a, 'Shared two');
    const raced = await a.strategy.triggerMemoryReview();
    expect(raced.ok ? 'unexpected success' : raced.reason).toMatch(/base|changed|moved|version/i);
    const retry = await a.strategy.triggerMemoryReview();
    expect(retry.ok ? 'unexpected success' : retry.reason).toContain('Review note is missing, changed or truncated');
    expect(a.spy.completeRequests).toHaveLength(2);
    expect(a.strategy.getState()).toEqual(state);
    expect(readFileSync(join(bundleDir,'notes/decision.md'),'utf8')).toContain('Newer external note.');
  }, 120000);

  test.skipIf(!process.env.OKFY_PIN)('changed pending bytes refuse activation; corrupt or legacy state is never reseeded', async () => {
    provision();
    const a = await boot([update('core/decision','Confirmed pending.')], 2500);
    shared(a, 'Shared prefix ' + 'x'.repeat(14000));
    expect((await a.strategy.triggerMemoryReview()).ok).toBe(true);
    shared(a, 'Shared tail');
    const state = a.strategy.getState();
    const file = join(bundleDir, 'core/decision.md');
    const confirmed = readFileSync(file, 'utf8');
    writeFileSync(file, confirmed + '  '); // same rendered system text, different OKFy CAS base
    await turn(a);
    expect(a.alerts).toContain('bundle-disk-core-unavailable');
    expect(a.alerts).not.toContain('bundle-dna-unavailable');
    expect(a.spy.streamRequests).toHaveLength(0);
    expect(a.strategy.getState()).toEqual(state);
    const id = a.fw.getStore().listStates().find(s => s.id.endsWith('/bundle-memory:okfy-state'))!.id;
    await stop(a);
    await expect(boot([])).rejects.toThrow(/On-disk core differs/);
    expect(readFileSync(file,'utf8')).toBe(confirmed + '  ');
    writeFileSync(file, confirmed); // fixture operator only
    for (const raw of [{...state, activeFiles:[{relativePath:'core/other.md',content:'Other'}]}, {...state,version:1}, {...state,version:2}]) {
      const db = JsStore.open({path:storeDir});
      db.setStateJson(id,raw);
      db.close();
      await expect(boot([])).rejects.toThrow(/Memory pack unavailable/);
      const reopened = JsStore.open({path:storeDir});
      expect(reopened.getStateJson(id)).toEqual(raw);
      reopened.close();
      expect(readFileSync(file,'utf8')).toBe(confirmed);
    }
  }, 120000);

  test.skipIf(!process.env.OKFY_PIN)('lost direct receipt and stale disk cannot become an observed base after retry or reopen', async () => {
    provision();
    const a = await boot([update('core/decision','Unconfirmed but persisted.')], 50000, 'lost-receipt');
    const initial = a.strategy.getState();
    shared(a, 'First shared line');
    const lost = await a.strategy.triggerMemoryReview();
    expect(lost.ok ? 'unexpected success' : lost.reason).toContain('Synthetic receipt loss');
    const file = join(bundleDir,'core/decision.md');
    const bytes = readFileSync(file,'utf8');
    expect(bytes).toContain('Unconfirmed but persisted.');
    const retry = await a.strategy.triggerMemoryReview();
    expect(retry.ok ? 'unexpected success' : retry.reason).toContain('ambiguous OKFy write outcome');
    expect(!retry.ok && retry.writeOutcome).toBe('unknown');
    expect(a.alerts.filter(k => k === DEFAULT_REVIEW_WRITE_ALERT_KIND)).toHaveLength(1);
    expect(a.spy.completeRequests).toHaveLength(1);
    expect(a.strategy.getState()).toEqual(initial);
    await stop(a);
    await expect(boot([])).rejects.toThrow(/Memory pack unavailable/);
    expect(readFileSync(file,'utf8')).toBe(bytes);
    unlinkSync(join(bundleDir,PRIMARY_DNA));
    await expect(boot([])).rejects.toThrow(/verified DNA/);
  }, 120000);

  test.skipIf(!process.env.OKFY_PIN)('lost direct note receipt stops next tick and rollover with real OKFy', async () => {
    provision();
    const a = await boot([
      update('notes/decision', 'Unconfirmed note body.'),
      update('notes/second', 'Must never be sent or written.'),
    ], 1200, 'lost-receipt');
    const initial = a.strategy.getState();
    shared(a, 'Oversized prefix ' + 'n'.repeat(6000));
    shared(a, 'Tail row');
    let scheduled: ReturnType<typeof a.strategy.triggerMemoryReview> | undefined;
    const origTrigger = a.strategy.triggerMemoryReview.bind(a.strategy);
    a.strategy.triggerMemoryReview = () => {
      const p = origTrigger();
      scheduled ??= p;
      return p;
    };
    await turn(a);
    expect(scheduled).toBeDefined();
    const lost = await scheduled!;
    expect(lost.ok).toBe(false);
    if (!lost.ok) {
      expect(lost.writeOutcome).toBe('unknown');
      expect(lost.conceptId).toBe('notes/decision');
    }
    expect(readFileSync(join(bundleDir, 'notes/decision.md'), 'utf8')).toContain('Unconfirmed note body.');
    expect(a.strategy.getState()).toEqual(initial);
    expect(a.alerts.filter(k => k === DEFAULT_REVIEW_WRITE_ALERT_KIND)).toHaveLength(1);
    const completesAfterLoss = a.spy.completeRequests.length;
    expect(completesAfterLoss).toBe(1);

    // Next tick and another blocked turn must not reread, call the model, write again, or roll over.
    const ctx = (a.strategy as unknown as { lastStrategyCtx: Parameters<BundleMemoryStrategy['tick']>[0] }).lastStrategyCtx;
    await a.strategy.tick(ctx);
    await a.strategy.tick(ctx);
    await turn(a);
    expect(a.spy.completeRequests).toHaveLength(completesAfterLoss);
    expect(existsSync(join(bundleDir, 'notes/second.md'))).toBe(false);
    expect(a.strategy.getState()).toEqual(initial);
    expect(a.alerts.filter(k => k === DEFAULT_REVIEW_WRITE_ALERT_KIND)).toHaveLength(1);
  }, 120000);

  test('direct OKFy lane: normal confirmed write credits; simulated lost note receipt halts ticks/rollover with one bounded payload-free notice', async () => {
    const config = resolveBundleMemoryConfig({
      bundlePath: bundleDir,
      dnaSha256: readDnaManifest(bundleDir).sha256,
    });
    const coordinator = new BundleMemoryCoordinator(config);
    const spy = new CapturingProviderAdapter(new MockAdapter({
      responseQueue: [
        update('notes/first', 'Confirmed first note.'),
        update('notes/refused', 'Refused note body.'),
        update('notes/second', 'SECRET_NOTE_PAYLOAD_DO_NOT_LEAK'),
        update('notes/third', 'MUST_NEVER_BE_SENT'),
      ],
      defaultResponse: 'Ordinary reply.',
    }));
    const membrane = new Membrane(spy, { hooks: { beforeRequest: (_, raw) => coordinator.assertProviderPack(raw) } });
    const strategy = new BundleMemoryStrategy(coordinator, 'mock-model');

    let writeCalls = 0;
    let readCalls = 0;
    let failNextWriteWith: Error | null = null;
    const confirmedSha = createHash('sha256').update('Confirmed first note.').digest('hex');
    const confirmedCommit = 'a'.repeat(40);
    const bundleMod = new BundleMemoryModule(coordinator, async () => ({
      async readNote(note) {
        readCalls++;
        return note.id === 'notes/first' ? 'Confirmed first note.' : '';
      },
      async write(_id, _content, _base, _evidence) {
        writeCalls++;
        if (failNextWriteWith) {
          const err = failNextWriteWith;
          failNextWriteWith = null;
          throw err;
        }
        return { commit: confirmedCommit, sha256: confirmedSha };
      },
      async close() {},
    }));

    const publishedNotices: Array<{ channelId: string; text: string }> = [];
    const notices = new NoticesModule({
      agentName: 'PilotAgent',
      statusChannels: ['ops-service'],
      kinds: {
        'bundle-rollover-blocked': 'status',
        [DEFAULT_REVIEW_WRITE_ALERT_KIND]: 'status',
      },
      quietMs: 0,
    });
    const framework = await AgentFramework.create({
      storePath: storeDir,
      membrane,
      errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false }) },
      agents: [{
        name: 'PilotAgent',
        model: 'mock-model',
        systemPrompt: '',
        strategy,
        contextBudgetTokens: 1200,
        maxTokens: 100,
      }],
      modules: [new TestInboxModule(), bundleMod, notices],
    });
    frameworksToStop.push(framework);
    bundleMod.setFramework(framework);
    Object.defineProperty(framework, 'channels', {
      configurable: true,
      get: () => ({
        publishForAgent: async (channelId: string, text: string) => {
          publishedNotices.push({ channelId, text });
          return { success: true };
        },
      }),
    });
    notices.setFramework(framework);

    const alerts: Array<{ kind: string; message: string; data?: Record<string, unknown> }> = [];
    framework.onTrace((ev) => {
      const e = ev as unknown as Record<string, unknown>;
      if (e.type === 'ops:alert') {
        alerts.push({
          kind: String(e.kind),
          message: String(e.message),
          data: e.data as Record<string, unknown> | undefined,
        });
      }
    });

    framework.start();
    const cm = framework.getAgent('PilotAgent')!.getContextManager();
    const m1 = presented(cm, cm.addMessage('Alice', [{ type: 'text', text: 'Reviewed prefix ' + 'a'.repeat(5000) }]));

    // 1. Normal confirmed direct write still credits frontier and stages pendingGeneration.
    const okReview = await strategy.triggerMemoryReview();
    expect(okReview.ok).toBe(true);
    if (okReview.ok) {
      expect(okReview.reviewedThroughSequence).toBe(cm.getMessage(m1)!.sequence);
      expect(okReview.gitCommit).toBe(confirmedCommit);
      expect(okReview.pendingGeneration?.sharedNote).toEqual({ id: 'notes/first', sha256: confirmedSha });
    }
    expect(writeCalls).toBe(1);
    expect(spy.completeRequests).toHaveLength(1);
    expect(alerts.filter(a => a.kind === DEFAULT_REVIEW_WRITE_ALERT_KIND)).toHaveLength(0);

    const confirmedState = structuredClone(strategy.getState());
    const confirmedFrontier = strategy.getReviewedThroughSequence();
    const confirmedAnchor = strategy.getAnchor();

    // 2. Explicit OKFy JSON refusal (known no-write) does NOT falsely latch ambiguous-write stop.
    presented(cm, cm.addMessage('Alice', [{ type: 'text', text: 'Second unreviewed message TRANSCRIPT_SECRET_TEXT' }]));
    const refusalOpId = randomUUID();
    failNextWriteWith = new OkfyWriteRefusedError(refusalOpId, 'E_WRITE_BASE_MOVED');
    const refused = await strategy.triggerMemoryReview();
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.writeOutcome).toBeUndefined();
    expect(coordinator.hasUnreconciledWrite()).toBe(false);
    expect(alerts.filter(a => a.kind === DEFAULT_REVIEW_WRITE_ALERT_KIND)).toHaveLength(0);
    expect(strategy.getState()).toEqual(confirmedState);

    // 3. Simulated lost receipt on dispatched note write stops subsequent Reviews & rollover.
    const lostOpId = randomUUID();
    failNextWriteWith = new OkfyWriteAmbiguousError(lostOpId, 'RAW_ERROR_SECRET_LEAK: no confirmed OKFy direct receipt');
    const ambiguous = await strategy.triggerMemoryReview();
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.writeOutcome).toBe('unknown');
      expect(ambiguous.conceptId).toBe('notes/second');
      expect(ambiguous.operationId).toBe(lostOpId);
    }
    expect(coordinator.hasUnreconciledWrite()).toBe(true);
    expect(strategy.hasPendingWork()).toBe(true);
    expect(strategy.getReviewedThroughSequence()).toBe(confirmedFrontier);
    expect(strategy.getAnchor()).toBe(confirmedAnchor);
    expect(strategy.getState()).toEqual(confirmedState);

    const writeAlerts = alerts.filter(a => a.kind === DEFAULT_REVIEW_WRITE_ALERT_KIND);
    expect(writeAlerts).toHaveLength(1);
    const notice = writeAlerts[0]!;
    expect(notice.message.length).toBeLessThan(400);
    expect(notice.message).toContain('notes/second');
    expect(notice.message).toContain(lostOpId);
    expect(notice.message).toContain('reconcile bundle before restart');
    expect(notice.data).toMatchObject({
      conceptId: 'notes/second',
      operationId: lostOpId,
      activeGeneration: 'gen.0',
      reviewedThroughSequence: confirmedFrontier,
      anchor: confirmedAnchor,
      reconciliationRequired: true,
      inMemoryOnly: true,
    });
    // Strictly payload-free: never leaks note body, raw error string, or transcript text.
    const serializedNotice = JSON.stringify({ notice, publishedNotices });
    expect(serializedNotice).not.toContain('SECRET_NOTE_PAYLOAD_DO_NOT_LEAK');
    expect(serializedNotice).not.toContain('RAW_ERROR_SECRET_LEAK');
    expect(serializedNotice).not.toContain('TRANSCRIPT_SECRET_TEXT');
    expect(publishedNotices.some(n => n.channelId === 'ops-service' && n.text.includes(DEFAULT_REVIEW_WRITE_ALERT_KIND))).toBe(true);

    const writesBeforeTicks = writeCalls;
    const readsBeforeTicks = readCalls;
    const completesBeforeTicks = spy.completeRequests.length;
    const noticesBeforeTicks = alerts.length;
    const publishedBeforeTicks = publishedNotices.length;

    // 4. Subsequent ticks, manual review attempts, and over-budget turns (even when
    //    m1 was previously reviewed!) must NOT send, write, roll over, or emit extra notices.
    const ctx = (strategy as unknown as { lastStrategyCtx: Parameters<BundleMemoryStrategy['tick']>[0] }).lastStrategyCtx;
    coordinator.pauseOrdinaryTurnsSilently('test paused for tick');
    await strategy.tick(ctx);
    await strategy.tick(ctx);
    const blockedRetry = await strategy.triggerMemoryReview();
    expect(blockedRetry.ok).toBe(false);
    if (!blockedRetry.ok) {
      expect(blockedRetry.writeOutcome).toBe('unknown');
      expect(blockedRetry.conceptId).toBe('notes/second');
      expect(blockedRetry.operationId).toBe(lostOpId);
    }

    // Over-budget turn would otherwise have a safe cut after m1 (reviewedThroughSequence === m1.seq),
    // but rollover must stay stopped after an ambiguous dispatched write.
    framework.pushEvent({ type: 'external-message', source: 'test', content: 'Keep raw window intact' } as ProcessEvent);
    await framework.runUntilIdle();

    expect(spy.completeRequests).toHaveLength(completesBeforeTicks);
    expect(writeCalls).toBe(writesBeforeTicks);
    expect(readCalls).toBe(readsBeforeTicks);
    expect(strategy.getAnchor()).toBe(confirmedAnchor);
    expect(strategy.getReviewedThroughSequence()).toBe(confirmedFrontier);
    expect(strategy.getActiveGeneration().tag).toBe('gen.0');
    expect(alerts).toHaveLength(noticesBeforeTicks);
    expect(publishedNotices).toHaveLength(publishedBeforeTicks);
    expect(cm.getMessage(m1)).toBeDefined();
  }, 30000);

  test('openReviewMemory/writeMemory classifies explicit OKFy uncertain envelopes as ambiguous and halts Review while preserving refusals and confirmed receipts', async () => {
    const fakeServerPath = join(tmpRoot, 'fake-okfy-mcp.mjs');
    const callsLogPath = join(tmpRoot, 'fake-okfy-calls.jsonl');
    const scriptPath = join(tmpRoot, 'fake-okfy-script.json');
    writeFileSync(fakeServerPath, `
      import { appendFileSync, readFileSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      const [scriptFile, logFile] = process.argv.slice(2);
      const queue = JSON.parse(readFileSync(scriptFile, 'utf8'));
      const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
      for await (const line of lines) {
        if (!line.trim()) continue;
        const req = JSON.parse(line);
        if (req.method === 'initialize') {
          send({ jsonrpc: '2.0', id: req.id, result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'fake-okfy-mcp', version: '0.0.1' },
          } });
        } else if (req.method === 'tools/list') {
          send({ jsonrpc: '2.0', id: req.id, result: { tools: [] } });
        } else if (req.method === 'tools/call') {
          const { name, arguments: input = {} } = req.params ?? {};
          appendFileSync(logFile, JSON.stringify({ name, input }) + '\\n');
          const next = queue.shift();
          if (!next) {
            send({ jsonrpc: '2.0', id: req.id, result: { isError: true, content: [{ type: 'text', text: 'unexpected call' }] } });
            continue;
          }
          const payload = JSON.parse(JSON.stringify(next.body)
            .replaceAll('__OP_ID__', String(input.operation_id ?? ''))
            .replaceAll('__BASE__', String(input.expect_sha256 ?? ''))
            .replaceAll('__CID__', String(input.concept_id ?? '')));
          send({ jsonrpc: '2.0', id: req.id, result: {
            isError: Boolean(next.isError),
            content: [{ type: 'text', text: JSON.stringify(payload) }],
          } });
        }
      }
    `, 'utf8');

    const firstBody = 'Confirmed first note via openReviewMemory.';
    const firstSha = createHash('sha256').update(firstBody).digest('hex');
    const firstCommit = 'b'.repeat(40);
    const makeConfirmed = (cid: string, sha: string, commit: string) => ({
      body: {
        channel: 'direct',
        effect: 'committed',
        persisted: true,
        operation_id: '__OP_ID__',
        commit,
        bases: { [cid]: '__BASE__' },
        versions: { [cid]: sha },
      },
    });
    const uncertainEnvelope = {
      body: {
        error: 'E_MEMORY_UNCERTAIN',
        effect: 'uncertain',
        operation_id: '__OP_ID__',
        message: 'RAW_UNCERTAIN_SECRET: could not confirm commit or rollback',
        way_out: 'stop writes; have the owner inspect the worktree, index, ledger and commit history before retrying — do not rebase or use a new ID',
      },
    };
    const makeServerConfig = (scriptFile: string): McplServerConfig => ({
      id: 'fake-okfy-review',
      command: process.execPath,
      args: [fakeServerPath, scriptFile, callsLogPath],
      transport: 'stdio',
      protocol: 'legacy',
    });
    const readCalls = () => existsSync(callsLogPath)
      ? readFileSync(callsLogPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { name: string; input: Record<string, unknown> })
      : [];

    // Part A: direct openReviewMemory().write() classification matrix.
    const matrixScriptPath = join(tmpRoot, 'fake-okfy-matrix.json');
    writeFileSync(matrixScriptPath, JSON.stringify([
      makeConfirmed('notes/direct-ok', firstSha, firstCommit),
      { body: { error: 'E_WRITE_BASE_MOVED', effect: 'refused', message: 'E_WRITE_BASE_MOVED: base moved', way_out: 'reread' } },
      { body: { error: 'E_WRITE_BASE_MOVED', message: 'E_WRITE_BASE_MOVED: base moved without effect', way_out: 'reread' } },
      { body: { error: 'E_MEMORY_ROLLBACK', effect: 'refused', operation_id: '__OP_ID__', message: 'failed; restored before-images', way_out: 'inspect' } },
      uncertainEnvelope,
      { body: { error: 'E_CUSTOM_WRITE_ERR', effect: 'uncertain', operation_id: '__OP_ID__', message: 'explicit uncertain effect' } },
      { body: { error: 'E_MEMORY_UNCERTAIN', message: 'uncertain code without effect field' } },
    ]), 'utf8');

    const directMem = await openReviewMemory(makeServerConfig(matrixScriptPath));
    try {
      const okReceipt = await directMem.write('notes/direct-ok', firstBody, 'absent', []);
      expect(okReceipt).toEqual({ commit: firstCommit, sha256: firstSha });

      for (let i = 0; i < 3; i++) {
        let caught: unknown;
        try {
          await directMem.write('notes/refused-case', 'Refused body', 'absent', []);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(OkfyWriteRefusedError);
        expect(caught).not.toBeInstanceOf(OkfyWriteAmbiguousError);
        const call = readCalls().at(-1)!;
        expect((caught as OkfyWriteRefusedError).operationId).toBe(String(call.input.operation_id));
      }

      for (let i = 0; i < 3; i++) {
        let caught: unknown;
        try {
          await directMem.write('notes/uncertain-case', 'Uncertain body', 'absent', []);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(OkfyWriteAmbiguousError);
        expect(caught).not.toBeInstanceOf(OkfyWriteRefusedError);
        const call = readCalls().at(-1)!;
        expect((caught as OkfyWriteAmbiguousError).operationId).toBe(String(call.input.operation_id));
      }
    } finally {
      await directMem.close();
    }

    // Part B: end-to-end Review + Strategy + Coordinator via actual openReviewMemory.
    writeFileSync(scriptPath, JSON.stringify([
      // 1. Confirmed direct receipt for notes/first
      makeConfirmed('notes/first', firstSha, firstCommit),
      // 2. readNote(notes/first) + known refusal for notes/refused
      { body: { id: 'notes/first', content: firstBody, sha256: firstSha, truncated: false } },
      { body: { error: 'E_WRITE_BASE_MOVED', effect: 'refused', message: 'E_WRITE_BASE_MOVED: base moved', way_out: 'reread' } },
      // 3. readNote(notes/first) + explicit OKFy E_MEMORY_UNCERTAIN/effect:uncertain for notes/uncertain
      { body: { id: 'notes/first', content: firstBody, sha256: firstSha, truncated: false } },
      uncertainEnvelope,
    ]), 'utf8');

    const config = resolveBundleMemoryConfig({
      bundlePath: bundleDir,
      dnaSha256: readDnaManifest(bundleDir).sha256,
    });
    const coordinator = new BundleMemoryCoordinator(config);
    const spy = new CapturingProviderAdapter(new MockAdapter({
      responseQueue: [
        update('notes/first', firstBody),
        update('notes/refused', 'Refused note body.'),
        update('notes/uncertain', 'SECRET_UNCERTAIN_NOTE_PAYLOAD'),
        update('notes/never-run', 'MUST_NEVER_BE_SENT'),
      ],
      defaultResponse: 'Ordinary reply.',
    }));
    const membrane = new Membrane(spy, { hooks: { beforeRequest: (_, raw) => coordinator.assertProviderPack(raw) } });
    const strategy = new BundleMemoryStrategy(coordinator, 'mock-model');
    const bundleMod = new BundleMemoryModule(coordinator, () => openReviewMemory(makeServerConfig(scriptPath)));
    const framework = await AgentFramework.create({
      storePath: storeDir,
      membrane,
      errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false }) },
      agents: [{
        name: 'PilotAgent',
        model: 'mock-model',
        systemPrompt: '',
        strategy,
        contextBudgetTokens: 1200,
        maxTokens: 100,
      }],
      modules: [new TestInboxModule(), bundleMod],
    });
    frameworksToStop.push(framework);
    bundleMod.setFramework(framework);

    const alerts: Array<{ kind: string; message: string; data?: Record<string, unknown> }> = [];
    framework.onTrace((ev) => {
      const e = ev as unknown as Record<string, unknown>;
      if (e.type === 'ops:alert') {
        alerts.push({
          kind: String(e.kind),
          message: String(e.message),
          data: e.data as Record<string, unknown> | undefined,
        });
      }
    });

    framework.start();
    const cm = framework.getAgent('PilotAgent')!.getContextManager();
    const m1 = presented(cm, cm.addMessage('Alice', [{ type: 'text', text: 'Reviewed prefix ' + 'a'.repeat(5000) }]));

    // 1. Confirmed receipt credits frontier and stages pendingGeneration.
    const okReview = await strategy.triggerMemoryReview();
    expect(okReview.ok).toBe(true);
    if (okReview.ok) {
      expect(okReview.reviewedThroughSequence).toBe(cm.getMessage(m1)!.sequence);
      expect(okReview.gitCommit).toBe(firstCommit);
    }
    const confirmedState = structuredClone(strategy.getState());
    const confirmedFrontier = strategy.getReviewedThroughSequence();
    const confirmedAnchor = strategy.getAnchor();

    // 2. Known refusal does NOT latch.
    presented(cm, cm.addMessage('Alice', [{ type: 'text', text: 'Second unreviewed message PRIVATE_TRANSCRIPT_TEXT' }]));
    const refused = await strategy.triggerMemoryReview();
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.writeOutcome).toBeUndefined();
    expect(coordinator.hasUnreconciledWrite()).toBe(false);
    expect(alerts.filter(a => a.kind === DEFAULT_REVIEW_WRITE_ALERT_KIND)).toHaveLength(0);
    expect(strategy.getState()).toEqual(confirmedState);

    // 3. Explicit E_MEMORY_UNCERTAIN / effect:uncertain latches and halts further Reviews & rollover.
    const uncertain = await strategy.triggerMemoryReview();
    const uncertainCall = readCalls().filter(c => c.name === 'okfy_write').at(-1)!;
    const uncertainOpId = String(uncertainCall.input.operation_id);
    expect(uncertain.ok).toBe(false);
    if (!uncertain.ok) {
      expect(uncertain.writeOutcome).toBe('unknown');
      expect(uncertain.conceptId).toBe('notes/uncertain');
      expect(uncertain.operationId).toBe(uncertainOpId);
    }
    expect(coordinator.hasUnreconciledWrite()).toBe(true);
    expect(strategy.getState()).toEqual(confirmedState);
    const writeAlerts = alerts.filter(a => a.kind === DEFAULT_REVIEW_WRITE_ALERT_KIND);
    expect(writeAlerts).toHaveLength(1);
    expect(writeAlerts[0]!.message).toContain('notes/uncertain');
    expect(writeAlerts[0]!.message).toContain(uncertainOpId);
    const serializedAlert = JSON.stringify(writeAlerts[0]);
    expect(serializedAlert).not.toContain('SECRET_UNCERTAIN_NOTE_PAYLOAD');
    expect(serializedAlert).not.toContain('RAW_UNCERTAIN_SECRET');
    expect(serializedAlert).not.toContain('PRIVATE_TRANSCRIPT_TEXT');

    const callsBeforeTicks = readCalls().length;
    const completesBeforeTicks = spy.completeRequests.length;
    const alertsBeforeTicks = alerts.length;

    const ctx = (strategy as unknown as { lastStrategyCtx: Parameters<BundleMemoryStrategy['tick']>[0] }).lastStrategyCtx;
    coordinator.pauseOrdinaryTurnsSilently('paused after explicit uncertain envelope');
    await strategy.tick(ctx);
    await strategy.tick(ctx);
    const blockedRetry = await strategy.triggerMemoryReview();
    expect(blockedRetry.ok).toBe(false);
    if (!blockedRetry.ok) {
      expect(blockedRetry.writeOutcome).toBe('unknown');
      expect(blockedRetry.conceptId).toBe('notes/uncertain');
      expect(blockedRetry.operationId).toBe(uncertainOpId);
    }
    framework.pushEvent({ type: 'external-message', source: 'test', content: 'Keep raw window intact' } as ProcessEvent);
    await framework.runUntilIdle();

    expect(spy.completeRequests).toHaveLength(completesBeforeTicks);
    expect(readCalls()).toHaveLength(callsBeforeTicks);
    expect(strategy.getAnchor()).toBe(confirmedAnchor);
    expect(strategy.getReviewedThroughSequence()).toBe(confirmedFrontier);
    expect(strategy.getActiveGeneration().tag).toBe('gen.0');
    expect(alerts).toHaveLength(alertsBeforeTicks);
  }, 30000);

  test('Memory Review rejects forbidden direct DNA edit', async () => {
    const config = resolveBundleMemoryConfig({
      bundlePath: bundleDir, dnaSha256: readDnaManifest(bundleDir).sha256,
    });
    const coordinator = new BundleMemoryCoordinator(config);
    const dna = coordinator.refreshAndVerifyDna('PilotAgent');
    if (!dna.ok) throw new Error(dna.reason);
    const core = coordinator.store.loadCoreSnapshot(dna.text);
    coordinator.installActiveCore(core, dna.sha256);
    coordinator.setActiveGeneration({ ...coordinator.getActiveGeneration(), coreSha256: core.sha256 });

    const msgs: StoredMessage[] = [
      makeStoredMessage(1, 'Alice', [{ type: 'text', text: 'Shared hello from general channel.' }], {
        external: { channelId: 'general' },
      }),
      makeStoredMessage(2, 'Bob', [{ type: 'text', text: 'TOP_SECRET_PRIVATE_LINE_1234567890' }], {
        external: { channelId: 'dm-1', isDm: true },
      }),
    ];

    // Model attempts direct edit to protected `dna` -> REJECTED!
    const dnaEditMock = new MockAdapter({
      defaultResponse: JSON.stringify({
        summary: 'Try to overwrite DNA',
        updates: [{ path: PRIMARY_DNA_ID, content: 'Edited DNA' }],
        provenance: [{ sourceType: 'chronicle-message', id: 'msg-1', sequence: 1, privacy: 'shared' }],
      }),
    });
    const dnaEditRes = await runMemoryReview(coordinator, {
      messages: msgs,
      reviewedThroughSequence: 0,
      membrane: new Membrane(dnaEditMock),
      model: 'mock-model',
      estimateTokens: () => 50,
    });
    expect(dnaEditRes.ok).toBe(false);
    if (!dnaEditRes.ok) expect(dnaEditRes.reason).toContain('protected DNA');
  });
});
