import { PROGRAMS } from './fixtures/programs.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { holdLateReviews } from './fixtures/hold-late-reviews.js';
import { join, resolve } from 'node:path';

const HOST_DIR = resolve(import.meta.dir, '..');
const OKFY_PYTHON = process.env.OKFY_PUBLICATION_PYTHON ?? '';
const SAMPLE_DIR = join(HOST_DIR, 'extensions/bundle-memory/pilots');
const PROVISION_SCRIPT = join(HOST_DIR, 'test/fixtures/provision-timeline-pack.py');

// Load Host test helper (registers host globals) and extension/src modules from HOST_DIR.
const { extensionRequestHooks } = await import(join(HOST_DIR, 'test/bundle-memory-host.ts'));
const { AgentFramework, HistoryModule } = await import(join(HOST_DIR, 'node_modules/@animalabs/agent-framework/src/index.ts'));
const { Membrane } = await import(join(HOST_DIR, 'node_modules/@animalabs/membrane/src/index.ts'));
const { BundleMemoryCoordinator } = await import(join(HOST_DIR, 'extensions/bundle-memory/coordinator.ts'));
const { isolateMemoryTools } = await import(join(HOST_DIR, 'extensions/bundle-memory/dispatch.ts'));
const { readDnaManifest } = await import(join(HOST_DIR, 'extensions/bundle-memory/dna-manifest.ts'));
const { resolveBundleMemoryConfig } = await import(join(HOST_DIR, 'extensions/bundle-memory/index.ts'));
const { BundleMemoryModule } = await import(join(HOST_DIR, 'extensions/bundle-memory/module.ts'));
const {
  estimateNativeRequestTokens,
  refuseReviewRoundWithoutItsImages,
} = await import(join(HOST_DIR, 'extensions/bundle-memory/native-review.ts'));
const okfyMod = await import(join(HOST_DIR, 'extensions/bundle-memory/okfy.ts'));
const { digest, openReviewMemory } = okfyMod;
const SUPPORTS_GIT_PUBLICATION = typeof okfyMod.publicationScratchPath === 'function';
const { LATE_REVIEW_LINES } = await import(join(HOST_DIR, 'extensions/bundle-memory/review-runner.ts'));
const { BundleMemoryStrategy } = await import(join(HOST_DIR, 'extensions/bundle-memory/strategy.ts'));
const { withToolIsolation } = await import(join(HOST_DIR, 'src/extensions.ts'));
const { buildFrameworkAgentConfig, membraneCachingOverride } = await import(join(HOST_DIR, 'src/framework-agent-config.ts'));
const { LoggingProviderAdapter } = await import(join(HOST_DIR, 'src/logging-provider-wrapper.ts'));
const {
  PRIVATE_COMPLETION_EVIDENCE,
  hostMembraneRegistry,
  registerPrivateAttemptView,
} = await import(join(HOST_DIR, 'src/private-provider-attempt.ts'));
const { recipeFormatter } = await import(join(HOST_DIR, 'src/recipe-formatter.ts'));
const { validateRecipe } = await import(join(HOST_DIR, 'src/recipe.ts'));

const RECORD_ONLY_MARK = 'Gap Review, record only.';

const AGENT = 'PilotAgent';
const MEET = 'notes/meetings';
const FRONT = '---\ntype: Memory\ntitle: Meetings\ndescription: Fictional team meeting schedule.\n---\n';
const INITIAL_LINE = 'The weekly meeting is on Mondays.';
const CORRECTED_LINE = 'The weekly meeting is on Thursdays.';
const GAP_APPEND_LINE = 'History: Ada briefly proposed Tuesdays before switching to Thursdays.';
const V1GAPS_APPEND_LINE = 'Location: Harbor conference room B.';
const DS_STORE_REL = 'core/.DS_Store';
const DS_STORE_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x42, 0x75, 0x64, 0x31, 0x0a]);
const INITIAL_NOTE = `${FRONT}${INITIAL_LINE}\n`;
const CORRECTED_NOTE = `${FRONT}${CORRECTED_LINE}\n`;
const RETRY_DAY = 86_400_000;
const SAMPLE_MEMORY_TOOLS = ['okfy_show', 'okfy_overview', 'okfy_query', 'okfy_write'];

const SUFFIX_MARK = '[Memory Review: private pass]';
const LATE_MARK = LATE_REVIEW_LINES[0]!.slice(0, 22);

const dirs: string[] = [];
const frameworks: Array<{ stop(): Promise<void> }> = [];

