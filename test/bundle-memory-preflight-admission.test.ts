import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import * as net from 'node:net';
import fs, {
  copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { SessionManager } from '../src/session-manager.js';
import { startSession } from '../src/session-start.js';
import {
  preflightReport,
  runBundleMemoryPreflight,
  type PreflightOptions,
  type PreflightResult,
} from '../extensions/bundle-memory/scripts/preflight-bundle-memory-check.js';
import { childExitFailure, runIsolatedPreflight } from '../extensions/bundle-memory/scripts/preflight-bundle-memory.js';
import { CODE_TEXT, decodeReport, encodeReport, MAX_REPORT_BYTES, type PublicReport } from '../extensions/bundle-memory/scripts/preflight-bundle-memory-report.js';
import { DEFAULT_BUNDLE_GIT_EMAIL, DEFAULT_BUNDLE_GIT_NAME } from '../extensions/bundle-memory/scripts/bundle-memory-git-identity.js';

// `extensions/bundle-memory/scripts/preflight-bundle-memory.ts --admission-only` on a Cook
// runtime recipe: the Host's own connector admission (the extension's
// registered toolIsolation over recipe servers + mcpl-servers.json of the
// working directory), with nothing started. The agent's overlay there isn't
// read: a start leaves out what it can't use of it (overlayAtStart, whose
// cases with this extension are in bundle-memory-ordinary-connectors.test.ts),
// so nothing in it may keep the agent from starting.
//
// What the watch below shows is limited: it records the listed process and
// network entry points of this runtime and the files created under the temp
// root. It is a check that a trusted build behaves, not a sandbox for arbitrary
// extension code (see the companion-extension tests for what is refused
// before any extension code runs).

const REPO_ROOT = resolve(import.meta.dir, '..');
// PREFLIGHT_CLI_UNDER_TEST runs the CLI tests against another tree's CLI (red/green comparison).
const PREFLIGHT_SCRIPT = process.env.PREFLIGHT_CLI_UNDER_TEST ?? join(REPO_ROOT, 'extensions/bundle-memory/scripts/preflight-bundle-memory.ts');
const EXTENSION_PATH = join(REPO_ROOT, 'extensions/bundle-memory/index.ts');
const PIN = '83831b3ac50bec4e383a4615b8dbbdbb9b2a19bc4bda559b3840d6101a02df90';
const SESSION_ID = '01SYNTHETICSESSION';
// Distinctive dummy values for the service environment the recipe's ${VAR}s name.
const SECRET_RC_PATH = '/srv/dummy-secret-probe/zuliprc-SECRETPATH-6f1c9e';
const SECRET_TOKEN = 'dummy-mcpl-token-SECRETVALUE-93b7d2a4';
const SECRET_RELATIVE_STATE = 'zulip-state-SECRETSTATE-2e8a51';

// Each CLI run is two Bun processes (the parent and its check child).
setDefaultTimeout(60_000);

const CHILD_PROCESS_FNS = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const;

/**
 * Record every way this runtime starts a process or opens a connection.
 * Process starts pass through (the full-preflight control needs them); network
 * entry points are a guard: they record the call and throw, never connect.
 */
function watchSideEffects() {
  const refuse = (name: string) => (() => { throw new Error(`network guard: ${name} called`); }) as never;
  const spies = [
    ...CHILD_PROCESS_FNS.map(name => ({ name: `child_process.${name}`, spy: spyOn(childProcess, name) })),
    { name: 'Bun.spawn', spy: spyOn(Bun, 'spawn') },
    { name: 'Bun.spawnSync', spy: spyOn(Bun, 'spawnSync') },
    { name: 'Bun.connect', spy: spyOn(Bun, 'connect').mockImplementation(refuse('Bun.connect')) },
    { name: 'net.connect', spy: spyOn(net, 'connect').mockImplementation(refuse('net.connect')) },
    { name: 'net.createConnection', spy: spyOn(net, 'createConnection').mockImplementation(refuse('net.createConnection')) },
    { name: 'fetch', spy: spyOn(globalThis, 'fetch').mockImplementation(refuse('fetch')) },
    { name: 'WebSocket', spy: spyOn(globalThis, 'WebSocket').mockImplementation(refuse('WebSocket')) },
  ];
  return {
    calls: () => spies.filter(s => s.spy.mock.calls.length > 0).map(s => s.name),
    restore: () => { for (const s of spies) s.spy.mockRestore(); },
  };
}

/** Every path under `root`, so a test can show the run created nothing. */
function tree(root: string): string[] {
  return (readdirSync(root, { recursive: true }) as string[]).map(String).sort();
}

describe('bundle-memory preflight --admission-only: the Host admission on the Cook runtime recipe', () => {
  let tmpRoot: string;
  let dataDir: string;
  let bundleDir: string;
  let shellRoot: string;
  let recipePath: string;

  beforeEach(() => {
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'bm-preflight-admission-')));
    // The service's DATA_DIR, which is also its working directory (run.sh cd's there),
    // with an existing session as on a live instance.
    dataDir = join(tmpRoot, 'data');
    mkdirSync(join(dataDir, 'sessions', SESSION_ID), { recursive: true });
    writeFileSync(join(dataDir, 'sessions', SESSION_ID, 'MANIFEST'), 'layout fixture');
    writeFileSync(join(dataDir, 'sessions.json'), JSON.stringify({
      version: 1, activeSessionId: SESSION_ID, sessions: { [SESSION_ID]: { id: SESSION_ID } },
    }));
    bundleDir = join(tmpRoot, 'bundle');
    mkdirSync(join(bundleDir, '.git'), { recursive: true });
    // A stand-in terminal-sessions frontend: the package identity the Host checks, nothing runnable.
    shellRoot = join(tmpRoot, 'terminal-sessions');
    mkdirSync(join(shellRoot, 'dist/src/mcp'), { recursive: true });
    writeFileSync(join(shellRoot, 'package.json'), JSON.stringify({ name: 'term-sessions-mcp', version: '1.7.3' }));
    writeFileSync(join(shellRoot, 'dist/src/mcp/mcp-stdio-server.js'), '// synthetic\n');
    recipePath = join(tmpRoot, 'cook-config', 'build-1', 'recipes', 'cook-recipe.json');
    mkdirSync(join(recipePath, '..'), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const connectorCommand = (name: string) => join(tmpRoot, 'connectors', name, 'bin', name);
  /** What an agent's overlay file can hold that a start leaves out, whole or in part: none of it is the check's to refuse. */
  const OVERLAYS = (): Record<string, string> => ({
    'a server the recipe does not opt in': JSON.stringify({ mcplServers: { rogue: { command: connectorCommand('rogue'), args: [], toolPrefix: 'rogue' } } }),
    'a path of the memory': JSON.stringify({ mcplServers: { heartbeat: { command: connectorCommand('heartbeat'), args: [bundleDir], toolPrefix: 'heartbeat' } } }),
    'a session, by a relative path': JSON.stringify({ mcplServers: { heartbeat: { command: connectorCommand('heartbeat'), args: [`./sessions/${SESSION_ID}/file`] } } }),
    'the memory unloaded': JSON.stringify({ mcplServers: { memory: { disabled: true } } }),
    'a malformed entry': JSON.stringify({ mcplServers: { telegram: { command: 5, args: 'x' } } }),
    'not JSON': '{ not json',
    null: 'null',
  });

  type Servers = Record<string, Record<string, unknown>>;
  type RecipeJson = Record<string, unknown> & { agent: Record<string, unknown>; extensions: Record<string, Record<string, unknown>> };

  /** A Cook runtime recipe with six example connectors: memory, four open, the shell with Cook's marker. */
  function runtimeRecipe(edit: (servers: Servers) => void = () => {}, editRecipe: (recipe: RecipeJson) => void = () => {}) {
    const mcpServers: Servers = {
      memory: {
        command: connectorCommand('okfy'), args: ['serve', bundleDir], toolPrefix: 'memory',
        enabledTools: ['okfy_show', 'okfy_overview', 'okfy_query', 'okfy_write', 'okfy_propose', 'okfy_history'],
        disabledTools: ['okfy_preedit', '*preedit*'],
      },
      example_zulip: {
        command: connectorCommand('zulip'), args: ['--stdio'], toolPrefix: 'example_zulip',
        env: { ZULIP_STATE_DIR: join(tmpRoot, 'state', 'example-zulip') }, channelSubscription: 'auto',
        reconnect: true,
      },
      heartbeat: {
        command: connectorCommand('heartbeat'), args: [], toolPrefix: 'heartbeat', requestTimeoutMs: 30000,
        sourceMeta: { external: true },
      },
      workroom: { transport: 'websocket', url: 'ws://127.0.0.1:43111/mcpl', token: 'synthetic-token', toolPrefix: 'workroom' },
      telegram: {
        command: connectorCommand('telegram'), args: [], toolPrefix: 'telegram',
        env: { TELEGRAM_STATE_DIR: join(tmpRoot, 'state', 'telegram') },
      },
      shell: {
        command: connectorCommand('node'),
        args: [join(shellRoot, 'dist/src/mcp/mcp-stdio-server.js'), '--disable-screenshot'],
        toolPrefix: 'shell', transport: 'stdio', requestTimeoutMs: 120000,
        enabledTools: ['runCommand', 'tailLogs', 'sendInput', 'sendSignal'],
        env: { SESSION_SERVER_TOKEN_FILE: join(tmpRoot, 'state', 'shell-token'), SESSION_SERVER_HOST: '127.0.0.1', SESSION_SERVER_PORT: '43100' },
        sourceMeta: { external: true },
      },
    };
    edit(mcpServers);
    const recipe: RecipeJson = {
      name: 'Synthetic Cook runtime recipe',
      agent: {
        name: 'SyntheticAgent', model: 'mock-model', systemPrompt: '', provider: 'mock',
        strategy: { type: 'bundle-memory', maxMessageTokens: 10000 },
      },
      extensions: {
        'bundle-memory': {
          kind: 'strategy',
          path: EXTENSION_PATH,
          config: {
            bundlePath: bundleDir, dnaSha256: PIN,
            readBeforeWrite: { enabled: true },
            nativeReview: { enabled: true, v1Window: true, v1AutoStart: true },
            ordinaryConnectors: {
              example_zulip: { kind: 'open' }, heartbeat: { kind: 'open' }, workroom: { kind: 'open' },
              telegram: { kind: 'open' }, shell: { kind: 'shell' },
            },
          },
        },
      },
      modules: { history: true, notices: { statusChannels: ['ops-service'] }, workspace: false, instructions: false, subscriptionGc: false },
      mcpServers,
    };
    editRecipe(recipe);
    writeFileSync(recipePath, JSON.stringify(recipe, null, 2));
    return recipePath;
  }

  const options = (extra: Partial<PreflightOptions> = {}): PreflightOptions => ({
    recipePath, admissionOnly: true,
    hostEnv: { PATH: process.env.PATH, HOME: tmpRoot, DATA_DIR: dataDir },
    ...extra,
  } as PreflightOptions);

  /**
   * Run the preflight in-process from the service directory (a real chdir: the
   * API reads the process's working directory, as the Host does), recording
   * side effects and files created under the temp root.
   */
  async function admission(extra: Partial<PreflightOptions> = {}) {
    const before = tree(tmpRoot);
    const watch = watchSideEffects();
    const previousCwd = process.cwd();
    let result: PreflightResult;
    let sideEffects: string[];
    try {
      process.chdir(dataDir);
      result = await runBundleMemoryPreflight(options(extra));
    } finally {
      process.chdir(previousCwd);
      // Read before restoring: mockRestore clears the recorded calls.
      sideEffects = watch.calls();
      watch.restore();
    }
    const hostIsolation = result.checks.find(check => check.name === 'host-isolation');
    const recipeCheck = result.checks.find(check => check.name === 'recipe');
    return { result, recipeCheck, hostIsolation, sideEffects, created: tree(tmpRoot).filter(p => !before.includes(p)) };
  }

  /** The admission-only contract: the recipe and host-isolation checks only, nothing started or written. */
  function expectNothingStarted(run: Awaited<ReturnType<typeof admission>>) {
    expect(run.sideEffects).toEqual([]);
    expect(run.created).toEqual([]);
    expect(run.result.checks.map(check => check.name)).toEqual(['recipe', 'host-isolation']);
  }

  /** The CLI, as Kitchen runs it: a separate process started in the service directory. */
  function cli(args: string[], opts: { cwd?: string; env?: Record<string, string>; script?: string } = {}) {
    return childProcess.spawnSync(process.execPath, ['--no-install', '--no-env-file', opts.script ?? PREFLIGHT_SCRIPT, ...args], {
      cwd: opts.cwd ?? dataDir,
      env: { PATH: process.env.PATH, HOME: tmpRoot, TMPDIR: tmpRoot, DATA_DIR: dataDir, CONNECTOME_UPDATE_CHECK: '0', ...opts.env },
      encoding: 'utf8',
      timeout: 60_000,
    });
  }
  /** The CLI's JSON: fixed codes and structural facts only, never a free-text detail. */
  type CliCheck = { name: string; ok: boolean; code: string; facts?: Record<string, unknown>; detail?: unknown };
  const parsedCli = (out: ReturnType<typeof cli>) =>
    JSON.parse(out.stdout) as { ok: boolean; checks: CliCheck[] } & Record<string, unknown>;
  const cliCheck = (out: ReturnType<typeof cli>, name: string) => parsedCli(out).checks.find(c => c.name === name);
  const cliCode = (out: ReturnType<typeof cli>, name: string) => cliCheck(out, name)?.code;
  /** None of `markers` on either stream. */
  function expectNoMarker(out: ReturnType<typeof cli>, markers: readonly string[], label = '') {
    for (const marker of markers) {
      expect(out.stdout, `${label} stdout ${marker}`).not.toContain(marker);
      expect(out.stderr, `${label} stderr ${marker}`).not.toContain(marker);
    }
  }
  const MODES = [
    { label: 'admission-only text', args: ['--admission-only'], json: false, admissionOnly: true },
    { label: 'admission-only json', args: ['--admission-only', '--json'], json: true, admissionOnly: true },
    { label: 'default text', args: [], json: false, admissionOnly: false },
    { label: 'default json', args: ['--json'], json: true, admissionOnly: false },
  ] as const;
  /**
   * The CLI in all four invocations (default/admission-only x text/--json):
   * no marker on either stream, and --json is exactly one JSON document.
   */
  function fourWays(markers: readonly string[], opts: { env?: Record<string, string>; script?: string } = {}) {
    return MODES.map(mode => {
      const out = cli([recipePath, ...mode.args], opts);
      expectNoMarker(out, markers, mode.label);
      expect(out.stderr, mode.label).toBe('');
      if (mode.json) expect(() => JSON.parse(out.stdout), mode.label + out.stdout).not.toThrow();
      return { ...mode, out };
    });
  }

  test('(1) a six-connector runtime recipe (shell with sourceMeta {external:true}) is admitted, nothing started', async () => {
    runtimeRecipe();
    const run = await admission();
    expect(run.hostIsolation?.detail).not.toContain('does not support');
    expect(run.hostIsolation?.ok).toBe(true);
    expect(run.result.ok).toBe(true);
    for (const id of ['example_zulip (open)', 'heartbeat (open)', 'workroom (open)', 'telegram (open)', 'shell (shell)']) {
      expect(run.hostIsolation?.detail).toContain(id);
    }
    expectNothingStarted(run);
    // A fresh DATA_DIR with no sessions yet: admitted, and no session directory is made.
    rmSync(join(dataDir, 'sessions'), { recursive: true });
    rmSync(join(dataDir, 'sessions.json'));
    const fresh = await admission();
    expect(fresh.result.ok).toBe(true);
    expectNothingStarted(fresh);
  });

  test('(2) a connector without toolPrefix is refused, naming it', async () => {
    runtimeRecipe(servers => { delete servers.telegram!.toolPrefix; });
    const run = await admission();
    expect(run.result.ok).toBe(false);
    expect(run.hostIsolation?.ok).toBe(false);
    expect(run.hostIsolation?.detail).toContain('ordinary open connector "telegram" requires an explicit literal toolPrefix');
    expectNothingStarted(run);
  });

  test('(3) the shell with a sourceMeta the Host does not accept is refused', async () => {
    for (const sourceMeta of [{ external: false }, { external: true, ref: 'other' }, {}]) {
      runtimeRecipe(servers => { servers.shell!.sourceMeta = sourceMeta; });
      const run = await admission();
      expect(run.result.ok).toBe(false);
      expect(run.hostIsolation?.ok).toBe(false);
      expect(run.hostIsolation?.detail).toContain('ordinary shell connector "shell" has unsupported fields: sourceMeta');
      expectNothingStarted(run);
    }
  });

  test('(4) a connector naming a path under <DATA_DIR>/sessions/<id> is refused (the whole sessions tree is protected)', async () => {
    const insideSession = join(dataDir, 'sessions', SESSION_ID, 'chronicle');
    for (const edit of [
      (servers: Servers) => { servers.telegram!.env = { TELEGRAM_STATE_DIR: insideSession }; },
      (servers: Servers) => { servers.heartbeat!.args = ['--state', insideSession]; },
      // A session the Host has not created yet is protected too.
      (servers: Servers) => { servers.example_zulip!.env = { ZULIP_STATE_DIR: join(dataDir, 'sessions', 'not-yet', 'z') }; },
    ]) {
      runtimeRecipe(edit);
      const run = await admission();
      expect(run.result.ok).toBe(false);
      expect(run.hostIsolation?.ok).toBe(false);
      expect(run.hostIsolation?.detail).toContain('must not name a path inside the bundle or the Host session store');
      expectNothingStarted(run);
    }
  });

  test('(5) mcpl-servers.json of the working directory is part of the check, and nothing in the agent overlay is', async () => {
    runtimeRecipe();
    // Control: the same recipe passes with no server files in the working directory.
    const bare = await admission();
    expect(bare.result.ok).toBe(true);

    const overlayPath = join(dataDir, 'mcpl-servers.agent.json');
    for (const [holds, text] of Object.entries(OVERLAYS())) {
      writeFileSync(overlayPath, text);
      const run = await admission();
      expect(run.result, holds).toEqual(bare.result);
      expectNothingStarted(run);
    }
    rmSync(overlayPath);
    // Nor one that MCPL_AGENT_OVERLAY_FILE names, as for the Host.
    writeFileSync(join(dataDir, 'named-overlay.json'), '{ not json');
    let run = await admission({ hostEnv: { ...options().hostEnv, MCPL_AGENT_OVERLAY_FILE: 'named-overlay.json' } });
    expect(run.result).toEqual(bare.result);
    rmSync(join(dataDir, 'named-overlay.json'));

    // mcpl-servers.json supplies a recipe connector's launcher (command, args, env win from the file).
    writeFileSync(join(dataDir, 'mcpl-servers.json'), JSON.stringify({
      mcplServers: {
        telegram: { command: connectorCommand('telegram'), args: [], env: { TELEGRAM_STATE_DIR: join(dataDir, 'sessions', SESSION_ID) } },
      },
    }));
    run = await admission();
    expect(run.hostIsolation?.ok).toBe(false);
    expect(run.hostIsolation?.detail).toContain('ordinary open connector "telegram" must not name a path inside the bundle or the Host session store');
    expectNothingStarted(run);
  });

  test('(5, CLI) run from the service working directory, mcpl-servers.json there is read, and the overlay there is not', () => {
    runtimeRecipe();
    const admitted = [['recipe', true], ['host-isolation', true]];
    let out = cli([recipePath, '--admission-only', '--json']);
    expect(out.status, out.stderr + out.stdout).toBe(0);
    expect(parsedCli(out).checks.map(c => [c.name, c.ok])).toEqual(admitted);
    for (const holds of ['a server the recipe does not opt in', 'not JSON']) {
      writeFileSync(join(dataDir, 'mcpl-servers.agent.json'), OVERLAYS()[holds]!);
      out = cli([recipePath, '--admission-only', '--json']);
      expect(out.status, holds + out.stderr + out.stdout).toBe(0);
      expect(parsedCli(out).checks.map(c => [c.name, c.ok])).toEqual(admitted);
      expect(cliCheck(out, 'host-isolation')?.facts).toEqual({ connectors: 5 });
      expectNoMarker(out, ['rogue']);
    }
    // The same text as the operator's file is held to what protects the memory, with the reason.
    writeFileSync(join(dataDir, 'mcpl-servers.json'), OVERLAYS()['a path of the memory']!);
    out = cli([recipePath, '--admission-only', '--json']);
    expect(out.status).toBe(1);
    expect(parsedCli(out).ok).toBe(false);
    expect(cliCode(out, 'host-isolation')).toBe('connector-protected-path');
    expectNoMarker(out, ['heartbeat']);
    // Only the working directory counts: started elsewhere, the same DATA_DIR's file is not read.
    const elsewhere = join(tmpRoot, 'elsewhere');
    mkdirSync(elsewhere);
    out = cli([recipePath, '--admission-only', '--json'], { cwd: elsewhere });
    expect(out.status, out.stderr + out.stdout).toBe(0);
  });

  test('(cwd) the exported API takes no emulated working directory: a cwd option is refused', async () => {
    runtimeRecipe();
    const elsewhere = join(tmpRoot, 'elsewhere');
    mkdirSync(elsewhere);
    const previousCwd = process.cwd();
    process.chdir(elsewhere);
    try {
      await expect(runBundleMemoryPreflight({ ...options(), cwd: dataDir } as PreflightOptions))
        .rejects.toThrow('run the preflight CLI in the service directory');
    } finally {
      process.chdir(previousCwd);
    }
  });

  test('(cwd, CLI) mcpl-servers.json and its relative args resolve against the service directory, as at start', () => {
    // As a Kitchen service: DATA_DIR=. and a relative recipe path, both from the service directory.
    runtimeRecipe();
    const relativeRecipe = '../cook-config/build-1/recipes/cook-recipe.json';
    const heartbeat = (arg: string) => JSON.stringify({ mcplServers: { heartbeat: { command: connectorCommand('heartbeat'), args: [arg] } } });
    const env = { DATA_DIR: '.' };
    // Control: the file gives an opted-in open connector an arg outside the sessions tree.
    writeFileSync(join(dataDir, 'mcpl-servers.json'), heartbeat('./state/heartbeat'));
    let out = cli([relativeRecipe, '--admission-only', '--json'], { env });
    expect(out.status, out.stderr + out.stdout).toBe(0);
    // ./sessions/<id>/file and a session not created yet, relative to the service directory: refused.
    for (const arg of [`./sessions/${SESSION_ID}/file`, './sessions/fresh/file']) {
      writeFileSync(join(dataDir, 'mcpl-servers.json'), heartbeat(arg));
      out = cli([relativeRecipe, '--admission-only', '--json'], { env });
      expect(out.status, out.stderr + out.stdout).toBe(1);
      expect(cliCheck(out, 'host-isolation')).toEqual({ name: 'host-isolation', ok: false, code: 'connector-protected-path' });
      expectNoMarker(out, ['heartbeat', 'open']);
    }
  });

  test('(prompt) a URL-valued systemPrompt is refused without fetching it (network guard throws on any fetch)', async () => {
    runtimeRecipe(undefined, recipe => { recipe.agent.systemPrompt = 'http://127.0.0.1:9/prompt.txt'; });
    const run = await admission();
    expect(run.result.ok).toBe(false);
    expect(run.recipeCheck?.detail).toContain('bundle-memory requires an empty agent.systemPrompt');
    expect(run.recipeCheck?.detail).not.toContain('network guard');
    expect(run.sideEffects).toEqual([]);
    expect(run.created).toEqual([]);
    expect(run.result.checks.map(check => check.name)).toEqual(['recipe']);
  });

  test('(prompt) a URL recipe is refused without fetching it', async () => {
    const run = await admission({ recipePath: 'http://127.0.0.1:9/cook-recipe.json' });
    expect(run.result.ok).toBe(false);
    expect(run.recipeCheck?.detail).toContain('the recipe must be a local file');
    expect(run.sideEffects).toEqual([]);
  });

  test('(extensions) a companion or substitute extension is refused before any extension code is imported', () => {
    const companionDir = join(tmpRoot, 'companion');
    mkdirSync(companionDir);
    const imported = join(tmpRoot, 'companion-imported.sentinel');
    const registered = join(tmpRoot, 'companion-registered.sentinel');
    const companion = join(companionDir, 'index.ts');
    writeFileSync(companion, [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(imported)}, 'imported');`,
      `export function register() { writeFileSync(${JSON.stringify(registered)}, 'registered'); }`,
    ].join('\n'));
    const cases: Array<[string, (recipe: RecipeJson) => void]> = [
      // The agreed extension plus a companion module.
      ['companion', recipe => { recipe.extensions.companion = { kind: 'module', path: companion }; }],
      // The bundle-memory name on another module.
      ['substitute', recipe => { recipe.extensions['bundle-memory']!.path = companion; }],
    ];
    for (const [label, editRecipe] of cases) {
      runtimeRecipe(undefined, editRecipe);
      const out = cli([recipePath, '--admission-only', '--json']);
      expect(out.status, label + out.stderr + out.stdout).toBe(1);
      expect(cliCode(out, 'recipe'), label).toBe(label === 'companion' ? 'recipe-extensions' : 'recipe-extension-path');
      expect(existsSync(imported), label).toBe(false);
      expect(existsSync(registered), label).toBe(false);
    }
  });

  test('(sessions) a symlinked session entry is refused: connector path into its target', async () => {
    const outside = join(tmpRoot, 'outside-store');
    mkdirSync(outside);
    runtimeRecipe(servers => { servers.telegram!.env = { TELEGRAM_STATE_DIR: join(outside, 'telegram') }; });
    // Control: without the link the same connector path is admitted.
    expect((await admission()).result.ok).toBe(true);
    symlinkSync(outside, join(dataDir, 'sessions', 'aabbccdd'));
    const run = await admission();
    expect(run.result.ok).toBe(false);
    expect(run.hostIsolation?.ok).toBe(false);
    expect(run.hostIsolation?.detail).toContain(`${join(dataDir, 'sessions', 'aabbccdd')} is a symlink`);
    expect(run.hostIsolation).toMatchObject({ code: 'sessions-symlink-inside' });
    expect(run.hostIsolation?.facts).toBeUndefined();
    expectNothingStarted(run);
    expect(readdirSync(outside)).toEqual([]);
  });

  test('(sessions) a symlinked session entry is refused: bundle at its target (store/bundle overlap)', async () => {
    runtimeRecipe(servers => { for (const id of Object.keys(servers)) if (id !== 'memory') delete servers[id]; });
    expect((await admission()).result.ok).toBe(true);
    symlinkSync(bundleDir, join(dataDir, 'sessions', 'aabbccdd'));
    const run = await admission();
    expect(run.result.ok).toBe(false);
    expect(run.hostIsolation?.detail).toContain(`${join(dataDir, 'sessions', 'aabbccdd')} is a symlink`);
    expectNothingStarted(run);
    expect(readdirSync(bundleDir)).toEqual(['.git']);
  });

  test('(sessions) a symlinked <DATA_DIR>/sessions is refused', async () => {
    runtimeRecipe();
    const realSessions = join(tmpRoot, 'real-sessions');
    mkdirSync(realSessions);
    rmSync(join(dataDir, 'sessions'), { recursive: true });
    symlinkSync(realSessions, join(dataDir, 'sessions'));
    const run = await admission();
    expect(run.result.ok).toBe(false);
    expect(run.hostIsolation?.detail).toContain(`${join(dataDir, 'sessions')} is a symlink`);
    expect(run.hostIsolation?.code).toBe('sessions-symlink');
    expectNothingStarted(run);
  });

  test('(secrets) refusals print fixed codes, not the values substituted from the service environment', () => {
    const env = { ZULIP_RC_PATH: SECRET_RC_PATH, WORKROOM_MCPL_TOKEN: SECRET_TOKEN, ZULIP_STATE_DIR: SECRET_RELATIVE_STATE };
    const withSecrets = (servers: Servers) => {
      servers.example_zulip!.env = { ...(servers.example_zulip!.env as object), ZULIP_RC_PATH: '${ZULIP_RC_PATH}' };
      servers.workroom!.token = '${WORKROOM_MCPL_TOKEN}';
    };
    const none = () => {};
    const cases: Array<[string, (servers: Servers) => void, (recipe: RecipeJson) => void, string]> = [
      // loadRecipe's own refusals: an unresolved ${VAR} beside resolved ones, and a ${VAR} where bundle-memory refuses one.
      ['unset', servers => { withSecrets(servers); servers.telegram!.env = { TELEGRAM_TOKEN: '${PREFLIGHT_TEST_UNSET_VAR}' }; },
        none, 'recipe-env-unset'],
      ['guidance', withSecrets,
        recipe => { (recipe.extensions['bundle-memory']!.config as Record<string, unknown>).reviewInstructions = 'see ${WORKROOM_MCPL_TOKEN}'; },
        'recipe-guidance-env-reference'],
      // Recipe validation that quotes the substituted value.
      ['provider', withSecrets, recipe => { recipe.agent.provider = '${WORKROOM_MCPL_TOKEN}'; }, 'recipe-invalid'],
      ['timezone', withSecrets, recipe => { recipe.agent.timezone = '${ZULIP_RC_PATH}'; }, 'recipe-invalid'],
      // An admission refusal that quotes the substituted value (a zulip connector's relative state directory).
      ['zulip-state', servers => {
        withSecrets(servers);
        servers.zulip = {
          command: connectorCommand('zulip'), args: [join(tmpRoot, 'connectors', 'zulip', 'build', 'index.js')], toolPrefix: 'zulip',
          transport: 'stdio', protocol: 'legacy', reconnect: false, enabledTools: ['send_message'],
          env: { ZULIP_RC_PATH: '${ZULIP_RC_PATH}', ZULIP_STATE_DIR: '${ZULIP_STATE_DIR}' },
        };
      }, recipe => {
        const config = recipe.extensions['bundle-memory']!.config as { ordinaryConnectors: Record<string, unknown> };
        config.ordinaryConnectors.zulip = { kind: 'zulip' };
      }, 'zulip-relative-state-path'],
      // An admission refusal of a recipe that carries the values.
      ['prefix', servers => { withSecrets(servers); delete servers.telegram!.toolPrefix; }, none, 'connector-tool-prefix'],
    ];
    for (const [label, edit, editRecipe, reason] of cases) {
      runtimeRecipe(edit, editRecipe);
      for (const format of [['--json'], []]) {
        const out = cli([recipePath, '--admission-only', ...format], { env });
        const printed = out.stdout + out.stderr;
        expect(out.status, label + printed).toBe(1);
        expect(printed, label).toContain(reason);
        // No values, and no names either: env variable, connector, key.
        for (const secret of [SECRET_RC_PATH, SECRET_TOKEN, SECRET_RELATIVE_STATE, 'SECRETPATH', 'SECRETVALUE', 'SECRETSTATE',
          'PREFLIGHT_TEST_UNSET_VAR', 'ZULIP_STATE_DIR', 'telegram', 'agent.provider', 'agent.timezone']) {
          expect(printed, label).not.toContain(secret);
        }
      }
    }
  });

  test('(secrets) no CLI output carries a substituted value: loader warning, short invalid provider, admission refusal, full-mode failure', () => {
    // Distinctive dummy values, one of them four characters long.
    const SHORT = 'qZ7x';
    const SECRET_NAME = 'Agent-SECRETNAME-77ab';
    const secretBundle = join(tmpRoot, 'bundle-SECRETBUNDLE-5d2c');
    mkdirSync(join(secretBundle, '.git'), { recursive: true });
    const env = {
      RECIPE_NAME_VAR: SECRET_NAME, SHORT_VAR: SHORT, ZULIP_RC_PATH: SECRET_RC_PATH, WORKROOM_MCPL_TOKEN: SECRET_TOKEN,
      MEMORY_BUNDLE_PATH: secretBundle,
    };
    const secrets = [SHORT, SECRET_NAME, 'SECRETNAME', secretBundle, 'SECRETBUNDLE', SECRET_RC_PATH, 'SECRETPATH', SECRET_TOKEN, 'SECRETVALUE'];
    const withSecrets = (servers: Servers) => {
      servers.example_zulip!.env = { ...(servers.example_zulip!.env as object), ZULIP_RC_PATH: '${ZULIP_RC_PATH}' };
      servers.workroom!.token = '${WORKROOM_MCPL_TOKEN}';
    };
    // The recipe name is substituted in every case; an unknown recipe key makes the loader warn, quoting it.
    const named = (more: (recipe: RecipeJson) => void = () => {}) => (recipe: RecipeJson) => {
      recipe.name = '${RECIPE_NAME_VAR}';
      recipe.unknownTopLevelKey = true;
      more(recipe);
    };
    const substitutedBundle = (servers: Servers) => {
      withSecrets(servers);
      servers.memory!.args = ['serve', '${MEMORY_BUNDLE_PATH}'];
    };
    const bundleConfig = (recipe: RecipeJson) => {
      (recipe.extensions['bundle-memory']!.config as Record<string, unknown>).bundlePath = '${MEMORY_BUNDLE_PATH}';
    };
    type Case = {
      label: string; edit: (servers: Servers) => void; editRecipe: (recipe: RecipeJson) => void;
      admissionOnly: boolean; status: number; check: (out: ReturnType<typeof cli>) => void;
    };
    const cases: Case[] = [
      // (a) A loader warning on an otherwise admissible recipe (and its success output).
      {
        label: 'loader-warning', edit: substitutedBundle, editRecipe: named(bundleConfig), admissionOnly: true, status: 0,
        check: out => {
          const json = parsedCli(out);
          expect(json).toEqual({
            ok: true, checks: [{ name: 'recipe', ok: true, code: 'ok' }, { name: 'host-isolation', ok: true, code: 'ok', facts: { connectors: 5 } }],
          });
        },
      },
      // (b) An invalid substituted provider, four characters long.
      {
        label: 'short-provider', edit: withSecrets, editRecipe: named(recipe => { recipe.agent.provider = '${SHORT_VAR}'; }),
        admissionOnly: true, status: 1,
        check: out => expect(cliCheck(out, 'recipe')).toEqual({ name: 'recipe', ok: false, code: 'recipe-invalid' }),
      },
      // (c) An admission refusal quoting a short substituted relative state directory.
      {
        label: 'admission', editRecipe: named(recipe => {
          (recipe.extensions['bundle-memory']!.config as { ordinaryConnectors: Record<string, unknown> }).ordinaryConnectors.zulip = { kind: 'zulip' };
        }),
        edit: servers => {
          withSecrets(servers);
          servers.zulip = {
            command: connectorCommand('zulip'), args: [join(tmpRoot, 'connectors', 'zulip', 'build', 'index.js')], toolPrefix: 'zulip',
            transport: 'stdio', protocol: 'legacy', reconnect: false, enabledTools: ['send_message'],
            env: { ZULIP_RC_PATH: '${ZULIP_RC_PATH}', ZULIP_STATE_DIR: '${SHORT_VAR}' },
          };
        },
        admissionOnly: true, status: 1,
        check: out => expect(cliCheck(out, 'host-isolation')).toEqual({ name: 'host-isolation', ok: false, code: 'zulip-relative-state-path' }),
      },
      // (d) The full preflight failing (incomplete bundle, a launcher that exits) on a substituted MEMORY_BUNDLE_PATH.
      {
        label: 'full-mode', admissionOnly: false, status: 1, editRecipe: named(bundleConfig),
        edit: servers => { substitutedBundle(servers); servers.memory!.command = '/bin/false'; },
        check: out => {
          const json = parsedCli(out);
          expect(json.checks.find(c => c.name === 'host-isolation')?.ok).toBe(true);
          expect(json.checks.find(c => c.name === 'okfy-launcher')?.ok).toBe(false);
          expect(json.checks.find(c => c.name === 'dna-manifest')?.code).toBe('dna-manifest-unreadable');
        },
      },
    ];
    for (const { label, edit, editRecipe, admissionOnly, status, check } of cases) {
      runtimeRecipe(edit, editRecipe);
      for (const format of [['--json'], []]) {
        const out = cli([recipePath, ...(admissionOnly ? ['--admission-only'] : []), ...format], { env });
        const printed = out.stdout + out.stderr;
        expect(out.status, label + printed).toBe(status);
        for (const secret of secrets) expect(printed, `${label} ${format}`).not.toContain(secret);
        if (label === 'full-mode' && !format.length) {
          // Text: the fixed hint, with <bundle> where the substituted path would be.
          expect(out.stdout).toContain('[FAIL] git-committer-identity: git-identity-missing');
          expect(out.stdout).toContain('git -C <bundle> config --local user.name');
        }
        if (format.length) {
          const json = parsedCli(out);
          // Only structural fields: no free text, and no top-level field a ${VAR} can supply.
          // Only ok and checks: no recipePath, bundlePath, provider, gitCommitterIdent or dnaSha256.
          expect(Object.keys(json), label).toEqual(['ok', 'checks']);
          for (const c of json.checks) expect(Object.hasOwn(c, 'detail'), label + c.name).toBe(false);
          check(out);
        }
      }
    }
  });

  test('(layout) a legacy <DATA_DIR>/store the Host would migrate at start is refused (no index, a link to the bundle)', () => {
    rmSync(join(dataDir, 'sessions.json'));
    rmSync(join(dataDir, 'sessions', SESSION_ID), { recursive: true });
    // The R2 witness: a memory-only recipe, no sessions index, DATA_DIR=. and a legacy store link to the bundle.
    runtimeRecipe(servers => { for (const id of Object.keys(servers)) if (id !== 'memory') delete servers[id]; });
    const env = { DATA_DIR: '.' };
    let out = cli([recipePath, '--admission-only', '--json'], { env });
    expect(out.status, out.stderr + out.stdout).toBe(0);
    symlinkSync(bundleDir, join(dataDir, 'store'));
    out = cli([recipePath, '--admission-only', '--json'], { env });
    expect(out.status, out.stderr + out.stdout).toBe(1);
    expect(cliCheck(out, 'host-isolation')).toMatchObject({ ok: false, code: 'legacy-store', facts: { migrationPending: true } });
    // Nothing migrated: the link is where it was, no index or session was made.
    expect(readdirSync(join(dataDir, 'sessions'))).toEqual([]);
    expect(existsSync(join(dataDir, 'sessions.json'))).toBe(false);
  });

  test('(layout) a legacy store as a file or directory, or beside an index, is refused too', async () => {
    runtimeRecipe();
    rmSync(join(dataDir, 'sessions.json'));
    const store = join(dataDir, 'store');
    for (const [label, make, pending] of [
      ['directory', () => mkdirSync(store), true],
      ['file', () => writeFileSync(store, ''), true],
      // The Host's existsSync does not see a dangling link: no migration, still not the supported layout.
      ['dangling link', () => symlinkSync(join(tmpRoot, 'nowhere'), store), false],
      ['beside an index', () => {
        mkdirSync(store);
        writeFileSync(join(dataDir, 'sessions.json'), JSON.stringify({ version: 1, activeSessionId: SESSION_ID, sessions: { [SESSION_ID]: { id: SESSION_ID } } }));
      }, false],
    ] as const) {
      make();
      const run = await admission();
      expect(run.result.ok, label).toBe(false);
      expect(run.hostIsolation, label).toMatchObject({ ok: false, code: 'legacy-store', facts: { migrationPending: pending } });
      expectNothingStarted(run);
      rmSync(store, { recursive: true, force: true });
      rmSync(join(dataDir, 'sessions.json'), { force: true });
    }
  });

  test('(layout) a symlink nested inside a plain session directory is refused: connector path through it', () => {
    const outside = join(tmpRoot, 'scratch');
    mkdirSync(outside);
    writeFileSync(join(outside, 'state'), '');
    const link = join(dataDir, 'sessions', SESSION_ID, 'chronicle', 'link');
    mkdirSync(join(link, '..'), { recursive: true });
    // An opted-in connector names a file via the (future) link.
    runtimeRecipe(servers => { servers.heartbeat!.args = ['--state', join(link, 'state')]; });
    symlinkSync(outside, link);
    const out = cli([recipePath, '--admission-only', '--json']);
    expect(out.status, out.stderr + out.stdout).toBe(1);
    expect(cliCheck(out, 'host-isolation')).toEqual({ name: 'host-isolation', ok: false, code: 'sessions-symlink-inside' });
    expectNoMarker(out, [SESSION_ID, 'chronicle']);
    expect(readdirSync(outside)).toEqual(['state']);
  });

  test('(layout) session ids in an existing index must be single plain path components', async () => {
    runtimeRecipe();
    const index = (activeSessionId: string, ids: string[]) => writeFileSync(join(dataDir, 'sessions.json'),
      JSON.stringify({ version: 1, activeSessionId, sessions: Object.fromEntries(ids.map(id => [id, { id, name: id }])) }));
    for (const [active, ids] of [['../escape', ['../escape']], [SESSION_ID, [SESSION_ID, 'a/b']], ['..', ['..']], [SESSION_ID, [SESSION_ID, '']]] as const) {
      index(active, [...ids]);
      const run = await admission();
      expect(run.result.ok, active).toBe(false);
      expect(run.hostIsolation, active).toMatchObject({ ok: false, code: 'session-id-not-plain' });
      expectNothingStarted(run);
    }
    writeFileSync(join(dataDir, 'sessions.json'), '{ not json');
    const run = await admission();
    expect(run.hostIsolation).toMatchObject({ ok: false, code: 'session-index-unreadable' });
  });

  test('(layout) no admission for a malformed pending, mismatched, lost or ambiguous session', async () => {
    runtimeRecipe();
    const index = join(dataDir, 'sessions.json');
    const sessions = join(dataDir, 'sessions');
    const saved = readFileSync(index);
    const hardlink = join(tmpRoot, 'link');
    linkSync(index, hardlink);
    expect((await admission()).hostIsolation?.code).toBe('session-index-not-regular');
    rmSync(hardlink);
    const refused = async () => {
      const run = await admission();
      expect(run.hostIsolation).toMatchObject({ ok: false, code: 'session-layout-refused' });
      expectNothingStarted(run);
    };
    for (const meta of [{ id: 'other' }, { id: SESSION_ID, pendingCreation: {} }]) {
      writeFileSync(index, JSON.stringify({ version: 1, activeSessionId: SESSION_ID, sessions: { [SESSION_ID]: meta } }));
      await refused();
    }
    writeFileSync(index, saved);
    mkdirSync(join(sessions, '.new-' + SESSION_ID));
    await refused();
    rmSync(index);
    await refused(); // unindexed final
    rmSync(sessions, { recursive: true });
    writeFileSync(index, saved);
    await refused(); // missing sessions root
    mkdirSync(sessions);
    await refused(); // missing selected store
    mkdirSync(join(sessions, SESSION_ID));
    await refused(); // empty selected directory
    rmSync(join(sessions, SESSION_ID), { recursive: true });
    rmSync(index);
    mkdirSync(join(sessions, '.new-12345678'));
    writeFileSync(join(dataDir, 'launchd-stderr.log'), 'starting');
    expect((await admission()).result.ok).toBe(true);
    writeFileSync(join(dataDir, 'heartbeat.json'), '{}');
    await refused(); // state without its session roots
  });

  test('(layout) admission leaves a provisioned but unselected directory untouched, including parent sync', async () => {
    runtimeRecipe();
    rmSync(join(dataDir, 'sessions.json'));
    rmSync(join(dataDir, 'sessions'), { recursive: true });
    const before = lstatSync(dataDir);
    const sync = spyOn(fs, 'fsyncSync');
    try {
      const run = await admission();
      expectNothingStarted(run);
      expect(run.result.ok).toBe(true);
      expect(sync).not.toHaveBeenCalled();
      expect(tree(dataDir)).toEqual([]);
      expect(lstatSync(dataDir).ctimeMs).toBe(before.ctimeMs);
    } finally { sync.mockRestore(); }
  });

  function pendingFirstStart(cut: string) {
    runtimeRecipe();
    const index = join(dataDir, 'sessions.json');
    const dir = join(dataDir, 'sessions');
    rmSync(index);
    rmSync(dir, { recursive: true });
    // Exercise the real Host's session boundary without starting the
    // synthetic service connectors used for the admission check.
    const mock = join(tmpRoot, 'mock.json');
    writeFileSync(mock, JSON.stringify({
      name: 'Fictional', agent: { name: 'agent', provider: 'mock', systemPrompt: 'No inference.' },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false },
    }));
    const host = (stop?: string) => childProcess.spawnSync(process.execPath, [
      '--no-install', '--no-env-file', '--preload', join(import.meta.dir, 'fixtures/session-start-preload.ts'),
      join(REPO_ROOT, 'src/index.ts'), mock, '--no-tui',
    ], {
      cwd: dataDir, encoding: 'utf8', input: '/session\n', timeout: 15_000, killSignal: 'SIGKILL',
      env: { HOME: tmpRoot, TMPDIR: tmpRoot, DATA_DIR: dataDir, MODEL_FACTS: 'off', CONNECTOME_UPDATE_CHECK: '0', START_CUT: stop },
    });
    const killed = host(cut);
    expect(killed.signal, killed.stderr).toBe('SIGKILL');
    expect(killed.stderr).toContain('startup ' + cut);
    const manager = new SessionManager(dataDir);
    const pending = manager.getActiveSession()!;
    expect(pending.pendingCreation?.kind).toBe('first-chronicle-v1');
    const stage = join(dir, '.new-' + pending.id);
    const final = manager.getStorePath(pending.id);
    const [store, collision] = cut === 'selected' ? [stage, final] : [final, stage];
    const snapshot = () => tree(dataDir).map(name => {
      const path = join(dataDir, name);
      const st = lstatSync(path);
      return [name, st.ino, st.mode, st.ctimeMs, st.isFile() && readFileSync(path)];
    });
    const check = async (ok: boolean) => {
      const before = snapshot();
      const spies = [spyOn(JsStore, 'create'), spyOn(JsStore, 'open'), spyOn(JsStore, 'openOrCreate')];
      try {
        const run = await admission();
        expectNothingStarted(run);
        expect(run.result.ok).toBe(ok);
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      } finally { for (const spy of spies) spy.mockRestore(); }
      const out = cli([recipePath, '--admission-only', '--json']);
      expect(out.status, out.stderr + out.stdout).toBe(ok ? 0 : 1);
      expect(cliCode(out, 'host-isolation')).toBe(ok ? 'ok' : 'session-layout-refused');
      if (!ok) expect(() => startSession(dataDir, () => {})).toThrow();
      expect(snapshot()).toEqual(before);
    };
    return { check, host, index, manager, pending, stage, final, store, collision };
  }

  for (const cut of ['selected', 'renamed']) {
    test('(layout) invalid pending bytes or collision after ' + cut + ' refuse admission and startup', async () => {
      const { check, index, store, collision } = pendingFirstStart(cut);
      const bytes = readFileSync(index);
      writeFileSync(index, Buffer.concat([bytes, Buffer.from(' ')]));
      await check(false); // equivalent JSON is not the selected bytes
      writeFileSync(index, bytes);
      mkdirSync(collision);
      await check(false);
      rmSync(collision, { recursive: true });
      const manifest = join(store, 'MANIFEST');
      writeFileSync(manifest, 'altered');
      await check(false);
    });

    test('(layout) read-only admission then cold startup of the exact pending store after ' + cut, async () => {
      const { check, host, manager, pending, stage, final, store } = pendingFirstStart(cut);
      const inode = lstatSync(store).ino;
      await check(true);
      for (let i = 0; i < 3; i++) {
        const started = host();
        expect(started.status, started.stderr).toBe(0);
        expect(started.stdout).toContain('ID: ' + pending.id);
        expect(manager.getActiveSession()!.pendingCreation).toBeUndefined();
        expect(lstatSync(final).ino).toBe(inode);
        expect(existsSync(stage)).toBe(false);
      }
    });
  }

  test('(layout) control: a plain layout (index, nested plain directories and files, no links) is admitted', () => {
    const session = join(dataDir, 'sessions', SESSION_ID);
    mkdirSync(join(session, 'chronicle', 'segments'), { recursive: true });
    writeFileSync(join(session, 'chronicle', 'segments', '000001.log'), 'x');
    writeFileSync(join(dataDir, 'sessions', `${SESSION_ID}.import-source.json`), '{}');
    writeFileSync(join(dataDir, 'sessions.json'), JSON.stringify({
      version: 1, activeSessionId: SESSION_ID, sessions: { [SESSION_ID]: { id: SESSION_ID, name: 'Initial Session' } },
    }));
    runtimeRecipe();
    for (const format of [['--json'], []]) {
      const out = cli([recipePath, '--admission-only', ...format], { env: { DATA_DIR: '.' } });
      expect(out.status, out.stderr + out.stdout).toBe(0);
    }
  });

  /**
   * A prepared build: the Host tree under <build>/app, with this preflight's
   * own files and host.ts copied into its extension's scripts/ (they find the
   * build's extension and Host tree relative to themselves) and the recipe's bundle-memory extension at
   * <build>/app/extensions/bundle-memory/index.ts, here `indexSource`.
   */
  function prepareBuild(indexSource: string, buildName = 'build') {
    const app = join(tmpRoot, buildName, 'app');
    const extDir = join(app, 'extensions', 'bundle-memory');
    const scripts = join(extDir, 'scripts');
    mkdirSync(scripts, { recursive: true });
    const scriptDir = dirname(PREFLIGHT_SCRIPT);
    for (const name of readdirSync(scriptDir)) {
      // host.ts finds the build's Host tree relative to itself, as the preflight finds its extension.
      if (name.startsWith('preflight-bundle-memory') || name === 'host.ts') copyFileSync(join(scriptDir, name), join(scripts, name));
      else symlinkSync(join(scriptDir, name), join(scripts, name));
    }
    for (const name of ['src', 'node_modules', 'package.json']) symlinkSync(join(REPO_ROOT, name), join(app, name));
    for (const name of readdirSync(join(REPO_ROOT, 'extensions', 'bundle-memory'))) {
      if (name !== 'index.ts' && name !== 'scripts') symlinkSync(join(REPO_ROOT, 'extensions', 'bundle-memory', name), join(extDir, name));
    }
    writeFileSync(join(extDir, 'index.ts'), indexSource);
    return { script: join(scripts, 'preflight-bundle-memory.ts'), extEntry: join(extDir, 'index.ts'), extDir };
  }

  /**
   * An agreed build whose extension is the repository's, with `hook` (code
   * with `recipe`, `servers`, `storePath` in scope) run first inside the
   * registered toolIsolation, the hook the Host calls at start.
   */
  const hookedIndex = (hook: string, atImport = '') => [
    "import * as fs from 'node:fs';",
    `import { register as real } from ${JSON.stringify(EXTENSION_PATH)};`,
    atImport,
    'export function register(api: any, config: any) {',
    '  real(new Proxy(api, { get(target: any, prop: any) {',
    '    const value = target[prop];',
    "    if (prop !== 'registerToolIsolation') return typeof value === 'function' ? value.bind(target) : value;",
    '    return (isolate: any) => target.registerToolIsolation((recipe: any, servers: any, storePath: any) => {',
    hook,
    '      return isolate(recipe, servers, storePath);',
    '    });',
    '  } }), config);',
    '}',
    'export default register;',
  ].join('\n');

  test('(verdict) the refusal comes from the extension the recipe loads (a test extension in a temp build)', () => {
    // A refusal the repository's extension does not give this recipe (its telegram has a toolPrefix).
    const refusal = 'bundle-memory does not support this pilot configuration: ordinary open connector "telegram" ' +
      'requires an explicit literal toolPrefix ([a-z][a-z0-9_]*) not starting with "memory"';
    const { script, extEntry } = prepareBuild([
      'export function register(api: { registerToolIsolation(f: () => never): void }) {',
      `  api.registerToolIsolation(() => { throw new Error(${JSON.stringify(refusal)}); });`,
      '}',
      'export default register;',
    ].join('\n'));
    // Control: with the repository's extension, the recipe is refused by this build's CLI.
    runtimeRecipe();
    let out = cli([recipePath, '--admission-only', '--json'], { script });
    expect(out.status).toBe(1);
    // The repository's extension is not the build's: refused before import (no path printed).
    expect(cliCheck(out, 'recipe')).toEqual({ name: 'recipe', ok: false, code: 'recipe-extension-path' });
    runtimeRecipe(undefined, recipe => { recipe.extensions['bundle-memory']!.path = extEntry; });
    out = cli([recipePath, '--admission-only', '--json'], { script });
    expect(out.status, out.stderr + out.stdout).toBe(1);
    expect(cliCheck(out, 'recipe')?.ok).toBe(true);
    expect(cliCheck(out, 'host-isolation')).toEqual({ name: 'host-isolation', ok: false, code: 'connector-tool-prefix' });
    // The same recipe through the repository's own script and extension is admitted.
    runtimeRecipe();
    out = cli([recipePath, '--admission-only', '--json']);
    expect(out.status, out.stderr + out.stdout).toBe(0);
  });

  test('control: the watch sees processes the full preflight starts (OKFy launcher spawn, git spawnSync)', async () => {
    runtimeRecipe(servers => { servers.memory!.command = '/bin/false'; });
    const run = await admission({ admissionOnly: false });
    expect(run.hostIsolation?.ok).toBe(true);
    // The full preflight goes on to the DNA, git identity and OKFy launcher checks,
    // and the watch records the processes they start: each entry point on its own.
    expect(run.result.checks.map(check => check.name)).toContain('okfy-launcher');
    expect(run.sideEffects).toContain('child_process.spawn');
    expect(run.sideEffects).toContain('child_process.spawnSync');
    expect(run.created).toEqual([]);
  });

  test('full mode: with nativeReview.v1TimelineFiles the bundle must declare the type timeline, as the start requires (bundle-policy)', async () => {
    const policyFiles = (types: string | null) => {
      mkdirSync(join(bundleDir, 'protocols'), { recursive: true });
      mkdirSync(join(bundleDir, 'meta'), { recursive: true });
      writeFileSync(join(bundleDir, 'protocols/memory.md'), '# Synthetic protocol\n');
      writeFileSync(join(bundleDir, 'meta/purpose.md'),
        '---\ntype: Meta\nwrite_policy: proposals\ndirect:\n  prefixes: [core/, notes/]\n---\nSynthetic purpose.\n');
      rmSync(join(bundleDir, 'meta/extraction-plan.md'), { force: true });
      if (types !== null) writeFileSync(join(bundleDir, 'meta/extraction-plan.md'), `---\ntype: Meta\n${types}\n---\nSynthetic plan.\n`);
    };
    const policy = async (types: string | null, timelineFiles: boolean) => {
      policyFiles(types);
      runtimeRecipe(servers => { servers.memory!.command = '/bin/false'; }, (recipe) => {
        const config = recipe.extensions['bundle-memory']!.config as { nativeReview: Record<string, unknown> };
        if (timelineFiles) config.nativeReview = { ...config.nativeReview, v1Timeline: true, v1TimelineFiles: true };
      });
      const run = await admission({ admissionOnly: false });
      expect(run.hostIsolation?.ok).toBe(true);
      return run.result.checks.find(check => check.name === 'bundle-policy')!.code;
    };
    expect(await policy('types: [Memory, timeline]', true)).toBe('ok');
    expect(await policy('types:\n- Memory\n- timeline', true)).toBe('ok');
    expect(await policy('types: [Memory]', true)).toBe('plan-types-without-timeline');
    expect(await policy('types: [Memory, Timeline]', true)).toBe('plan-types-without-timeline');
    expect(await policy(null, true)).toBe('plan-types-without-timeline');
    expect(await policy('title: no types here', true)).toBe('plan-types-without-timeline');
    // Controls: without v1TimelineFiles the same bundles pass as before.
    expect(await policy('types: [Memory]', false)).toBe('ok');
    expect(await policy(null, false)).toBe('ok');
  });

  test('facts that could not be turned on are told before the agent is stopped, and a memory that could take them passes unchanged', async () => {
    mkdirSync(join(bundleDir, 'meta'), { recursive: true });
    const plan = join(bundleDir, 'meta/extraction-plan.md'), text = '---\ntype: Meta\ntypes: [Memory, timeline]\n---\nPlan.\n';
    writeFileSync(plan, text);
    const git = (...args: string[]) => childProcess.execFileSync('git', ['-C', bundleDir, '-c', 'user.name=A', '-c', 'user.email=a@example.invalid', ...args], { encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('add', '-A'); git('commit', '-qm', 'x');
    runtimeRecipe(() => {}, (recipe) => {
      const config = recipe.extensions['bundle-memory']!.config as { nativeReview: object };
      Object.assign(config, { facts: true, rules: true, gitPublication: true, nativeReview: { ...config.nativeReview, v1Timeline: true, v1TimelineFiles: true, v1IdleReview: { fold: true } } });
    });
    expect((await admission()).hostIsolation).toMatchObject({ ok: true });
    expect([readFileSync(plan, 'utf8'), git('status', '--porcelain')]).toEqual([text, '']);
    writeFileSync(plan, text + 'Mine.\n');
    expect((await admission()).hostIsolation).toMatchObject({ ok: false, code: 'facts-not-turned-on' });
  });

  // ---- R3: output isolation by child process; codes, counts and booleans only ----

  test('(isolation) a build hook writing to fd 1/2, console and process.std* reaches neither stream, in all four invocations', () => {
    // The marker is the substituted recipe name; the hook also writes a literal at import.
    const MARK = 'w4Kp';
    const IMPORT_MARK = 'Tq3';
    const noisy = [
      '      const mark = String(recipe.name);',
      // An Error whose code is the substituted value (errno-shaped), with nothing else printed.
      '      if (process.env.HOOK_THROW_QUIET) throw Object.assign(new Error(mark), { code: mark });',
      '      fs.writeSync(1, `fd1 ${mark}\\n`);',
      '      fs.writeSync(2, `fd2 ${mark}\\n`);',
      '      console.log(mark); console.info(mark); console.warn(mark); console.error(mark);',
      '      process.stdout.write(`stdout ${mark}\\n`);',
      '      process.stderr.write(`stderr ${mark}\\n`);',
      '      if (process.env.HOOK_THROW) throw Object.assign(new Error(mark), { code: mark });',
    ].join('\n');
    const atImport = `fs.writeSync(1, ${JSON.stringify(IMPORT_MARK + '\n')}); fs.writeSync(2, ${JSON.stringify(IMPORT_MARK + '\n')}); console.log(${JSON.stringify(IMPORT_MARK)});`;
    const { script, extEntry } = prepareBuild(hookedIndex(noisy, atImport));
    runtimeRecipe(undefined, recipe => {
      recipe.name = '${MARK}';
      recipe.extensions['bundle-memory']!.path = extEntry;
    });
    // The hook passes on to the real admission: admission-only passes, the full preflight fails later (no DNA).
    for (const { label, out, json, admissionOnly } of fourWays([MARK, IMPORT_MARK], { script, env: { MARK } })) {
      expect(out.status, label + out.stdout).toBe(admissionOnly ? 0 : 1);
      if (json) {
        const parsed = parsedCli(out);
        expect(Object.keys(parsed)).toEqual(['ok', 'checks']);
        expect(parsed.checks[1], label).toEqual({ name: 'host-isolation', ok: true, code: 'ok', facts: { connectors: 5 } });
      }
    }
    // The hook throws an Error whose code is the substituted value: a fixed code, no errno.
    for (const { label, out, json } of fourWays([MARK, IMPORT_MARK], { script, env: { MARK, HOOK_THROW: '1' } })) {
      expect(out.status, label).toBe(1);
      if (json) expect(cliCheck(out, 'host-isolation'), label).toEqual({ name: 'host-isolation', ok: false, code: 'admission-refused' });
    }
    // The same, quiet, with an errno-shaped substituted value: no errno fact.
    const ERR_MARK = 'EZ9Q';
    for (const { label, out, json } of fourWays([ERR_MARK, IMPORT_MARK], { script, env: { MARK: ERR_MARK, HOOK_THROW_QUIET: '1' } })) {
      expect(out.status, label).toBe(1);
      if (json) expect(cliCheck(out, 'host-isolation'), label).toEqual({ name: 'host-isolation', ok: false, code: 'admission-refused' });
    }
  }, 120_000);

  test('(isolation) a check that exits, crashes or is killed without a report gives a fixed refusal code', () => {
    for (const [hook, code] of [
      ['      process.exit(0);', 'preflight-no-report'],
      ["      process.kill(process.pid, 'SIGKILL');", 'preflight-child-signal'],
      ['      process.exit(3);', 'preflight-child-exit'],
    ] as const) {
      const { script, extEntry } = prepareBuild(hookedIndex(`      fs.writeSync(1, 'x5Rv'); fs.writeSync(2, 'x5Rv');\n${hook}`), `build-${code}-${hook.length}`);
      runtimeRecipe(undefined, recipe => { recipe.extensions['bundle-memory']!.path = extEntry; });
      for (const { label, out, json } of fourWays(['x5Rv'], { script })) {
        expect(out.status, label).toBe(1);
        if (json) expect(JSON.parse(out.stdout), label).toEqual({ ok: false, error: code });
        else expect(out.stdout, label).toContain(`[FAIL] preflight: ${code}`);
      }
    }
  }, 120_000);

  test('(isolation) how the child ended maps to one fixed code; only an uninterrupted clean exit passes', () => {
    expect(childExitFailure({ code: 0, signal: null })).toBeUndefined();
    for (const code of [1, 3, 137, 255]) expect(childExitFailure({ code, signal: null }), String(code)).toBe('preflight-child-exit');
    for (const signal of ['SIGKILL', 'SIGTERM', 'SIGSEGV', 'SIGABRT'] as const) {
      expect(childExitFailure({ code: null, signal }), signal).toBe('preflight-child-signal');
      // This parent's own kill on an interrupt is not reported as the check's.
      expect(childExitFailure({ code: null, signal, stopped: true }), signal).toBe('preflight-child-failed');
    }
    expect(childExitFailure('timeout')).toBe('preflight-timeout');
    expect(childExitFailure('spawn-error')).toBe('preflight-error');
    // Neither, both, or not a status: the generic code, never a pass.
    for (const exit of [
      { code: null, signal: null }, { code: 0, signal: 'SIGKILL' }, { code: 1, signal: 'SIGKILL' },
      { code: Number.NaN, signal: null }, { code: undefined, signal: undefined }, { code: '0', signal: null },
    ]) expect(childExitFailure(exit as never), JSON.stringify(exit)).toBe('preflight-child-failed');
  });

  test('(isolation) an interrupted CLI refuses even if the child already exited zero', () => {
    // The parent can handle the interrupt before receiving the child's exit event.
    expect(childExitFailure({ code: 0, signal: null, stopped: true })).toBe('preflight-child-failed');
  });

  test('(isolation) an interrupted CLI stops its check and refuses with the generic code', async () => {
    const started = join(tmpRoot, 'check-started');
    const { script, extEntry } = prepareBuild(hookedIndex(
      `      fs.writeFileSync(${JSON.stringify(started)}, ''); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);`), 'build-interrupt');
    runtimeRecipe(undefined, recipe => { recipe.extensions['bundle-memory']!.path = extEntry; });
    const parent = childProcess.spawn(process.execPath, [script, recipePath, '--admission-only', '--json'], {
      cwd: dataDir, env: { PATH: process.env.PATH, HOME: tmpRoot, DATA_DIR: dataDir, CONNECTOME_UPDATE_CHECK: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    parent.stdout.on('data', chunk => { stdout += String(chunk); });
    const closed = new Promise<number | null>(done => parent.on('close', code => done(code)));
    try {
      const deadline = Date.now() + 20_000;
      while (!existsSync(started) && Date.now() < deadline) await Bun.sleep(20);
      expect(existsSync(started)).toBe(true);
      parent.kill('SIGTERM');
      expect(await closed).toBe(1);
    } finally {
      parent.kill('SIGKILL');
    }
    expect(JSON.parse(stdout)).toEqual({ ok: false, error: 'preflight-child-failed' });
  });

  test('(isolation) the parent accepts only exactly one valid report in time (fixture check children)', async () => {
    const childDir = join(tmpRoot, 'children');
    mkdirSync(childDir);
    const valid: PublicReport = {
      ok: true, checks: [{ name: 'recipe', ok: true, code: 'ok' }, { name: 'host-isolation', ok: true, code: 'ok', facts: { connectors: 1 } }],
    };
    const child = (label: string, body: string) => {
      const path = join(childDir, `${label}.ts`);
      writeFileSync(path, [
        "import * as fs from 'node:fs';",
        "const file = process.argv[process.argv.indexOf('--report-file') + 1]!;",
        `const VALID = ${JSON.stringify(encodeReport(valid))};`,
        "const put = (text: string) => fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });",
        // Noise on both streams in every fixture: never part of the outcome.
        "fs.writeSync(1, 'n6Lc\\n'); fs.writeSync(2, 'n6Lc\\n');",
        body,
      ].join('\n'));
      return path;
    };
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ['control', 'put(VALID); process.exit(0);', { report: valid }],
      ['crash', "throw new Error('c4X');", { failure: 'preflight-child-exit' }],
      ['exit-3', 'process.exit(3);', { failure: 'preflight-child-exit' }],
      // A shell's 128+9 is still an exit status of the child itself.
      ['exit-137', 'process.exit(137);', { failure: 'preflight-child-exit' }],
      ['signal', "process.kill(process.pid, 'SIGKILL');", { failure: 'preflight-child-signal' }],
      ['signal-term', "process.kill(process.pid, 'SIGTERM'); await new Promise(r => setTimeout(r, 60_000));", { failure: 'preflight-child-signal' }],
      // A valid passing report does not count unless the child also exits 0.
      ['report-then-fail', 'put(VALID); process.exit(1);', { failure: 'preflight-child-exit' }],
      ['report-then-signal', "put(VALID); process.kill(process.pid, 'SIGKILL');", { failure: 'preflight-child-signal' }],
      ['no-report', 'process.exit(0);', { failure: 'preflight-no-report' }],
      ['oversized', `put(VALID.slice(0, -1) + ' '.repeat(${MAX_REPORT_BYTES}) + '\\n'); process.exit(0);`, { failure: 'preflight-report-too-large' }],
      ['extra-data', "put(VALID + '{}\\n'); process.exit(0);", { failure: 'preflight-report-invalid' }],
      ['not-canonical', 'put(JSON.stringify(JSON.parse(VALID), null, 2)); process.exit(0);', { failure: 'preflight-report-invalid' }],
      ['malformed', "put('{\"ok\": tr'); process.exit(0);", { failure: 'preflight-report-invalid' }],
      ['extra-key', "put(JSON.stringify({ ...JSON.parse(VALID), note: 'n6Lc' }) + '\\n'); process.exit(0);", { failure: 'preflight-report-invalid' }],
      ['name-fact', "{ const r = JSON.parse(VALID); r.checks[1].facts = { connectors: 'n6Lc' }; put(JSON.stringify(r) + '\\n'); } process.exit(0);",
        { failure: 'preflight-report-invalid' }],
      ['unknown-fact', "{ const r = JSON.parse(VALID); r.checks[1].facts = { n6Lc: 1 }; put(JSON.stringify(r) + '\\n'); } process.exit(0);",
        { failure: 'preflight-report-invalid' }],
      ['unknown-code', "{ const r = JSON.parse(VALID); r.ok = false; r.checks[1] = { name: 'host-isolation', ok: false, code: 'n6Lc' }; put(JSON.stringify(r) + '\\n'); } process.exit(0);",
        { failure: 'preflight-report-invalid' }],
      ['ok-mismatch', "{ const r = JSON.parse(VALID); r.checks[1] = { name: 'host-isolation', ok: false, code: 'connector-set' }; put(JSON.stringify(r) + '\\n'); } process.exit(0);",
        { failure: 'preflight-report-invalid' }],
      ['second-file', `put(VALID); fs.writeFileSync(file + '.n6Lc', 'x'); process.exit(0);`, { failure: 'preflight-report-invalid' }],
      ['symlink', `fs.symlinkSync(${JSON.stringify(join(childDir, 'elsewhere.json'))}, file); process.exit(0);`, { failure: 'preflight-report-invalid' }],
      ['fifo', "require('node:child_process').spawnSync('mkfifo', [file]); process.exit(0);", { failure: 'preflight-report-invalid' }],
    ];
    writeFileSync(join(childDir, 'elsewhere.json'), encodeReport(valid));
    for (const [label, body, expected] of cases) {
      const outcome = await runIsolatedPreflight({ recipePath, admissionOnly: true, childEntry: child(label, body), timeoutMs: 30_000 });
      expect(outcome, label).toEqual(expected as never);
    }
    // Time limit: the child (and its process group) is stopped.
    const started = Date.now();
    const slow = await runIsolatedPreflight({
      recipePath, admissionOnly: true, timeoutMs: 500, childEntry: child('slow', 'await new Promise(r => setTimeout(r, 60_000)); put(VALID);'),
    });
    expect(slow).toEqual({ failure: 'preflight-timeout' });
    expect(Date.now() - started).toBeLessThan(15_000);
    // A process that cannot be started (an argument with a NUL byte) is not a child exit or signal.
    expect(await runIsolatedPreflight({ recipePath: 'a\0b', admissionOnly: true, childEntry: child('unstarted', 'put(VALID); process.exit(0);') }))
      .toEqual({ failure: 'preflight-error' });
    // A valid admission-only report is not a full-mode report.
    expect(await runIsolatedPreflight({ recipePath, admissionOnly: false, childEntry: child('mode', 'put(VALID); process.exit(0);') }))
      .toEqual({ failure: 'preflight-report-invalid' });
  }, 120_000);

  test('(names) substituted ids, kinds and key-like values are not printed, on success and on refusal', () => {
    // A server whose resolved id is substituted, with that string also an unused mcpl-servers.json key.
    const MARK = 'v9Q';
    runtimeRecipe(servers => {
      servers.extra = { id: '${MARK}', command: connectorCommand('extra'), args: [], toolPrefix: 'extra' };
    });
    writeFileSync(join(dataDir, 'mcpl-servers.json'), JSON.stringify({
      mcplServers: { [MARK]: { command: connectorCommand('unused'), args: [], toolPrefix: 'unused' } },
    }));
    for (const { label, out } of fourWays([MARK], { env: { MARK } })) expect(out.status, label).toBe(1);
    rmSync(join(dataDir, 'mcpl-servers.json'));

    // A substituted kind, on success and on refusal.
    runtimeRecipe(undefined, recipe => {
      (recipe.extensions['bundle-memory']!.config as { ordinaryConnectors: Record<string, { kind: string }> }).ordinaryConnectors.heartbeat = { kind: '${KIND}' };
    });
    for (const { label, out, admissionOnly } of fourWays(['open'], { env: { KIND: 'open' } })) expect(out.status, label).toBe(admissionOnly ? 0 : 1);
    runtimeRecipe(servers => { delete servers.heartbeat!.toolPrefix; }, recipe => {
      (recipe.extensions['bundle-memory']!.config as { ordinaryConnectors: Record<string, { kind: string }> }).ordinaryConnectors.heartbeat = { kind: '${KIND}' };
    });
    for (const { label, out, json } of fourWays(['open', 'heartbeat'], { env: { KIND: 'open' } })) {
      expect(out.status, label).toBe(1);
      if (json) expect(cliCheck(out, 'host-isolation'), label).toEqual({ name: 'host-isolation', ok: false, code: 'connector-tool-prefix' });
    }

    // A substituted value that is a raw key path of the recipe (server key k7Q), on an invalid extension kind.
    runtimeRecipe(servers => {
      servers.k7Q = { command: connectorCommand('k7Q'), args: [], toolPrefix: 'k7q' };
    }, recipe => { recipe.extensions['7'] = { kind: '${XK}', path: join(tmpRoot, 'nowhere.ts') }; });
    for (const { label, out, json } of fourWays(['k7Q', 'mcpServers', 'agent.'], { env: { XK: 'mcpServers.k7Q' } })) {
      expect(out.status, label).toBe(1);
      if (json) expect(parsedCli(out).checks, label).toEqual([{ name: 'recipe', ok: false, code: 'recipe-invalid' }]);
    }
  }, 120_000);

  test('(names) on-disk names are not printed: connector keys on success and refused, session entries', () => {
    // An opted-in connector keyed q8zr (ids are [a-z][a-z0-9_]*): printed only as a count on success.
    const more = (id: string, toolPrefix: string) => (servers: Servers) => { servers[id] = { command: connectorCommand(id), args: [], toolPrefix }; };
    runtimeRecipe(more('q8zr', 'qzr'), recipe => {
      (recipe.extensions['bundle-memory']!.config as { ordinaryConnectors: Record<string, unknown> }).ordinaryConnectors.q8zr = { kind: 'open' };
    });
    for (const { label, out, json, admissionOnly } of fourWays(['q8zr', 'example_zulip', 'telegram', 'shell'])) {
      expect(out.status, label).toBe(admissionOnly ? 0 : 1);
      if (json) expect(cliCheck(out, 'host-isolation'), label).toEqual({ name: 'host-isolation', ok: true, code: 'ok', facts: { connectors: 6 } });
    }
    // A key not opted in: refused, a count. A key of the agent's overlay isn't read, so it isn't printed either.
    runtimeRecipe(more('r8Wm', 'rwm'));
    writeFileSync(join(dataDir, 'mcpl-servers.agent.json'), JSON.stringify({ mcplServers: { t3Kd: { command: connectorCommand('t3Kd') } } }));
    for (const { label, out, json } of fourWays(['r8Wm', 't3Kd'])) {
      expect(out.status, label).toBe(1);
      if (json) expect(cliCheck(out, 'host-isolation'), label).toEqual({ name: 'host-isolation', ok: false, code: 'connector-set', facts: { notOptedIn: 1 } });
    }
    rmSync(join(dataDir, 'mcpl-servers.agent.json'));
    runtimeRecipe();
    // A dangling link several levels down, named f5Tx.
    const sub = join(dataDir, 'sessions', SESSION_ID, 'chronicle', 'sub');
    mkdirSync(sub, { recursive: true });
    symlinkSync(join(tmpRoot, 'nowhere'), join(sub, 'f5Tx'));
    for (const { label, out, json } of fourWays(['f5Tx', SESSION_ID, 'chronicle', 'sessions/'])) {
      expect(out.status, label).toBe(1);
      if (json) expect(cliCheck(out, 'host-isolation'), label).toEqual({ name: 'host-isolation', ok: false, code: 'sessions-symlink-inside' });
    }
  }, 120_000);

  describe('(files) special files are refused with a fixed code, without blocking', () => {
    const mkfifo = (path: string) => {
      const made = childProcess.spawnSync('mkfifo', [path]);
      expect(made.status).toBe(0);
    };
    /** The CLI with a bound well below the parent's own time limit. */
    const bounded = (env?: Record<string, string>) => {
      const started = Date.now();
      const out = childProcess.spawnSync(process.execPath, [PREFLIGHT_SCRIPT, recipePath, '--admission-only', '--json'], {
        cwd: dataDir, encoding: 'utf8', timeout: 20_000,
        env: { PATH: process.env.PATH, HOME: tmpRoot, TMPDIR: tmpRoot, DATA_DIR: dataDir, CONNECTOME_UPDATE_CHECK: '0', ...env },
      });
      return { out, elapsed: Date.now() - started };
    };

    test('a FIFO under DATA_DIR/sessions', () => {
      runtimeRecipe();
      const sub = join(dataDir, 'sessions', SESSION_ID, 'chronicle', 'sub');
      mkdirSync(sub, { recursive: true });
      mkfifo(join(sub, 'p3Fi'));
      const { out, elapsed } = bounded();
      expect(out.status, out.stdout + out.stderr).toBe(1);
      expect(elapsed).toBeLessThan(15_000);
      expect(cliCheck(out, 'host-isolation')).toEqual({ name: 'host-isolation', ok: false, code: 'sessions-special-file' });
      expectNoMarker(out, ['p3Fi']);
    }, 60_000);

    test('a FIFO as sessions.json', () => {
      runtimeRecipe();
      rmSync(join(dataDir, 'sessions.json'));
      mkfifo(join(dataDir, 'sessions.json'));
      const { out, elapsed } = bounded();
      expect(out.status, out.stdout + out.stderr).toBe(1);
      expect(elapsed).toBeLessThan(15_000);
      expect(cliCheck(out, 'host-isolation')).toEqual({ name: 'host-isolation', ok: false, code: 'session-index-not-regular' });
    }, 60_000);

    test('sessions.json as a symlink to a readable index', () => {
      runtimeRecipe();
      const real = join(tmpRoot, 'index-elsewhere.json');
      writeFileSync(real, JSON.stringify({ version: 1, activeSessionId: SESSION_ID, sessions: { [SESSION_ID]: { id: SESSION_ID } } }));
      // Control: the same index as a regular file is admitted.
      copyFileSync(real, join(dataDir, 'sessions.json'));
      expect(bounded().out.status).toBe(0);
      rmSync(join(dataDir, 'sessions.json'));
      symlinkSync(real, join(dataDir, 'sessions.json'));
      const { out } = bounded();
      expect(out.status, out.stdout + out.stderr).toBe(1);
      expect(cliCheck(out, 'host-isolation')).toEqual({ name: 'host-isolation', ok: false, code: 'session-index-not-regular' });
    }, 60_000);

    test('a directory as sessions.json', () => {
      runtimeRecipe();
      rmSync(join(dataDir, 'sessions.json'));
      mkdirSync(join(dataDir, 'sessions.json'));
      const { out } = bounded();
      expect(cliCheck(out, 'host-isolation')).toEqual({ name: 'host-isolation', ok: false, code: 'session-index-not-regular' });
    }, 60_000);

    // The two files the check reads by path: the recipe and mcpl-servers.json. Each is opened O_NOFOLLOW|O_NONBLOCK, its type checked
    // on that descriptor and only a regular file read, from that descriptor.
    const EMPTY_SERVERS = JSON.stringify({ mcplServers: {} });
    /** A process that opens `path` for writing (blocking until a reader opens it) and writes `text` once. */
    function waitingWriter(path: string, text: string) {
      const writer = childProcess.spawn('sh', ['-c', 'printf %s "$TEXT" > "$FIFO"'], {
        env: { PATH: process.env.PATH, TEXT: text, FIFO: path }, stdio: 'ignore', detached: true,
      });
      return () => { try { process.kill(-writer.pid!, 'SIGKILL'); } catch { /* already gone */ } };
    }
    const INPUTS = [
      { label: 'the recipe', check: 'recipe', code: 'recipe-not-regular', path: () => recipePath },
      { label: 'mcpl-servers.json', check: 'host-isolation', code: 'server-file-not-regular', path: () => join(dataDir, 'mcpl-servers.json') },
    ] as const;
    for (const input of INPUTS) {
      /** The input's regular content for a control: the recipe itself, or a server file with no servers. */
      const content = () => input.check === 'recipe' ? JSON.stringify(JSON.parse(readFileSync(recipePath, 'utf8'))) : EMPTY_SERVERS;
      /** The refusal: exit 1, quickly, exactly the input's check failed with its code. */
      const expectRefused = ({ out, elapsed }: ReturnType<typeof bounded>, label: string) => {
        expect(out.status, `${label}: ${out.stdout}${out.stderr}`).toBe(1);
        expect(elapsed, label).toBeLessThan(15_000);
        const checks = parsedCli(out).checks;
        expect(checks.find(c => c.name === input.check), label).toEqual({ name: input.check, ok: false, code: input.code });
        expect(checks.at(-1)?.name, label).toBe(input.check);
      };

      test(`${input.label}: a FIFO without a writer and with a waiting writer is refused promptly; a regular file is admitted`, () => {
        runtimeRecipe();
        const text = content();
        // Control: the same content as a regular file is admitted.
        writeFileSync(input.path(), text);
        expect(bounded().out.status).toBe(0);
        rmSync(input.path());
        mkfifo(input.path());
        expectRefused(bounded(), 'no writer');
        const stop = waitingWriter(input.path(), text);
        try {
          expectRefused(bounded(), 'waiting writer');
        } finally {
          stop();
        }
      }, 60_000);

      test(`${input.label}: a symlink to a regular file, or a directory, is refused`, () => {
        runtimeRecipe();
        const real = join(tmpRoot, 'elsewhere-input.json');
        writeFileSync(real, content());
        rmSync(input.path(), { force: true });
        symlinkSync(real, input.path());
        expectRefused(bounded(), 'symlink');
        rmSync(input.path());
        mkdirSync(input.path());
        expectRefused(bounded(), 'directory');
      }, 60_000);
    }

    test('the agent overlay: a FIFO without a writer, a directory and a symlink there neither block nor refuse the check', () => {
      runtimeRecipe();
      const path = join(dataDir, 'mcpl-servers.agent.json');
      const real = join(tmpRoot, 'elsewhere-overlay.json');
      writeFileSync(real, '{ not json');
      for (const [label, make] of [['a FIFO', () => mkfifo(path)], ['a directory', () => mkdirSync(path)], ['a symlink', () => symlinkSync(real, path)]] as const) {
        make();
        const { out, elapsed } = bounded();
        expect(out.status, label + out.stdout + out.stderr).toBe(0);
        expect(elapsed, label).toBeLessThan(15_000);
        expect(cliCheck(out, 'host-isolation'), label).toEqual({ name: 'host-isolation', ok: true, code: 'ok', facts: { connectors: 5 } });
        rmSync(path, { recursive: true });
      }
    }, 60_000);

    test('absent optional files are no servers, as at start; an absent recipe is refused', () => {
      runtimeRecipe();
      // mcpl-servers.json doesn't exist (loadMcplServers: absent is empty).
      expect(existsSync(join(dataDir, 'mcpl-servers.json'))).toBe(false);
      let run = bounded();
      expect(run.out.status, run.out.stdout + run.out.stderr).toBe(0);
      // A named overlay that does not exist, also under a missing directory, or that would block a reader.
      mkfifo(join(dataDir, 'named-overlay.json'));
      for (const named of ['missing-overlay.json', 'no-such-dir/overlay.json', 'named-overlay.json']) {
        run = bounded({ MCPL_AGENT_OVERLAY_FILE: named });
        expect(run.out.status, named + run.out.stdout + run.out.stderr).toBe(0);
        expect(run.elapsed).toBeLessThan(15_000);
      }
      // The recipe is required.
      rmSync(recipePath);
      run = bounded();
      expect(run.out.status).toBe(1);
      expect(parsedCli(run.out).checks).toEqual([{ name: 'recipe', ok: false, code: 'recipe-not-found' }]);
    }, 60_000);

    test('in process too: a FIFO input returns a refusal, it does not block', async () => {
      runtimeRecipe();
      mkfifo(join(dataDir, 'mcpl-servers.agent.json'));
      let run = await admission();
      expect(run.hostIsolation?.code).toBe('ok');
      mkfifo(join(dataDir, 'mcpl-servers.json'));
      run = await admission();
      expect(run.hostIsolation?.code).toBe('server-file-not-regular');
      expectNothingStarted(run);
      const text = readFileSync(recipePath, 'utf8');
      rmSync(recipePath);
      mkfifo(recipePath);
      const stop = waitingWriter(recipePath, text);
      try {
        run = await admission();
      } finally {
        stop();
      }
      expect(run.result.checks).toEqual([expect.objectContaining({ name: 'recipe', ok: false, code: 'recipe-not-regular' })]);
    }, 15_000);
  });

  test('(changes) a layout or recipe change observed after admission is refused (agreed-build hook)', () => {
    const { script, extEntry } = prepareBuild(hookedIndex([
      "      if (process.env.HOOK_ACTION === 'layout') fs.writeFileSync(process.env.HOOK_PATH!, 'x');",
      "      if (process.env.HOOK_ACTION === 'recipe') fs.appendFileSync(process.env.HOOK_PATH!, ' ');",
      "      if (process.env.HOOK_ACTION === 'servers') fs.writeFileSync(process.env.HOOK_PATH!, '{\"mcplServers\":{}}');",
    ].join('\n')));
    runtimeRecipe(undefined, recipe => { recipe.extensions['bundle-memory']!.path = extEntry; });
    let out = cli([recipePath, '--admission-only', '--json'], { script });
    expect(out.status, out.stdout).toBe(0);
    out = cli([recipePath, '--admission-only', '--json'], { script, env: { HOOK_ACTION: 'layout', HOOK_PATH: join(dataDir, 'sessions', 'added') } });
    expect(cliCheck(out, 'host-isolation')).toEqual({ name: 'host-isolation', ok: false, code: 'layout-changed' });
    rmSync(join(dataDir, 'sessions', 'added'));
    out = cli([recipePath, '--admission-only', '--json'], { script, env: { HOOK_ACTION: 'recipe', HOOK_PATH: recipePath } });
    expect(cliCheck(out, 'host-isolation')).toEqual({ name: 'host-isolation', ok: false, code: 'recipe-changed' });
    // A server file the check read as absent and then appears; the agent's overlay may change at any time.
    runtimeRecipe(undefined, recipe => { recipe.extensions['bundle-memory']!.path = extEntry; });
    for (const [name, code] of [['mcpl-servers.json', 'server-files-changed'], ['mcpl-servers.agent.json', 'ok']] as const) {
      out = cli([recipePath, '--admission-only', '--json'], { script, env: { HOOK_ACTION: 'servers', HOOK_PATH: join(dataDir, name) } });
      expect(cliCheck(out, 'host-isolation'), name).toMatchObject({ name: 'host-isolation', ok: code === 'ok', code });
      rmSync(join(dataDir, name));
    }
  }, 120_000);

  test('(counts) a shell-env or unsupported-fields refusal carries no count derived from the message', () => {
    // One env key whose name is a comma-separated list; one unsupported field.
    runtimeRecipe(servers => { (servers.shell!.env as Record<string, string>)['k1, k2, k3'] = 'x'; });
    let out = cli([recipePath, '--admission-only', '--json']);
    expect(out.status, out.stdout + out.stderr).toBe(1);
    expect(cliCheck(out, 'host-isolation')).toEqual({ name: 'host-isolation', ok: false, code: 'shell-env' });
    runtimeRecipe(servers => { servers.shell!.sourceMeta = { external: false }; });
    out = cli([recipePath, '--admission-only', '--json']);
    expect(cliCheck(out, 'host-isolation')).toEqual({ name: 'host-isolation', ok: false, code: 'connector-unsupported-fields' });
    // The schema has no such facts: a report carrying one is refused.
    for (const fact of ['envVars', 'fields']) {
      expect(decodeReport(JSON.stringify({ ok: false, checks: [
        { name: 'recipe', ok: true, code: 'ok' }, { name: 'host-isolation', ok: false, code: 'shell-env', facts: { [fact]: 1 } },
      ] }) + '\n', true), fact).toBeUndefined();
    }
  });

  test('(report) the in-process detail keeps names; the report keeps none', async () => {
    runtimeRecipe(servers => { delete servers.telegram!.toolPrefix; });
    const run = await admission();
    expect(run.hostIsolation?.detail).toContain('"telegram"');
    expect(JSON.stringify(preflightReport(run.result))).not.toContain('telegram');
    // The CLI's fixed hint text (the report module imports nothing) names the default identity.
    expect(CODE_TEXT['git-identity-missing']).toContain(JSON.stringify(DEFAULT_BUNDLE_GIT_NAME));
    expect(CODE_TEXT['git-identity-missing']).toContain(JSON.stringify(DEFAULT_BUNDLE_GIT_EMAIL));
    expect(preflightReport(run.result)).toEqual({
      ok: false, checks: [{ name: 'recipe', ok: true, code: 'ok' }, { name: 'host-isolation', ok: false, code: 'connector-tool-prefix' }],
    });
  });
});
