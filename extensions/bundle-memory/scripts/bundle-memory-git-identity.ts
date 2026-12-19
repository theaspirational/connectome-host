import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as agentFramework from '@animalabs/agent-framework';
import type { McplServerConfig } from '@animalabs/agent-framework';
import { hostModule } from './host.js';

/** The host's own child environment for an MCPL server (its mcpl-config.ts). */
const { composeMcplChildEnv } = await hostModule('src/mcpl-config.ts') as {
  composeMcplChildEnv(env: Record<string, string> | undefined, timeZone: string): Record<string, string>;
};

/**
 * Mirrors `@animalabs/agent-framework`'s `CHILD_ENV_ALLOWLIST` in
 * `mcpl/transport.ts` when `buildChildEnv` is not exported on the top-level
 * package entry. Parent `GIT_*` variables are intentionally excluded.
 */
const AF_CHILD_ENV_ALLOWLIST = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'TZ',
  'TMPDIR', 'TMP', 'TEMP',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  '__CF_USER_TEXT_ENCODING',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'USERNAME',
]);

type AfBuildChildEnv = (
  config: Pick<McplServerConfig, 'env' | 'inheritEnv'>,
  hostEnv?: NodeJS.ProcessEnv,
) => NodeJS.ProcessEnv;

function buildAfChildEnv(
  config: Pick<McplServerConfig, 'env' | 'inheritEnv'>,
  hostEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const fn = (agentFramework as { buildChildEnv?: AfBuildChildEnv }).buildChildEnv;
  if (typeof fn === 'function') {
    return fn(config, hostEnv);
  }
  const env: NodeJS.ProcessEnv = config.inheritEnv === true ? { ...hostEnv } : {};
  if (config.inheritEnv !== true) {
    for (const [key, value] of Object.entries(hostEnv)) {
      if (value === undefined) continue;
      if (AF_CHILD_ENV_ALLOWLIST.has(key) || key.startsWith('LC_')) {
        env[key] = value;
      }
    }
  }
  return { ...env, ...(config.env ?? {}) };
}

/**
 * Disclosed generic repo-local Git identity used ONLY when provisioning a new
 * managed bundle whose effective OKFy child environment lacks a complete usable
 * committer identity. Never written to global Git config and never applied to
 * existing bundles.
 */
export const DEFAULT_BUNDLE_GIT_NAME = 'Connectome Bundle Memory';
export const DEFAULT_BUNDLE_GIT_EMAIL = 'bundle-memory@localhost.invalid';

const OKFY_GIT_ALLOW_PREFIXES = ['GIT_AUTHOR_', 'GIT_COMMITTER_', 'GIT_CONFIG', 'GIT_SSH'];
const OKFY_GIT_ALLOW_EXACT = new Set(['GIT_TERMINAL_PROMPT', 'GIT_ASKPASS', 'GIT_EXEC_PATH']);

export interface GitIdentityCheckResult {
  readonly ok: boolean;
  readonly ident?: string;
  readonly raw?: string;
  readonly reason?: string;
  readonly childEnv: NodeJS.ProcessEnv;
}

/**
 * Mirror the exact environment OKFy's `run_git` receives when Connectome Host
 * launches the stdio connector through AgentFramework:
 *   1. Host `composeMcplChildEnv(server.env, timeZone)`
 *   2. AF `buildChildEnv({ env, inheritEnv }, hostEnv)` (strips parent `GIT_*`)
 *   3. OKFy `okfy.gitenv.git_env()` filter (strips repo-location `GIT_*` keys)
 */
export function buildEffectiveOkfyChildEnv(
  serverConfig: Pick<McplServerConfig, 'env' | 'inheritEnv'>,
  timeZone: string,
  hostEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const composed = composeMcplChildEnv(serverConfig.env, timeZone);
  const afEnv = buildAfChildEnv(
    { env: composed, inheritEnv: serverConfig.inheritEnv },
    hostEnv,
  );
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(afEnv)) {
    if (typeof value !== 'string') continue;
    if (
      key.startsWith('GIT_') &&
      !OKFY_GIT_ALLOW_EXACT.has(key) &&
      !OKFY_GIT_ALLOW_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      continue;
    }
    env[key] = value;
  }
  return env;
}

function runGitIdentVar(
  repoPath: string,
  variable: 'GIT_COMMITTER_IDENT' | 'GIT_AUTHOR_IDENT',
  env: NodeJS.ProcessEnv,
): GitIdentityCheckResult {
  // `user.useConfigOnly=true` forces Git to require an explicitly configured
  // name and email rather than guessing personal identity from GECOS/hostname.
  const result = spawnSync(
    'git',
    ['-C', repoPath, '-c', 'user.useConfigOnly=true', 'var', variable],
    { env, encoding: 'utf8' },
  );
  if (result.error) {
    return {
      ok: false,
      reason: `git could not be executed in effective OKFy child environment: ${result.error.message}`,
      childEnv: env,
    };
  }
  const raw = (result.stdout ?? '').trim();
  const identMatch = raw.match(/^(.+ <.+>) \d+ [+-]\d{4}$/);
  if (result.status === 0 && identMatch?.[1]) {
    return { ok: true, ident: identMatch[1], raw, childEnv: env };
  }
  const errLine = (result.stderr || result.stdout || `git exited with status ${result.status ?? 'unknown'}`)
    .trim()
    .split('\n')
    .find((line) => line.trim().length > 0) ?? 'unknown Git identity error';
  return { ok: false, reason: errLine, childEnv: env };
}

/**
 * Check whether Git resolves a complete, explicitly configured committer (or
 * author) identity in the effective OKFy child context.
 *
 * When `bundlePath` is `null` (pre-init check before creating a new managed
 * bundle), probes inside a fresh empty Git repository so ancestor repositories
 * (such as the connectome-host checkout) cannot leak local `.git/config`.
 */
export function checkEffectiveOkfyGitIdentity(
  bundlePath: string | null,
  serverConfig: Pick<McplServerConfig, 'env' | 'inheritEnv'>,
  timeZone: string,
  hostEnv: NodeJS.ProcessEnv = process.env,
  variable: 'GIT_COMMITTER_IDENT' | 'GIT_AUTHOR_IDENT' = 'GIT_COMMITTER_IDENT',
): GitIdentityCheckResult {
  const childEnv = buildEffectiveOkfyChildEnv(serverConfig, timeZone, hostEnv);
  if (bundlePath !== null) {
    return runGitIdentVar(bundlePath, variable, childEnv);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'bundle-memory-git-check-'));
  try {
    const init = spawnSync('git', ['init', '-q', scratch], { env: childEnv, encoding: 'utf8' });
    if (init.error || init.status !== 0) {
      return {
        ok: false,
        reason: `git init probe failed: ${init.error?.message ?? (init.stderr || `exit ${init.status}`)}`,
        childEnv,
      };
    }
    return runGitIdentVar(scratch, variable, childEnv);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function formatMissingGitIdentityHint(bundlePath: string): string {
  return [
    'Connectome Host filters parent GIT_* variables from the OKFy stdio child process,',
    'so OKFy memory commits fail with E_MEMORY_ROLLBACK unless a complete Git committer',
    'identity is visible in the child environment (repo-local or user Git config).',
    'To configure a repo-local identity for this bundle without changing global Git config:',
    `  git -C ${JSON.stringify(bundlePath)} config --local user.name ${JSON.stringify(DEFAULT_BUNDLE_GIT_NAME)}`,
    `  git -C ${JSON.stringify(bundlePath)} config --local user.email ${JSON.stringify(DEFAULT_BUNDLE_GIT_EMAIL)}`,
  ].join('\n');
}
