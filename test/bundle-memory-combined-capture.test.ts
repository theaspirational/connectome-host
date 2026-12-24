// Combined offline pilot profile and sanitized request capture.
//
// Runs only when CAPTURE_DIR, OKFY_PIN (pinned local OKFy, as in
// extensions/bundle-memory/scripts/check-bundle-memory.sh), TERMINAL_SESSIONS_ROOT and
// TERMINAL_SESSIONS_NODE are given; it is skipped otherwise. One recipe file
// derived from the sample pilot recipe enables the Zulip and stock shell
// ordinary connectors, Read-Before-Write Review and recipe Review guidance. It
// is loaded through the Host's own route (loadRecipe -> loadExtensions ->
// mergeRecipeServers -> child env -> tool isolation) and run against synthetic
// DNA, core and history, a mock model, the fake Zulip connector, pinned OKFy,
// and a disposable stock terminal daemon whose loopback listener the spawned
// child itself holds. The model adapter records the full request objects
// Membrane hands it (pre-adapter: system, messages, tools with descriptions
// and schemas, model, maxTokens and other config). They are written,
// sanitized, to CAPTURE_DIR. Nothing here contacts a provider or any network
// beyond the disposable loopback daemon.
import { isolateWith } from './bundle-memory-host.js';
import { afterAll, describe, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { hostname, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { AgentFramework, HistoryModule, type McplServerConfig, type ToolCall } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, type ProviderAdapter, type ProviderRequest, type ProviderResponse } from '@animalabs/membrane';
import { loadRecipe } from '../src/recipe.js';
import { composeMcplChildEnv, mergeRecipeServers } from '../src/mcpl-config.js';
import { loadExtensions, withToolIsolation } from '../src/extensions.js';
import { extensionRequestHooks } from './bundle-memory-host.js';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import type { BundleMemoryModule, BundleMemoryStrategy } from '../extensions/bundle-memory/index.js';
import { REVIEW_GUIDANCE_HEADER } from '../extensions/bundle-memory/review-runner.js';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SAMPLE = join(REPO_ROOT, 'extensions/bundle-memory/pilots');
const FAKE_ZULIP = join(REPO_ROOT, 'test/fixtures/fake-zulip-mcpl-server.mjs');
const CAPTURE_DIR = process.env.CAPTURE_DIR;
const SHELL_ROOT = process.env.TERMINAL_SESSIONS_ROOT;
const SHELL_NODE = process.env.TERMINAL_SESSIONS_NODE;
const ENABLED = Boolean(CAPTURE_DIR && process.env.OKFY_PIN && SHELL_ROOT && SHELL_NODE);
const SHELL_ENABLED = ['runCommand', 'tailLogs', 'sendInput', 'sendSignal'];
const GUIDANCE =
  'Retain standing decisions, owner-stated preferences and work products the shell produced (file name and purpose). ' +
  'Skip greetings and one-off chatter. When a new statement adds to an existing note, update that note and keep who asked and where. ' +
  'Return no_change when the notes already say the same thing.';
const DECISION = '---\ntype: Memory\ntitle: Decision\ndescription: Synthetic memory.\n---\nShared decision: the synthetic team meets Thursdays.\n';
const CORE = '---\ntype: Memory\ntitle: Standing context\ndescription: Synthetic core.\n---\nSynthetic core: this agent supports a fictional test team.\n';

/** Records every request Membrane hands the adapter, before any provider serialization. */
class CaptureAdapter implements ProviderAdapter {
  readonly name = 'mock-combined-capture';
  readonly streamRequests: ProviderRequest[] = [];
  readonly completeRequests: ProviderRequest[] = [];
  nextCalls?: ToolCall[];
  constructor(private readonly inner: MockAdapter) {}
  get usageCacheConvention() { return this.inner.usageCacheConvention; }
  supportsModel(modelId: string) { return this.inner.supportsModel(modelId); }
  async stream(request: ProviderRequest, callbacks: Parameters<ProviderAdapter['stream']>[1],
               options?: Parameters<ProviderAdapter['stream']>[2]) {
    this.streamRequests.push(structuredClone(request));
    const calls = this.nextCalls;
    if (calls) {
      this.nextCalls = undefined;
      options?.onRequest?.(request);
      const blocks = calls.map(c => ({ type: 'tool_use' as const, id: c.id, name: c.name, input: c.input as Record<string, unknown> }));
      blocks.forEach((block, i) => callbacks.onContentBlock?.(i, block));
      return { content: blocks, stopReason: 'tool_use', model: request.model, usage: { inputTokens: 10, outputTokens: 5 }, rawRequest: request, raw: {} };
    }
    return this.inner.stream(request, callbacks, options);
  }
  /** Scripted Read-Before-Write Review: lookup, then one CAS update of the shown note. */
  async complete(request: ProviderRequest, options?: Parameters<ProviderAdapter['complete']>[1]): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    this.completeRequests.push(structuredClone(request));
    const marker = 'Private OKFy read-only lookup results';
    const last = JSON.stringify(request.messages[request.messages.length - 1] ?? '');
    let text: string;
    if (!last.includes(marker)) {
      text = JSON.stringify({ action: 'lookup', candidates: ['work-note.txt written by the shell in the work directory'],
        queries: [{ text: 'synthetic team decision' }], shows: ['notes/decision'] });
    } else {
      const lookup = lookupResults(request.messages[request.messages.length - 1]);
      const shown = lookup.shows.find((s: { id: string }) => s.id === 'notes/decision');
      text = JSON.stringify({ action: 'plan', summary: 'record the shell work product on the decision note',
        candidates: ['work-note.txt written by the shell in the work directory'],
        updates: [{ path: 'notes/decision', mode: 'update', baseSha256: shown!.sha256,
          content: `${DECISION}\nWork product: Synthetic Human asked on Zulip (general) for a work note; the shell wrote work-note.txt in the pilot work directory.\n` }] });
    }
    return { content: [{ type: 'text', text }], stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 12 },
      model: request.model, rawRequest: request, raw: { mock: true } };
  }
}

