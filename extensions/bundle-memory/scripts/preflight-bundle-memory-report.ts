/**
 * The public report of the bundle-memory preflight CLI: a closed schema of
 * fixed check names, fixed codes, and facts that are only counts and
 * booleans. The check child encodes it; the CLI parent accepts nothing else.
 *
 * This module imports nothing, so the CLI parent loads no Host, framework or
 * extension code.
 */

/** Check names, in the order the preflight runs them. */
export const ADMISSION_CHECKS = ['recipe', 'host-isolation'] as const;
export const FULL_CHECKS = [
  ...ADMISSION_CHECKS, 'dna-manifest', 'bundle-policy', 'git-committer-identity', 'okfy-launcher', 'provider',
] as const;
export type CheckName = typeof FULL_CHECKS[number];

/** Facts: each a count (a non-negative integer) or a boolean, never a name. */
const FACT_TYPES = {
  /** recipe-extensions: how many extensions the recipe declares. */
  extensions: 'count',
  /** legacy-store: the Host would migrate the store into sessions/ at start. */
  migrationPending: 'boolean',
  /** session-id-not-plain: how many ids are not single plain path components. */
  sessionIds: 'count',
  /** connector-set: resolved connectors besides memory that are not opted in. */
  notOptedIn: 'count',
  /** connector-set: how many resolved connectors have the id memory (when not 1). */
  memoryConnectors: 'count',
  /** host-isolation passed: admitted ordinary connectors. */
  connectors: 'count',
  /** host-isolation passed: sessions.json is missing, and the Host would select the one store there again at start. */
  reselects: 'boolean',
  /** dna-manifest passed: files. */
  files: 'count',
  /** okfy-launcher passed: tools advertised. */
  tools: 'count',
  /** launcher-missing-tools: required tools not advertised. */
  missing: 'count',
} as const satisfies Record<string, 'count' | 'boolean'>;
export type FactName = keyof typeof FACT_TYPES;
export type PublicFacts = Partial<Record<FactName, number | boolean>>;

const GIT_NAME = 'Connectome Bundle Memory';
const GIT_EMAIL = 'bundle-memory@localhost.invalid';

