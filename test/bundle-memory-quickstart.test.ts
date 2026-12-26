import { isolateWith } from './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AgentFramework,
  HistoryModule,
  type Module,
  type ModuleContext,
  type ProcessEvent,
  resolveTimeZone,
} from '@animalabs/agent-framework';
import { Membrane, MockAdapter } from '@animalabs/membrane';
import { loadRecipe } from '../src/recipe.js';
import { loadExtensions } from '../src/extensions.js';
import { extensionRequestHooks } from './bundle-memory-host.js';
import { composeMcplChildEnv, mergeRecipeServers } from '../src/mcpl-config.js';
import { buildFrameworkStrategy } from '../src/framework-strategy.js';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import type { BundleMemoryModule, BundleMemoryStrategy } from '../extensions/bundle-memory/index.js';
import {
  DEFAULT_BUNDLE_GIT_EMAIL,
  DEFAULT_BUNDLE_GIT_NAME,
  checkEffectiveOkfyGitIdentity,
} from '../extensions/bundle-memory/scripts/bundle-memory-git-identity.js';

const REPO_ROOT = resolve(import.meta.dir, '..');
const PROVISION_SCRIPT = join(REPO_ROOT, 'extensions/bundle-memory/scripts/provision-bundle-memory.ts');
const PREFLIGHT_SCRIPT = join(REPO_ROOT, 'extensions/bundle-memory/scripts/preflight-bundle-memory.ts');
const HOST_INDEX = join(REPO_ROOT, 'src/index.ts');

const OKFY_PYTHON = process.env.OKFY_PYTHON ?? '';
const HAS_OKFY_PYTHON = OKFY_PYTHON.length > 0 && existsSync(OKFY_PYTHON);

const OKFY_REPO = process.env.OKFY_REPO ?? '';
const HAS_LOCAL_OKFY_REPO = OKFY_REPO.length > 0 && existsSync(join(OKFY_REPO, '.git'));

// Self-contained invented synthetic fixture for the offline Review -> direct OKFy note test.
const SYNTHETIC_TURN_TEXT =
  'Remember Harbor Lantern Station signal bell rings every ninth watch, code SYNTH-BELL-01.';
const SYNTHETIC_NOTE_ID = 'notes/harbor-lantern-bell';
const SYNTHETIC_NOTE_BODY = [
  '# Harbor Lantern Bell',
  '',
  'Harbor Lantern Station signal bell rings every ninth watch (code SYNTH-BELL-01).',
].join('\n');
const SYNTHETIC_REVIEW_RESPONSE = JSON.stringify({
  updates: [
    {
      path: SYNTHETIC_NOTE_ID,
      content: [
        '---',
        'type: Memory',
        'title: Harbor Lantern Bell',
        'description: Self-contained synthetic quickstart fixture note.',
        '---',
        '',
        SYNTHETIC_NOTE_BODY,
        '',
      ].join('\n'),
    },
  ],
});