afterEach(async () => {
  try {
    while (frameworks.length) await frameworks.pop()!.stop();
  } finally {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function prose(tokens: number): string {
  const unit = 'the harbor team keeps a steady weekly rhythm and writes it down ';
  return unit.repeat(Math.ceil((tokens * 2.9) / unit.length));
}

function textBlock(text: string) {
  return [{ type: 'text', text }];
}

function jsonReply(payload: Record<string, unknown>) {
  return () => textBlock(JSON.stringify(payload));
}

async function until(cond: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

interface RealOkfyPack {
  root: string;
  bundlePath: string;
  launcherPath: string;
  env: Record<string, string>;
  git: (...args: string[]) => string;
  head: () => string;
  noteBody: (id: string) => string;
  commits: () => Array<{ hash: string; subject: string; body: string; paths: string[] }>;
  verifyDsStoreUnchanged: () => void;
}

/** Provision a real standalone OKFy bundle with `types: ["Memory", "timeline"]` and a real stdio launcher. */
function provisionRealOkfy(): RealOkfyPack {
  if (![OKFY_PYTHON, tmpdir()].every(p => p.startsWith('/') && !p.includes("'"))) throw new Error('Expected absolute paths without apostrophes');
  const root = mkdtempSync(join(tmpdir(), 'b3-real-okfy-'));
  dirs.push(root);
  for (const sub of ['home', 'tmp', 'pack', 'scratch']) mkdirSync(join(root, sub), { recursive: true });
  const env: Record<string, string> = {
    ...PROGRAMS,
    HOME: join(root, 'home'),
    TMPDIR: join(root, 'tmp'),
    PYTHONDONTWRITEBYTECODE: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1',
  };
  const bundlePath = join(root, 'pack', 'bundle');
  const provision = `import os, runpy, sys
from pathlib import Path
import okfy, okfy_mcp
roots = os.environ.get("PYTHONPATH", "").split(os.pathsep)
if len(roots) >= 2:
    roots = roots[:2]
else:
    roots = [str(Path(m.__file__).parent.parent) for m in (okfy, okfy_mcp)]
os.environ["PYTHONPATH"] = os.pathsep.join(roots)
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name="__main__")`;
  const made = spawnSync(OKFY_PYTHON, ['-c', provision, PROVISION_SCRIPT, bundlePath, SAMPLE_DIR, JSON.stringify(['Memory', 'timeline'])], {
    env: {
      ...env,
      GIT_AUTHOR_NAME: 'Fixture Operator',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture Operator',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
    encoding: 'utf8',
  });
  expect(made.status, made.stderr).toBe(0);

  const git = (...args: string[]) => {
    const out = spawnSync('git', ['-C', bundlePath, ...args], { env, encoding: 'utf8' });
    if (out.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${out.stderr}`);
    return out.stdout.trim();
  };
  git('config', '--local', 'user.name', 'Fixture Review');
  git('config', '--local', 'user.email', 'review@example.invalid');
  // Place an untracked core/.DS_Store in the bundle: must not block Review/gitPublication writes and must remain untouched.
  writeFileSync(join(bundlePath, DS_STORE_REL), DS_STORE_BYTES);

  const launcherPath = join(root, 'okfy-mcp');
  const dropFlagPath = join(root, 'drop-next-publish');
  const proxyScript = join(root, 'okfy-mcp-proxy.py');
  // Pass-through stdio launcher; when `drop-next-publish` exists (Test 5 only), drops the real OKFy
  // publish reply right after Git refs move (`outcome != 'unknown'` or final `okfy_plan_publish` reply).
  writeFileSync(
    proxyScript,
    `import json, os, subprocess, sys, threading
flag = sys.argv[1]
proc = subprocess.Popen([sys.argv[2], "-B", "-m", "okfy_mcp", *sys.argv[3:]],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE)
pub_ids = set()
dropped = threading.Event()
def pump_in():
    for raw in sys.stdin.buffer:
        if dropped.is_set():
            break
        try:
            msg = json.loads(raw)
            if msg.get("method") == "tools/call" and msg.get("params", {}).get("name") == "okfy_plan_publish":
                pub_ids.add(msg.get("id"))
        except Exception:
            pass
        proc.stdin.write(raw)
        proc.stdin.flush()
    try:
        proc.stdin.close()
    except Exception:
        pass
t = threading.Thread(target=pump_in, daemon=True)
t.start()
for raw in proc.stdout:
    if os.path.exists(flag):
        try:
            msg = json.loads(raw)
            params = msg.get("params") if isinstance(msg, dict) else None
            is_outcome = (msg.get("method") == "okfy/publication-record"
                          and isinstance(params, dict)
                          and isinstance(params.get("intent"), dict)
                          and params["intent"].get("outcome") not in (None, "unknown"))
            is_final = msg.get("id") in pub_ids
            if is_outcome or is_final:
                os.unlink(flag)
                dropped.set()
                proc.terminate()
                sys.exit(0)
        except Exception:
            pass
    sys.stdout.buffer.write(raw)
    sys.stdout.buffer.flush()
sys.exit(proc.wait())
`,
  );
  writeFileSync(
    launcherPath,
    `#!/bin/sh\nexport PYTHONDONTWRITEBYTECODE=1\nif [ -f '${dropFlagPath}' ]; then\n  exec '${OKFY_PYTHON}' -B '${proxyScript}' '${dropFlagPath}' '${OKFY_PYTHON}' "$@"\nfi\nexec '${OKFY_PYTHON}' -B -m okfy_mcp "$@"\n`,
  );
  chmodSync(launcherPath, 0o755);

  const commits = () => {
    const raw = git('log', '--format=%x01%H%x02%s%x02%B%x02', '--name-only');
    return raw.split('\x01').slice(1).map((chunk) => {
      const [hash = '', subject = '', body = '', files = ''] = chunk.split('\x02');
      return { hash, subject, body: body.trim(), paths: files.split('\n').filter(Boolean).sort() };
    });
  };

  const verifyDsStoreUnchanged = () => {
    const file = join(bundlePath, DS_STORE_REL);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file).equals(DS_STORE_BYTES)).toBe(true);
    expect(git('status', '--porcelain', '--untracked-files=all', '--', DS_STORE_REL)).toBe(`?? ${DS_STORE_REL}`);
    expect(commits().some((c) => c.paths.includes(DS_STORE_REL))).toBe(false);
  };

  return {
    root,
    bundlePath,
    launcherPath,
    env,
    git,
    head: () => git('rev-parse', 'HEAD'),
    noteBody: (id: string) => readFileSync(join(bundlePath, `${id}.md`), 'utf8'),
    commits,
    verifyDsStoreUnchanged,
  };
}

type ReplyFn = (req: any) => Promise<any[]> | any[];

class ScriptedAdapter {
  readonly name = 'scripted-b3-real-okfy';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly calls: Array<{ kind: 'stream' | 'review' | 'late'; request: any }> = [];
  readonly reviewReplies: ReplyFn[] = [];
  readonly lateReplies: ReplyFn[] = [];
  lastNormalized: unknown;
  estimateRequest: ((req: unknown) => number) | undefined;

  [PRIVATE_COMPLETION_EVIDENCE](response: any) {
    return typeof response.providerStopReason === 'string'
      ? { protocol: 'anthropic-messages', token: response.providerStopReason }
      : undefined;
  }

  supportsModel(): boolean {
    return true;
  }

  async complete(request: any, options?: any) {
    options?.onRequest?.(request);
    const wire = JSON.stringify(request.messages);
    if (wire.includes(LATE_MARK) || wire.includes(RECORD_ONLY_MARK) || wire.includes('This is a late Review. Independent check')) {
      this.calls.push({ kind: 'late', request });
      const next = this.lateReplies.shift();
      if (!next) throw new Error('No scripted late Review reply');
      const signal: AbortSignal | undefined = options?.signal;
      const cancelled = new Promise<never>((_, reject) => {
        if (signal?.aborted) reject(new Error('synthetic transport: request cancelled'));
        signal?.addEventListener('abort', () => reject(new Error('synthetic transport: request cancelled')), { once: true });
      });
      const content = await Promise.race([Promise.resolve(next(request)), cancelled]);
      return {
        content,
        stopReason: 'end_turn',
        providerStopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 10 },
        model: request.model,
        rawRequest: request,
        raw: {},
      };
    }
    throw new Error(`Unexpected complete() request: ${wire.slice(0, 200)}`);
  }

  async stream(request: any, callbacks: any, options?: any) {
    options?.onRequest?.(request);
    const wire = JSON.stringify(request.messages);
    const isReview = wire.includes(SUFFIX_MARK) || wire.includes('Private OKFy read-only lookup results');
    if (isReview) {
      this.calls.push({ kind: 'review', request });
      const next = this.reviewReplies.shift();
      if (!next) throw new Error('No scripted native Review reply');
      const content = await Promise.resolve(next(request));
      for (const block of content) {
        if (block.type === 'text') callbacks?.onChunk?.(block.text);
      }
      return {
        content,
        stopReason: 'end_turn',
        providerStopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 10 },
        model: request.model,
        rawRequest: request,
        raw: {},
      };
    }
    this.calls.push({ kind: 'stream', request });
    const reply = 'Acknowledged.';
    callbacks?.onChunk?.(reply);
    const estimate = this.lastNormalized
      ? (this.estimateRequest ? this.estimateRequest(this.lastNormalized) : estimateNativeRequestTokens(this.lastNormalized))
      : 10;
    return {
      content: textBlock(reply),
      stopReason: 'end_turn',
      providerStopReason: 'end_turn',
      usage: { inputTokens: estimate, outputTokens: 5 },
      model: request.model,
      rawRequest: request,
      raw: {},
    };
  }
}

interface Harness {
  dir: string;
  storePath: string;
  pack: RealOkfyPack;
  clock: { now: number };
  gate: { decline: boolean };
  fw: any;
  cm: any;
  coordinator: any;
  strategy: any;
  scripted: ScriptedAdapter;
  say: (text: string) => Promise<void>;
  reopen: (overrideStore?: string) => Promise<Harness>;
}

async function openHarness(
  pack: RealOkfyPack,
  clock: { now: number },
  gate: { decline: boolean },
  storePath: string,
  useGitPublication = SUPPORTS_GIT_PUBLICATION,
): Promise<Harness> {
  const model = 'gpt-5.4';
  const dir = mkdtempSync(join(tmpdir(), 'b3-host-run-'));
  dirs.push(dir);

  const config = resolveBundleMemoryConfig({
    bundlePath: pack.bundlePath,
    dnaSha256: readDnaManifest(pack.bundlePath).sha256,
    ...(useGitPublication ? { gitPublication: true } : {}),
    readBeforeWrite: { enabled: true },
    nativeReview: {
      enabled: true,
      v1Window: true,
      v1AutoStart: true,
      cacheTtlMs: 3_600_000,
      cacheTtlMarginMs: 900_000,
      v1EarlyStartPercent: 30,
      v1EarlyIdleMs: 30_000,
      lookupReserveTokens: 0,
      v1CarryTurnsPercent: 10,
      v1HoldTimeoutMs: 60_000,
      v1PressureMaxAttempts: 2,
      v1Timeline: true,
      v1TimelineFiles: true,
      v1Handoff: true,
      v1GapReview: true,
    },
  });
  const coordinator = new BundleMemoryCoordinator(config);
  const strategy = new BundleMemoryStrategy(coordinator, model, () => clock.now);

  const recipe = validateRecipe({
    name: 'b3-real-okfy',
    agent: {
      name: AGENT,
      model,
      provider: 'anthropic',
      systemPrompt: '',
      clock: false,
      proseRouting: 'disabled',
      strategy: { type: 'bundle-memory' },
    },
    modules: { workspace: false },
    extensions: { 'bundle-memory': { kind: 'strategy', path: './extensions/bundle-memory/index.ts', config: {} } },
  });

  const isolated = isolateMemoryTools(
    recipe,
    [{
      id: 'memory',
      toolPrefix: 'memory',
      command: pack.launcherPath,
      args: ['serve', pack.bundlePath],
      env: pack.env,
      enabledTools: SAMPLE_MEMORY_TOOLS,
    }],
    pack.bundlePath,
    storePath,
    {},
    ...(useGitPublication ? [true] : []),
  );

  const pubScratch = join(pack.root, 'scratch', 'pub');
  const openMemory = useGitPublication
    ? () => openReviewMemory(isolated.reviewServer, {
        journal: () => coordinator.publications,
        scratch: pubScratch,
        head: () => coordinator.store.gitHead(),
      })
    : () => openReviewMemory(isolated.reviewServer);

  const memoryModule = new BundleMemoryModule(coordinator, openMemory, () => isolated.reads);
  const scripted = new ScriptedAdapter();
  const adapter = new LoggingProviderAdapter(scripted, join(dir, 'calls.jsonl'));
  const formatter = recipeFormatter(recipe, 'anthropic', model);
  const extHooks = extensionRequestHooks({
    modules: [],
    strategies: new Map(),
    requestGuards: [(raw: any) => coordinator.assertProviderPack(raw), refuseReviewRoundWithoutItsImages],
  });
  const baseBefore = extHooks.hooks?.beforeRequest;
  const membrane = new Membrane(adapter, {
    ...extHooks,
    hooks: {
      ...(extHooks.hooks ?? {}),
      beforeRequest: (normalized: any, formatted: any) => {
        scripted.lastNormalized = normalized;
        return baseBefore ? baseBefore(normalized, formatted) : undefined;
      },
    },
    formatter,
    ...membraneCachingOverride(recipe, model),
    assistantParticipant: AGENT,
    registry: hostMembraneRegistry(),
  });
  registerPrivateAttemptView(membrane);

  const inbox = {
    name: 'inbox',
    async start() {},
    async stop() {},
    async onProcess(event: any) {
      if (event.type !== 'external-message') return {};
      return {
        addMessages: [{ participant: 'User', content: textBlock(String(event.content)) }],
        requestInference: true,
      };
    },
    getTools: () => [],
    async handleToolCall() { return { success: false, error: 'inbox has no tools' }; },
  };

  const fw = await AgentFramework.create({
    storePath,
    membrane,
    maintenanceIntervalMs: 0,
    errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false as const }) },
    modules: [memoryModule, inbox, new HistoryModule()],
    mcplServers: isolated.servers,
    channelTools: true,
    agents: [withToolIsolation(
      { ...buildFrameworkAgentConfig(recipe, AGENT, model, strategy), contextBudgetTokens: 100_000 },
      { denyToolsAtDispatch: isolated.denyToolsAtDispatch },
    )],
  });
  frameworks.push(fw);

  const ownOpen = fw.openPrivateMainRound.bind(fw);
  fw.openPrivateMainRound = async (name: string, opts?: unknown) =>
    gate.decline ? { ok: false, declined: 'synthetic: round busy' } : ownOpen(name, opts);

  memoryModule.setFramework(fw);
  const cm = fw.getAgent(AGENT)!.getContextManager();
  scripted.estimateRequest = (req: unknown) => (strategy as any).nativeRequestEstimator(req);
  fw.start();

  const say = async (content: string) => {
    fw.pushEvent({ type: 'external-message', source: 'fixture', content });
    await fw.runUntilIdle();
  };

  return {
    dir,
    storePath,
    pack,
    clock,
    gate,
    fw,
    cm,
    coordinator,
    strategy,
    scripted,
    say,
    reopen: async (overrideStore?: string) => {
      await fw.stop();
      return openHarness(pack, clock, gate, overrideStore ?? storePath, useGitPublication);
    },
  };
}