/** Every failure code a check can report, with fixed text the CLI prints for it. */
export const CODE_TEXT = {
  'recipe-url': 'the recipe must be a local file (the Cook runtime recipe), not a URL; nothing was fetched',
  'recipe-not-found': 'the recipe file does not exist',
  'recipe-not-regular': 'the recipe is not a regular file (a symlink, FIFO, socket, device or directory is refused, not read)',
  'recipe-unreadable': 'the recipe file cannot be opened or read',
  'recipe-invalid-json': 'the recipe is not valid JSON',
  'recipe-env-unset': 'the recipe references an environment variable that is not set',
  'recipe-guidance-env-reference': 'bundle-memory reviewInstructions must not contain ${NAME} references; write the guidance as literal text',
  'recipe-invalid': 'the Host\'s recipe loader refuses the recipe',
  'recipe-strategy': 'the recipe\'s agent.strategy.type must be "bundle-memory"',
  'recipe-system-prompt': 'bundle-memory requires an empty agent.systemPrompt (a URL is refused, not fetched)',
  'recipe-context-unfit': 'the model\'s context window does not fit the recipe\'s strategy budget',
  'recipe-extensions': 'the only extension must be "bundle-memory" (companion extensions are refused, not imported)',
  'recipe-extension-kind': 'extensions["bundle-memory"].kind must be "strategy"',
  'recipe-extension-path': 'extensions["bundle-memory"].path must be this build\'s extensions/bundle-memory/index.ts, checked before any import',
  'build-extension-missing': 'this build has no extensions/bundle-memory/index.ts',
  'bundle-memory-config-invalid': 'the bundle-memory extension config is invalid',
  'legacy-store': 'a legacy DATA_DIR/store exists (migrationPending: the Host would move it into sessions/ at start); not a supported layout',
  'session-layout-refused': 'Host session layout is ambiguous, incomplete or inconsistent; check mounts and the selection before admission',
  'session-not-reselectable': 'DATA_DIR/sessions.json is missing and the Host would refuse to select the one store there again; a start of the Host changes nothing then, and names what stops it. Otherwise restore sessions.json',
  'session-index-not-regular': 'DATA_DIR/sessions.json is not a single-link regular file (a symlink, FIFO, socket, device or directory is refused, not opened)',
  'session-index-unreadable': 'DATA_DIR/sessions.json is not a sessions index the Host can use',
  'session-id-not-plain': 'DATA_DIR/sessions.json has a session id that is not a single plain path component',
  'sessions-symlink': 'DATA_DIR/sessions is a symlink; the supported layout is a plain directory',
  'sessions-not-directory': 'DATA_DIR/sessions is not a directory',
  'sessions-outside': 'DATA_DIR/sessions does not resolve inside DATA_DIR',
  'sessions-symlink-inside': 'a symlink under DATA_DIR/sessions; the supported layout has none at any depth',
  'sessions-special-file': 'a FIFO, socket, device or other special file under DATA_DIR/sessions; the supported layout has only directories and regular files',
  'sessions-mount-point': 'another filesystem is mounted under DATA_DIR/sessions',
  'sessions-changed': 'DATA_DIR/sessions changed while it was read',
  'server-file-not-regular': 'mcpl-servers.json in the working directory is not a regular file (a symlink, FIFO, socket, device or directory is refused, not read)',
  'server-files-invalid': 'mcpl-servers.json in the working directory cannot be read',
  'extension-no-tool-isolation': 'the bundle-memory extension did not register toolIsolation',
  'host-tree-disagrees': 'the extension admits the recipe but the Host tree beside this script does not: run the build that will start',
  'layout-changed': 'a difference in DATA_DIR was observed while the preflight ran',
  'recipe-changed': 'a difference in the recipe file was observed while the preflight ran',
  'server-files-changed': 'a difference in mcpl-servers.json was observed while the preflight ran',
  'build-changed': 'a difference in the build\'s extension entry was observed while the preflight ran',
  'admission-refused': 'the bundle-memory extension refuses this configuration',
  'admission-error': 'the admission check failed',
  'companion-extensions': 'bundle-memory requires the bundle-memory strategy and no companion extensions',
  'workspace-reaches-memory': 'a mount or setting of modules.workspace reaches the memory folder or the Host session store',
  'tool-presentation': 'agent.toolPresentation is not supported with bundle-memory',
  'module-not-supported': 'a module, or a setting of one, does not go with bundle-memory: a start of the Host says which and why',
  'incompatible-features': 'conversations of their own for each channel are incompatible with bundle-memory',
  'connector-set': 'exactly one memory connector (id and toolPrefix memory) plus only opted-in ordinaryConnectors',
  'connector-embedded-id': 'a recipe connector sets an "id" other than its key',
  'duplicate-connector-id': 'two resolved connectors share an id',
  'memory-launcher': 'the memory connector must be an absolute, operator-pinned legacy stdio launcher: serve <bundle>',
  'memory-bundle-mismatch': 'the memory connector and bundlePath must name the same directory',
  'bundle-not-standalone': 'the bundle must be one OKFy bundle in a standalone Git checkout',
  'store-bundle-overlap': 'the Host session store and the bundle must not overlap',
  'memory-enabled-tools': 'the memory connector needs literal enabledTools including unmasked okfy_show, okfy_query and okfy_write',
  'duplicate-tool-prefix': 'two resolved connectors share a toolPrefix',
  'connector-refused': 'an ordinary connector is refused',
  'connector-unsupported-fields': 'an ordinary connector has fields its kind does not support',
  'connector-tool-prefix': 'an ordinary connector needs an explicit literal toolPrefix ([a-z][a-z0-9_]*) not starting with "memory"',
  'connector-launcher': 'an ordinary connector needs an absolute, operator-pinned legacy MCPL stdio launcher',
  'connector-enabled-tools': 'an ordinary connector\'s enabledTools must name only its kind\'s admitted tools',
  'connector-protected-path': 'an ordinary connector names a path inside the bundle or the Host session store',
  'shell-frontend-args': 'the shell connector must run the pinned terminal-sessions stdio frontend with its fixed flags',
  'shell-frontend-package': 'the shell connector\'s frontend is not the pinned terminal-sessions package version',
  'shell-env': 'the shell connector sets env other than the frontend\'s own options',
  'shell-daemon-address': 'the shell connector must reach a local session daemon',
  'zulip-upload-roots': 'a zulip connector must not set ZULIP_UPLOAD_ROOTS',
  'zulip-relative-state-path': 'a zulip connector writes under a relative path: set an absolute path outside the bundle and the session store',
  'zulip-session-id': 'a zulip connector\'s ZULIP_SESSION_ID must be a plain name',
  'dna-manifest-unreadable': 'the bundle\'s DNA manifest cannot be read',
  'dna-mismatch': 'the bundle\'s DNA does not match the recipe\'s dnaSha256',
  'protocol-missing': 'the bundle is missing its packaged protocols/memory.md',
  'purpose-missing': 'the bundle is missing meta/purpose.md',
  'purpose-no-frontmatter': 'the bundle\'s meta/purpose.md has no YAML frontmatter',
  'purpose-write-policy': 'the bundle\'s meta/purpose.md must declare write_policy: proposals',
  'purpose-direct-prefixes': 'the bundle\'s meta/purpose.md must configure direct.prefixes with core/ and notes/, without direct.types',
  'plan-types-without-memory': 'the bundle\'s meta/extraction-plan.md declares types without Memory',
  'facts-not-turned-on': 'facts or rules are turned on, and the memory cannot take what they need: its meta/extraction-plan.md has changes that are not committed, or types that cannot be read here, or no branch is checked out',
  'plan-types-without-timeline': 'nativeReview.v1TimelineFiles is on, and the bundle\'s meta/extraction-plan.md does not declare the type timeline',
  'git-identity-missing': [
    'no usable Git committer identity in the effective OKFy child environment.',
    'Connectome Host filters parent GIT_* variables from the OKFy stdio child process,',
    'so OKFy memory commits fail with E_MEMORY_ROLLBACK unless a complete Git committer',
    'identity is visible in the child environment (repo-local or user Git config).',
    'To configure a repo-local identity for this bundle without changing global Git config:',
    `  git -C <bundle> config --local user.name ${JSON.stringify(GIT_NAME)}`,
    `  git -C <bundle> config --local user.email ${JSON.stringify(GIT_EMAIL)}`,
  ].join('\n'),
  'launcher-not-executable': 'the OKFy launcher is not executable',
  'launcher-missing-tools': 'the OKFy launcher does not advertise all of okfy_show, okfy_query and okfy_write',
  'launcher-probe-failed': 'the OKFy stdio launcher handshake failed',
  'provider-credentials-missing': 'the provider\'s credential variable is not set',
} as const;
export type FailureCode = keyof typeof CODE_TEXT;
export type CheckCode = 'ok' | FailureCode;