class TestInboxModule implements Module {
  readonly name = 'test-inbox';
  async start(_ctx: ModuleContext) {}
  async stop() {}
  getTools() { return []; }
  async handleToolCall() { return { success: false, isError: true, error: 'no tools' }; }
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

function cleanChildBaseEnv(homeDir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: homeDir,
    TMPDIR: join(homeDir, 'tmp'),
    LANG: 'C.UTF-8',
    ...extra,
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

describe('Bundle Memory Quickstart — Provisioning & Preflight', () => {
  let tmpRoot: string;
  let cleanHome: string;
  const frameworksToStop: AgentFramework[] = [];

  beforeEach(() => {
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-memory-quickstart-')));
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

  test('effective OKFy child Git identity check strips parent GIT_* and refuses guessed/partial identities', () => {
    const repoDir = join(tmpRoot, 'probe-repo');
    mkdirSync(repoDir);
    execFileSync('git', ['init', '-q', repoDir], { env: cleanChildBaseEnv(cleanHome) });

    // 1. Parent-shell GIT_COMMITTER_* is filtered by AF buildChildEnv -> MUST FAIL.
    const parentOnly = checkEffectiveOkfyGitIdentity(
      repoDir,
      {},
      'UTC',
      cleanChildBaseEnv(cleanHome, {
        GIT_AUTHOR_NAME: 'Parent Shell',
        GIT_AUTHOR_EMAIL: 'parent@example.invalid',
        GIT_COMMITTER_NAME: 'Parent Shell',
        GIT_COMMITTER_EMAIL: 'parent@example.invalid',
      }),
    );
    expect(parentOnly.ok).toBe(false);
    expect(parentOnly.childEnv.GIT_COMMITTER_NAME).toBeUndefined();
    expect(parentOnly.childEnv.GIT_COMMITTER_EMAIL).toBeUndefined();

    // 2. Partial repo-local email only MUST FAIL (no GECOS name guessing).
    execFileSync('git', ['-C', repoDir, 'config', '--local', 'user.email', 'only@example.invalid'], {
      env: cleanChildBaseEnv(cleanHome),
    });
    const emailOnly = checkEffectiveOkfyGitIdentity(repoDir, {}, 'UTC', cleanChildBaseEnv(cleanHome));
    expect(emailOnly.ok).toBe(false);

    // 3. Complete repo-local name + email -> PASSES.
    execFileSync('git', ['-C', repoDir, 'config', '--local', 'user.name', 'Repo Local'], {
      env: cleanChildBaseEnv(cleanHome),
    });
    const completeLocal = checkEffectiveOkfyGitIdentity(repoDir, {}, 'UTC', cleanChildBaseEnv(cleanHome));
    expect(completeLocal.ok).toBe(true);
    expect(completeLocal.ident).toBe('Repo Local <only@example.invalid>');

    // 4. Complete global ~/.gitconfig (with repo-local unset) -> PASSES (HOME is allowlisted).
    execFileSync('git', ['-C', repoDir, 'config', '--local', '--unset-all', 'user.name'], {
      env: cleanChildBaseEnv(cleanHome),
    });
    execFileSync('git', ['-C', repoDir, 'config', '--local', '--unset-all', 'user.email'], {
      env: cleanChildBaseEnv(cleanHome),
    });
    writeFileSync(
      join(cleanHome, '.gitconfig'),
      '[user]\n\tname = Global User\n\temail = global@example.invalid\n',
      'utf8',
    );
    const completeGlobal = checkEffectiveOkfyGitIdentity(repoDir, {}, 'UTC', cleanChildBaseEnv(cleanHome));
    expect(completeGlobal.ok).toBe(true);
    expect(completeGlobal.ident).toBe('Global User <global@example.invalid>');

    // 5. Explicit server.env GIT_COMMITTER_* overrides global/missing -> PASSES.
    rmSync(join(cleanHome, '.gitconfig'));
    const explicitServerEnv = checkEffectiveOkfyGitIdentity(
      repoDir,
      {
        env: {
          GIT_COMMITTER_NAME: 'Server Env',
          GIT_COMMITTER_EMAIL: 'server@example.invalid',
        },
      },
      'UTC',
      cleanChildBaseEnv(cleanHome),
    );
    expect(explicitServerEnv.ok).toBe(true);
    expect(explicitServerEnv.ident).toBe('Server Env <server@example.invalid>');
  });

  test.skipIf(!HAS_OKFY_PYTHON)(
    'README path in fresh disposable clean HOME: provision -> preflight -> Host smoke -> Review->direct OKFy note',
    async () => {
      const agentDir = join(tmpRoot, 'my-bundle-agent');
      // Deliberately export parent GIT_COMMITTER_* with clean HOME: provisioning MUST NOT
      // rely on parent GIT_* (which Host strips) and MUST set disclosed generic repo-local values.
      const env = cleanChildBaseEnv(cleanHome, {
        GIT_COMMITTER_NAME: 'ParentOnly',
        GIT_COMMITTER_EMAIL: 'parent-only@example.invalid',
      });

      // Step 1: README provision command
      const prov = spawnSync(
        process.execPath,
        [PROVISION_SCRIPT, '--dir', agentDir, '--okfy-python', OKFY_PYTHON],
        { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 60_000 },
      );
      expect(prov.status, prov.stderr + prov.stdout).toBe(0);
      expect(prov.stdout).toContain('set generic repo-local identity');
      expect(prov.stdout).toContain(DEFAULT_BUNDLE_GIT_NAME);
      expect(prov.stdout).toContain(DEFAULT_BUNDLE_GIT_EMAIL);

      // Global Git config in clean HOME must NOT have been created or touched.
      expect(existsSync(join(cleanHome, '.gitconfig'))).toBe(false);

      const bundleDir = join(agentDir, 'bundle');
      const localName = execFileSync('git', ['-C', bundleDir, 'config', '--local', '--get', 'user.name'], {
        env: cleanChildBaseEnv(cleanHome),
        encoding: 'utf8',
      }).trim();
      const localEmail = execFileSync('git', ['-C', bundleDir, 'config', '--local', '--get', 'user.email'], {
        env: cleanChildBaseEnv(cleanHome),
        encoding: 'utf8',
      }).trim();
      expect(localName).toBe(DEFAULT_BUNDLE_GIT_NAME);
      expect(localEmail).toBe(DEFAULT_BUNDLE_GIT_EMAIL);

      // Step 2: README preflight command from inside agentDir (Bun auto-loads ./.env)
      const preflight = spawnSync(
        process.execPath,
        [PREFLIGHT_SCRIPT, './recipe.json', '--json'],
        { cwd: agentDir, env: cleanChildBaseEnv(cleanHome), encoding: 'utf8', timeout: 60_000 },
      );
      expect(preflight.status, preflight.stderr + preflight.stdout).toBe(0);
      // Codes and structural facts only: the CLI prints no Git identity (a recipe ${VAR} can steer it).
      const parsedPreflight = JSON.parse(preflight.stdout) as {
        ok: boolean;
        checks: Array<{ name: string; ok: boolean; code: string }>;
      };
      expect(parsedPreflight.ok).toBe(true);
      expect(parsedPreflight.checks.find(c => c.name === 'git-committer-identity')).toMatchObject({ ok: true, code: 'ok' });
      expect(Object.hasOwn(parsedPreflight, 'gitCommitterIdent')).toBe(false);

      // Step 3: README offline mock Host CLI smoke from inside agentDir
      const smoke = spawnSync(
        process.execPath,
        [HOST_INDEX, './recipe.json'],
        {
          cwd: agentDir,
          env: cleanChildBaseEnv(cleanHome),
          input: 'Hello synthetic smoke.\n',
          encoding: 'utf8',
          timeout: 60_000,
        },
      );
      expect(smoke.status, smoke.stderr + smoke.stdout).toBe(0);
      expect(smoke.stdout).toContain('Synthetic host turn complete.');

      // Step 4: Prove exact synthetic fixture Review -> direct OKFy note through real Host
      // child-env filtering (NO manual GIT_* injection into server.env!) in clean HOME.
      const envMap = parseEnvFile(join(agentDir, '.env'));
      const savedEnv: Record<string, string | undefined> = {
        HOME: process.env.HOME,
        MEMORY_BUNDLE_PATH: process.env.MEMORY_BUNDLE_PATH,
        OKFY_MEMORY_COMMAND: process.env.OKFY_MEMORY_COMMAND,
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
      };
      process.env.HOME = cleanHome;
      process.env.MEMORY_BUNDLE_PATH = envMap.MEMORY_BUNDLE_PATH;
      process.env.OKFY_MEMORY_COMMAND = envMap.OKFY_MEMORY_COMMAND;
      delete process.env.GIT_COMMITTER_NAME;
      delete process.env.GIT_COMMITTER_EMAIL;
      delete process.env.GIT_AUTHOR_NAME;
      delete process.env.GIT_AUTHOR_EMAIL;

      try {
        const reviewResponseText = SYNTHETIC_REVIEW_RESPONSE;
        const expectedBody = SYNTHETIC_NOTE_BODY;
        const recipe = await loadRecipe(join(agentDir, 'recipe.json'));
        const registry = await loadExtensions(recipe);
        const timeZone = resolveTimeZone(recipe.agent.timezone);
        const reviewStoreDir = join(tmpRoot, 'review-store');
        const finalServers = mergeRecipeServers(
          (recipe.mcpServers ?? {}) as unknown as Record<string, Record<string, unknown>>,
          [],
        ).map((server) => ({
          ...server,
          env: composeMcplChildEnv(server.env as Record<string, string> | undefined, timeZone),
        }));
        const isolated = isolateWith(registry, recipe, finalServers, reviewStoreDir);
        const model = recipe.agent.model!;
        const strategy = buildFrameworkStrategy(recipe, model, timeZone, registry, 'PilotAgent') as BundleMemoryStrategy;
        const bundleMod = registry.modules[0]!.factory({
          timeZone,
          storePath: reviewStoreDir,
          model,
          config: registry.modules[0]!.config,
          agentName: 'PilotAgent',
          denyTools: [],
          strategyFactory: () => buildFrameworkStrategy(recipe, model, timeZone, registry, 'PilotAgent'),
        }) as BundleMemoryModule;
        const adapter = new MockAdapter({
          echoMode: false,
          responseQueue: ['Synthetic ordinary reply.', reviewResponseText],
          defaultResponse: 'Synthetic fallback.',
        });
        const fw = await AgentFramework.create({
          storePath: reviewStoreDir,
          membrane: new Membrane(adapter, extensionRequestHooks(registry)),
          agents: [
            {
              ...buildFrameworkAgentConfig(recipe, 'PilotAgent', model, strategy),
              contextBudgetTokens: 20_000,
              maxTokens: 200,
              denyToolsAtDispatch: isolated.denyToolsAtDispatch,
            },
          ],
          modules: [new TestInboxModule(), bundleMod, new HistoryModule()],
          mcplServers: isolated.servers, channelTools: true,
        });
        frameworksToStop.push(fw);
        bundleMod.setFramework(fw);
        fw.start();

        const beforeHead = execFileSync('git', ['-C', bundleDir, 'rev-parse', 'HEAD'], {
          env: cleanChildBaseEnv(cleanHome),
          encoding: 'utf8',
        }).trim();

        fw.pushEvent({
          type: 'external-message',
          source: 'test',
          content: SYNTHETIC_TURN_TEXT,
        } as unknown as ProcessEvent);
        await fw.runUntilIdle();

        const review = await strategy.triggerMemoryReview();
        expect(review.ok, review.ok ? '' : review.reason).toBe(true);
        if (review.ok) {
          expect(review.gitCommit).toMatch(/^[0-9a-f]{40}$/);
          expect(review.pendingGeneration?.sharedNote?.id).toBe(SYNTHETIC_NOTE_ID);
        }

        const afterHead = execFileSync('git', ['-C', bundleDir, 'rev-parse', 'HEAD'], {
          env: cleanChildBaseEnv(cleanHome),
          encoding: 'utf8',
        }).trim();
        expect(afterHead).not.toBe(beforeHead);

        const notePath = join(bundleDir, 'notes', 'harbor-lantern-bell.md');
        expect(existsSync(notePath)).toBe(true);
        const noteText = readFileSync(notePath, 'utf8');
        expect(noteText).toContain('type: Memory');
        expect(noteText).toContain(expectedBody);

        const commitIdent = execFileSync('git', ['-C', bundleDir, 'log', '-1', '--format=%an <%ae>|%cn <%ce>'], {
          env: cleanChildBaseEnv(cleanHome),
          encoding: 'utf8',
        }).trim();
        expect(commitIdent).toBe(
          `memory-review/1 <memory-review-1@okfy.invalid>|${DEFAULT_BUNDLE_GIT_NAME} <${DEFAULT_BUNDLE_GIT_EMAIL}>`,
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

  test.skipIf(!HAS_OKFY_PYTHON)(
    'provisioning preserves complete existing Git committer identity, refuses partial guessing, refuses existing bundles, and preflight fails closed before model use',
    () => {
      // 1. Existing complete usable identity in ~/.gitconfig -> PRESERVED (no repo-local override, global untouched).
      const gitconfigPath = join(cleanHome, '.gitconfig');
      const originalGitconfig = '[user]\n\tname = Preserved Operator\n\temail = preserved@example.invalid\n';
      writeFileSync(gitconfigPath, originalGitconfig, 'utf8');

      const preservedDir = join(tmpRoot, 'preserved-agent');
      const res1 = spawnSync(
        process.execPath,
        [PROVISION_SCRIPT, '--dir', preservedDir, '--okfy-python', OKFY_PYTHON],
        { cwd: REPO_ROOT, env: cleanChildBaseEnv(cleanHome), encoding: 'utf8', timeout: 60_000 },
      );
      expect(res1.status, res1.stderr + res1.stdout).toBe(0);
      expect(res1.stdout).toContain(
        'expected pin ebb8827d0cfd587c01da666a8ad8864bf9df7d32; not verified in source=python-env',
      );
      expect(res1.stdout).not.toContain('verified pin');
      expect(res1.stdout).toContain('preserved existing usable identity (Preserved Operator <preserved@example.invalid>)');
      expect(readFileSync(gitconfigPath, 'utf8')).toBe(originalGitconfig);

      const localCheck = spawnSync(
        'git',
        ['-C', join(preservedDir, 'bundle'), 'config', '--local', '--get', 'user.name'],
        { env: cleanChildBaseEnv(cleanHome), encoding: 'utf8' },
      );
      expect(localCheck.status).not.toBe(0);

      // 2. Refuses to modify an existing managed directory OR an unrelated existing bundle directly.
      const headBefore = execFileSync('git', ['-C', join(preservedDir, 'bundle'), 'rev-parse', 'HEAD'], {
        env: cleanChildBaseEnv(cleanHome),
        encoding: 'utf8',
      }).trim();
      for (const existingTarget of [preservedDir, join(preservedDir, 'bundle')]) {
        const dup = spawnSync(
          process.execPath,
          [PROVISION_SCRIPT, '--dir', existingTarget, '--okfy-python', OKFY_PYTHON],
          { cwd: REPO_ROOT, env: cleanChildBaseEnv(cleanHome), encoding: 'utf8', timeout: 30_000 },
        );
        expect(dup.status).not.toBe(0);
        expect(dup.stderr).toContain('Refusing to modify existing non-empty directory');
      }
      expect(
        execFileSync('git', ['-C', join(preservedDir, 'bundle'), 'rev-parse', 'HEAD'], {
          env: cleanChildBaseEnv(cleanHome),
          encoding: 'utf8',
        }).trim(),
      ).toBe(headBefore);

      // 3. Partial identity in ~/.gitconfig (email only) -> NOT complete; sets disclosed generic repo-local
      //    values instead of guessing personal name from GECOS; ~/.gitconfig untouched.
      const partialGitconfig = '[user]\n\temail = partial@example.invalid\n';
      writeFileSync(gitconfigPath, partialGitconfig, 'utf8');
      const partialDir = join(tmpRoot, 'partial-agent');
      const res2 = spawnSync(
        process.execPath,
        [PROVISION_SCRIPT, '--dir', partialDir, '--okfy-python', OKFY_PYTHON],
        { cwd: REPO_ROOT, env: cleanChildBaseEnv(cleanHome), encoding: 'utf8', timeout: 60_000 },
      );
      expect(res2.status, res2.stderr + res2.stdout).toBe(0);
      expect(res2.stdout).toContain('set generic repo-local identity');
      expect(readFileSync(gitconfigPath, 'utf8')).toBe(partialGitconfig);

      // 4. Preflight fails closed BEFORE model use if Git committer identity is missing from effective
      //    OKFy child context, EVEN WHEN parent shell exports GIT_COMMITTER_*.
      rmSync(gitconfigPath);
      const failPreflight = spawnSync(
        process.execPath,
        [PREFLIGHT_SCRIPT, './recipe.json'],
        {
          cwd: preservedDir,
          env: cleanChildBaseEnv(cleanHome, {
            GIT_COMMITTER_NAME: 'ParentOnly',
            GIT_COMMITTER_EMAIL: 'parent@example.invalid',
          }),
          encoding: 'utf8',
          timeout: 60_000,
        },
      );
      expect(failPreflight.status).toBe(1);
      expect(failPreflight.stdout).toContain('[FAIL] git-committer-identity');
      expect(failPreflight.stdout).toContain('filters parent GIT_*');
      expect(failPreflight.stdout).toContain('config --local user.name');
    },
    120_000,
  );

  test.skipIf(!HAS_OKFY_PYTHON || !HAS_LOCAL_OKFY_REPO)(
    'provisioning supports --okfy-repo exact Git object archive pin alongside --okfy-python',
    () => {
      const repoAgentDir = join(tmpRoot, 'archive-agent');
      const res = spawnSync(
        process.execPath,
        [
          PROVISION_SCRIPT,
          '--dir',
          repoAgentDir,
          '--okfy-python',
          OKFY_PYTHON,
          '--okfy-repo',
          OKFY_REPO,
        ],
        { cwd: REPO_ROOT, env: cleanChildBaseEnv(cleanHome), encoding: 'utf8', timeout: 60_000 },
      );
      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(res.stdout).toContain(
        'verified pin ebb8827d0cfd587c01da666a8ad8864bf9df7d32, source=git-archive',
      );
      expect(readFileSync(join(repoAgentDir, 'okfy-mcp'), 'utf8')).toContain('PYTHONPATH=');
    },
    60_000,
  );
});