function rawState(h: Harness): Record<string, any> {
  return h.strategy.getState();
}

function saveRawState(h: Harness, mutate: (raw: Record<string, any>) => void): void {
  const inner = h.strategy as { state: Record<string, any>; persistState(): void };
  const next = structuredClone(inner.state);
  mutate(next);
  inner.state = next;
  inner.persistState();
}

function gapAccounts(h: Harness): Array<{ throughSequence: number; attempts: number; at: number; reason: string }> {
  return rawState(h).v1Recovery?.gaps ?? [];
}

function lateRequests(h: Harness) {
  return h.scripted.calls.filter((c) => c.kind === 'late').map((c) => c.request);
}

function ordinaryRequests(h: Harness) {
  return h.scripted.calls.filter((c) => c.kind === 'stream').map((c) => c.request);
}

function rowWith(h: Harness, needle: string) {
  const found = h.cm.getAllMessages().find((m: any) => JSON.stringify(m.content).includes(needle));
  if (!found) throw new Error(`Missing message containing ${JSON.stringify(needle)}`);
  return found;
}

async function realWake(h: Harness, text: string): Promise<void> {
  const before = ordinaryRequests(h).length;
  await h.say(text);
  await until(() => ordinaryRequests(h).length > before, `ordinary reply for ${text.slice(0, 24)}`);
  await h.fw.runUntilIdle();
}

async function tickLateAt(h: Harness, at: number, ...replies: ReplyFn[]): Promise<number> {
  const before = lateRequests(h).length;
  h.strategy.v1LateNotBefore = 0;
  h.clock.now = at;
  h.scripted.lateReplies.push(...replies);
  await h.fw.maintenanceTick();
  await h.fw.runUntilIdle();
  return lateRequests(h).length - before;
}

const lookupMeetings = jsonReply({
  action: 'lookup',
  candidates: ['meeting schedule'],
  queries: [{ text: 'weekly meeting' }],
  shows: [MEET],
});

/** A plan refused by Host pre-write (late-update-drops-text): zero OKFy writes sent. */
function preWriteRefusedReplies(h: Harness): ReplyFn[] {
  const refused: ReplyFn = () => textBlock(JSON.stringify({
      action: 'plan',
      summary: 'Attempt that drops text.',
      candidates: ['meeting schedule'],
      handoff: 'Decided: Tuesdays.\nOpen: none.\nLast: meeting.',
      updates: [{
        path: MEET,
        mode: 'update',
        baseSha256: digest(h.pack.noteBody(MEET)),
        content: `${FRONT}Only Tuesdays.\n`,
        evidence: [rowWith(h, 'FOUR_FACT: ').sequence],
      }],
    }));
  // Answered once, and refused again.
  return [lookupMeetings, refused, refused];
}

