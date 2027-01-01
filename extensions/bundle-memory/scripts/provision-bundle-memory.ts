import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTimeZone } from '@animalabs/agent-framework';
import { readDnaManifest } from '../dna-manifest.js';
import {
  DEFAULT_BUNDLE_GIT_EMAIL,
  DEFAULT_BUNDLE_GIT_NAME,
  buildEffectiveOkfyChildEnv,
  checkEffectiveOkfyGitIdentity,
} from './bundle-memory-git-identity.js';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..', '..');
const SAMPLE_DIR = resolve(SCRIPT_DIR, '..', 'pilots');
const SAMPLE_PROFILE_PATH = join(SAMPLE_DIR, 'okfy-memory-profile.sample.json');
const SAMPLE_RECIPE_PATH = join(SAMPLE_DIR, 'pilot-recipe.sample.json');
const PYTHON_HELPER_PATH = join(SCRIPT_DIR, 'provision-bundle-okfy.py');
const PREFLIGHT_SCRIPT_PATH = join(SCRIPT_DIR, 'preflight-bundle-memory.ts');
const EXTENSION_ENTRY_PATH = join(REPO_ROOT, 'extensions', 'bundle-memory', 'index.ts');

export interface ProvisionOptions {
  readonly targetDir: string;
  readonly okfyPython: string;
  readonly okfyRepo?: string;
  readonly agentName?: string;
  readonly hostEnv?: NodeJS.ProcessEnv;
}

export interface ProvisionResult {
  readonly targetDir: string;
  readonly bundleDir: string;
  readonly dataDir: string;
  readonly launcherPath: string;
  readonly recipePath: string;
  readonly envFilePath: string;
  readonly okfyPin: string;
  readonly okfySourceMode: 'git-archive' | 'python-env';
  readonly dnaSha256: string;
  readonly gitIdentityMode: 'preserved' | 'repo-local-generic';
  readonly gitCommitterIdent: string;
}

function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** The commit of OKFy the sample is for. */
export function readSampleOkfyPin(): string {
  const profile = JSON.parse(readFileSync(SAMPLE_PROFILE_PATH, 'utf8')) as { okfySourcePin?: string };
  if (typeof profile.okfySourcePin !== 'string' || !/^[0-9a-f]{40}$/.test(profile.okfySourcePin)) {
    throw new Error(`Invalid okfySourcePin in ${SAMPLE_PROFILE_PATH}`);
  }
  return profile.okfySourcePin;
}

function extractPinnedOkfyArchive(okfyRepo: string, pin: string, destDir: string, env: NodeJS.ProcessEnv): void {
  const verify = spawnSync('git', ['-C', okfyRepo, 'rev-parse', '--verify', `${pin}^{commit}`], {
    env,
    encoding: 'utf8',
  });
  if (verify.error || verify.status !== 0) {
    throw new Error(
      `OKFy repository ${okfyRepo} does not contain required commit ${pin}: ${verify.error?.message ?? (verify.stderr || '').trim()}`,
    );
  }
  mkdirSync(destDir, { recursive: true });
  const archive = spawnSync('git', ['-C', okfyRepo, 'archive', pin], {
    env,
    maxBuffer: 128 * 1024 * 1024,
  });
  if (archive.error || archive.status !== 0) {
    throw new Error(
      `git archive ${pin} failed in ${okfyRepo}: ${archive.error?.message ?? Buffer.from(archive.stderr ?? '').toString('utf8').trim()}`,
    );
  }
  const untar = spawnSync('tar', ['-x', '-C', destDir], {
    env,
    input: archive.stdout,
    encoding: 'utf8',
  });
  if (untar.error || untar.status !== 0) {
    throw new Error(`tar extract failed for OKFy archive: ${untar.error?.message ?? (untar.stderr || '').trim()}`);
  }
}