/** The CLI parent's own refusals: the check child gave no valid report. */
export const RUN_FAILURE_TEXT = {
  'preflight-timeout': 'the check did not finish within its time limit and was stopped',
  'preflight-child-exit': 'the check process exited with a non-zero status',
  'preflight-child-signal': 'the check process was ended by a signal',
  'preflight-child-failed': 'the check process did not finish (it was interrupted, or how it ended is unknown)',
  'preflight-no-report': 'the check process exited without a report',
  'preflight-report-too-large': 'the check process wrote a report over the size limit',
  'preflight-report-invalid': 'the check process wrote a report outside the fixed schema',
  'preflight-error': 'the preflight could not run the check process',
} as const;
export type RunFailureCode = keyof typeof RUN_FAILURE_TEXT;

export interface PublicCheck {
  readonly name: CheckName;
  readonly ok: boolean;
  readonly code: CheckCode;
  readonly facts?: PublicFacts;
}

export interface PublicReport {
  readonly ok: boolean;
  readonly checks: readonly PublicCheck[];
}

/** The largest report the parent reads; a valid one is far smaller. */
export const MAX_REPORT_BYTES = 16 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[], required: readonly string[]) =>
  Object.keys(value).every(key => allowed.includes(key)) && required.every(key => Object.hasOwn(value, key));

