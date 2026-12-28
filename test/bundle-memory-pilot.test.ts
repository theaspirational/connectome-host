import './bundle-memory-host.js';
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
import { loadExtensions } from '../src/extensions.js';
import { extensionRequestHooks } from './bundle-memory-host.js';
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
  checkCutAt,
  OkfyWriteAmbiguousError,
  OkfyWriteRefusedError,
  resolveBundleMemoryConfig,
  runMemoryReview,
} from '../extensions/bundle-memory/index.js';
import { computeReviewPrefixDigest } from '../extensions/bundle-memory/review-runner.js';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SAMPLE_RECIPE_PATH = join(REPO_ROOT, 'extensions/bundle-memory/pilots/pilot-recipe.sample.json');
const SAMPLE_OKFY_PROFILE_PATH = join(REPO_ROOT, 'extensions/bundle-memory/pilots/okfy-memory-profile.sample.json');
const SAMPLE = join(REPO_ROOT, 'extensions/bundle-memory/pilots');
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
      expect(okfyProfile.okfySourcePin).toMatch(/^[0-9a-f]{40}$/);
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
    const digest = () => spawnSync(process.execPath, [join(REPO_ROOT, 'extensions/bundle-memory/scripts/dna-digest.ts'), bundleDir],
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

    // The window moves only at a boundary checkCutAt admits (the v1 window's next start).
    const opts = (reviewedThroughSequence: number, extra: { uncertainSequences?: ReadonlySet<number> } = {}) =>
      ({ reviewedThroughSequence, usableBudgetTokens: 250, estimateTokens: est, ...extra });

    // Case 1: Nothing reviewed -> refuses to cut unreviewed material.
    expect(checkCutAt(msgs, 4, opts(0))).toEqual({ ok: false, blocker: 'unreviewed' });

    // Case 2: Reviewed only through seq 2 (MID tool exchange!) -> CANNOT split tu-1 from its result at seq 3!
    expect(checkCutAt(msgs, 4, opts(2))).toEqual({ ok: false, blocker: 'unreviewed' });
    expect(checkCutAt(msgs, 3, opts(3))).toEqual({ ok: false, blocker: 'not-a-unit-start' });

    // Case 3: Reviewed through seq 3 (complete tool exchange!) -> CAN cut cleanly after seq 3!
    expect(checkCutAt(msgs, 4, opts(3))).toEqual({ ok: true, keptTokens: 100 });

    // Case 4: Uncertain effect at seq 2 -> CANNOT treat seq 2..3 as reviewed even if reviewedThrough=3!
    expect(checkCutAt(msgs, 4, opts(3, { uncertainSequences: new Set([2]) }))).toEqual({ ok: false, blocker: 'uncertain-effect' });

    // Case 5: Incomplete / in-flight tool_use with no tool_result yet -> never a boundary of its own.
    const inFlightMsgs: StoredMessage[] = [
      makeStoredMessage(1, 'PilotAgent', [
        { type: 'tool_use', id: 'tu-pending', name: 'memory--okfy_query', input: { query: 'x' } },
      ]),
      makeStoredMessage(2, 'User', [{ type: 'text', text: 'follow-up before result' }]),
    ];
    expect(checkCutAt(inFlightMsgs, 2, { reviewedThroughSequence: 2, usableBudgetTokens: 150, estimateTokens: est }))
      .toEqual({ ok: false, blocker: 'not-a-unit-start' });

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

  /**
   * One Read-Before-Write Review that creates `path`: its lookup (one search, `path` read as absent), then its
   * plan. Two model replies.
   */
  const update = (path: string, content: string) => [
    JSON.stringify({ action: 'lookup', candidates: [path], queries: [{ text: path.slice('notes/'.length) }], shows: [path] }),
    JSON.stringify({ action: 'plan', summary: `keep ${path}`, candidates: [path],
      updates: [{ path, mode: 'create', baseSha256: 'absent', content }] }),
  ];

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

  test.skipIf(!process.env.OKFY_PIN)('incompatible resolved configuration fails before starting connectors, and an overlay entry is left out before it is started', async () => {
    provision();
    const recipe = await loadRecipe(SAMPLE_RECIPE_PATH);
    const servers = resolvedServers(recipe);
    expect(() => isolateMemoryTools({ ...recipe, modules: { ...recipe.modules, heartbeat: true } },
      servers, bundleDir, storeDir)).not.toThrow();
    expect(() => isolateMemoryTools({ ...recipe, modules: { ...recipe.modules, heartbeat: { statePath: bundleDir } } },
      servers, bundleDir, storeDir)).toThrow(/pilot configuration/);
    // The agent's own connectors pass through admitServer, and a restart of its own host is its to ask for.
    for (const key of ['mcplAdmin', 'selfRestart']) {
      expect(() => isolateMemoryTools({ ...recipe, modules: { ...recipe.modules, [key]: true } }, servers, bundleDir, storeDir)).not.toThrow();
    }
    for (const key of ['subagents', 'fleet']) {
      expect(() => isolateMemoryTools({ ...recipe, modules: { ...recipe.modules, [key]: true } },
        servers, bundleDir, storeDir)).toThrow(/pilot configuration/);
    }
    for (const options of [{ codeExecution: { enabled:true } }, { conversations:{} }, { subconscious:{ reader:'persistent' as const, enabled:true, systemPrompt:'synthetic' } }]) {
      expect(() => isolateMemoryTools({ ...recipe, ...options }, servers, bundleDir, storeDir)).toThrow(/pilot configuration/);
    }
    expect(() => isolateMemoryTools(recipe, servers, bundleDir, join(bundleDir, 'state'))).toThrow(/must not overlap/);
    // Boot actual Host with a second connector from the agent overlay, not just a raw recipe check: the alias, which
    // names the memory, must not even be launched, and the start goes on without it, saying why. The recipe doesn't let
    // this agent change its connectors; one that does is told what the alias does wrong.
    const overlay = join(tmpRoot, 'overlay.json');
    const attempted = join(tmpRoot, 'spawned');
    const command = join(tmpRoot, 'alias');
    writeFileSync(command, `#!/bin/sh\ntouch "${attempted}"\n`, { mode: 0o700 });
    writeFileSync(overlay, JSON.stringify({ mcplServers:{ alias:{ command, args:['serve', bundleDir] } } }));
    const letting = JSON.parse(readFileSync(SAMPLE_RECIPE_PATH, 'utf8'));
    letting.modules.mcplAdmin = true;
    letting.extensions['bundle-memory'].path = join(REPO_ROOT, 'extensions/bundle-memory/index.ts');
    const lettingPath = join(tmpRoot, 'letting.json');
    writeFileSync(lettingPath, JSON.stringify(letting));
    for (const [recipePath, why] of [[SAMPLE_RECIPE_PATH, 'this agent isn\'t let change its connectors'], [lettingPath, 'it must not name a path inside the bundle']] as const) {
      const run = spawnSync(process.execPath, [join(REPO_ROOT,'src/index.ts'), recipePath], {
        cwd:tmpRoot, input:'reaches the mock adapter\n', timeout:60000, encoding:'utf8',
        env:{...process.env, DATA_DIR:join(tmpRoot, 'host-data'), MCPL_AGENT_OVERLAY_FILE:overlay},
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stderr).toContain(`[mcpl] server "alias": the agent overlay (${overlay}) entry isn't used: ${why}`);
      expect(existsSync(attempted)).toBe(false);
      expect(run.stdout).toContain('Synthetic host turn complete.');
    }
  }, 120000);

  test('direct OKFy lane: normal confirmed write credits; simulated lost note receipt halts ticks/rollover with one bounded payload-free notice', async () => {
    const config = resolveBundleMemoryConfig({
      bundlePath: bundleDir,
      dnaSha256: readDnaManifest(bundleDir).sha256,
      readBeforeWrite: { enabled: true },
    });
    const coordinator = new BundleMemoryCoordinator(config);
    const spy = new CapturingProviderAdapter(new MockAdapter({
      responseQueue: [
        ...update('notes/first', 'Confirmed first note.'),
        ...update('notes/refused', 'Refused note body.'),
        ...update('notes/second', 'SECRET_NOTE_PAYLOAD_DO_NOT_LEAK'),
        ...update('notes/third', 'MUST_NEVER_BE_SENT'),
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
      async query(text) {
        readCalls++;
        return { query: text, results: [], omitted: [] };
      },
      async show(id) {
        readCalls++;
        return { id, exists: false, truncated: false };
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
    // The lookup round and the plan round.
    expect(spy.completeRequests).toHaveLength(2);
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
    // Each Read-Before-Write Review searches (no hit) and reads its target as absent before its write.
    const noHits = { body: { results: [], omitted: [] } };
    const absent = (cid: string) => ({ body: { error: 'E_MCP_REFUSAL', message: `concept not found: ${cid}` } });
    writeFileSync(scriptPath, JSON.stringify([
      // 1. Confirmed direct receipt for notes/first
      noHits, absent('notes/first'),
      makeConfirmed('notes/first', firstSha, firstCommit),
      // 2. Known refusal for notes/refused
      noHits, absent('notes/refused'),
      { body: { error: 'E_WRITE_BASE_MOVED', effect: 'refused', message: 'E_WRITE_BASE_MOVED: base moved', way_out: 'reread' } },
      // 3. Explicit OKFy E_MEMORY_UNCERTAIN/effect:uncertain for notes/uncertain
      noHits, absent('notes/uncertain'),
      uncertainEnvelope,
    ]), 'utf8');

    const config = resolveBundleMemoryConfig({
      bundlePath: bundleDir,
      dnaSha256: readDnaManifest(bundleDir).sha256,
      readBeforeWrite: { enabled: true },
    });
    const coordinator = new BundleMemoryCoordinator(config);
    const spy = new CapturingProviderAdapter(new MockAdapter({
      responseQueue: [
        ...update('notes/first', firstBody),
        ...update('notes/refused', 'Refused note body.'),
        ...update('notes/uncertain', 'SECRET_UNCERTAIN_NOTE_PAYLOAD'),
        ...update('notes/never-run', 'MUST_NEVER_BE_SENT'),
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
      bundlePath: bundleDir, dnaSha256: readDnaManifest(bundleDir).sha256, readBeforeWrite: { enabled: true },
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
        action: 'plan',
        summary: 'Try to overwrite DNA',
        candidates: ['DNA'],
        updates: [{ path: PRIMARY_DNA_ID, mode: 'update', baseSha256: 'a'.repeat(64), content: 'Edited DNA' }],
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
    if (!dnaEditRes.ok) expect(dnaEditRes.reason).toContain('names dna/, which no Review reads or writes');
  });
});