function lookupResults(message: unknown): { shows: Array<{ id: string; sha256: string }> } {
  const texts: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') texts.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(message);
  const text = texts.find(t => t.includes('Private OKFy read-only lookup results'))!;
  return JSON.parse(text.slice(text.indexOf('{')));
}

/** IPv4 loopback LISTEN ports whose socket inode this pid itself holds. */
function childLoopbackListeners(pid: number): number[] {
  let inodes: Set<string>;
  try {
    inodes = new Set(readdirSync(`/proc/${pid}/fd`).flatMap(fd => {
      try { return [readlinkSync(`/proc/${pid}/fd/${fd}`)]; } catch { return []; }
    }).flatMap(link => /^socket:\[(\d+)\]$/.exec(link)?.[1] ?? []));
  } catch { return []; }
  return readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').slice(1).map(row => row.trim().split(/\s+/))
    .filter(([, local, , state, , , , , , inode]) => local?.startsWith('0100007F:') && state === '0A' && inodes.has(inode!))
    .map(([, local]) => parseInt(local!.split(':')[1]!, 16));
}

const waitFor = async (what: string, ok: () => boolean, ms = 30000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (ok()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('timed out waiting for ' + what);
};

describe('bundle-memory combined offline pilot profile (capture)', () => {
  const cleanup: Array<() => Promise<void> | void> = [];
  afterAll(async () => {
    while (cleanup.length) await cleanup.pop()!();
  });

  test.skipIf(!ENABLED)('sample-derived recipe: Zulip ingress, shell work file and reply; tool-free guided Review', async () => {
    const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-memory-combined-')));
    cleanup.push(() => rmSync(tmpRoot, { recursive: true, force: true }));
    const bundleDir = join(tmpRoot, 'bundle');
    const storeDir = join(tmpRoot, 'store');
    execFileSync(process.env.OKFY_PYTHON!, [join(REPO_ROOT, 'test/fixtures/provision-memory.py'), bundleDir, SAMPLE,
      JSON.stringify({ 'notes/decision.md': DECISION, 'core/standing.md': CORE })]);
    const git = (...args: string[]) => execFileSync('git', ['-C', bundleDir, ...args], { encoding: 'utf8' }).trim();
    const seedHead = git('rev-parse', 'HEAD');

    // Disposable stock terminal daemon: port zero on 127.0.0.1, synthetic token file, empty HOME and work dir.
    const token = randomBytes(24).toString('hex');
    const tokenFile = join(tmpRoot, 'shell-token');
    writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
    const work = join(tmpRoot, 'work');
    const shellHome = join(tmpRoot, 'shell-home');
    mkdirSync(work);
    mkdirSync(shellHome);
    const daemon: ChildProcess = spawn(SHELL_NODE!, [join(SHELL_ROOT!, 'dist/src/server/start-session-server.js'),
      '--host', '127.0.0.1', '--headless', '--disable-screenshot', '--token-file', tokenFile], {
      cwd: work, detached: true, stdio: 'ignore',
      env: { PATH: '/usr/bin:/bin', HOME: shellHome, LANG: 'C', SESSION_SERVER_PORT: '0' },
    });
    cleanup.push(async () => {
      const exited = new Promise<void>(done => (daemon.exitCode !== null || daemon.signalCode !== null ? done() : daemon.once('exit', () => done())));
      const signal = (sig: NodeJS.Signals) => { try { process.kill(-daemon.pid!, sig); } catch { /* gone */ } };
      signal('SIGTERM');
      await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
      signal('SIGKILL');
    });
    let listeners: number[] = [];
    for (const end = Date.now() + 20000; !(listeners = childLoopbackListeners(daemon.pid!)).length;) {
      if (Date.now() > end || daemon.exitCode !== null || daemon.signalCode !== null) throw new Error('session daemon did not listen');
      await new Promise(r => setTimeout(r, 100));
    }
    expect(listeners).toHaveLength(1);
    const port = listeners[0]!;
    expect(port).toBeGreaterThan(0);

    // The recipe file: the sample plus the combined options, every local path a ${VAR}.
    const zulipLog = join(tmpRoot, 'zulip.jsonl');
    const commands = join(tmpRoot, 'zulip-commands');
    const recipeEnv: Record<string, string> = {
      MEMORY_BUNDLE_PATH: bundleDir,
      PILOT_BUN: process.execPath,
      PILOT_FAKE_ZULIP: FAKE_ZULIP,
      PILOT_FAKE_ZULIP_LOG: zulipLog,
      PILOT_FAKE_ZULIP_COMMANDS: commands,
      PILOT_SHELL_NODE: SHELL_NODE!,
      PILOT_SHELL_ROOT: SHELL_ROOT!,
      PILOT_SHELL_TOKEN_FILE: tokenFile,
      PILOT_SHELL_PORT: String(port),
    };
    const priorEnv = Object.fromEntries(Object.keys(recipeEnv).map(k => [k, process.env[k]]));
    cleanup.push(() => {
      for (const [k, v] of Object.entries(priorEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    Object.assign(process.env, recipeEnv);
    const raw = JSON.parse(readFileSync(join(SAMPLE, 'pilot-recipe.sample.json'), 'utf8'));
    raw.name = 'Bundle Memory Pilot (combined offline sample)';
    raw.description = 'Sample-derived offline profile: Zulip and stock shell ordinary connectors, Read-Before-Write Review with recipe guidance.';
    raw.extensions['bundle-memory'].path = join(REPO_ROOT, 'extensions/bundle-memory/index.ts');
    Object.assign(raw.extensions['bundle-memory'].config, {
      readBeforeWrite: { enabled: true },
      reviewInstructions: GUIDANCE,
      ordinaryConnectors: { zulip: { kind: 'zulip' }, shell: { kind: 'shell' } },
    });
    raw.mcpServers.zulip = {
      command: '${PILOT_BUN}', args: ['${PILOT_FAKE_ZULIP}'], toolPrefix: 'zulip', enabledTools: ['send_message'],
      env: { FAKE_ZULIP_LOG: '${PILOT_FAKE_ZULIP_LOG}', FAKE_ZULIP_COMMANDS: '${PILOT_FAKE_ZULIP_COMMANDS}' },
    };
    raw.mcpServers.shell = {
      command: '${PILOT_SHELL_NODE}', args: ['${PILOT_SHELL_ROOT}/dist/src/mcp/mcp-stdio-server.js', '--disable-screenshot'],
      toolPrefix: 'shell', enabledTools: SHELL_ENABLED,
      env: { SESSION_SERVER_TOKEN_FILE: '${PILOT_SHELL_TOKEN_FILE}', SESSION_SERVER_HOST: '127.0.0.1', SESSION_SERVER_PORT: '${PILOT_SHELL_PORT}' },
    };
    const recipePath = join(tmpRoot, 'recipe.json');
    const recipeText = JSON.stringify(raw, null, 2) + '\n';
    writeFileSync(recipePath, recipeText);

    const recipe = await loadRecipe(recipePath);
    const registry = await loadExtensions(recipe);
    const okfyEnv = Object.fromEntries(['PYTHONPATH', 'OKFY_PYTHON', 'PYTHONDONTWRITEBYTECODE', 'HOME',
      'GIT_CONFIG_NOSYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']
      .map(k => [k, process.env[k]!]));
    const servers = mergeRecipeServers(structuredClone(recipe.mcpServers!) as never, [])
      .map(s => (s.id === 'memory' ? { ...s, env: okfyEnv } : { ...s, env: composeMcplChildEnv(s.env as Record<string, string>, 'UTC') })) as McplServerConfig[];
    const isolated = isolateWith(registry, recipe, servers, storeDir);
    expect(isolated.servers.map(s => `${s.id}:${s.toolPrefix}`)).toEqual(['memory:memory', 'zulip:zulip', 'shell:shell']);
    const model = recipe.agent.model!;
    const strategy = buildFrameworkStrategy(recipe, model, 'UTC', registry, 'PilotAgent') as BundleMemoryStrategy;
    const bundleMod = registry.modules[0]!.factory({ timeZone: 'UTC', storePath: storeDir, model, config: registry.modules[0]!.config, agentName: 'PilotAgent', denyTools: [], strategyFactory: () => buildFrameworkStrategy(recipe, model, 'UTC', registry, 'PilotAgent') }) as BundleMemoryModule;
    const spy = new CaptureAdapter(new MockAdapter({
      responseQueue: ['Synthetic reply: the decision is that the synthetic team meets Thursdays.',
        'Synthetic reply: work-note.txt is written in the work directory.'],
      defaultResponse: 'Acknowledged.',
    }));
    const history = new HistoryModule();
    const fw = await AgentFramework.create({
      storePath: storeDir, membrane: new Membrane(spy, extensionRequestHooks(registry)),
      agents: [{ ...withToolIsolation(buildFrameworkAgentConfig(recipe, 'PilotAgent', model, strategy), isolated), maxTokens: 100 }],
      modules: [bundleMod, history], mcplServers: isolated.servers,
    });
    cleanup.push(() => fw.stop().catch(() => {}));
    bundleMod.setFramework(fw);
    const cm = fw.getAgent('PilotAgent')!.getContextManager();
    history.bind(cm);
    fw.start();
    const events = () => existsSync(zulipLog)
      ? readFileSync(zulipLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    await waitFor('shell tools', () => fw.getAllTools().some(t => t.name === 'shell--runCommand'));
    await waitFor('grant', () => events().some(e => e.event === 'grant'));

    // Synthetic history: one earlier Zulip ask and its published reply.
    appendFileSync(commands, 'incoming m-1 Synthetic ask: what is the standing decision?\n');
    await waitFor('first published reply', () => events().filter(e => e.event === 'publish').length >= 1);
    await fw.runUntilIdle();

    // Ordinary ingress -> one shell work-file command -> published reply.
    const command = "printf 'synthetic work file\\n' > work-note.txt && cat work-note.txt";
    spy.nextCalls = [
      { id: 'shell-run', name: 'shell--runCommand', input: { session: 'pilot-work', cwd: work, command, timeout: 15000 } },
      { id: 'notes-read', name: 'memory--okfy_show', input: { concept_id: 'notes/decision' } },
    ];
    const ordinaryBefore = spy.streamRequests.length;
    appendFileSync(commands, 'incoming m-2 Synthetic ask: write the work note\n');
    await waitFor('second published reply', () => events().filter(e => e.event === 'publish').length >= 2, 60000);
    await fw.runUntilIdle();
    const results = new Map(cm.getAllMessages().flatMap(m => m.content)
      .filter((b): b is Extract<typeof b, { type: 'tool_result' }> => b.type === 'tool_result')
      .map(b => [b.toolUseId, JSON.stringify(b)]));
    expect(results.get('shell-run')).toContain('synthetic work file');
    expect(readFileSync(join(work, 'work-note.txt'), 'utf8')).toBe('synthetic work file\n');
    expect(results.get('notes-read')).toContain('Shared decision');
    const publishes = events().filter(e => e.event === 'publish');
    expect(JSON.stringify(publishes[1].content)).toContain('work-note.txt is written');
    expect(git('rev-parse', 'HEAD')).toBe(seedHead);
    expect(git('status', '--porcelain', '--untracked-files=all')).toBe('');
    const ordinary = spy.streamRequests;
    expect(ordinary.length - ordinaryBefore).toBe(2); // tool round, then the reply after tool results
    for (const req of ordinary) {
      expect(JSON.stringify(req)).not.toContain(REVIEW_GUIDANCE_HEADER.slice(0, 40));
      expect(JSON.stringify(req)).not.toContain(GUIDANCE.slice(0, 40));
    }

    // Review: tool-free completion that receives the recipe guidance once.
    const workBefore = readdirSync(work).sort();
    const shellUses = () => cm.getAllMessages().flatMap(m => m.content)
      .filter(b => b.type === 'tool_use' && (b as { name: string }).name.startsWith('shell--')).length;
    const shellUsesBefore = shellUses();
    const review = await strategy.triggerMemoryReview();
    expect(review.ok ? review.gitCommit : review.reason).toMatch(/^[0-9a-f]{40}$/);
    const reviewReqs = spy.completeRequests;
    expect(reviewReqs).toHaveLength(2); // lookup round, then plan round
    for (const req of reviewReqs) {
      expect(req.tools).toBeUndefined();
      expect(JSON.stringify(req.system ?? '')).not.toContain(GUIDANCE.slice(0, 40));
    }
    const firstReview = JSON.stringify(reviewReqs[0]!.messages);
    expect(firstReview.split(JSON.stringify(GUIDANCE).slice(1, -1)).length).toBe(2);
    expect(firstReview).toContain(JSON.stringify(REVIEW_GUIDANCE_HEADER).slice(1, -1));
    expect(firstReview).toContain('synthetic work file');
    expect(shellUses()).toBe(shellUsesBefore);
    expect(readdirSync(work).sort()).toEqual(workBefore);
    expect(events().filter(e => e.event === 'tools/call')).toHaveLength(0);
    const changed = git('diff', '--name-only', seedHead).split('\n');
    expect(changed).toContain('notes/decision.md');
    expect(changed.filter(f => /^(dna|core|protocols)\//.test(f))).toEqual([]);
    expect(readFileSync(join(bundleDir, 'notes/decision.md'), 'utf8')).toContain('the shell wrote work-note.txt');

    // ---- Sanitized capture ----
    const okfyStage = dirname(process.env.OKFY_MEMORY_COMMAND!);
    const placeholders: Array<[string, string]> = ([
      [tmpRoot, '<tmp>'],
      [okfyStage, '<okfy-stage>'],
      [SHELL_ROOT!, '<terminal-sessions>'],
      [SHELL_NODE!, '<node>'],
      [process.execPath, '<bun>'],
      [process.env.OKFY_PYTHON!, '<okfy-python>'],
      [REPO_ROOT, '<repo>'],
    ] as Array<[string, string]>).sort((a, b) => b[0].length - a[0].length);
    const sanitize = (text: string) => placeholders.reduce((t, [from, to]) => t.split(from).join(to), text);
    const rawAll = JSON.stringify({ ordinary, reviewReqs });
    // The token is never in any request: checked before sanitizing, so it is absent, not masked.
    expect(rawAll).not.toContain(token);
    // The OS account name from passwd (userInfo() reports "unknown" under env -i), the host name, home paths.
    const uid = process.getuid?.();
    const account = readFileSync('/etc/passwd', 'utf8').split('\n').map(l => l.split(':'))
      .find(f => uid !== undefined && f[2] === String(uid))?.[0];
    const privateNeedles = [token, account ?? userInfo().username, hostname(), '/home/', tmpRoot, REPO_ROOT]
      .filter((n): n is string => typeof n === 'string' && n.length >= 3 && n !== 'unknown');
    const write = (name: string, value: unknown) => {
      const text = sanitize(typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
      for (const needle of privateNeedles) expect(text).not.toContain(needle);
      writeFileSync(join(CAPTURE_DIR!, name), text);
      return text;
    };
    mkdirSync(CAPTURE_DIR!, { recursive: true });
    write('combined-recipe.sample.json', recipeText);
    write('ordinary-requests.json', ordinary.map((req, i) => ({
      index: i, phase: i < ordinaryBefore ? 'history turn (m-1)' : i === ordinaryBefore ? 'shell turn (m-2), tool round' : 'shell turn (m-2), after tool results',
      request: req,
    })));
    write('review-requests.json', reviewReqs.map((req, i) => ({
      index: i, phase: i === 0 ? 'Review round 1 (initial prompt with guidance)' : 'Review round 2 (after lookup results)', request: req,
    })));
    const toolSurface = (req: ProviderRequest) => ((req.tools ?? []) as Array<{ name: string }>).map(t => t.name);
    write('witness.json', {
      kind: 'sample-derived offline profile; mock model adapter; not the Sol deployment wire',
      okfyPin: process.env.OKFY_PIN,
      terminalSessions: JSON.parse(readFileSync(join(SHELL_ROOT!, 'package.json'), 'utf8')).version,
      daemonListener: { host: '127.0.0.1', port: '<ephemeral>', ownedBySpawnedChild: true, count: listeners.length },
      admitted: isolated.servers.map(s => ({ id: s.id, toolPrefix: s.toolPrefix, enabledTools: s.enabledTools,
        disabledTools: s.disabledTools, disabledCapabilities: s.disabledCapabilities, toolHints: s.toolHints,
        envKeys: Object.keys(s.env ?? {}).sort() })),
      denyToolsAtDispatch: isolated.denyToolsAtDispatch,
      ordinaryToolNames: toolSurface(ordinary[ordinaryBefore]!),
      reviewToolsField: reviewReqs.map(r => r.tools === undefined ? 'absent' : r.tools),
      zulipEvents: events().map(e => e.event + (e.method ? ':' + e.method : '')),
      publishedReplies: publishes.map(p => ({ channelId: p.channelId, content: p.content })),
      shellToolResult: JSON.parse(results.get('shell-run')!),
      workFile: { path: '<tmp>/work/work-note.txt', content: readFileSync(join(work, 'work-note.txt'), 'utf8') },
      bundle: { seedHead, reviewCommit: review.ok ? review.gitCommit : null, changed: git('diff', '--name-only', seedHead).split('\n'),
        ordinaryTurnsLeftBundleClean: true },
      guidance: { inFirstReviewMessageCount: 1, inOrdinaryRequests: 0, inReviewSystem: 0 },
      placeholders: Object.fromEntries(placeholders.map(([, to]) => [to, 'local path replaced'])),
      removedOrNeverPresent: {
        shellToken: 'synthetic random token in a 0600 file; asserted absent from every raw request before sanitizing',
        daemonPort: 'ephemeral; in the recipe env and connector config only; asserted absent from every raw request',
      },
    });
    expect(rawAll).not.toContain(`:${port}`);
    console.info('Combined capture written:', readdirSync(CAPTURE_DIR!).sort().join(', '));
  }, 240000);
});