export function provisionBundleMemory(options: ProvisionOptions): ProvisionResult {
  const hostEnv = options.hostEnv ?? process.env;
  const okfyPin = readSampleOkfyPin();
  const targetDirInput = resolve(options.targetDir);

  if (!options.okfyPython || !isAbsolute(options.okfyPython)) {
    throw new Error('--okfy-python (or OKFY_PYTHON) must be an absolute path to a Python interpreter');
  }
  try {
    accessSync(options.okfyPython, constants.X_OK);
  } catch (err) {
    throw new Error(
      `OKFy Python interpreter is not executable (${options.okfyPython}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // Preserve symlink path (do NOT realpathSync): Python venvs locate pyvenv.cfg
  // relative to the invoked symlink path (PEP 405), not the target /usr/bin/python3.
  const okfyPython = resolve(options.okfyPython);

  const okfyRepo = options.okfyRepo ? resolve(options.okfyRepo) : undefined;
  if (okfyRepo && !existsSync(okfyRepo)) {
    throw new Error(`--okfy-repo path does not exist: ${okfyRepo}`);
  }

  // Never modify an existing bundle or pollute a non-empty directory.
  if (existsSync(targetDirInput)) {
    if (!statSync(targetDirInput).isDirectory()) {
      throw new Error(`Refusing to modify existing non-directory path: ${targetDirInput}`);
    }
    const existing = readdirSync(targetDirInput);
    if (existing.length > 0) {
      throw new Error(
        `Refusing to modify existing non-empty directory ${targetDirInput} (${existing.slice(0, 5).join(', ')}). ` +
          'Choose a new or empty --dir for provisioning.',
      );
    }
  }

  mkdirSync(targetDirInput, { recursive: true });
  const targetDir = realpathSync(targetDirInput);
  const bundleDir = join(targetDir, 'bundle');
  const dataDir = join(targetDir, 'data');
  // Windows runs no script by its first line: the launcher there is the one that pip made for this Python.
  const windows = process.platform === 'win32';
  const launcherPath = !windows ? join(targetDir, 'okfy-mcp')
    : [join(dirname(okfyPython), 'Scripts', 'okfy-mcp.exe'), join(dirname(okfyPython), 'okfy-mcp.exe')].find(file => existsSync(file)) ?? '';
  if (!launcherPath) throw new Error(`OKFy's MCP server is not installed for ${okfyPython}: there is no okfy-mcp.exe beside it`);
  if (windows && okfyRepo) throw new Error('--okfy-repo does not work on Windows: install OKFy into the Python that --okfy-python names');
  const recipePath = join(targetDir, 'recipe.json');
  const envFilePath = join(targetDir, '.env');
  const okfySrcDir = join(targetDir, 'okfy-src');

  const timeZone = resolveTimeZone(hostEnv.AGENT_TIMEZONE);
  const effectiveChildEnv = buildEffectiveOkfyChildEnv({}, timeZone, hostEnv);

  let okfyPythonPath: string | undefined;
  let okfySourceMode: 'git-archive' | 'python-env' = 'python-env';
  if (okfyRepo) {
    extractPinnedOkfyArchive(okfyRepo, okfyPin, okfySrcDir, effectiveChildEnv);
    okfyPythonPath = `${join(okfySrcDir, 'core', 'src')}:${join(okfySrcDir, 'adapters', 'mcp', 'src')}`;
    okfySourceMode = 'git-archive';
  }

  // Check whether the effective OKFy child context ALREADY has a complete
  // usable committer identity (e.g., user's ~/.gitconfig). Parent-shell-only
  // GIT_COMMITTER_* is filtered out by AF, so it does NOT count as usable.
  const preCommitter = checkEffectiveOkfyGitIdentity(null, {}, timeZone, hostEnv, 'GIT_COMMITTER_IDENT');
  const gitIdentityMode: 'preserved' | 'repo-local-generic' = preCommitter.ok
    ? 'preserved'
    : 'repo-local-generic';

  const pythonEnv: NodeJS.ProcessEnv = {
    ...effectiveChildEnv,
    PYTHONDONTWRITEBYTECODE: '1',
    ...(okfyPythonPath ? { PYTHONPATH: okfyPythonPath } : {}),
  };

  const helperArgs = [PYTHON_HELPER_PATH, bundleDir, SAMPLE_DIR, okfyPin];
  if (okfyPythonPath) helperArgs.push('--require-pythonpath');

  if (gitIdentityMode === 'repo-local-generic') {
    // Transient env ONLY for init_bundle's first commit before repo-local
    // config can be written; never touches global Git config.
    pythonEnv.GIT_AUTHOR_NAME = DEFAULT_BUNDLE_GIT_NAME;
    pythonEnv.GIT_AUTHOR_EMAIL = DEFAULT_BUNDLE_GIT_EMAIL;
    pythonEnv.GIT_COMMITTER_NAME = DEFAULT_BUNDLE_GIT_NAME;
    pythonEnv.GIT_COMMITTER_EMAIL = DEFAULT_BUNDLE_GIT_EMAIL;
    helperArgs.push('--repo-local-name', DEFAULT_BUNDLE_GIT_NAME, '--repo-local-email', DEFAULT_BUNDLE_GIT_EMAIL);
  } else {
    // Preserve existing complete committer identity. If the user configured
    // committer.name/email without user.name/email, supply a transient author
    // only for provisioning commits without writing repo-local config.
    const preAuthor = checkEffectiveOkfyGitIdentity(null, {}, timeZone, hostEnv, 'GIT_AUTHOR_IDENT');
    if (!preAuthor.ok) {
      pythonEnv.GIT_AUTHOR_NAME = DEFAULT_BUNDLE_GIT_NAME;
      pythonEnv.GIT_AUTHOR_EMAIL = DEFAULT_BUNDLE_GIT_EMAIL;
    }
  }

  try {
    const prov = spawnSync(okfyPython, ['-B', ...helperArgs], {
      env: pythonEnv,
      encoding: 'utf8',
    });
    if (prov.error || prov.status !== 0) {
      const detail = (prov.stderr || prov.stdout || prov.error?.message || `exit ${prov.status}`).trim();
      throw new Error(`OKFy bundle provisioning failed: ${detail}`);
    }

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const manifest = readDnaManifest(bundleDir);
    const dnaSha256 = manifest.sha256;

    const launcherLines = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'export PYTHONDONTWRITEBYTECODE=1',
      ...(okfyPythonPath ? [`export PYTHONPATH=${shSingleQuote(okfyPythonPath)}`] : []),
      `exec ${shSingleQuote(okfyPython)} -B -m okfy_mcp "$@"`,
      '',
    ];
    if (!windows) {
      writeFileSync(launcherPath, launcherLines.join('\n'), { mode: 0o755 });
      chmodSync(launcherPath, 0o755);
    }

    const recipe = JSON.parse(readFileSync(SAMPLE_RECIPE_PATH, 'utf8')) as {
      agent: { name: string };
      extensions: { 'bundle-memory': { path: string; config: { dnaSha256: string } } };
    };
    if (options.agentName) recipe.agent.name = options.agentName;
    recipe.extensions['bundle-memory'].path = realpathSync(EXTENSION_ENTRY_PATH);
    recipe.extensions['bundle-memory'].config.dnaSha256 = dnaSha256;
    writeFileSync(recipePath, `${JSON.stringify(recipe, null, 2)}\n`, 'utf8');

    const envContents = [
      '# Non-secret local paths for this bundle-memory agent (loaded automatically by Bun from this directory).',
      `MEMORY_BUNDLE_PATH=${bundleDir}`,
      `OKFY_MEMORY_COMMAND=${launcherPath}`,
      `DATA_DIR=${dataDir}`,
      '',
    ].join('\n');
    writeFileSync(envFilePath, envContents, 'utf8');

    // Verify the final provisioned bundle passes full preflight in the real CLI environment.
    const preflightEnv: NodeJS.ProcessEnv = {
      ...hostEnv,
      MEMORY_BUNDLE_PATH: bundleDir,
      OKFY_MEMORY_COMMAND: launcherPath,
      DATA_DIR: dataDir,
    };
    const preflight = spawnSync(
      process.execPath,
      [PREFLIGHT_SCRIPT_PATH, recipePath, '--data-dir', dataDir, '--json'],
      { env: preflightEnv, encoding: 'utf8', cwd: targetDir },
    );
    if (preflight.error || preflight.status !== 0) {
      const detail = (preflight.stderr || preflight.stdout || preflight.error?.message || `exit ${preflight.status}`).trim();
      throw new Error(`Post-provision preflight failed:\n${detail}`);
    }
    // The preflight CLI prints only codes, counts and booleans, not the identity:
    // read it here, as the preflight did (the provisioned memory connector sets no env).
    const gitCommitterIdent = checkEffectiveOkfyGitIdentity(bundleDir, {}, timeZone, preflightEnv).ident ??
      `${DEFAULT_BUNDLE_GIT_NAME} <${DEFAULT_BUNDLE_GIT_EMAIL}>`;

    return {
      targetDir,
      bundleDir,
      dataDir,
      launcherPath,
      recipePath,
      envFilePath,
      okfyPin,
      okfySourceMode,
      dnaSha256,
      gitIdentityMode,
      gitCommitterIdent,
    };
  } catch (err) {
    // Clean up partial managed artifacts from a failed new provisioning run.
    for (const entry of [bundleDir, dataDir, ...(windows ? [] : [launcherPath]), recipePath, envFilePath, okfySrcDir]) {
      if (existsSync(entry)) rmSync(entry, { recursive: true, force: true });
    }
    throw err;
  }
}

function usage(): string {
  return [
    'Usage: bun extensions/bundle-memory/scripts/provision-bundle-memory.ts --dir <new-agent-dir> --okfy-python <abs-python> [--okfy-repo <abs-okfy-git-repo>] [--name <AgentName>]',
    '',
    'Creates a new managed Connectome bundle-memory agent directory using the existing Host sample',
    `and pinned OKFy ${readSampleOkfyPin()}. Pass --okfy-repo to extract and verify`,
    'the exact OKFy commit (python-env mode without --okfy-repo does not verify the installed OKFy commit).',
    'Refuses to modify existing bundles and never changes global Git configuration.',
  ].join('\n');
}

function parseCli(argv: string[]): ProvisionOptions | { help: true } {
  let targetDir: string | undefined;
  let okfyPython: string | undefined = process.env.OKFY_PYTHON;
  let okfyRepo: string | undefined = process.env.OKFY_REPO;
  let agentName: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') return { help: true };
    const next = () => {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} requires a value`);
      return value;
    };
    if (arg === '--dir') targetDir = next();
    else if (arg === '--okfy-python') okfyPython = next();
    else if (arg === '--okfy-repo') okfyRepo = next();
    else if (arg === '--name') agentName = next();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!targetDir) throw new Error('Missing required --dir <new-agent-dir>');
  if (!okfyPython) throw new Error('Missing required --okfy-python <abs-python> (or OKFY_PYTHON)');
  return { targetDir, okfyPython, okfyRepo, agentName };
}

if (import.meta.main) {
  try {
    const parsed = parseCli(process.argv.slice(2));
    if ('help' in parsed) {
      console.log(usage());
      process.exit(0);
    }
    const res = provisionBundleMemory(parsed);
    const hostIndex = realpathSync(join(REPO_ROOT, 'src', 'index.ts'));
    console.log(`Provisioned new bundle-memory agent in ${res.targetDir}`);
    console.log(`  Bundle:        ${res.bundleDir}`);
    console.log(`  Data dir:      ${res.dataDir}`);
    const okfyPinStatus =
      res.okfySourceMode === 'git-archive'
        ? `verified pin ${res.okfyPin}, source=git-archive`
        : `expected pin ${res.okfyPin}; not verified in source=python-env`;
    console.log(`  OKFy launcher: ${res.launcherPath} (${okfyPinStatus})`);
    console.log(`  Recipe:        ${res.recipePath}`);
    console.log(`  Env file:      ${res.envFilePath}`);
    console.log(`  DNA sha256:    ${res.dnaSha256}`);
    if (res.gitIdentityMode === 'preserved') {
      console.log(`  Git committer: preserved existing usable identity (${res.gitCommitterIdent}); no Git config modified.`);
    } else {
      console.log(`  Git committer: set generic repo-local identity in ${join(res.bundleDir, '.git', 'config')}:`);
      console.log(`                 user.name  = ${DEFAULT_BUNDLE_GIT_NAME}`);
      console.log(`                 user.email = ${DEFAULT_BUNDLE_GIT_EMAIL}`);
      console.log('                 (global Git config untouched; override repo-locally with git -C <bundle> config --local ...)');
    }
    console.log('\nNext steps:');
    console.log(`  cd ${shSingleQuote(res.targetDir)}`);
    console.log(`  bun ${shSingleQuote(realpathSync(PREFLIGHT_SCRIPT_PATH))} ./recipe.json`);
    console.log(`  printf 'Hello synthetic smoke.\\n' | bun ${shSingleQuote(hostIndex)} ./recipe.json`);
  } catch (err) {
    console.error(`provision-bundle-memory: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