/**
 * Build a full scene over a REAL OKFy bundle:
 *   - Stretch 1 ("ONE:"): real ordinary early Review creates `notes/meetings` -> REAL OKFy anchor commit
 *     `memory(early): write: notes/meetings` + `Okfy-Operation` + `Okfy-Span`.
 *   - Stretch 2 ("FOUR:"): pressure skips it -> real recorded gap #N in `v1Timeline` and `v1Gaps` (with recordedAt > anchor %ct).
 *   - Stretch 3 ("FIVE:"): real ordinary early Review updates `notes/meetings` -> REAL OKFy commit after the gap.
 */
async function buildRealOkfyGapScene() {
  const pack = provisionRealOkfy();
  const storePath = join(pack.root, 'store');
  // Start virtual clock 120 s ahead of real wall clock so OKFy's real Git anchor commit (%ct * 1000)
  // is strictly older than gap.recordedAt (BundleStore.gapHistory anchor check).
  const clock = { now: Date.now() + 120_000 };
  const gate = { decline: false };
  const h = await openHarness(pack, clock, gate, storePath);
  holdLateReviews(h.strategy);

  // 1. Stretch 1: ordinary early Review writes `notes/meetings` via REAL OKFy -> anchor commit.
  await realWake(h, 'ONE: The weekly meeting starts on Mondays. ' + prose(31_000));
  clock.now += 31_000;
  h.scripted.reviewReplies.push(
    lookupMeetings,
    jsonReply({
      action: 'plan',
      summary: 'Created weekly meetings note.',
      candidates: ['meeting schedule'],
      handoff: 'Decided: weekly meetings on Mondays.\nOpen: none.\nLast: Mondays.',
      updates: [{ path: MEET, mode: 'create', baseSha256: 'absent', content: INITIAL_NOTE }],
    }),
  );
  await h.fw.maintenanceTick();
  await h.fw.runUntilIdle();
  expect(pack.noteBody(MEET)).toContain(INITIAL_LINE);

  const anchorCommits = pack.commits().filter(
    (c) => c.subject.startsWith('memory(early):') && c.body.includes('Okfy-Operation:') && c.body.includes('Okfy-Span:'),
  );
  expect(anchorCommits.length).toBeGreaterThanOrEqual(1);

  // 2. Stretch 2: short uncut fact + large padding in the same gap so late Review can cite the uncut row directly.
  await realWake(h, 'FOUR_FACT: Ada says the weekly meeting is on Tuesdays from now on.');
  await realWake(h, 'FOUR: ' + prose(40_000));
  gate.decline = true;
  await h.say('WAKE: ' + prose(37_000));
  await h.fw.maintenanceTick();
  clock.now += 120_000;
  await h.fw.maintenanceTick();
  await until(
    () => JSON.stringify(ordinaryRequests(h).at(-1)?.messages ?? []).includes('WAKE: '),
    'held WAKE answered after gap',
    25_000,
  );
  await h.fw.runUntilIdle();
  gate.decline = false;

  const gap = h.strategy.getV1Timeline().find((e: any) => e.kind === 'gap');
  expect(gap).toBeDefined();
  expect(gap.fromSequence).toBe(rowWith(h, 'FOUR_FACT: ').sequence);

  // 3. Stretch 3: ordinary Review after the gap writes `notes/meetings` via REAL OKFy.
  saveRawState(h, (raw) => {
    raw.v1TimelineRecords = [...(raw.v1TimelineRecords ?? []), { throughSequence: gap.throughSequence, text: 'Supplied for scene.' }];
  });
  await realWake(h, 'FIVE: Ada corrects herself: the weekly meeting is on Thursdays, not Tuesdays.');
  clock.now += 31_000;
  h.scripted.reviewReplies.push(
    lookupMeetings,
    () => textBlock(JSON.stringify({
      action: 'plan',
      summary: 'Updated meeting day to Thursdays.',
      candidates: ['meeting schedule'],
      handoff: 'Decided: weekly meetings on Thursdays.\nOpen: none.\nLast: Thursdays.',
      updates: [{ path: MEET, mode: 'update', baseSha256: digest(pack.noteBody(MEET)), content: CORRECTED_NOTE }],
    })),
  );
  await h.fw.maintenanceTick();
  await h.fw.runUntilIdle();
  expect(pack.noteBody(MEET)).toContain(CORRECTED_LINE);

  saveRawState(h, (raw) => {
    raw.v1TimelineRecords = (raw.v1TimelineRecords ?? []).filter((one: any) => one.throughSequence !== gap.throughSequence);
  });
  h.strategy.v1LateNotBefore = 0;

  // Confirm real Git bundle history is proven clean for this gap by BundleStore.gapHistory.
  expect(h.coordinator.store.gapHistory(gap.ordinal, gap.fromSequence, gap.throughSequence, Date.parse(gap.recordedAt), h.cm.getStore().currentSequence()))
    .toBe('clean');

  return { h, pack, clock, gate, gap };
}

