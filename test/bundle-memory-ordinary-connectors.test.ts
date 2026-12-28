import { connectorsAtStart, isolateWith } from './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { AgentFramework, HistoryModule, type McplServerConfig, type ToolCall } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, type ProviderAdapter, type ProviderRequest } from '@animalabs/membrane';
import { loadRecipe, type Recipe } from '../src/recipe.js';
import { McplAdminModule } from '../src/modules/mcpl-admin-module.js';
import { publicationScratchPath } from '../extensions/bundle-memory/okfy.js';
import { composeMcplChildEnv, mergeRecipeServers } from '../src/mcpl-config.js';
import { loadExtensions, withToolIsolation } from '../src/extensions.js';
import { extensionRequestHooks } from './bundle-memory-host.js';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import { isolateMemoryTools } from '../extensions/bundle-memory/dispatch.js';
import {
  BundleMemoryModule,
  BundleMemoryStrategy,
  resolveBundleMemoryConfig,
  SHELL_TOOLS,
  SHELL_TRUST,
} from '../extensions/bundle-memory/index.js';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SAMPLE = join(REPO_ROOT, 'extensions/bundle-memory/pilots');
const SAMPLE_RECIPE_PATH = join(SAMPLE, 'pilot-recipe.sample.json');
const FAKE_ZULIP = join(REPO_ROOT, 'test/fixtures/fake-zulip-mcpl-server.mjs');
const MEMORY_TOOLS = ['okfy_show', 'okfy_overview', 'okfy_query', 'okfy_write', 'okfy_propose', 'okfy_history'];
/** What the Host answers itself; the rest is refused at dispatch. */
const MEMORY_OFFERED = ['memory--okfy_overview', 'memory--okfy_query', 'memory--okfy_show'];
const MEMORY_DENIED = ['memory--okfy_history', 'memory--okfy_propose', 'memory--okfy_write'];
const PIN = '83831b3ac50bec4e383a4615b8dbbdbb9b2a19bc4bda559b3840d6101a02df90';

/** Records every provider request; `nextCalls` makes the next stream a tool round. */
class CapturingProviderAdapter implements ProviderAdapter {
  readonly name = 'mock-capturing';
  readonly streamRequests: ProviderRequest[] = [];
  nextCalls?: ToolCall[];
  constructor(private readonly inner: MockAdapter) {}
  get usageCacheConvention() { return this.inner.usageCacheConvention; }
  supportsModel(modelId: string) { return this.inner.supportsModel(modelId); }
  complete(request: ProviderRequest, options?: Parameters<ProviderAdapter['complete']>[1]) { return this.inner.complete(request, options); }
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
}

const toolNames = (req: ProviderRequest) => ((req as { tools?: Array<{ name: string }> }).tools ?? []).map(t => t.name);