/**
 * The report, checked against the closed schema, or undefined. Besides each
 * field's type and enum: check names in the preflight's order for the mode,
 * each check's code `ok` exactly when it passed, `ok` exactly when every check
 * passed, and a passing report only with every check of the mode.
 */
export function validateReport(value: unknown, admissionOnly: boolean): PublicReport | undefined {
  if (!isRecord(value) || !onlyKeys(value, ['ok', 'checks'], ['ok', 'checks'])) return undefined;
  if (typeof value.ok !== 'boolean' || !Array.isArray(value.checks)) return undefined;
  const order: readonly string[] = admissionOnly ? ADMISSION_CHECKS : FULL_CHECKS;
  if (value.checks.length === 0 || value.checks.length > order.length) return undefined;
  const checks: PublicCheck[] = [];
  for (const [i, check] of value.checks.entries()) {
    if (!isRecord(check) || !onlyKeys(check, ['name', 'ok', 'code', 'facts'], ['name', 'ok', 'code'])) return undefined;
    if (check.name !== order[i] || typeof check.ok !== 'boolean' || typeof check.code !== 'string') return undefined;
    if (check.ok ? check.code !== 'ok' : !Object.hasOwn(CODE_TEXT, check.code)) return undefined;
    let facts: PublicFacts | undefined;
    if (check.facts !== undefined) {
      if (!isRecord(check.facts)) return undefined;
      facts = {};
      for (const [name, fact] of Object.entries(check.facts)) {
        if (!Object.hasOwn(FACT_TYPES, name)) return undefined;
        const type = FACT_TYPES[name as FactName];
        if (type === 'boolean' ? typeof fact !== 'boolean' : !(Number.isSafeInteger(fact) && (fact as number) >= 0)) return undefined;
        facts[name as FactName] = fact as number | boolean;
      }
    }
    checks.push({ name: check.name as CheckName, ok: check.ok, code: check.code as CheckCode, ...(facts ? { facts } : {}) });
  }
  // The preflight stops after a failed recipe or host-isolation check.
  const stops = checks.findIndex(check => !check.ok && (check.name === 'recipe' || check.name === 'host-isolation'));
  if (stops !== -1 && stops !== checks.length - 1) return undefined;
  const allPassed = checks.every(check => check.ok);
  if (value.ok !== allPassed) return undefined;
  if (allPassed && checks.length !== order.length) return undefined;
  if (!allPassed && stops === -1 && checks.length !== order.length) return undefined;
  return { ok: value.ok, checks };
}

/**
 * The one encoding of a report: the child writes exactly this, and the parent
 * accepts the file only if it is exactly the encoding of what it validated
 * (no extra whitespace, keys, duplicate keys or trailing data).
 */
export function encodeReport(report: PublicReport): string {
  return JSON.stringify({
    ok: report.ok,
    checks: report.checks.map(({ name, ok, code, facts }) => ({
      name, ok, code,
      ...(facts && Object.keys(facts).length
        ? { facts: Object.fromEntries((Object.keys(FACT_TYPES) as FactName[]).filter(k => Object.hasOwn(facts, k)).map(k => [k, facts[k]])) }
        : {}),
    })),
  }) + '\n';
}

/** The report from the child's file text, or undefined unless it is exactly a valid encoding. */
export function decodeReport(text: string, admissionOnly: boolean): PublicReport | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const report = validateReport(value, admissionOnly);
  return report && encodeReport(report) === text ? report : undefined;
}