describe.skipIf(!OKFY_PYTHON)(`B3 gap retry with real OKFy (${SUPPORTS_GIT_PUBLICATION ? 'gitPublication' : 'in-place'})`, () => {
  test('1. failed gap without note changes retries after 24 h (both pre-write refusal and timeline-only real OKFy commit)', async () => {
    const { h, pack, clock, gap } = await buildRealOkfyGapScene();

    // First attempt: Host refuses plan pre-write (late-update-drops-text) -> zero OKFy commits, account=no-effect.
    const headBefore = pack.head();
    expect(await tickLateAt(h, clock.now + 130_000, ...preWriteRefusedReplies(h))).toBe(3);
    expect(pack.head()).toBe(headBefore);
    expect(gapAccounts(h)).toMatchObject([{ throughSequence: gap.throughSequence, attempts: 0, reason: 'no-effect' }]);
    const failedAt = gapAccounts(h)[0]!.at;

    // Cold reopen: before 24 h nothing runs; at +24 h first long retry runs and writes ONLY a timeline page (incomplete: true).
    const r1 = await h.reopen();
    expect(await tickLateAt(r1, failedAt + RETRY_DAY - 1)).toBe(0);
    expect(r1.strategy.getV1GapRetryStatus()).toEqual([
      { gap: gap.ordinal, attempts: 0, reason: 'no-effect', held: false, dueAt: failedAt + RETRY_DAY },
    ]);

    const firstRetryAt = failedAt + RETRY_DAY;
    expect(await tickLateAt(
      r1,
      firstRetryAt,
      lookupMeetings,
      jsonReply({
        action: 'no_change',
        summary: 'Partial read only; timeline record written.',
        candidates: [],
        handoff: 'Decided: partial.\nOpen: verify Tuesdays.\nLast: FOUR.',
        incomplete: true,
      }),
    )).toBe(2);

    // Real OKFy committed a timeline-only `memory(gap #N):` commit with `Okfy-Span`.
    const timelineOnlyCommit = pack.commits().find(
      (c) => c.subject.startsWith(`memory(gap #${gap.ordinal}):`) && c.body.includes(`Okfy-Span: ${gap.fromSequence}-${gap.throughSequence}`),
    );
    expect(timelineOnlyCommit).toBeDefined();
    expect(timelineOnlyCommit!.paths.some((p) => p.startsWith('notes/timeline/'))).toBe(true);
    expect(timelineOnlyCommit!.paths.includes(`${MEET}.md`)).toBe(false);
    expect(gapAccounts(r1)).toMatchObject([{ throughSequence: gap.throughSequence, attempts: 1, at: firstRetryAt, reason: 'no-effect' }]);

    // Because only a timeline page was written, BundleStore.gapHistory is STILL 'clean', so a second retry at +24 h runs and closes the gap.
    expect(r1.coordinator.store.gapHistory(gap.ordinal, gap.fromSequence, gap.throughSequence, Date.parse(gap.recordedAt), r1.cm.getStore().currentSequence()))
      .toBe('clean');
    const r2 = await r1.reopen();
    const secondRetryAt = firstRetryAt + RETRY_DAY;
    expect(await tickLateAt(r2, secondRetryAt - 1)).toBe(0);
    expect(await tickLateAt(
      r2,
      secondRetryAt,
      lookupMeetings,
      () => textBlock(JSON.stringify({
        action: 'plan',
        summary: 'Recorded historical Tuesday proposal.',
        candidates: ['meeting schedule'],
        handoff: 'Decided: Tuesday proposal recorded.\nOpen: none.\nLast: FOUR.',
        updates: [{
          path: MEET,
          mode: 'update',
          baseSha256: digest(pack.noteBody(MEET)),
          content: `${pack.noteBody(MEET)}${GAP_APPEND_LINE}\n`,
          evidence: [rowWith(r2, 'FOUR_FACT: ').sequence],
        }],
      })),
    )).toBe(2);

    expect(pack.noteBody(MEET)).toContain(GAP_APPEND_LINE);
    // Because FOUR (40k tokens) has unread cut text, gap stays not-closed and account becomes `notes-written` (no more retries).
    const finalAcc = gapAccounts(r2).find((one) => one.throughSequence === gap.throughSequence);
    expect(finalAcc).toMatchObject({ throughSequence: gap.throughSequence, attempts: 2 });
    expect(['closed', 'notes-written']).toContain(finalAcc!.reason);
    const noteCommit = pack.commits().find(
      (c) => c.subject.startsWith(`memory(gap #${gap.ordinal}):`) && c.paths.includes(`${MEET}.md`),
    );
    expect(noteCommit).toBeDefined();
    expect(noteCommit!.body).toContain(`Okfy-Span: ${gap.fromSequence}-${gap.throughSequence}`);
    // Each pass that was recorded has a page of its own: what the second one found is on it, for Idle Review.
    const records = [...new Set(pack.commits().filter((c) => c.subject.startsWith(`memory(gap #${gap.ordinal}):`))
      .flatMap((c) => c.paths.filter((path) => path.startsWith('notes/timeline/'))))].map((path) => pack.noteBody(path.replace(/\.md$/, '')));
    expect(records.filter((record) => record.includes('Decided: partial.'))).toHaveLength(1);
    expect(records.filter((record) => record.includes('Decided: Tuesday proposal recorded.'))).toHaveLength(1);
    const headDone = pack.head();
    expect(await tickLateAt(r2, secondRetryAt + 30 * RETRY_DAY)).toBe(0);
    expect(pack.head()).toBe(headDone);
    console.log('[S1-OKFY-COMMITS]', pack.commits().filter((c) => c.body.includes('Okfy-Operation:')).map((c) => ({
      subject: c.subject, seq: c.body.match(/^Okfy-Span:.*$/m)?.[0] ?? null, paths: c.paths,
    })));
    pack.verifyDsStoreUnchanged();
    await r2.fw.stop();
  }, 180_000);

  test('1b. a retry that reads nothing new and leaves the gap open keeps its entry and its pause and adds no page; one that reads on has a page', async () => {
    const { h, pack, clock, gap } = await buildRealOkfyGapScene();
    const partial = (n: number) => jsonReply({ action: 'no_change', summary: `Partial read ${n}.`, candidates: [],
      handoff: `Decided: partial ${n}.\nOpen: verify Tuesdays.\nLast: FOUR.`, incomplete: true });
    const readOn: ReplyFn = (request) => {
      const ref = /ref\\*":\\*"(s\d+\.\d+@\d+)/.exec(JSON.stringify(request.messages))![1]!;
      return textBlock(JSON.stringify({ action: 'lookup', summary: 's', candidates: [], source: [ref] }));
    };
    const pages = () => pack.commits().flatMap((c) => c.subject.startsWith(`memory(gap #${gap.ordinal}):`) ? c.paths.filter((path) => path.startsWith('notes/timeline/')) : []);
    const entries = () => h.strategy.getV1Timeline().filter((one) => one.kind === 'credited' && one.late?.gap === gap.ordinal);
    let at = clock.now + 130_000;

    expect(await tickLateAt(h, at, lookupMeetings, partial(1))).toBe(2);
    expect([pages().length, entries().length]).toEqual([1, 1]);

    const head = pack.head();
    for (const n of [2, 3]) {
      at += 8 * RETRY_DAY;
      expect(await tickLateAt(h, at, lookupMeetings, partial(n))).toBe(2);
      expect([pack.head(), entries().length]).toEqual([head, n]);
      expect(gapAccounts(h)).toMatchObject([{ throughSequence: gap.throughSequence, attempts: n - 1, at, reason: 'no-effect' }]);
    }

    // An omitted part is new: a page of its own. Read once more by the next pass, it is not.
    at += 8 * RETRY_DAY;
    expect(await tickLateAt(h, at, lookupMeetings, readOn, partial(4))).toBe(3);
    expect([pages().length, entries().length]).toEqual([2, 4]);
    expect(new Set(pages()).size).toBe(2);
    expect(entries().at(-1)).toMatchObject({ late: { read: [{ ref: expect.stringMatching(/^s\d+\.\d+$/) }] } });
    const read = await h.reopen();
    at += 8 * RETRY_DAY;
    expect(await tickLateAt(read, at, lookupMeetings, readOn, partial(5))).toBe(3);
    expect(pages()).toHaveLength(2);

    // What a pass leaves for the topic pages is on a page, whatever it read.
    at += 8 * RETRY_DAY;
    for (const c of [read.strategy.config, read.coordinator.config]) c.nativeReview = { ...c.nativeReview, v1IdleReview: { fold: true, maxPlanUpdates: 6 } };
    expect(await tickLateAt(read, at, lookupMeetings, jsonReply({ action: 'no_change', summary: 'Partial read.', candidates: [],
      handoff: 'Decided: partial.\nLast: FOUR.', incomplete: true, idle_work: true, for_notes: 'FACT-X: Ada said Tuesdays.' }))).toBe(2);
    expect(pages()).toHaveLength(3);
    expect(pack.git('grep', '-l', 'FACT-X', 'HEAD', '--', 'notes/timeline').split('\n')).toHaveLength(1);
    await read.fw.stop();
  }, 180_000);

  test('2. existing real OKFy `gap #N` note-write commit prevents retry (including after Chronicle fork back to `not-tried`)', async () => {
    const { h, pack, clock, gap } = await buildRealOkfyGapScene();
    const branchPoint = h.cm.getAllMessages().at(-1)!.id;

    let toldOf = '';
    // First pass writes `notes/meetings` via REAL OKFy, even with incomplete: true.
    expect(await tickLateAt(
      h,
      clock.now + 130_000,
      lookupMeetings,
      (request: any) => (toldOf = JSON.stringify(request.messages.at(-1))) && textBlock(JSON.stringify({
        action: 'plan',
        summary: 'Wrote note from gap stretch (incomplete).',
        candidates: ['meeting schedule'],
        handoff: 'Decided: recorded Tuesday proposal.\nOpen: more context.\nLast: FOUR.',
        incomplete: true,
        updates: [{
          path: MEET,
          mode: 'update',
          baseSha256: digest(pack.noteBody(MEET)),
          content: `${pack.noteBody(MEET)}${GAP_APPEND_LINE}\n`,
          evidence: [rowWith(h, 'FOUR_FACT: ').sequence],
        }],
      })),
    )).toBe(2);

    // The Review is told when the page it opened last changed, from the commit it was shown of.
    if (SUPPORTS_GIT_PUBLICATION) expect(toldOf).toMatch(/last_changed[\\":]+\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z/);
    expect(pack.noteBody(MEET)).toContain(GAP_APPEND_LINE);
    const gapNoteCommit = pack.commits().find(
      (c) => c.subject.startsWith(`memory(gap #${gap.ordinal}):`) && c.paths.includes(`${MEET}.md`),
    );
    expect(gapNoteCommit).toBeDefined();
    expect(gapNoteCommit!.body).toContain('Okfy-Operation:');
    expect(gapNoteCommit!.body).toContain(`Okfy-Span: ${gap.fromSequence}-${gap.throughSequence}`);
    expect(gapAccounts(h)).toMatchObject([{ throughSequence: gap.throughSequence, reason: 'notes-written' }]);
    expect(await tickLateAt(h, clock.now + 30 * RETRY_DAY)).toBe(0);

    // Fork Chronicle back to before the pass: state forgets `notes-written` (`not-tried`), but real OKFy Git history proves 'wrote'.
    const headAfterWrite = pack.head();
    await h.cm.switchBranch(h.cm.branchAt(branchPoint));
    expect(gapAccounts(h)).toMatchObject([{ throughSequence: gap.throughSequence, attempts: 0, reason: 'not-tried' }]);
    expect(h.coordinator.store.gapHistory(gap.ordinal, gap.fromSequence, gap.throughSequence, Date.parse(gap.recordedAt), h.cm.getStore().currentSequence()))
      .toBe('wrote');
    // The look that the move itself began reads on the gap's own page that notes were changed. The memory stays: that Review
    // read only rows this branch has too.
    for (let i = 0; i < 2; i++) await h.strategy.releasePublications();
    expect(await tickLateAt(h, clock.now + 30 * RETRY_DAY)).toBe(0);
    expect(h.strategy.getV1GapRetryStatus()).toEqual([
      { gap: gap.ordinal, attempts: 0, reason: 'notes-written', held: true },
    ]);
    expect(pack.head()).toBe(headAfterWrite);

    // Same after a cold restart.
    const r = await h.reopen();
    expect(await tickLateAt(r, clock.now + 60 * RETRY_DAY)).toBe(0);
    expect(r.strategy.getV1GapRetryStatus()).toEqual([
      { gap: gap.ordinal, attempts: 0, reason: 'notes-written', held: true },
    ]);
    expect(pack.head()).toBe(headAfterWrite);
    const gapNoteCommits = pack.commits().filter(
      (c) => c.subject.startsWith(`memory(gap #${gap.ordinal}):`) && c.paths.includes(`${MEET}.md`),
    );
    expect(gapNoteCommits).toHaveLength(1);
    console.log('[S2-OKFY-COMMITS]', pack.commits().filter((c) => c.body.includes('Okfy-Operation:')).map((c) => ({
      subject: c.subject, seq: c.body.match(/^Okfy-Span:.*$/m)?.[0] ?? null, paths: c.paths,
    })));
    pack.verifyDsStoreUnchanged();
    await r.fw.stop();
  }, 180_000);

  test('3. range present only in `v1Gaps` (no timeline entry): reviewed by rows, real OKFy write without gap #, no timeline entry added, guarded against repeat', async () => {
    const { h, pack, clock, gap } = await buildRealOkfyGapScene();

    // Hold the existing timeline gap first, then store a clean unreviewed row SIX (after Stretch 3's seq) and record it only in v1Gaps.
    holdLateReviews(h.strategy);
    // First say promotes pending gen.1 on rollover (throwing Retry rollover under maxRetries:0), second wakes cleanly.
    await h.say('SIX: Harbor conference room B is booked for the weekly meeting.');
    const sixSeq = rowWith(h, 'SIX: ').sequence;
    const range = {
      fromSequence: sixSeq,
      throughSequence: sixSeq,
      reason: 'review-not-started',
      cause: 'declined',
      at: new Date(clock.now).toISOString(),
      attempts: 0,
    };
    // Add the v1Gaps-only range and hold the timeline gap so only the v1Gaps-only range is due.
    saveRawState(h, (raw) => {
      raw.v1Gaps = [range, ...(raw.v1Gaps ?? [])];
      raw.v1Recovery = {
        ...(raw.v1Recovery ?? {}),
        gaps: (raw.v1Recovery?.gaps ?? []).map((one: any) =>
          one.throughSequence === gap.throughSequence ? { ...one, reason: 'notes-written' } : one,
        ),
      };
    });
    h.strategy.v1LateNotBefore = 0;

    expect(h.coordinator.store.gapHistory(undefined, range.fromSequence, range.throughSequence, Date.parse(range.at), h.cm.getStore().currentSequence()))
      .toBe('clean');
    expect(h.strategy.getV1GapRetryStatus()).toContainEqual(
      expect.objectContaining({ gap: null, throughSequence: sixSeq, held: false }),
    );

    const timelineBefore = h.strategy.getV1Timeline();
    const branchBeforeWrite = h.cm.getAllMessages().at(-1)!.id;

    expect(await tickLateAt(
      h,
      clock.now + 30 * RETRY_DAY,
      lookupMeetings,
      () => textBlock(JSON.stringify({
        action: 'plan',
        summary: 'Recorded harbor room from v1Gaps-only range.',
        candidates: ['meeting schedule'],
        handoff: 'Decided: Harbor conference room B.\nOpen: none.\nLast: SIX.',
        updates: [{
          path: MEET,
          mode: 'update',
          baseSha256: digest(pack.noteBody(MEET)),
          content: `${pack.noteBody(MEET)}${V1GAPS_APPEND_LINE}\n`,
          evidence: [sixSeq],
        }],
      })),
    )).toBe(2);

    // Request referenced the exact rows, closed with gap: null, added NO timeline entry, and real OKFy committed with `Okfy-Span` and no `gap #`.
    expect(JSON.stringify(lateRequests(h).at(-1)!.messages)).toContain(`messages ${sixSeq} to ${sixSeq}`);
    expect(h.strategy.getV1LateReviewStatus().last).toEqual({ gap: null, outcome: 'recorded' });
    expect(h.strategy.getV1Timeline()).toEqual(timelineBefore);
    expect(gapAccounts(h)).toContainEqual(expect.objectContaining({ throughSequence: sixSeq, attempts: 1, reason: 'closed' }));
    expect(pack.noteBody(MEET)).toContain(V1GAPS_APPEND_LINE);

    const v1GapsCommit = pack.commits().find(
      (c) => c.paths.includes(`${MEET}.md`) && c.body.includes(`Okfy-Span: ${sixSeq}-${sixSeq}`),
    );
    expect(v1GapsCommit).toBeDefined();
    expect(v1GapsCommit!.subject).toStartWith('memory(unknown):');
    expect(v1GapsCommit!.subject).not.toContain('gap #');

    // Roll back Chronicle to before the write (re-exposing v1Gaps-only range with no account, keeping timeline gap 1 held):
    // real `Okfy-Span` commit blocks repeat of sequences sixSeq-sixSeq!
    const headAfter = pack.head();
    await h.cm.switchBranch(h.cm.branchAt(branchBeforeWrite));
    saveRawState(h, (raw) => {
      raw.v1Gaps = [range, ...(raw.v1Gaps ?? []).filter((g: any) => g.throughSequence !== sixSeq)];
      raw.v1Recovery = {
        ...(raw.v1Recovery ?? {}),
        gaps: (raw.v1Recovery?.gaps ?? [])
          .filter((one: any) => one.throughSequence !== sixSeq)
          .map((one: any) => (one.throughSequence === gap.throughSequence ? { ...one, reason: 'notes-written' } : one)),
      };
    });
    expect(h.coordinator.store.gapHistory(undefined, sixSeq, sixSeq, Date.parse(range.at), h.cm.getStore().currentSequence()))
      .toBe('wrote');
    expect(await tickLateAt(h, clock.now + 60 * RETRY_DAY)).toBe(0);
    expect(h.strategy.getV1GapRetryStatus()).toContainEqual(
      expect.objectContaining({ gap: null, throughSequence: sixSeq, reason: 'history-unproven', held: true }),
    );
    expect(pack.head()).toBe(headAfter);
    const v1GapsWrites = pack.commits().filter(
      (c) => c.paths.includes(`${MEET}.md`) && c.body.includes(`Okfy-Span: ${sixSeq}-${sixSeq}`),
    );
    expect(v1GapsWrites).toHaveLength(1);
    console.log('[S3-OKFY-COMMITS]', pack.commits().filter((c) => c.body.includes('Okfy-Operation:')).map((c) => ({
      subject: c.subject, seq: c.body.match(/^Okfy-Span:.*$/m)?.[0] ?? null, paths: c.paths,
    })));
    pack.verifyDsStoreUnchanged();
    await h.fw.stop();
  }, 180_000);

  test('4. interruption during long retry leaves persisted `started`: retried a day later where the history proves that no note was changed, held with zero repeats where the note landed', async () => {
    const { h, pack, clock, gap } = await buildRealOkfyGapScene();

    // First attempt fails pre-write -> account is `no-effect` (attempts: 0).
    expect(await tickLateAt(h, clock.now + 130_000, ...preWriteRefusedReplies(h))).toBe(3);
    const failedAt = gapAccounts(h)[0]!.at;

    // Trigger the long retry at +24 h, and snapshot the Chronicle store mid-round (simulating SIGKILL while the retry is in flight).
    const crashStore = join(pack.root, 'store-crashed-mid-retry');
    const firstRetryAt = failedAt + RETRY_DAY;
    let sawStartedInStore = false;

    const headBeforeRetry = pack.head();
    h.strategy.v1LateNotBefore = 0;
    h.clock.now = firstRetryAt;
    h.scripted.lateReplies.push(
      () => {
        // At this point Host has already persisted `reason: 'started', attempts: 1` before calling the model.
        const acc = gapAccounts(h).find((one) => one.throughSequence === gap.throughSequence);
        sawStartedInStore = acc?.reason === 'started' && acc.attempts === 1;
        cpSync(h.storePath, crashStore, { recursive: true });
        throw new Error('simulated abrupt crash mid-retry');
      },
    );
    await h.fw.maintenanceTick();
    await h.fw.runUntilIdle();
    expect(sawStartedInStore).toBe(true);
    expect(pack.head()).toBe(headBeforeRetry);

    // Cold reopen over the crashed store snapshot + the same real OKFy bundle: nothing was written, so the gap waits for its next retry.
    const r = await h.reopen(crashStore);
    expect(gapAccounts(r)).toMatchObject([{ throughSequence: gap.throughSequence, attempts: 1, at: firstRetryAt, reason: 'started' }]);
    expect(r.strategy.getV1GapRetryStatus()).toEqual([
      { gap: gap.ordinal, attempts: 1, reason: 'started', held: false, dueAt: firstRetryAt + RETRY_DAY },
    ]);
    expect(await tickLateAt(r, firstRetryAt + RETRY_DAY - 1)).toBe(0);
    expect(await tickLateAt(r, firstRetryAt + RETRY_DAY, ...preWriteRefusedReplies(r))).toBeGreaterThan(0);
    expect(gapAccounts(r)).toMatchObject([{ attempts: 2, at: firstRetryAt + RETRY_DAY, reason: 'no-effect' }]);
    expect(pack.head()).toBe(headBeforeRetry);
    console.log('[S4a-INTERRUPTED-PRE-WRITE]', {
      account: gapAccounts(r)[0],
      status: r.strategy.getV1GapRetryStatus(),
      okfyCommits: pack.commits().filter((c) => c.body.includes('Okfy-Operation:')).length,
    });
    await r.fw.stop();

    // Part 4b: interruption right after real OKFy committed a note during retry (store still at `started` before settlement):
    // recovery + cold restart must NOT repeat the write (exactly 1 gap note commit).
    const scene2 = await buildRealOkfyGapScene();
    expect(await tickLateAt(scene2.h, scene2.clock.now + 130_000, ...preWriteRefusedReplies(scene2.h))).toBe(3);
    const failedAt2 = gapAccounts(scene2.h)[0]!.at;
    const retryAt2 = failedAt2 + RETRY_DAY;
    const crashAfterWriteStore = join(scene2.pack.root, 'store-crashed-after-write');
    let capturedBeforeSettle = false;
    scene2.h.strategy.v1LateNotBefore = 0;
    scene2.h.clock.now = retryAt2;
    scene2.h.scripted.lateReplies.push(
      lookupMeetings,
      () => {
        // Snapshot the Chronicle store while `reason: 'started', attempts: 1` is persisted, right before the plan writes to real OKFy.
        cpSync(scene2.h.storePath, crashAfterWriteStore, { recursive: true });
        capturedBeforeSettle = true;
        return textBlock(JSON.stringify({
          action: 'plan',
          summary: 'Retry wrote note right before crash.',
          candidates: ['meeting schedule'],
          handoff: 'Decided: Tuesday proposal recorded.\nOpen: none.\nLast: FOUR.',
          updates: [{
            path: MEET,
            mode: 'update',
            baseSha256: digest(scene2.pack.noteBody(MEET)),
            content: `${scene2.pack.noteBody(MEET)}${GAP_APPEND_LINE}\n`,
            evidence: [rowWith(scene2.h, 'FOUR_FACT: ').sequence],
          }],
        }));
      },
    );
    await scene2.h.fw.maintenanceTick();
    await scene2.h.fw.runUntilIdle();
    expect(capturedBeforeSettle).toBe(true);
    expect(scene2.pack.noteBody(MEET)).toContain(GAP_APPEND_LINE);
    const headAfterRetryWrite = scene2.pack.head();

    // Cold reopen over the pre-settlement (`started`) store snapshot + the real OKFy bundle that ALREADY has the commit:
    const r2 = await scene2.h.reopen(crashAfterWriteStore);
    expect(r2.strategy.getV1GapRetryStatus()).toEqual([
      { gap: scene2.gap.ordinal, attempts: 1, reason: 'history-unproven', held: true },
    ]);
    expect(await tickLateAt(r2, retryAt2 + 30 * RETRY_DAY)).toBe(0);
    expect(scene2.pack.head()).toBe(headAfterRetryWrite);
    const gapWrites = scene2.pack.commits().filter(
      (c) => c.subject.startsWith(`memory(gap #${scene2.gap.ordinal}):`) && c.paths.includes(`${MEET}.md`),
    );
    expect(gapWrites).toHaveLength(1);
    console.log('[S4b-INTERRUPTED-POST-WRITE]', {
      status: r2.strategy.getV1GapRetryStatus(),
      gapWrites: gapWrites.map((c) => ({ subject: c.subject, seq: c.body.match(/^Okfy-Span:.*$/m)?.[0] ?? null, paths: c.paths })),
    });
    pack.verifyDsStoreUnchanged();
    scene2.pack.verifyDsStoreUnchanged();
    await r2.fw.stop();
  }, 180_000);

  test.if(SUPPORTS_GIT_PUBLICATION)('5. rollback to Chronicle row holding an older Review plan after lost publish answer of newer Gap Review: note is never written twice', async () => {
    const pack = provisionRealOkfy();
    const storePath = join(pack.root, 'store');
    const dropFlagPath = join(pack.root, 'drop-next-publish');
    const clock = { now: Date.now() + 120_000 };
    const gate = { decline: false };
    const h = await openHarness(pack, clock, gate, storePath, true);
    holdLateReviews(h.strategy);

    // Stretch 1: anchor commit via real OKFy.
    await realWake(h, 'ONE: The weekly meeting starts on Mondays. ' + prose(31_000));
    clock.now += 31_000;
    h.scripted.reviewReplies.push(
      lookupMeetings,
      jsonReply({
        action: 'plan',
        summary: 'Created weekly meetings note.',
        candidates: ['meeting schedule'],
        handoff: 'Decided: weekly meetings on Mondays.\nOpen: none.\nLast: Mondays.',
        updates: [{ path: MEET, mode: 'create', baseSha256: 'absent', content: INITIAL_NOTE }],
      }),
    );
    await h.fw.maintenanceTick();
    await h.fw.runUntilIdle();
    expect(pack.noteBody(MEET)).toContain(INITIAL_LINE);

    // Stretch 2: create gap #1.
    await realWake(h, 'FOUR_FACT: Ada says the weekly meeting is on Tuesdays from now on.');
    await realWake(h, 'FOUR: ' + prose(40_000));
    gate.decline = true;
    await h.say('WAKE: ' + prose(37_000));
    await h.fw.maintenanceTick();
    clock.now += 120_000;
    await h.fw.maintenanceTick();
    await until(
      () => JSON.stringify(ordinaryRequests(h).at(-1)?.messages ?? []).includes('WAKE: '),
      'held WAKE answered after gap',
      25_000,
    );
    await h.fw.runUntilIdle();
    gate.decline = false;
    const gap = h.strategy.getV1Timeline().find((e: any) => e.kind === 'gap');
    expect(gap).toBeDefined();

    // Stretch 3 (older Review planA): capture its genuine `reviewWriteJournal` while it is writing.
    saveRawState(h, (raw) => {
      raw.v1TimelineRecords = [...(raw.v1TimelineRecords ?? []), { throughSequence: gap.throughSequence, text: 'Supplied for scene.' }];
    });
    await realWake(h, 'FIVE: Ada corrects herself: the weekly meeting is on Thursdays, not Tuesdays.');
    const branchRowWithOlderPlan = h.cm.getAllMessages().at(-1)!.id;
    let capturedOlderPlan: Record<string, unknown> | null = null;
    const origSaveJournal = (h.strategy as any).saveReviewWriteJournal.bind(h.strategy);
    (h.strategy as any).saveReviewWriteJournal = (journal: Record<string, unknown> | null) => {
      if (journal && capturedOlderPlan === null) capturedOlderPlan = structuredClone(journal);
      return origSaveJournal(journal);
    };
    clock.now += 31_000;
    h.scripted.reviewReplies.push(
      lookupMeetings,
      () => textBlock(JSON.stringify({
        action: 'plan',
        summary: 'Updated meeting day to Thursdays.',
        candidates: ['meeting schedule'],
        handoff: 'Decided: weekly meetings on Thursdays.\nOpen: none.\nLast: Thursdays.',
        updates: [{ path: MEET, mode: 'update', baseSha256: digest(pack.noteBody(MEET)), content: CORRECTED_NOTE }],
      })),
    );
    await h.fw.maintenanceTick();
    await h.fw.runUntilIdle();
    (h.strategy as any).saveReviewWriteJournal = origSaveJournal;
    expect(capturedOlderPlan).not.toBeNull();
    expect(pack.noteBody(MEET)).toContain(CORRECTED_LINE);

    saveRawState(h, (raw) => {
      raw.v1TimelineRecords = (raw.v1TimelineRecords ?? []).filter((one: any) => one.throughSequence !== gap.throughSequence);
    });

    // Reopen cleanly with `drop-next-publish` armed so the proxy intercepts the next real OKFy `okfy_plan_publish`.
    writeFileSync(dropFlagPath, '1\n');
    const h2 = await h.reopen();
    // Run newer Gap Review (planB): real OKFy commits `notes/meetings`, then proxy drops the publish reply!
    expect(await tickLateAt(
      h2,
      clock.now + 130_000,
      lookupMeetings,
      () => textBlock(JSON.stringify({
        action: 'plan',
        summary: 'Gap Review wrote Tuesday proposal before reply was lost.',
        candidates: ['meeting schedule'],
        handoff: 'Decided: recorded Tuesday proposal.\nOpen: none.\nLast: FOUR.',
        updates: [{
          path: MEET,
          mode: 'update',
          baseSha256: digest(pack.noteBody(MEET)),
          content: `${pack.noteBody(MEET)}${GAP_APPEND_LINE}\n`,
          evidence: [rowWith(h2, 'FOUR_FACT: ').sequence],
        }],
      })),
    )).toBe(2);

    // Confirm real OKFy ACTUALLY committed the newer Gap Review note AND the publish reply was dropped (`dropFlagPath` consumed).
    expect(existsSync(dropFlagPath)).toBe(false);
    expect(pack.noteBody(MEET)).toContain(GAP_APPEND_LINE);
    const headAfterGapPublish = pack.head();
    const outstandingBeforeRollback = h2.coordinator.publications?.outstanding() ?? [];
    expect(outstandingBeforeRollback.length).toBeGreaterThanOrEqual(1);

    // Roll back Chronicle specifically to the row where the OLDER Review plan (`capturedOlderPlan`) is still in state
    // and gap #1 is `not-tried`, then cold-reopen.
    await h2.cm.switchBranch(h2.cm.branchAt(branchRowWithOlderPlan));
    saveRawState(h2, (raw) => {
      raw.reviewWriteJournal = capturedOlderPlan;
      raw.v1TimelineRecords = (raw.v1TimelineRecords ?? []).filter((one: any) => one.throughSequence !== gap.throughSequence);
      raw.v1Recovery = {
        ...(raw.v1Recovery ?? {}),
        gaps: (raw.v1Recovery?.gaps ?? []).map((one: any) =>
          one.throughSequence === gap.throughSequence ? { ...one, attempts: 0, reason: 'not-tried' } : one,
        ),
      };
    });

    const r = await h2.reopen();
    // Let automatic recovery run, then advance +30 days with scripted replies ready to write a duplicate if Gap Review ever runs again.
    await r.fw.maintenanceTick();
    await r.fw.runUntilIdle();
    const sent = await tickLateAt(
      r,
      clock.now + 30 * RETRY_DAY,
      lookupMeetings,
      () => textBlock(JSON.stringify({
        action: 'plan',
        summary: 'DUPLICATE WRITE IF BUG PRESENT.',
        candidates: ['meeting schedule'],
        handoff: 'Decided: duplicate.\nOpen: none.\nLast: FOUR.',
        updates: [{
          path: MEET,
          mode: 'update',
          baseSha256: digest(pack.noteBody(MEET)),
          content: `${pack.noteBody(MEET)}DUPLICATE SECOND GAP WRITE.\n`,
          evidence: [rowWith(r, 'FOUR_FACT: ').sequence],
        }],
      })),
    );

    const gapNoteCommits = pack.commits().filter(
      (c) => c.subject.startsWith(`memory(gap #${gap.ordinal}):`) && c.paths.includes(`${MEET}.md`),
    );
    console.log('[S5-STALE-PLAN-ROLLBACK]', {
      sentAfterRollback: sent,
      gapAccountAfterRecovery: gapAccounts(r),
      retryStatus: r.strategy.getV1GapRetryStatus(),
      outstandingAfterRecovery: (r.coordinator.publications?.outstanding() ?? []).length,
      gapNoteCommits: gapNoteCommits.map((c) => ({
        subject: c.subject, seq: c.body.match(/^Okfy-Span:.*$/m)?.[0] ?? null, paths: c.paths,
      })),
    });
    expect(sent).toBe(0);
    expect(gapNoteCommits).toHaveLength(1);
    expect(pack.head()).toBe(headAfterGapPublish);
    expect(pack.noteBody(MEET)).not.toContain('DUPLICATE SECOND GAP WRITE.');
    pack.verifyDsStoreUnchanged();
    await r.fw.stop();
  }, 180_000);
});