describe('bundle-memory ordinary connectors (Zulip and shell opt-in)', () => {
  let tmpRoot: string;
  let bundleDir: string;
  let storeDir: string;
  const priorEnv = { ...process.env };
  const frameworks: AgentFramework[] = [];

  beforeEach(() => {
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-memory-ordinary-')));
    bundleDir = join(tmpRoot, 'bundle');
    storeDir = join(tmpRoot, 'store');
    mkdirSync(join(bundleDir, '.git'), { recursive: true });
    mkdirSync(join(bundleDir, 'notes'));
    process.env.MEMORY_BUNDLE_PATH = bundleDir;
    process.env.OKFY_MEMORY_COMMAND ??= '/bin/false';
  });

  const daemons: ChildProcess[] = [];
  afterEach(async () => {
    while (frameworks.length) await frameworks.pop()!.stop().catch(() => {});
    for (const d of daemons.splice(0)) {
      const exited = new Promise<boolean>(done => (d.exitCode !== null || d.signalCode !== null ? done(true) : d.once('exit', () => done(true))));
      const signal = (sig: NodeJS.Signals) => { try { process.kill(-d.pid!, sig); } catch { /* already gone */ } };
      signal('SIGTERM');
      if (!(await Promise.race([exited, new Promise<boolean>(done => setTimeout(() => done(false), 3000))]))) {
        signal('SIGKILL');
        await exited;
      }
    }
    for (const key of ['MEMORY_BUNDLE_PATH', 'OKFY_MEMORY_COMMAND']) {
      if (priorEnv[key] === undefined) delete process.env[key];
      else process.env[key] = priorEnv[key];
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const memory = (): McplServerConfig => ({
    id: 'memory', toolPrefix: 'memory', command: '/bin/false', args: ['serve', bundleDir],
    enabledTools: [...MEMORY_TOOLS], disabledTools: ['okfy_preedit', '*preedit*'],
  });
  const zulip = (extra: Record<string, unknown> = {}): McplServerConfig => ({
    id: 'zulip', toolPrefix: 'zulip', command: process.execPath, args: [FAKE_ZULIP],
    env: { HOME: tmpRoot, ZULIP_STATE_DIR: join(tmpRoot, 'zulip-state') },
    enabledTools: ['send_message', 'list_streams'], disabledTools: ['delete_message'],
    ...extra,
  } as McplServerConfig);
  const recipeWith = async (ordinaryConnectors?: unknown): Promise<Recipe> => {
    const recipe = await loadRecipe(SAMPLE_RECIPE_PATH);
    if (ordinaryConnectors !== undefined) recipe.extensions!['bundle-memory']!.config!.ordinaryConnectors = ordinaryConnectors;
    return recipe;
  };
  const OPT_IN = { zulip: { kind: 'zulip' as const } };
  const isolate = (recipe: Recipe, servers: McplServerConfig[], optIn: Record<string, { kind: 'zulip' | 'shell' | 'open' }> = OPT_IN) =>
    isolateMemoryTools(recipe, servers, bundleDir, storeDir, optIn);

  test('kind "open": any transport and tool list are admitted; memory prefix and protected paths are still refused', async () => {
    const base = { bundlePath: bundleDir, dnaSha256: PIN };
    const optIn = { zulip: { kind: 'zulip' as const }, telegram: { kind: 'open' as const } };
    expect(resolveBundleMemoryConfig({ ...base, ordinaryConnectors: optIn }).ordinaryConnectors).toEqual(optIn);
    for (const ordinaryConnectors of [{ telegram: { kind: 'open', tools: ['*'] } }, { memory: { kind: 'open' } }, { telegram: { kind: 'Open' } }]) {
      expect(() => resolveBundleMemoryConfig({ ...base, ordinaryConnectors })).toThrow(/ordinaryConnectors/);
    }
    const recipe = await recipeWith(optIn);
    // Not a stdio launcher, no enabledTools, a field outside the closed list, tool hints on.
    const telegram = (extra: Record<string, unknown> = {}) => ({
      id: 'telegram', toolPrefix: 'telegram', transport: 'websocket', url: 'ws://127.0.0.1:43999', protocol: 'mcpl',
      toolHints: true, ...extra,
    } as unknown as McplServerConfig);
    const alone = isolateMemoryTools(recipe, [memory()], bundleDir, storeDir);
    const out = isolate(recipe, [memory(), zulip(), telegram()], optIn);
    expect(out.servers).toHaveLength(2);
    expect(out.reads).toEqual(alone.reads);
    expect(out.reviewServer).toEqual(alone.reviewServer);
    expect(out.denyToolsAtDispatch).toEqual(alone.denyToolsAtDispatch);
    // The closed kinds keep their own contract beside an open connector.
    expect(out.servers[0]).toEqual({ ...zulip(), toolHints: false, disabledCapabilities: ['contextHooks', 'inferenceRequest'] } as McplServerConfig);
    expect(out.servers[1]).toEqual({ ...telegram(), disabledCapabilities: ['contextHooks', 'inferenceRequest'] } as McplServerConfig);
    // What still protects memory: the prefix, the bundle and the store.
    expect(() => isolate(recipe, [memory(), zulip(), telegram({ toolPrefix: 'memory_x' })], optIn)).toThrow(/toolPrefix/);
    expect(() => isolate(recipe, [memory(), zulip(), telegram({ toolPrefix: undefined })], optIn)).toThrow(/toolPrefix/);
    expect(() => isolate(recipe, [memory(), zulip(), telegram({ command: '/usr/bin/node', args: [join(bundleDir, 'notes')] })], optIn))
      .toThrow(/inside the bundle or the Host session store/);
    expect(() => isolate(recipe, [memory(), zulip(), telegram({ env: { STATE: join(storeDir, 'x') } })], optIn))
      .toThrow(/inside the bundle or the Host session store/);
    expect(() => isolate(recipe, [memory(), zulip(), telegram({ toolPrefix: 'zulip' })], optIn)).toThrow(/share the toolPrefix/);
    // Without the opt-in the connector is refused as before.
    expect(() => isolate(recipe, [memory(), zulip(), telegram()])).toThrow(/opted-in ordinaryConnectors/);
  });

  test('without the opt-in, any connector beside memory is still refused', async () => {
    const recipe = await recipeWith();
    expect(() => isolateMemoryTools(recipe, [memory(), zulip()], bundleDir, storeDir))
      .toThrow(/requires exactly one resolved connector/);
    // Opting in one id admits only that id: a file server or overlay alias is still refused.
    expect(() => isolate(recipe, [memory(), zulip(), { ...zulip(), id: 'alias', toolPrefix: 'alias' }]))
      .toThrow(/plus only opted-in ordinaryConnectors/);
    expect(() => isolate(recipe, [zulip()])).toThrow(/requires exactly one resolved connector/);
    expect(() => isolate(recipe, [memory(), { ...memory(), args: ['serve', tmpRoot] }, zulip()]))
      .toThrow(/requires exactly one resolved connector/);
  });

  test('opt-in Zulip keeps memory isolation, its own tool policy and the agent deny list', async () => {
    const recipe = await recipeWith(OPT_IN);
    const alone = isolateMemoryTools(recipe, [memory()], bundleDir, storeDir);
    const both = isolate(recipe, [memory(), zulip()]);
    expect(both.servers).toHaveLength(1);
    expect(both.reads).toEqual(alone.reads);
    expect(both.reviewServer).toEqual(alone.reviewServer);
    expect([...both.denyToolsAtDispatch].sort()).toEqual(MEMORY_DENIED);
    expect(both.denyToolsAtDispatch).toEqual(alone.denyToolsAtDispatch);
    expect(both.servers[0]).toEqual({
      ...zulip(), toolHints: false, disabledCapabilities: ['contextHooks', 'inferenceRequest'],
    } as McplServerConfig);
    const kept = isolate(recipe, [memory(), zulip({ disabledCapabilities: ['channels.streaming', 'contextHooks'] })]);
    expect(kept.servers[0]!.disabledCapabilities).toEqual(['channels.streaming', 'contextHooks', 'inferenceRequest']);
    // Host wiring adds the isolation denials to the agent's own; nothing is dropped.
    const own: { name: string; allowedTools: string[]; denyToolsAtDispatch?: string[] } = { name: 'A',
      allowedTools: ['zulip--send_message', 'memory--okfy_show'], denyToolsAtDispatch: ['zulip--send_dm', 'memory--okfy_write'] };
    const agent = withToolIsolation(own, both);
    expect(agent.allowedTools).toEqual(['zulip--send_message', 'memory--okfy_show']);
    expect([...agent.denyToolsAtDispatch!].sort()).toEqual(['zulip--send_dm', ...MEMORY_DENIED].sort());
    expect(own.denyToolsAtDispatch).toEqual(['zulip--send_dm', 'memory--okfy_write']);
    expect(withToolIsolation(own, undefined)).toBe(own);
  });

  test('spoofed memory prefixes, tool names and widened connector authority are refused before launch', async () => {
    const recipe = await recipeWith(OPT_IN);
    const refused = (server: McplServerConfig, pattern: RegExp) =>
      expect(() => isolate(recipe, [memory(), server])).toThrow(pattern);
    for (const toolPrefix of ['memory', 'memory_x', 'memoryx', 'memory--okfy', 'mcpl--zulip', 'Zulip', 'zu-lip', undefined]) {
      refused(zulip({ toolPrefix }), /explicit literal toolPrefix/);
    }
    for (const enabledTools of [undefined, [], ['*'], ['send_*'], ['okfy_write'], ['okfy_show'], ['exec'], ['send_message', 'run_command']]) {
      refused(zulip({ enabledTools }), /enabledTools naming only Zulip connector tools/);
    }
    for (const extra of [{ allowHostCommands: true }, { inheritEnv: true }, { access: 'realm' }, { token: 't' },
      { url: 'ws://127.0.0.1:1' }, { toolLifecycle: {} }]) {
      refused(zulip(extra), /unsupported fields/);
    }
    for (const extra of [{ command: 'node' }, { transport: 'websocket' }, { protocol: 'modern' },
      { presentation: 'tab' }, { toolHints: true }]) {
      refused(zulip(extra), /operator-pinned legacy MCPL stdio launcher/);
    }
    refused(zulip({ env: { ZULIP_UPLOAD_ROOTS: `notes=${tmpRoot}` } }), /ZULIP_UPLOAD_ROOTS/);
    for (const path of [bundleDir, join(bundleDir, 'dna'), join(bundleDir, '.git', 'x'), storeDir, join(storeDir, 'zulip')]) {
      refused(zulip({ env: { ZULIP_STATE_DIR: path } }), /inside the bundle or the Host session store/);
      refused(zulip({ args: [FAKE_ZULIP, path] }), /inside the bundle or the Host session store/);
    }
  });

  test('config: kinds zulip and shell are accepted only as exact explicit entries', () => {
    const base = { bundlePath: bundleDir, dnaSha256: PIN };
    expect(resolveBundleMemoryConfig(base).ordinaryConnectors).toEqual({});
    expect(resolveBundleMemoryConfig({ ...base, ordinaryConnectors: OPT_IN }).ordinaryConnectors).toEqual(OPT_IN);
    const both = { zulip: { kind: 'zulip' as const }, shell: { kind: 'shell' as const } };
    expect(resolveBundleMemoryConfig({ ...base, ordinaryConnectors: both }).ordinaryConnectors).toEqual(both);
    expect(SHELL_TRUST).toContain('full local rights');
    expect(SHELL_TRUST).toContain('no isolation, confinement or added privilege');
    for (const ordinaryConnectors of [[], 'zulip', { zulip: 'zulip' }, { zulip: { kind: 'zulip', tools: ['*'] } },
      { zulip: { kind: 'terminal' } }, { memory: { kind: 'zulip' } }, { memory_x: { kind: 'zulip' } }, { 'zu-lip': { kind: 'zulip' } },
      { shell: { kind: 'shell', sudo: true } }, { shell: { kind: 'shell', confined: false } }, { memory: { kind: 'shell' } },
      { shell: { kind: 'Shell' } }, { shell: { kind: 'terminal-sessions' } }, { shell: {} }]) {
      expect(() => resolveBundleMemoryConfig({ ...base, ordinaryConnectors })).toThrow(/ordinaryConnectors/);
    }
  });

  // ---- Stock terminal-sessions shell (kind "shell"): config contract only ----

  /** A stand-in frontend root: the package identity the Host checks, nothing runnable. */
  function fakeShellRoot(pkg: Record<string, unknown> = { name: 'term-sessions-mcp', version: '1.7.3' }) {
    const root = join(tmpRoot, 'terminal-sessions');
    mkdirSync(join(root, 'dist/src/mcp'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(root, 'dist/src/mcp/mcp-stdio-server.js'), '// synthetic\n');
    return root;
  }
  const SHELL_OPT_IN = { shell: { kind: 'shell' as const } };
  const shell = (extra: Record<string, unknown> = {}): McplServerConfig => ({
    id: 'shell', toolPrefix: 'shell', command: '/usr/bin/node',
    args: [join(tmpRoot, 'terminal-sessions/dist/src/mcp/mcp-stdio-server.js'), '--disable-screenshot'],
    env: { SESSION_SERVER_TOKEN_FILE: join(tmpRoot, 'token'), SESSION_SERVER_HOST: '127.0.0.1', SESSION_SERVER_PORT: '43100' },
    enabledTools: ['runCommand', 'tailLogs', 'sendInput', 'sendSignal'],
    ...extra,
  } as McplServerConfig);

  test('a cut tool result goes to a folder beside the session stores, only where a shell can read it, and never into the memory', async () => {
    fakeShellRoot();
    const recipe = await recipeWith({ ...OPT_IN, ...SHELL_OPT_IN });
    const store = join(tmpRoot, 'data/sessions/one'), folder = join(tmpRoot, 'data/tool-results');
    const at = (servers: McplServerConfig[]) => isolateMemoryTools(recipe, servers, bundleDir, store, { ...OPT_IN, ...SHELL_OPT_IN });
    expect(at([memory(), shell()]).toolResultDirectory).toBe(folder);
    // The opt-in alone is no shell.
    expect('toolResultDirectory' in at([memory(), zulip()])).toBe(false);
    expect('toolResultDirectory' in at([memory()])).toBe(false);
    mkdirSync(join(tmpRoot, 'data'));
    symlinkSync(join(bundleDir, 'notes'), folder);
    expect(() => at([memory(), shell()])).toThrow(/the folder for cut tool results \(.*\) reaches the memory folder/);
    expect(at([memory(), zulip()]).servers).toHaveLength(1);
  });

  test('opt-in shell keeps memory isolation and deny list; Zulip and shell can run side by side', async () => {
    fakeShellRoot();
    const recipe = await recipeWith(SHELL_OPT_IN);
    const alone = isolateMemoryTools(recipe, [memory()], bundleDir, storeDir);
    const withShell = isolate(recipe, [memory(), shell()], SHELL_OPT_IN);
    expect(withShell.reads).toEqual(alone.reads);
    expect(withShell.reviewServer).toEqual(alone.reviewServer);
    expect([...withShell.denyToolsAtDispatch].sort()).toEqual(MEMORY_DENIED);
    expect(withShell.servers[0]).toEqual({
      ...shell(), toolHints: false, disabledCapabilities: ['contextHooks', 'inferenceRequest'],
    } as McplServerConfig);
    const both = { ...OPT_IN, ...SHELL_OPT_IN };
    expect(isolate(recipe, [memory(), zulip(), shell()], both).servers.map(s => `${s.id}:${s.toolPrefix}`))
      .toEqual(['zulip:zulip', 'shell:shell']);
    // Each kind is its own opt-in: a shell needs its id named as kind shell.
    expect(() => isolate(recipe, [memory(), zulip(), shell()], OPT_IN)).toThrow(/plus only opted-in ordinaryConnectors/);
    expect(() => isolate(recipe, [memory(), shell()], { shell: { kind: 'zulip' } }))
      .toThrow(/ordinary zulip connector "shell" requires literal enabledTools naming only Zulip connector tools/);
    expect(() => isolate(recipe, [memory(), { ...zulip(), id: 'shell', toolPrefix: 'shell' }], SHELL_OPT_IN))
      .toThrow(/enabledTools naming only admitted terminal-sessions tools/);
    // Prefix aliasing: two connectors cannot share one tool namespace.
    expect(() => isolate(recipe, [memory(), zulip(), shell({ toolPrefix: 'zulip' })], both))
      .toThrow(/two resolved connectors share the toolPrefix "zulip"/);
  });

  test('shell: the pinned frontend contract, literal tools, own env and a local daemon are required', async () => {
    fakeShellRoot();
    const recipe = await recipeWith(SHELL_OPT_IN);
    const refused = (server: McplServerConfig, pattern: RegExp) =>
      expect(() => isolate(recipe, [memory(), server], SHELL_OPT_IN)).toThrow(pattern);
    for (const toolPrefix of ['memory', 'memory_shell', 'Shell', 'sh-ell', undefined]) {
      refused(shell({ toolPrefix }), /explicit literal toolPrefix/);
    }
    for (const enabledTools of [undefined, [], ['*'], ['run*'], ['takeScreenshot'], ['killAll'], ['runCommand', 'killAll'],
      ['exec'], ['okfy_write'], ['okfy_show'], ['send_message'], ['runcommand']]) {
      refused(shell({ enabledTools }), /enabledTools naming only admitted terminal-sessions tools/);
    }
    expect([...SHELL_TOOLS].sort()).toEqual(['killSession', 'launch', 'listSessions', 'runCommand', 'searchLogs',
      'sendInput', 'sendSignal', 'tailLogs']);
    for (const extra of [{ allowHostCommands: true }, { inheritEnv: true }, { access: 'all' }, { token: 't' },
      { url: 'ws://127.0.0.1:1' }, { toolLifecycle: {} }, { sudo: true }, { sourceMeta: { external: true } }]) {
      refused(shell(extra), /unsupported fields/);
    }
    for (const extra of [{ command: 'node' }, { transport: 'websocket' }, { protocol: 'modern' }, { toolHints: true }]) {
      refused(shell(extra), /operator-pinned legacy MCPL stdio launcher/);
    }
    const frontend = join(tmpRoot, 'terminal-sessions/dist/src/mcp/mcp-stdio-server.js');
    for (const args of [[frontend], [frontend, '--disable-screenshot', '--extra'], ['--disable-screenshot', frontend],
      ['terminal-sessions/dist/src/mcp/mcp-stdio-server.js', '--disable-screenshot'],
      [join(tmpRoot, 'terminal-sessions/dist/src/server/start-session-server.js'), '--disable-screenshot'],
      [frontend, '--disable-screenshot=1']]) {
      refused(shell({ args }), /requires args \[<root>\/dist\/src\/mcp\/mcp-stdio-server\.js, --disable-screenshot\]/);
    }
    fakeShellRoot({ name: 'term-sessions-mcp', version: '1.6.0' });
    refused(shell(), /pinned term-sessions-mcp 1\.7\.3 frontend/);
    fakeShellRoot({ name: 'other', version: '1.7.3' });
    refused(shell(), /pinned term-sessions-mcp 1\.7\.3 frontend/);
    rmSync(join(tmpRoot, 'terminal-sessions/package.json'));
    refused(shell(), /pinned term-sessions-mcp 1\.7\.3 frontend/);
    fakeShellRoot();
    for (const env of [{ NODE_OPTIONS: '--require /x.js' }, { LD_PRELOAD: '/x.so' }, { MCP_DEBUG: '1' },
      { ZULIP_STATE_DIR: join(tmpRoot, 'z') }, { HOME: join(tmpRoot, 'h') }]) {
      refused(shell({ env: { ...shell().env, ...env } }), /sets env other than the frontend's own options/);
    }
    for (const env of [{ SESSION_SERVER_HOST: '0.0.0.0' }, { SESSION_SERVER_HOST: '100.64.0.1' }, { SESSION_SERVER_HOST: 'box.example' },
      { SESSION_SERVER_PORT: '31x' }, { SESSION_SERVER_URL: 'ws://10.0.0.2:3100' }, { SESSION_SERVER_URL: 'wss://localhost:3100' },
      { SESSION_SERVER_URL: 'ws://127.0.0.1:3100/?token=t' }, { SESSION_SERVER_URL: 'ws://u:p@127.0.0.1:3100' },
      { SESSION_SERVER_URL: 'http://127.0.0.1:3100' }, { SESSION_SERVER_URL: 'not a url' }]) {
      refused(shell({ env: { ...shell().env, ...env } }), /must reach a local session daemon/);
    }
    // The effective string the pinned 4d4f879 client dials: URL if nonempty, else ws://HOST:PORT
    // interpolated unbracketed, with `?token=` appended to that original string. Each case below
    // is refused exactly when that string, token appended, would not parse to a loopback ws URL
    // carrying the token as its query.
    const effective = (env: Record<string, string>) => env.SESSION_SERVER_URL ||
      `ws://${env.SESSION_SERVER_HOST || 'localhost'}:${env.SESSION_SERVER_PORT || '3100'}`;
    const clientUsable = (env: Record<string, string>) => {
      try {
        const url = new URL(effective(env) + '?token=synthetic');
        return url.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
          url.searchParams.get('token') === 'synthetic' && url.search === '?token=synthetic' && !url.hash &&
          url.port !== '0';
      } catch { return false; }
    };
    const unusable: Record<string, string>[] = [
      { SESSION_SERVER_HOST: '::1', SESSION_SERVER_PORT: '43100' }, { SESSION_SERVER_PORT: '65536' }, { SESSION_SERVER_PORT: '0' },
      { SESSION_SERVER_HOST: '127.0.0.1#' }, { SESSION_SERVER_HOST: '127.0.0.1?x=' }, { SESSION_SERVER_PORT: '3100#' },
      { SESSION_SERVER_URL: 'ws://127.0.0.1:3100#' }, { SESSION_SERVER_URL: 'ws://127.0.0.1:3100/#' },
      { SESSION_SERVER_URL: 'ws://127.0.0.1:3100?' }, { SESSION_SERVER_URL: 'ws://127.0.0.1:65536' },
      { SESSION_SERVER_URL: 'ws://::1:3100' },
      // A trailing space parses alone (WHATWG strips it) but lands in the port once the token is appended.
      { SESSION_SERVER_URL: 'ws://localhost:3100 ' }, { SESSION_SERVER_PORT: '3100 ' },
      { SESSION_SERVER_HOST: '127.0.0.1', SESSION_SERVER_PORT: '43100 ' },
      // Precedence: an empty URL is unset, so the (unusable) HOST or PORT is what is dialled.
      { SESSION_SERVER_URL: '', SESSION_SERVER_HOST: '::1' }, { SESSION_SERVER_URL: '', SESSION_SERVER_PORT: '3100 ' },
    ];
    const usable: Record<string, string>[] = [
      {}, { SESSION_SERVER_HOST: '[::1]', SESSION_SERVER_PORT: '43100' }, { SESSION_SERVER_HOST: '127.0.0.1', SESSION_SERVER_PORT: '65535' },
      { SESSION_SERVER_HOST: 'localhost', SESSION_SERVER_PORT: '1' }, { SESSION_SERVER_URL: 'ws://localhost:3100' },
      { SESSION_SERVER_URL: 'ws://[::1]:3100' }, { SESSION_SERVER_URL: 'ws://127.0.0.1:3100/' },
      // Precedence: a nonempty URL decides; HOST/PORT are then never read by the frontend.
      { SESSION_SERVER_URL: 'ws://127.0.0.1:43100', SESSION_SERVER_HOST: '::1', SESSION_SERVER_PORT: '65536' },
      { SESSION_SERVER_URL: 'ws://localhost:3100', SESSION_SERVER_PORT: '3100 ' },
    ];
    for (const env of unusable) {
      expect(clientUsable(env)).toBe(false);
      refused(shell({ env }), /must reach a local session daemon/);
    }
    for (const env of usable) {
      expect(clientUsable(env)).toBe(true);
      expect(isolate(recipe, [memory(), shell({ env })], SHELL_OPT_IN).servers).toHaveLength(1);
    }
    for (const path of [join(bundleDir, 'token'), join(bundleDir, '.git', 'token'), join(storeDir, 'token')]) {
      refused(shell({ env: { ...shell().env, SESSION_SERVER_TOKEN_FILE: path } }), /inside the bundle or the Host session store/);
    }
    // Controls: the defaults (localhost:3100), a loopback URL and an inline token are admitted.
    for (const env of [{}, { SESSION_SERVER_URL: 'ws://127.0.0.1:43100' }, { SESSION_SERVER_URL: 'ws://[::1]:43100/' },
      { SESSION_SERVER_TOKEN: 'synthetic', SESSION_SERVER_HOST: 'localhost' }, { AGENT_TIMEZONE: 'UTC' }]) {
      expect(isolate(recipe, [memory(), shell({ env })], SHELL_OPT_IN).servers).toHaveLength(1);
    }
  });

  test('extension registration passes the opt-in to the Host tool isolation', async () => {
    const plainRecipe = await recipeWith();
    const plain = await loadExtensions(plainRecipe);
    expect(() => isolateWith(plain, plainRecipe, [memory(), zulip()], storeDir)).toThrow(/exactly one resolved connector/);
    const recipe = await recipeWith(OPT_IN);
    const registry = await loadExtensions(recipe);
    expect(isolateWith(registry, recipe, [memory(), zulip()], storeDir).servers.map(s => s.id)).toEqual(['zulip']);
  });

  // ---- The Host's own config route: recipe file -> loadRecipe -> mergeRecipeServers
  // -> child env -> the registered extension's tool isolation -> the agent's overlay over
  // what it gives, entry by entry (src/index.ts createFramework, up to AgentFramework.create).

  const ZULIP_ENTRY = () => ({
    command: process.execPath, args: [FAKE_ZULIP], toolPrefix: 'zulip', enabledTools: ['list_streams'],
    env: { ZULIP_STATE_DIR: join(tmpRoot, 'zulip-state') } as Record<string, string>,
  });
  interface Route {
    mcpServers?: Record<string, Record<string, unknown>>;
    overlay?: Record<string, unknown>;
    ordinaryConnectors?: unknown;
    /** Whether the recipe lets the agent change its connectors; true where the route has an overlay. */
    mcplAdmin?: boolean;
  }
  async function startOf(opts: Route) {
    const raw = JSON.parse(readFileSync(SAMPLE_RECIPE_PATH, 'utf8'));
    raw.extensions['bundle-memory'].path = join(REPO_ROOT, 'extensions/bundle-memory/index.ts');
    if (opts.ordinaryConnectors !== undefined) raw.extensions['bundle-memory'].config.ordinaryConnectors = opts.ordinaryConnectors;
    Object.assign(raw.mcpServers, opts.mcpServers ?? {});
    if (opts.mcplAdmin ?? opts.overlay !== undefined) raw.modules = { ...raw.modules, mcplAdmin: true };
    const path = join(tmpRoot, 'recipe.json');
    writeFileSync(path, JSON.stringify(raw));
    const recipe = await loadRecipe(path);
    const registry = await loadExtensions(recipe);
    const merged = mergeRecipeServers(recipe.mcpServers as unknown as Record<string, Record<string, unknown>>, []);
    const overlay = join(tmpRoot, 'overlay.json');
    writeFileSync(overlay, JSON.stringify({ mcplServers: opts.overlay ?? {} }));
    return () => connectorsAtStart(registry, recipe, merged, overlay, storeDir);
  }
  const names = (start: { servers: ReadonlyArray<Record<string, unknown>> }) => start.servers.map(s => `${s.id}:${s.toolPrefix}`);
  async function throughHostRoute(opts: Route) {
    const start = await startOf(opts);
    return () => names(start());
  }
  /** The start with an overlay: which connectors it has, which entries it left out and why, and each one's config. */
  async function withOverlay(opts: Route) {
    const start = (await startOf(opts))();
    return { names: names(start), skipped: start.skipped.map(({ id, why }) => `${id}: ${why}`), server: (id: string) => start.servers.find(s => s.id === id)! };
  }
  const MASKED = ['contextHooks', 'inferenceRequest'];

  test('host route: only the exact recipe-owned Cook marker is inert for ordinary zulip', async () => {
    const sourceMeta = { external: true };
    const withZulip = (extra: Record<string, unknown>) => throughHostRoute({
      ordinaryConnectors: OPT_IN, mcpServers: { zulip: { ...ZULIP_ENTRY(), ...extra } },
    });
    expect((await withZulip({ sourceMeta }))()).toEqual(['zulip:zulip']);
    for (const malformed of [null, true, [], {}, { external: false }, { external: 'true' },
      { external: 1 }, { external: true, ref: 'other' }, { external: true, url: 'https://example.invalid' }]) {
      expect(await withZulip({ sourceMeta: malformed })).toThrow(/unsupported fields: sourceMeta/);
    }
    expect(await withZulip({ sourceMeta, toolPrefix: 'other' })).toThrow(/unsupported fields: sourceMeta/);
    expect(await throughHostRoute({ ordinaryConnectors: { alias: { kind: 'zulip' } },
      mcpServers: { alias: { ...ZULIP_ENTRY(), sourceMeta } } })).toThrow(/unsupported fields: sourceMeta/);
    // The agent's own definition is held to none of the operator's kinds: the marker stops nothing in it.
    const own = await withOverlay({ ordinaryConnectors: OPT_IN,
      mcpServers: { zulip: { ...ZULIP_ENTRY(), sourceMeta } }, overlay: { zulip: { ...ZULIP_ENTRY(), sourceMeta } } });
    expect(own).toMatchObject({ names: ['zulip:zulip'], skipped: [] });
    for (const extra of [{ source: { npm: 'another-source' } }, { url: 'ws://127.0.0.1:1' },
      { inheritEnv: true }, { access: 'realm' }, { allowHostCommands: true }]) {
      expect(await withZulip({ sourceMeta, ...extra }))
        .toThrow(new RegExp('unsupported fields: ' + Object.keys(extra)[0] + '$'));
    }
    expect(await withZulip({ sourceMeta, command: 'node' })).toThrow(/operator-pinned legacy MCPL stdio launcher/);
    expect(await withZulip({ sourceMeta, enabledTools: ['*'] })).toThrow(/literal enabledTools/);
    expect(await withZulip({ sourceMeta, env: { ZULIP_STATE_DIR: bundleDir } }))
      .toThrow(/inside the bundle or the Host session store/);
  });

  test('host route: a second recipe key cannot claim the opted-in id; duplicates are refused before AF', async () => {
    // Previously: accepted as memory:memory,zulip:zulip,zulip:fixtureother.
    // A recipe entry cannot set id at all: the Host's recipe schema refuses it when the recipe loads.
    await expect(throughHostRoute({ ordinaryConnectors: OPT_IN, mcpServers: {
      zulip: ZULIP_ENTRY(), fixtureAlias: { ...ZULIP_ENTRY(), id: 'zulip', toolPrefix: 'fixtureother' },
    } })).rejects.toThrow(/mcpServers\.fixtureAlias\.id is not a setting/);
    // Alone, an alias key embedding the opted id is refused too (identity is the key).
    await expect(throughHostRoute({ ordinaryConnectors: OPT_IN, mcpServers: {
      fixtureAlias: { ...ZULIP_ENTRY(), id: 'zulip', toolPrefix: 'fixtureother' },
    } })).rejects.toThrow(/mcpServers\.fixtureAlias\.id is not a setting/);
    // An overlay entry under another key that embeds the opted id: its key is its id, so it is a connector of its own,
    // and the operator's stays as it is. With the operator's prefix too, it is left out, and stops nothing.
    const alias = (toolPrefix: string) => withOverlay({ ordinaryConnectors: OPT_IN, mcpServers: { zulip: ZULIP_ENTRY() },
      overlay: { fixtureAlias: { ...ZULIP_ENTRY(), args: ['alias.mjs'], id: 'zulip', toolPrefix } } });
    const beside = await alias('fixtureother');
    expect(beside).toMatchObject({ names: ['zulip:zulip', 'fixtureAlias:fixtureother'], skipped: [] });
    expect(beside.server('zulip').args).toEqual([FAKE_ZULIP]);
    expect(await alias('zulip')).toMatchObject({
      names: ['zulip:zulip'], skipped: ['fixtureAlias: its tool prefix "zulip" meets that of "zulip" ("zulip")'],
    });
    // Controls: the valid one-key config, a matching embedded id (the schema allows an id equal to its key),
    // and an intentional same-key overlay replacement are still admitted.
    expect((await throughHostRoute({ ordinaryConnectors: OPT_IN, mcpServers: { zulip: ZULIP_ENTRY() } }))())
      .toEqual(['zulip:zulip']);
    expect((await throughHostRoute({ ordinaryConnectors: OPT_IN, mcpServers: { zulip: { ...ZULIP_ENTRY(), id: 'zulip' } } }))())
      .toEqual(['zulip:zulip']);
    const replacement = { ...ZULIP_ENTRY(), args: [FAKE_ZULIP, '--replaced'] };
    const replaced = await withOverlay({ ordinaryConnectors: OPT_IN, mcpServers: { zulip: ZULIP_ENTRY() }, overlay: { zulip: replacement } });
    expect(replaced).toMatchObject({ names: ['zulip:zulip'], skipped: [] });
    expect(replaced.server('zulip')).toMatchObject({ args: [FAKE_ZULIP, '--replaced'], disabledCapabilities: expect.arrayContaining(MASKED) });
    // And the agent's connectors need no opt-in: with none, an operator's server stops the start, and the agent's doesn't.
    expect(await withOverlay({ overlay: { zulip: ZULIP_ENTRY() } })).toMatchObject({ names: ['zulip:zulip'], skipped: [] });
    // Without the opt-in nothing changes: memory alone passes, anything else is refused as before.
    expect((await throughHostRoute({}))()).toEqual([]);
    expect(await throughHostRoute({ mcpServers: { zulip: ZULIP_ENTRY(), fixtureAlias: { ...ZULIP_ENTRY() } } }))
      .toThrow(/requires exactly one resolved connector: id and toolPrefix memory$/);
  });

  test('host route: stock Zulip write paths must be absolute and outside the bundle and store', async () => {
    const withEnv = (env: Record<string, string>) =>
      throughHostRoute({ ordinaryConnectors: OPT_IN, mcpServers: { zulip: { ...ZULIP_ENTRY(), env } } });
    // Previously: accepted, although the child (cwd = the Host's) would write into notes/.
    const intoNotes = relative(process.cwd(), join(bundleDir, 'notes'));
    expect(resolve(process.cwd(), intoNotes)).toBe(join(bundleDir, 'notes'));
    expect(await withEnv({ ZULIP_STATE_DIR: intoNotes }))
      .toThrow(/inside the bundle or the Host session store/);
    expect(await withEnv({ ZULIP_STATE_DIR: 'zulip-state' }))
      .toThrow(/writes under ZULIP_STATE_DIR, which resolves to the relative path .*child inherits the Host's working directory/);
    expect(await withEnv({ ZULIP_STATE_DIR: join(tmpRoot, 'zulip-state'), ZULIP_FILTERS_FILE: join(intoNotes, 'f.json') }))
      .toThrow(/inside the bundle or the Host session store/);
    expect(await withEnv({ ZULIP_STATE_DIR: join(tmpRoot, 'zulip-state'), ZULIP_FILTERS_FILE: join(bundleDir, 'core', 'f.json') }))
      .toThrow(/inside the bundle or the Host session store/);
    // Defaults: unset/empty ZULIP_STATE_DIR means $HOME/.zulip_mcp_state, with the connector's HOME or the Host's.
    expect(await withEnv({ HOME: 'relative-home' })).toThrow(/default state directory \$HOME\/\.zulip_mcp_state, which resolves to the relative path/);
    expect(await withEnv({ HOME: 'relative-home', ZULIP_STATE_DIR: '' })).toThrow(/default state directory/);
    const priorHome = process.env.HOME;
    try {
      process.env.HOME = tmpRoot;
      storeDir = join(tmpRoot, '.zulip_mcp_state');
      expect(await withEnv({})).toThrow(/writes under the default state directory .*inside the bundle or the Host session store/);
    } finally {
      process.env.HOME = priorHome;
      storeDir = join(tmpRoot, 'store');
    }
    // State files are named after the session id.
    const state = join(tmpRoot, 'zulip-state');
    expect(await withEnv({ ZULIP_STATE_DIR: state, ZULIP_SESSION_ID: '../bundle/notes/x' })).toThrow(/session id containing a path separator/);
    expect(await withEnv({ ZULIP_STATE_DIR: state, ZULIP_USERNAME: 'a/b@example.invalid' })).toThrow(/session id containing a path separator/);
    // Valid separated locations are admitted.
    expect((await withEnv({ ZULIP_STATE_DIR: state, ZULIP_FILTERS_FILE: join(tmpRoot, 'filters', 'f.json'),
      ZULIP_SESSION_ID: 'bot' }))()).toEqual(['zulip:zulip']);
    expect((await withEnv({ HOME: join(tmpRoot, 'zulip-home') }))()).toEqual(['zulip:zulip']);
  });

  test('host route: a sample-derived shell profile resolves through recipe, overlay and child env', async () => {
    fakeShellRoot();
    const priorShell = process.env.FIXTURE_SHELL_ROOT;
    process.env.FIXTURE_SHELL_ROOT = join(tmpRoot, 'terminal-sessions');
    try {
      // Mirrors the agents' connector settings, with ${VAR} substitution as in a recipe file.
      const SHELL_ENTRY = () => ({
        command: '/usr/bin/node', args: ['${FIXTURE_SHELL_ROOT}/dist/src/mcp/mcp-stdio-server.js', '--disable-screenshot'],
        toolPrefix: 'shell', enabledTools: ['runCommand', 'tailLogs', 'sendInput', 'sendSignal'],
        env: { SESSION_SERVER_TOKEN_FILE: join(tmpRoot, 'token'), SESSION_SERVER_HOST: '127.0.0.1', SESSION_SERVER_PORT: '43100' },
      });
      // Overlay entries are not ${VAR}-substituted: they carry resolved values.
      const OVERLAY_SHELL = () => ({ ...SHELL_ENTRY(),
        args: [join(tmpRoot, 'terminal-sessions/dist/src/mcp/mcp-stdio-server.js'), '--disable-screenshot'] });
      const both = { ...OPT_IN, shell: { kind: 'shell' } };
      // AGENT_TIMEZONE, added by the Host to every child env, is accepted.
      expect((await throughHostRoute({ ordinaryConnectors: both, mcpServers: { zulip: ZULIP_ENTRY(), shell: SHELL_ENTRY() } }))())
        .toEqual(['zulip:zulip', 'shell:shell']);
      // Cook's provenance marker on the recipe-owned shell entry is inert; every other
      // shell check still applies, and a malformed marker is refused.
      const sourceMeta = { external: true };
      const shellOnly = { shell: { kind: 'shell' } };
      expect((await throughHostRoute({ ordinaryConnectors: shellOnly, mcpServers: { shell: { ...SHELL_ENTRY(), sourceMeta } } }))())
        .toEqual(['shell:shell']);
      for (const malformed of [null, true, [], {}, { external: false }, { external: true, ref: 'other' }]) {
        expect(await throughHostRoute({ ordinaryConnectors: shellOnly,
          mcpServers: { shell: { ...SHELL_ENTRY(), sourceMeta: malformed } } })).toThrow(/unsupported fields: sourceMeta/);
      }
      expect(await withOverlay({ ordinaryConnectors: shellOnly, mcpServers: { shell: { ...SHELL_ENTRY(), sourceMeta } },
        overlay: { shell: { ...OVERLAY_SHELL(), sourceMeta } } })).toMatchObject({ names: ['shell:shell'], skipped: [] });
      expect(await throughHostRoute({ ordinaryConnectors: shellOnly,
        mcpServers: { shell: { ...SHELL_ENTRY(), sourceMeta, enabledTools: ['runCommand', 'killAll'] } } }))
        .toThrow(/enabledTools naming only admitted terminal-sessions tools/);
      expect(await throughHostRoute({ ordinaryConnectors: shellOnly,
        mcpServers: { shell: { ...SHELL_ENTRY(), sourceMeta, env: { NODE_OPTIONS: '--inspect' } } } }))
        .toThrow(/sets env other than the frontend's own options/);
      // Identity is still the key: an alias key embedding "shell" is refused, and an overlay's is a connector of its own.
      await expect(throughHostRoute({ ordinaryConnectors: both, mcpServers: {
        shell: SHELL_ENTRY(), fixtureAlias: { ...SHELL_ENTRY(), id: 'shell', toolPrefix: 'work' },
      } })).rejects.toThrow(/mcpServers\.fixtureAlias\.id is not a setting/);
      expect(await withOverlay({ ordinaryConnectors: both, mcpServers: { shell: SHELL_ENTRY() },
        overlay: { fixtureAlias: { ...OVERLAY_SHELL(), id: 'shell', toolPrefix: 'work' } } }))
        .toMatchObject({ names: ['shell:shell', 'fixtureAlias:work'], skipped: [] });
      // The operator's kind limits what the operator configures; the agent's change of it is held to what protects the memory.
      const widened = await withOverlay({ ordinaryConnectors: both, mcpServers: { shell: SHELL_ENTRY() },
        overlay: { shell: { merge: true, enabledTools: ['runCommand', 'killAll'] } } });
      expect(widened).toMatchObject({ names: ['shell:shell'], skipped: [] });
      expect(widened.server('shell')).toMatchObject({ enabledTools: ['runCommand', 'killAll'], disabledCapabilities: MASKED,
        env: { SESSION_SERVER_TOKEN_FILE: join(tmpRoot, 'token') } });
      // A host reconfiguration grant on the operator's recipe entry is refused; an
      // agent overlay cannot carry one at all (the Host drops operator-only fields).
      expect(await throughHostRoute({ ordinaryConnectors: both, mcpServers: { shell: { ...SHELL_ENTRY(), allowHostCommands: true } } }))
        .toThrow(/unsupported fields: allowHostCommands/);
      const granted = await withOverlay({ ordinaryConnectors: both, mcpServers: { shell: SHELL_ENTRY() },
        overlay: { shell: { ...OVERLAY_SHELL(), allowHostCommands: true, inheritEnv: true } } });
      expect(granted.names).toEqual(['shell:shell']);
      expect(granted.server('shell')).not.toHaveProperty('allowHostCommands');
      expect(granted.server('shell')).not.toHaveProperty('inheritEnv');
      // The Zulip-only opt-in does not admit a shell, and no opt-in still means memory alone.
      expect(await throughHostRoute({ ordinaryConnectors: OPT_IN, mcpServers: { shell: SHELL_ENTRY() } }))
        .toThrow(/plus only opted-in ordinaryConnectors/);
      expect(await throughHostRoute({ mcpServers: { shell: SHELL_ENTRY() } }))
        .toThrow(/requires exactly one resolved connector: id and toolPrefix memory$/);
    } finally {
      if (priorShell === undefined) delete process.env.FIXTURE_SHELL_ROOT;
      else process.env.FIXTURE_SHELL_ROOT = priorShell;
    }
  });

  test('host route: what protects the memory is asked of every entry of the agent\'s, and an entry refused leaves the rest', async () => {
    const good = { command: '/usr/bin/node', args: ['good.js'], toolPrefix: 'good' };
    const start = await withOverlay({ ordinaryConnectors: OPT_IN, mcpServers: { zulip: ZULIP_ENTRY() }, overlay: {
      memory: { merge: true, disabledTools: ['*'] },
      memory2: { ...good, toolPrefix: 'm2' },
      prefixed: { ...good, toolPrefix: 'memory_too' },
      inBundle: { ...good, toolPrefix: 'a', args: [join(bundleDir, 'notes/x.md')] },
      inStore: { ...good, toolPrefix: 'b', env: { STATE: join(storeDir, 'state') } },
      launcher: { command: join(bundleDir, 'server') },
      zulip: { merge: true, env: { ZULIP_STATE_DIR: join(bundleDir, 'notes') } },
      good: { ...good, enabledCapabilities: ['contextHooks'] },
      shapeless: 'node',
    } });
    const kept = 'names that begin with "memory" are kept for your memory';
    const path = 'it must not name a path inside the bundle or the Host session store, or in the private clones of its publications';
    expect(start.names).toEqual(['zulip:zulip', 'good:good']);
    expect(start.skipped).toEqual([`memory: ${kept}`, `memory2: ${kept}`, `prefixed: ${kept}`, `inBundle: ${path}`, `inStore: ${path}`, `launcher: ${path}`,
      `zulip: ${path}`, 'shapeless: it isn\'t an object']);
    // The operator's definition stays where the change of it is refused.
    expect(start.server('zulip').env).toMatchObject({ ZULIP_STATE_DIR: join(tmpRoot, 'zulip-state') });
    expect(start.server('good').disabledCapabilities).toEqual(expect.arrayContaining(MASKED));
    expect(start.server('good')).not.toHaveProperty('enabledCapabilities');
  });

  test('the agent may change its connectors and restart its host beside this memory, and may have no subagents or fleet', async () => {
    const withModule = async (module: string) => {
      const recipe = await recipeWith();
      recipe.modules = { ...recipe.modules, [module]: true };
      return () => isolateMemoryTools(recipe, [memory()], bundleDir, storeDir);
    };
    for (const module of ['mcplAdmin', 'selfRestart']) expect(await withModule(module), module).not.toThrow();
    for (const module of ['subagents', 'fleet']) expect(await withModule(module), module).toThrow(`modules.${module}`);
  });

  test('a deploy is held to the same as a start, the private clones of the publications too, with nothing saved or connected', async () => {
    const recipe = await recipeWith(OPT_IN);
    recipe.modules = { ...recipe.modules, mcplAdmin: true };
    const scratch = join(publicationScratchPath(realpathSync(bundleDir)), 'clone');
    // As the bundle's own connector is given its clones' folder where the memory is published with git.
    const isolated = isolateMemoryTools(recipe, [memory(), zulip()], bundleDir, storeDir, OPT_IN, true);
    const admit = isolated.admitServer!;
    expect(isolateMemoryTools(await recipeWith(OPT_IN), [memory(), zulip()], bundleDir, storeDir, OPT_IN)).not.toHaveProperty('admitServer');
    const overlayPath = join(tmpRoot, 'agent.json');
    const connected: McplServerConfig[] = [];
    const mod = new McplAdminModule({ overlayPath, configPath: join(tmpRoot, 'none.json') });
    mod.setStart({ operators: [memory(), zulip()] as never, base: isolated.servers, servers: isolated.servers,
      overlay: { servers: [], own: [], skipped: [] }, admit: (server) => admit(server as unknown as McplServerConfig) as never });
    mod.setFramework({
      getModule: () => null,
      getAllTools: () => [],
      listMcplServers: () => [...isolated.servers, ...connected].map(({ id, toolPrefix }) => ({ id, toolPrefix, connected: true, toolCount: 1 })),
      connectMcplServer: async (config: McplServerConfig) => { connected.push(config); },
    } as unknown as AgentFramework);
    const deploy = (input: Record<string, unknown>) => mod.handleToolCall({ id: 'c', name: 'mcpl_deploy', input } as never);
    for (const [input, why] of [
      [{ id: 'memory', command: 'node' }, 'The host keeps "memory" to itself'],
      [{ id: 'memory_two', command: 'node' }, 'names that begin with "memory" are kept for your memory'],
      [{ id: 'mine', command: 'node', toolPrefix: 'memory2' }, 'names that begin with "memory" are kept for your memory'],
      [{ id: 'mine', command: 'cat', args: [join(bundleDir, 'notes')] }, 'must not name a path inside the bundle'],
      [{ id: 'mine', command: 'cat', args: [bundleDir] }, 'must not name a path inside the bundle'],
      [{ id: 'mine', command: 'node', env: { STATE: join(storeDir, 'x') } }, 'must not name a path inside the bundle'],
      [{ id: 'mine', command: 'node', args: [scratch] }, 'must not name a path inside the bundle'],
      [{ id: 'zulip', merge: true, env: { ZULIP_STATE_DIR: storeDir } }, 'must not name a path inside the bundle'],
    ] as const) {
      const result = await deploy(input);
      expect(result.success, JSON.stringify(input)).toBe(false);
      expect(String(result.error)).toContain('Nothing was deployed or saved: ');
      expect(String(result.error)).toContain(why);
    }
    expect(connected).toEqual([]);
    expect(existsSync(overlayPath)).toBe(false);
    // Anything else is the agent's to have, without the ways into its requests.
    expect((await deploy({ id: 'mine', command: 'sh', args: ['-c', 'true', tmpRoot] })).success).toBe(true);
    expect(connected[0]!.disabledCapabilities).toEqual(expect.arrayContaining(MASKED));
  });

  test('host route: an overlay\'s relative path is held against the memory from the working directory, where it is run', async () => {
    const previous = process.cwd();
    process.chdir(tmpRoot);
    try {
      const mine = (arg: string) => withOverlay({ overlay: { mine: { command: 'node', args: [arg], toolPrefix: 'mine' } } });
      for (const arg of ['./bundle/notes', './store/fresh/file', '../' + tmpRoot.split('/').at(-1) + '/bundle']) {
        expect(await mine(arg)).toMatchObject({ names: [], skipped: [expect.stringContaining('mine: it must not name a path inside the bundle')] });
      }
      expect((await mine('./elsewhere')).server('mine')).toMatchObject({ args: [join(tmpRoot, 'elsewhere')] });
    } finally {
      process.chdir(previous);
    }
  });

  test('host route: a tombstone for memory takes nothing away, and one for an ordinary connector unloads it', async () => {
    expect(await withOverlay({ ordinaryConnectors: OPT_IN, mcpServers: { zulip: ZULIP_ENTRY() },
      overlay: { memory: { disabled: true }, zulip: { disabled: true } } })).toMatchObject({ names: [], skipped: [] });
  });

  test('host route: without modules.mcplAdmin the overlay is left unused, each entry with the reason, a tombstone too', async () => {
    const why = 'this agent isn\'t let change its connectors here (modules.mcplAdmin, or an extension that isolates its tools)';
    expect(await withOverlay({ mcplAdmin: false, ordinaryConnectors: OPT_IN, mcpServers: { zulip: ZULIP_ENTRY() },
      overlay: { zulip: { disabled: true }, mine: { command: 'node' } } })).toMatchObject({ names: ['zulip:zulip'], skipped: [`zulip: ${why}`, `mine: ${why}`] });
  });

  // ---- Pinned OKFy + real AF stdio: synthetic Zulip connector and mock model ----

  function provision(extraSeed: Record<string, string>) {
    rmSync(bundleDir, { recursive: true });
    execFileSync(process.env.OKFY_PYTHON!, [join(REPO_ROOT, 'test/fixtures/provision-memory.py'), bundleDir, SAMPLE, JSON.stringify(extraSeed)]);
  }
  const okfyEnv = () => Object.fromEntries(['PYTHONPATH', 'OKFY_PYTHON', 'PYTHONDONTWRITEBYTECODE', 'HOME',
    'GIT_CONFIG_NOSYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']
    .map(k => [k, process.env[k]!]));
  const waitFor = async (what: string, ok: () => boolean, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (ok()) return;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('timed out waiting for ' + what);
  };

  test.skipIf(!process.env.OKFY_PIN)('Zulip ingress and ordinary reply beside notes-only memory', async () => {
    provision({ 'notes/decision.md': '---\ntype: Memory\ntitle: Decision\ndescription: Synthetic memory.\n---\nShared decision.\n' });
    const git = (...args: string[]) => execFileSync('git', ['-C', bundleDir, ...args], { encoding: 'utf8' }).trim();
    const head = git('rev-parse', 'HEAD');
    const zulipLog = join(tmpRoot, 'zulip.jsonl');
    const commands = join(tmpRoot, 'zulip-commands');
    const recipe = await recipeWith(OPT_IN);
    recipe.mcpServers!.zulip = { command: process.execPath, args: [FAKE_ZULIP], toolPrefix: 'zulip',
      enabledTools: ['send_message', 'list_streams'], env: { FAKE_ZULIP_LOG: zulipLog, FAKE_ZULIP_COMMANDS: commands } };
    const registry = await loadExtensions(recipe);
    const servers = mergeRecipeServers(structuredClone(recipe.mcpServers!) as never, [])
      .map(s => (s.id === 'memory' ? { ...s, env: okfyEnv() } : s)) as McplServerConfig[];
    const isolated = isolateWith(registry, recipe, servers, storeDir);
    const model = recipe.agent.model!;
    const strategy = buildFrameworkStrategy(recipe, model, 'UTC', registry, 'PilotAgent') as BundleMemoryStrategy;
    const bundleMod = registry.modules[0]!.factory({ timeZone: 'UTC', storePath: storeDir, model, config: registry.modules[0]!.config, agentName: 'PilotAgent', denyTools: [], strategyFactory: () => buildFrameworkStrategy(recipe, model, 'UTC', registry, 'PilotAgent') }) as BundleMemoryModule;
    const spy = new CapturingProviderAdapter(new MockAdapter({
      responseQueue: ['Synthetic ordinary Zulip reply.', 'Synthetic published reply.'],
      defaultResponse: 'Acknowledged.',
    }));
    const history = new HistoryModule();
    const fw = await AgentFramework.create({
      storePath: storeDir, membrane: new Membrane(spy, extensionRequestHooks(registry)),
      agents: [{ ...withToolIsolation(buildFrameworkAgentConfig(recipe, 'PilotAgent', model, strategy), isolated), maxTokens: 100 }],
      modules: [bundleMod, history], mcplServers: isolated.servers,
    });
    frameworks.push(fw);
    bundleMod.setFramework(fw);
    const cm = fw.getAgent('PilotAgent')!.getContextManager();
    history.bind(cm);
    fw.start();
    const events = () => existsSync(zulipLog)
      ? readFileSync(zulipLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

    // Discovery hides the private writer; Zulip spoof names are filtered by its literal allowlist.
    const offered = fw.getAllTools().map(t => t.name);
    expect(offered.filter(n => n.startsWith('memory--')).sort()).toEqual(MEMORY_OFFERED);
    expect(offered.filter(n => n.startsWith('zulip--')).sort()).toEqual(['zulip--list_streams', 'zulip--send_message']);
    await waitFor('grant', () => events().some(e => e.event === 'grant'));
    const grant = events().find(e => e.event === 'grant').params;
    expect(grant.enabled).toEqual(['zulip.messaging']);
    expect(grant.disabled.sort()).toEqual(['zulip.context', 'zulip.sampling']);
    expect(grant.effectiveCapabilities.join(' ')).not.toMatch(/contextHooks|inferenceRequest/);
    expect(grant.effectiveCapabilities).toEqual(expect.arrayContaining(['channels.incoming', 'channels.publish', 'tools']));
    await waitFor('refused server inference', () => events().some(e => e.method === 'inference/request'));
    expect(events().find(e => e.method === 'inference/request').error.code).toBe(-32002);

    // Real ingress: the synthetic connector sends channels/incoming through AF.
    spy.nextCalls = [
      { id: 'notes-read', name: 'memory--okfy_show', input: { concept_id: 'notes/decision' } },
      { id: 'dna-read', name: 'memory--okfy_show', input: { concept_id: 'dna/10-discipline' } },
      { id: 'write', name: 'memory--okfy_write', input: { concept_id: 'notes/x', content: 'x', expect_sha256: 'absent' } },
      { id: 'spoof-write', name: 'zulip--okfy_write', input: { concept_id: 'notes/x' } },
      { id: 'spoof-shell', name: 'zulip--exec', input: { command: 'touch ' + join(bundleDir, 'dna', 'pwned') } },
      { id: 'send', name: 'zulip--send_message', input: { type: 'stream', to: 'general', topic: 't', content: 'Synthetic tool reply.' } },
    ];
    appendFileSync(commands, 'incoming m-1 Synthetic Zulip ask about the decision\n');
    await waitFor('ordinary reply', () => spy.streamRequests.length >= 2 && cm.getAllMessages().some(m =>
      m.participant === 'PilotAgent' && JSON.stringify(m.content).includes('Synthetic ordinary Zulip reply.')));
    await fw.runUntilIdle();
    const ingress = cm.getAllMessages().find(m => JSON.stringify(m.content).includes('Synthetic Zulip ask about the decision'));
    expect(ingress).toBeDefined();
    expect(toolNames(spy.streamRequests[0]!)).toEqual(expect.arrayContaining(['zulip--send_message', 'memory--okfy_show']));
    const results = new Map(cm.getAllMessages().flatMap(m => m.content)
      .filter((b): b is Extract<typeof b, { type: 'tool_result' }> => b.type === 'tool_result')
      .map(b => [b.toolUseId, JSON.stringify(b)]));
    expect(results.get('notes-read')).toContain('Shared decision.');
    expect(results.get('dna-read')).toContain('expected a single canonical notes/ concept ID');
    expect(results.get('write')).toContain('memory--okfy_write is not available to PilotAgent');
    for (const id of ['spoof-write', 'spoof-shell']) {
      expect(results.get(id)).toContain(`isn't allowed by this host's policy for the \\"zulip\\" server, so the call didn't run`);
    }
    const calls = events().filter(e => e.event === 'tools/call');
    expect(calls.map(c => c.name)).toEqual(['send_message']);
    expect(calls[0].arguments.content).toBe('Synthetic tool reply.');
    // The first turn made two deliveries, and both are valid under the AF companion's
    // defaults: the explicit send_message call above, and its trailing prose, which locus
    // routing (the default; sendSilencing is off) publishes to the channel the ask came from.
    const publishes = () => events().filter(e => e.event === 'publish');
    const published = () => publishes().map(e => ({ channelId: e.channelId,
      text: (e.content as Array<{ type: string; text?: string }>).map(b => b.text ?? '').join('') }));
    const sentIngress = () => events().filter(e => e.event === 'incoming-sent').map(e => e.messageId);
    await waitFor('first-turn prose delivery', () => publishes().length >= 1);
    expect(published()).toEqual([{ channelId: 'zulip:stream:general', text: 'Synthetic ordinary Zulip reply.' }]);
    expect(sentIngress()).toEqual(['m-1']);
    // Prose reply to a second ingress goes back to the channel via channels/publish:
    // wait for that ingress itself and for its own turn's request and delivery.
    const firstTurnRequests = spy.streamRequests.length;
    appendFileSync(commands, 'incoming m-2 Synthetic second Zulip ask\n');
    await waitFor('second ingress', () => sentIngress().includes('m-2'));
    await waitFor('second reply', () => publishes().length >= 2 && spy.streamRequests.slice(firstTurnRequests)
      .some(r => JSON.stringify(r.messages).includes('Synthetic second Zulip ask')));
    await fw.runUntilIdle();
    expect(sentIngress()).toEqual(['m-1', 'm-2']);
    expect(published()).toEqual([
      { channelId: 'zulip:stream:general', text: 'Synthetic ordinary Zulip reply.' },
      { channelId: 'zulip:stream:general', text: 'Synthetic published reply.' },
    ]);
    const stored = cm.getAllMessages();
    const secondAsk = stored.findIndex(m => JSON.stringify(m.content).includes('Synthetic second Zulip ask'));
    const secondReply = stored.findIndex(m => m.participant === 'PilotAgent' && JSON.stringify(m.content).includes('Synthetic published reply.'));
    expect(secondAsk).toBeGreaterThan(stored.indexOf(ingress!));
    expect(secondReply).toBeGreaterThan(secondAsk);
    // The second turn is prose only: still the one explicit send, from the first turn.
    expect(events().filter(e => e.event === 'tools/call').map(c => c.arguments.content)).toEqual(['Synthetic tool reply.']);
    expect(events().some(e => e.event === 'context-hook')).toBe(false);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('status', '--porcelain', '--untracked-files=all')).toBe('');

    console.info('Synthetic Zulip witness:', JSON.stringify({
      pin: process.env.OKFY_PIN, head,
      zulipEvents: events().map(e => e.event + (e.method ? ':' + e.method : '')),
    }));
  }, 120000);
  // ---- Actual stock shell: the pinned terminal-sessions closure (TERMINAL_SESSIONS_ROOT,
  // run by TERMINAL_SESSIONS_NODE) on a disposable loopback daemon, pinned OKFy, fake
  // Zulip ingress and a mock model. Commands run as this test's own OS user. ----

  const SHELL_ROOT = process.env.TERMINAL_SESSIONS_ROOT;
  const SHELL_NODE = process.env.TERMINAL_SESSIONS_NODE;
  // The daemon binds port zero; its port is read from the 127.0.0.1 LISTEN socket whose inode
  // this child itself holds (/proc/<pid>/fd -> /proc/net/tcp), so nothing is dialled before the
  // listener is known to be the child's own, and no other process's listener can be mistaken for it.
  const childLoopbackListeners = (pid: number): number[] => {
    let inodes: Set<string>;
    try {
      inodes = new Set(readdirSync(`/proc/${pid}/fd`).flatMap(fd => {
        try { return [readlinkSync(`/proc/${pid}/fd/${fd}`)]; } catch { return []; }
      }).flatMap(link => /^socket:\[(\d+)\]$/.exec(link)?.[1] ?? []));
    } catch { return []; }
    return readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').slice(1).map(row => row.trim().split(/\s+/))
      .filter(([, local, , state, , , , , , inode]) => local?.startsWith('0100007F:') && state === '0A' && inodes.has(inode!))
      .map(([, local]) => parseInt(local!.split(':')[1]!, 16));
  };

  test.skipIf(!process.env.OKFY_PIN || !SHELL_ROOT || !SHELL_NODE)(
    'actual shell: one work-file command through the stock connector; memory stays notes-only', async () => {
    provision({ 'notes/decision.md': '---\ntype: Memory\ntitle: Decision\ndescription: Synthetic memory.\n---\nShared decision.\n' });
    const git = (...args: string[]) => execFileSync('git', ['-C', bundleDir, ...args], { encoding: 'utf8' }).trim();
    const head = git('rev-parse', 'HEAD');
    // Disposable stage: own port-zero listener, synthetic token file, empty HOME and work directory.
    const token = randomBytes(24).toString('hex');
    const tokenFile = join(tmpRoot, 'shell-token');
    writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
    const work = join(tmpRoot, 'work');
    const shellHome = join(tmpRoot, 'shell-home');
    mkdirSync(work);
    mkdirSync(shellHome);
    const daemon = spawn(SHELL_NODE!, [join(SHELL_ROOT!, 'dist/src/server/start-session-server.js'),
      '--host', '127.0.0.1', '--headless', '--disable-screenshot', '--token-file', tokenFile], {
      cwd: work, detached: true, stdio: 'ignore',
      env: { PATH: '/usr/bin:/bin', HOME: shellHome, LANG: 'C', SESSION_SERVER_PORT: '0' },
    });
    daemons.push(daemon);
    let listeners: number[] = [];
    for (const end = Date.now() + 20000; !(listeners = childLoopbackListeners(daemon.pid!)).length;) {
      if (Date.now() > end || daemon.exitCode !== null || daemon.signalCode !== null) throw new Error('session daemon did not listen');
      await new Promise(r => setTimeout(r, 100));
    }
    expect(listeners).toHaveLength(1); // headless: the API listener only
    const port = listeners[0]!;
    expect(port).toBeGreaterThan(0);
    console.info('Disposable daemon listener:', JSON.stringify({ pid: daemon.pid, host: '127.0.0.1', port, ownedByChild: true }));

    const zulipLog = join(tmpRoot, 'zulip.jsonl');
    const commands = join(tmpRoot, 'zulip-commands');
    const recipe = await recipeWith({ zulip: { kind: 'zulip' }, shell: { kind: 'shell' } });
    recipe.mcpServers!.zulip = { command: process.execPath, args: [FAKE_ZULIP], toolPrefix: 'zulip',
      enabledTools: ['send_message'], env: { FAKE_ZULIP_LOG: zulipLog, FAKE_ZULIP_COMMANDS: commands } };
    const SHELL_ENABLED = ['runCommand', 'tailLogs', 'sendInput', 'sendSignal'];
    recipe.mcpServers!.shell = { command: SHELL_NODE!, args: [join(SHELL_ROOT!, 'dist/src/mcp/mcp-stdio-server.js'), '--disable-screenshot'],
      toolPrefix: 'shell', enabledTools: SHELL_ENABLED,
      env: { SESSION_SERVER_TOKEN_FILE: tokenFile, SESSION_SERVER_HOST: '127.0.0.1', SESSION_SERVER_PORT: String(port) } };
    const registry = await loadExtensions(recipe);
    const servers = mergeRecipeServers(structuredClone(recipe.mcpServers!) as never, [])
      .map(s => (s.id === 'memory' ? { ...s, env: okfyEnv() } : { ...s, env: composeMcplChildEnv(s.env as Record<string, string>, 'UTC') })) as McplServerConfig[];
    const isolated = isolateWith(registry, recipe, servers, storeDir);
    expect(isolated.servers.map(s => `${s.id}:${s.toolPrefix}`)).toEqual(['zulip:zulip', 'shell:shell']);
    const model = recipe.agent.model!;
    const strategy = buildFrameworkStrategy(recipe, model, 'UTC', registry, 'PilotAgent') as BundleMemoryStrategy;
    const bundleMod = registry.modules[0]!.factory({ timeZone: 'UTC', storePath: storeDir, model, config: registry.modules[0]!.config, agentName: 'PilotAgent', denyTools: [], strategyFactory: () => buildFrameworkStrategy(recipe, model, 'UTC', registry, 'PilotAgent') }) as BundleMemoryModule;
    const spy = new CapturingProviderAdapter(new MockAdapter({
      responseQueue: ['Synthetic ordinary shell reply.'],
      defaultResponse: 'Acknowledged.',
    }));
    const history = new HistoryModule();
    const fw = await AgentFramework.create({
      storePath: storeDir, membrane: new Membrane(spy, extensionRequestHooks(registry)),
      agents: [{ ...withToolIsolation(buildFrameworkAgentConfig(recipe, 'PilotAgent', model, strategy), isolated), maxTokens: 100 }],
      modules: [bundleMod, history], mcplServers: isolated.servers,
    });
    frameworks.push(fw);
    bundleMod.setFramework(fw);
    const cm = fw.getAgent('PilotAgent')!.getContextManager();
    history.bind(cm);
    fw.start();
    const events = () => existsSync(zulipLog)
      ? readFileSync(zulipLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

    // Discovery: the stock frontend lists ten tools; only the literal four are offered.
    await waitFor('shell tools', () => fw.getAllTools().some(t => t.name === 'shell--runCommand'));
    const offered = fw.getAllTools().map(t => t.name);
    expect(offered.filter(n => n.startsWith('shell--')).sort()).toEqual(SHELL_ENABLED.map(n => 'shell--' + n).sort());
    expect(offered.filter(n => n.startsWith('memory--')).sort()).toEqual(MEMORY_OFFERED);
    await waitFor('grant', () => events().some(e => e.event === 'grant'));

    const command = "printf 'synthetic work file\\n' > work-note.txt && cat work-note.txt";
    spy.nextCalls = [
      { id: 'shell-run', name: 'shell--runCommand', input: { session: 'pilot-work', cwd: work, command, timeout: 15000 } },
      { id: 'shell-kill-all', name: 'shell--killAll', input: {} },
      { id: 'shell-screenshot', name: 'shell--takeScreenshot', input: { session: 'pilot-work', outputPath: join(work, 'x.png') } },
      { id: 'shell-spoof', name: 'shell--okfy_write', input: { concept_id: 'notes/x' } },
      { id: 'notes-read', name: 'memory--okfy_show', input: { concept_id: 'notes/decision' } },
      { id: 'write', name: 'memory--okfy_write', input: { concept_id: 'notes/x', content: 'x', expect_sha256: 'absent' } },
    ];
    appendFileSync(commands, 'incoming m-1 Synthetic ask: write the work note\n');
    await waitFor('ordinary reply', () => cm.getAllMessages().some(m =>
      m.participant === 'PilotAgent' && JSON.stringify(m.content).includes('Synthetic ordinary shell reply.')), 60000);
    await fw.runUntilIdle();
    const results = new Map(cm.getAllMessages().flatMap(m => m.content)
      .filter((b): b is Extract<typeof b, { type: 'tool_result' }> => b.type === 'tool_result')
      .map(b => [b.toolUseId, JSON.stringify(b)]));
    expect(results.get('shell-run')).toContain('synthetic work file');
    expect(readFileSync(join(work, 'work-note.txt'), 'utf8')).toBe('synthetic work file\n');
    for (const id of ['shell-kill-all', 'shell-screenshot', 'shell-spoof']) {
      expect(results.get(id)).toContain(`isn't allowed by this host's policy for the \\"shell\\" server, so the call didn't run`);
    }
    expect(existsSync(join(work, 'x.png'))).toBe(false);
    expect(results.get('notes-read')).toContain('Shared decision.');
    expect(results.get('write')).toContain('memory--okfy_write is not available to PilotAgent');
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('status', '--porcelain', '--untracked-files=all')).toBe('');
    const ordinaryReq = spy.streamRequests[0]!;
    expect(toolNames(ordinaryReq)).toEqual(expect.arrayContaining([...SHELL_ENABLED.map(n => 'shell--' + n), 'zulip--send_message', 'memory--okfy_show']));

    // Sanitized capture of the actual request tool surface (synthetic paths replaced, no token).
    const tools = ((ordinaryReq as { tools?: Array<Record<string, unknown>> }).tools ?? []).map(t => {
      const schema = (t.inputSchema ?? t.input_schema ?? t.parameters) as { properties?: Record<string, unknown> } | undefined;
      return { name: t.name, fields: Object.keys(t).sort(), params: Object.keys(schema?.properties ?? {}).sort() };
    });
    const capture = JSON.stringify({
      okfyPin: process.env.OKFY_PIN, shellPackage: JSON.parse(readFileSync(join(SHELL_ROOT!, 'package.json'), 'utf8')).version,
      admitted: isolated.servers.map(s => ({ id: s.id, toolPrefix: s.toolPrefix, enabledTools: s.enabledTools,
        disabledCapabilities: s.disabledCapabilities, toolHints: s.toolHints, env: Object.keys(s.env ?? {}).sort() })),
      denyToolsAtDispatch: isolated.denyToolsAtDispatch,
      ordinaryRequest: { tools },
      shellResult: results.get('shell-run'),
    }).split(tmpRoot).join('<tmp>').split(SHELL_ROOT!).join('<terminal-sessions>');
    expect(capture).not.toContain(token);
    console.info('Shell request capture:', capture);
  }, 180000);
});
