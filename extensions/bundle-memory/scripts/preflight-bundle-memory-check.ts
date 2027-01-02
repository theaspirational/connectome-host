import {
  accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  McplServerConnection,
  McplUnreapedLaunchError,
  resolveTimeZone,
  type McplServerConfig,
} from '@animalabs/agent-framework';
import type { HostRecipe as Recipe, ToolIsolationResult } from '../host-api.js';
import {
  BUNDLE_MEMORY_GUIDANCE_ENV_REFUSAL, bundleMemoryRecipeFault, isBundleMemoryExtensionEntry, refuseGuidanceEnvReferences, WITH_SUMMARIES,
} from '../recipe-checks.js';
import { hostModule } from './host.js';
import { committedDna } from '../dna-in-use.js';
import { readDnaManifest } from '../dna-manifest.js';
import { BundleStore, parseDeclaredConceptTypes } from '../bundle-store.js';
import { turnOnFault } from '../facts-turn-on.js';
import { ownTypes } from '../rules-language.js';
import { timelineTypeFault } from '../timeline-file.js';
import { isolateMemoryTools } from '../dispatch.js';
import { sessionBundlePath } from '../session-bundle.js';
import { refuseRemovedReviewModes, resolveBundleMemoryConfig, type ResolvedBundleMemoryConfig } from '../types.js';
import { checkEffectiveOkfyGitIdentity, formatMissingGitIdentityHint } from './bundle-memory-git-identity.js';

// The host's own loaders, from the tree this extension sits in (host.ts): the start's own reads.
const { loadRecipeFileText, resolveProvider, runningFit } = await hostModule('src/recipe.ts') as {
  loadRecipeFileText(source: string, text: string, options?: { fetchSystemPrompt?: boolean }): Promise<{ recipe: Recipe }>;
  resolveProvider(recipe: Recipe): string;
  runningFit(recipe: Recipe, model?: string): { checked: boolean; fits: boolean; refusal: string };
};
const { effectiveMaxTokens } = await hostModule('src/recipe-fit.ts') as {
  effectiveMaxTokens(recipe: Recipe, model: string): number;
};
const { isolateTools, loadExtensions } = await hostModule('src/extensions.ts') as {
  loadExtensions(recipe: Recipe, work?: undefined, memory?: string): Promise<{
    toolIsolation?: unknown; storeChecks: readonly unknown[]; sessionMemory?: { madeFor(id: string): string | undefined };
  }>;
  isolateTools(registry: unknown, recipe: Recipe, servers: McplServerConfig[], storePath: string): ToolIsolationResult | undefined;
};
const {
  composeMcplChildEnv, loadMcplServersText, mergeRecipeServers, MCPL_SERVERS_FILE_NAME,
} = await hostModule('src/mcpl-config.ts') as {
  composeMcplChildEnv(env: Record<string, string> | undefined, timeZone: string): Record<string, string>;
  loadMcplServersText(path: string, text: string | undefined): unknown[];
  mergeRecipeServers(...args: unknown[]): Array<{ id: string; env?: Record<string, string> } & Record<string, unknown>>;
  MCPL_SERVERS_FILE_NAME: string;
};
const { checkPreflightLayout, STORE_ID } = await hostModule('src/session-layout.ts') as {
  checkPreflightLayout(data: string, index: unknown, indexText: string): void;
  STORE_ID: RegExp;
};
const { selectedMemory } = await hostModule('src/session-manager.ts') as { selectedMemory(data: string): string | undefined };
const { checkSoleStore, soleStoreOf } = await hostModule('src/session-reselect.ts') as {
  soleStoreOf(data: string): string | undefined;
  checkSoleStore(data: string, options: {
    trialOver: string | null; agentName(sidecar?: string): string; storeChecks: readonly unknown[]; say(line: string): void; scratch?: string;
  }): Promise<object | null>;
};
const { resolveAgentName } = await hostModule('src/agent-name.ts') as {
  resolveAgentName(names: { explicit?: string; sidecar?: string; default: string }): { name: string };
};
const { currentForStart, releaseHere } = await hostModule('src/update/host.ts') as {
  currentForStart(root: string): string | null;
  releaseHere(env: NodeJS.ProcessEnv): { root: string; release: string } | null;
};
const { parseHandWrittenJson } = await hostModule('src/hand-written-json.ts') as { parseHandWrittenJson(text: string): unknown };

/**
 * The extension's refusal of `${NAME}` references in its review texts, on the
 * recipe as written (its recipe validator reads the written config at start),
 * before the loader substitutes them. Text that doesn't parse is left to the
 * loader, which refuses it.
 */
function refuseWrittenGuidance(text: string): void {
  let raw: unknown;
  try {
    raw = parseHandWrittenJson(text);
  } catch {
    return;
  }
  const extensions = (raw as { extensions?: unknown } | null)?.extensions;
  if (!extensions || typeof extensions !== 'object' || Array.isArray(extensions)) return;
  for (const [name, entry] of Object.entries(extensions as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (isBundleMemoryExtensionEntry(name, entry as Record<string, unknown>)) refuseGuidanceEnvReferences((entry as { config?: unknown }).config);
  }
}

/** The extension's recipe validator over the loaded recipe, as the Host runs it at start. */
function refuseRecipeFault(recipe: Recipe): void {
  const model = process.env.MODEL || (typeof recipe.agent.model === 'string' ? recipe.agent.model : '');
  const fault = bundleMemoryRecipeFault({
    recipe, name: 'bundle-memory', config: recipe.extensions?.['bundle-memory']?.config ?? {},
    model, maxTokens: effectiveMaxTokens(recipe, model), writtenConfig: undefined,
  });
  if (fault !== undefined) throw new Error(fault);
}
import {
  encodeReport, type CheckCode, type CheckName, type FailureCode, type PublicFacts, type PublicReport,
} from './preflight-bundle-memory-report.js';

/**
 * The bundle-memory preflight, in process. The public CLI
 * (preflight-bundle-memory.ts) runs this module as a separate child process
 * and prints only the child's closed-schema report (fixed codes, counts and
 * booleans); this in-process API also returns free-text details.
 */

export type PreflightFacts = PublicFacts;

export interface PreflightCheck {
  readonly name: CheckName;
  readonly ok: boolean;
  /** A fixed code ("ok" when the check passed). */
  readonly code: CheckCode;
  /** Counts and booleans only (the CLI prints these). */
  readonly facts?: PreflightFacts;
  /**
   * Free text for an in-process caller: names, paths and messages. It can
   * quote values the recipe's `${VAR}`s take from the environment, connector
   * and session names and other on-disk names, so the CLI never prints it.
   */
  readonly detail: string;
}

/**
 * The in-process result. `bundlePath`, `provider`, `gitCommitterIdent` and
 * `dnaSha256` can come from (or be steered by) a recipe `${VAR}`; the CLI
 * prints none of them (nor `recipePath`), only {@link preflightReport}.
 */
export interface PreflightResult {
  readonly ok: boolean;
  readonly recipePath: string;
  readonly bundlePath?: string;
  readonly dnaSha256?: string;
  readonly gitCommitterIdent?: string;
  readonly provider?: string;
  readonly checks: PreflightCheck[];
}

/**
 * There is no working-directory option. Like the Host, the preflight reads
 * mcpl-servers.json from, and resolves a relative recipe path and DATA_DIR
 * against, this process's own
 * working directory; the recipe's ${VAR}s (and MODEL) come from this
 * process's environment. The supported form is the CLI, started as a separate
 * process in the service's directory (a Kitchen service: its DATA_DIR) with
 * the service's environment. Called in-process with another working directory
 * or a `hostEnv` that is not this process's environment, it does not simulate
 * that service and promises no parity with its start.
 */
export interface PreflightOptions {
  readonly recipePath: string;
  readonly dataDir?: string;
  /**
   * Read for DATA_DIR, AGENT_TIMEZONE, MCPL_AGENT_OVERLAY_FILE and the
   * provider check (default process.env). Not used for recipe substitution.
   */
  readonly hostEnv?: NodeJS.ProcessEnv;
  /**
   * Stop after the Host's connector admission (checks `recipe` and
   * `host-isolation`): no DNA, bundle-policy, git, OKFy handshake or provider
   * check, so no child process, no network and nothing written by the
   * preflight, but for the private copy that `scratchDir` tells of. It does
   * import and register the build's bundle-memory extension: this checks a
   * trusted build, it is not a sandbox for arbitrary extension code.
   */
  readonly admissionOnly?: boolean;
  /**
   * Where a private copy of the store goes when sessions.json is missing
   * beside exactly one store: the Host's own check of whether it would select
   * that store again opens the copy, never the store. It is removed before
   * the preflight returns. Default: the system's temporary directory.
   */
  readonly scratchDir?: string;
}

/** A refusal with its fixed code and count/boolean facts; its message is detail only. */
class Refusal extends Error {
  constructor(readonly code: FailureCode, message: string, readonly facts?: PreflightFacts) {
    super(message);
  }
}

const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const withFacts = (facts: PreflightFacts | undefined) => facts && Object.keys(facts).length ? { facts } : {};

/**
 * The one extension admission imports: the bundle-memory extension of the Host
 * tree this script belongs to. In a Cook build that is
 * <build>/app/extensions/bundle-memory/index.ts, beside <build>/app/scripts.
 */
const BUILD_EXTENSION_ENTRY = fileURLToPath(new URL('../index.ts', import.meta.url));

/**
 * One of the two files the start reads by path (the recipe and
 * mcpl-servers.json), as read here: the type is checked on the descriptor
 * the text is read from, and the Host's loaders are handed that text, so they
 * never open the path themselves.
 */
type InputFile =
  | { readonly state: 'regular'; readonly text: string; readonly dev: number; readonly ino: number }
  | { readonly state: 'absent' }
  | { readonly state: 'not-regular' }
  | { readonly state: 'unreadable'; readonly message: string };

/**
 * Open `path` with O_RDONLY|O_NOFOLLOW|O_NONBLOCK, fstat that descriptor and
 * read it only if it is a regular file. A FIFO (with or without a writer), a
 * directory, a device or a socket is refused without a blocking read; a
 * symlink as the last path component fails the open (ELOOP), and a socket
 * fails it with ENXIO. Absent (ENOENT, ENOTDIR) is what existsSync, which the
 * Host's loaders test first, reports as missing.
 */
function readInputFile(path: string): InputFile {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'absent' };
    if (code === 'ELOOP' || code === 'ENXIO') return { state: 'not-regular' };
    return { state: 'unreadable', message: `${path} cannot be opened: ${messageOf(err)}` };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { state: 'not-regular' };
    return { state: 'regular', text: readFileSync(fd, 'utf8'), dev: st.dev, ino: st.ino };
  } catch (err) {
    return { state: 'unreadable', message: `${path} cannot be read: ${messageOf(err)}` };
  } finally {
    closeSync(fd);
  }
}

/** The same file, read the same way, with the same text (or both absent). */
const sameInput = (a: InputFile, b: InputFile) =>
  a.state === 'absent' ? b.state === 'absent'
    : a.state === 'regular' && b.state === 'regular' && a.text === b.text && a.dev === b.dev && a.ino === b.ino;

/** A fixed code for a refusal of the recipe; the message only selects among codes. */
function classifyRecipeError(err: unknown): { code: FailureCode; facts?: PreflightFacts } {
  if (err instanceof Refusal) return { code: err.code, facts: err.facts };
  if (err instanceof SyntaxError) return { code: 'recipe-invalid-json' };
  const message = messageOf(err);
  if (message.startsWith('Recipe file not found')) return { code: 'recipe-not-found' };
  if (message === BUNDLE_MEMORY_GUIDANCE_ENV_REFUSAL) return { code: 'recipe-guidance-env-reference' };
  if (/references environment variable \$\{[A-Za-z_][A-Za-z0-9_]*\} which is not set/.test(message)) return { code: 'recipe-env-unset' };
  return { code: 'recipe-invalid' };
}

/**
 * Refuse, before any extension code is imported, a recipe whose extensions are
 * anything but this build's bundle-memory extension. The Host refuses a
 * companion extension too, but only after loadExtensions has imported and
 * registered every extension the recipe names. Returns the canonical path
 * that was checked, which is then the path imported.
 */
function agreedExtensionEntry(recipe: Recipe): string {
  const refuse = (code: FailureCode, why: string, facts?: PreflightFacts): never => {
    throw new Refusal(code, `admission loads only the bundle-memory extension of this build (${BUILD_EXTENSION_ENTRY}) ` +
      `and imports no extension code before checking that: ${why}`, facts);
  };
  const entries = Object.entries(recipe.extensions ?? {});
  if (entries.length !== 1 || entries[0]![0] !== 'bundle-memory') {
    refuse('recipe-extensions', `the recipe declares ${entries.length ? 'extensions ' + entries.map(([name]) => JSON.stringify(name)).join(', ') : 'no extension'}` +
      ' (companion extensions are refused, not imported)', { extensions: entries.length });
  }
  const ext = entries[0]![1];
  if (ext.kind !== 'strategy') refuse('recipe-extension-kind', 'extensions["bundle-memory"].kind must be "strategy"');
  const real = (path: string) => { try { return realpathSync(path); } catch { return undefined; } };
  const agreed = real(BUILD_EXTENSION_ENTRY);
  if (agreed === undefined) return refuse('build-extension-missing', 'this build has no such file');
  if (real(ext.path) !== agreed) refuse('recipe-extension-path', `extensions["bundle-memory"].path names ${ext.path}`);
  return agreed;
}

const isPlainComponent = (id: unknown): id is string =>
  typeof id === 'string' && id !== '' && id !== '.' && id !== '..' && !/[/\\\0]/.test(id);

/**
 * The text of the sessions index, read only if it is a regular file: lstat
 * first (a symlink, FIFO, socket, device or directory is refused without
 * being opened), then opened with O_NOFOLLOW and O_NONBLOCK (so an entry
 * swapped for a FIFO in between does not block the open) and accepted only if
 * fstat shows the same regular file.
 */
function readRegularIndex(indexPath: string, st: ReturnType<typeof lstatSync> & object):
  { text: string } | { problem: Refusal } {
  const notRegular = () => ({ problem: new Refusal('session-index-not-regular', `${indexPath} is not a single-link regular file`) });
  if (!st.isFile() || st.nlink !== 1) return notRegular();
  let fd: number;
  try {
    fd = openSync(indexPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ELOOP') return notRegular();
    return { problem: new Refusal('session-index-unreadable', `${indexPath} cannot be opened: ${messageOf(err)}`) };
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== st.ino || opened.dev !== st.dev) return notRegular();
    return { text: readFileSync(fd, 'utf8') };
  } catch (err) {
    return { problem: new Refusal('session-index-unreadable', `${indexPath} cannot be read: ${messageOf(err)}`) };
  } finally {
    closeSync(fd);
  }
}

/**
 * The supported service layout: no legacy <DATA_DIR>/store (whose migration
 * the Host would perform at start, renaming it into sessions/), a sessions.json
 * that is absent or a regular file whose session ids are single plain path
 * components, and <DATA_DIR>/sessions a plain directory, resolving where it is,
 * with only plain directories and regular files below it: no symlink, FIFO,
 * socket, device or other special file at any depth (lstat, links not
 * followed; only a pending first store needs file contents checked) and no
 * other filesystem mounted inside. Only then does the whole-tree store
 * check cover every store the Host can open. With no index beside exactly one
 * store, `soleStore` leaves the verdict to the Host's own check of that store
 * (checkReselection). Nothing is created, migrated or followed. The snapshot is compared
 * again after admission; any observed difference refuses.
 */
function inspectLayout(dataDir: string): { problem?: Refusal; snapshot: string; soleStore?: boolean } {
  const problem = (code: FailureCode, message: string, facts?: PreflightFacts) => ({ problem: new Refusal(code, message, facts), snapshot: '' });
  const why = 'the supported layout is plain directories and regular files under DATA_DIR/sessions, with no symlink and no legacy store';
  const indexPath = join(dataDir, 'sessions.json');
  const storePath = join(dataDir, 'store');
  if (lstatSync(storePath, { throwIfNoEntry: false })) {
    // SessionManager.migrateIfNeeded: no index and an existing store (followed) is renamed into sessions/<new id>.
    const migrationPending = !existsSync(indexPath) && existsSync(storePath);
    return problem('legacy-store', `${storePath} exists` +
      (migrationPending ? ' and the Host would migrate it into sessions/ at start' : '') + `; ${why}`, { migrationPending });
  }
  let indexText = '';
  let index: unknown;
  const indexStat = lstatSync(indexPath, { throwIfNoEntry: false });
  if (indexStat) {
    const read = readRegularIndex(indexPath, indexStat);
    if ('problem' in read) return { problem: read.problem, snapshot: '' };
    indexText = read.text;
    try {
      index = JSON.parse(indexText);
    } catch (err) {
      return problem('session-index-unreadable', `${indexPath} is not JSON: ${messageOf(err)}`);
    }
    if (!isRecord(index) || !isRecord(index.sessions) ||
        (index.activeSessionId !== undefined && typeof index.activeSessionId !== 'string')) {
      return problem('session-index-unreadable', `${indexPath} is not a sessions index the Host can use`);
    }
    // The Host's store is sessions/<sessions[activeSessionId].id>; every id is checked.
    const ids = [
      ...(index.activeSessionId ? [index.activeSessionId] : []),
      ...Object.keys(index.sessions),
      ...Object.values(index.sessions).map(meta => isRecord(meta) ? meta.id : undefined),
    ];
    const bad = ids.filter(id => !isPlainComponent(id)).length;
    if (bad) return problem('session-id-not-plain', `${indexPath} has ${bad} session id(s) that are not single plain path components`, { sessionIds: bad });
  }
  const sessions = join(dataDir, 'sessions');
  const stat = lstatSync(sessions, { throwIfNoEntry: false });
  // Use only the snapshot read through readRegularIndex, never reopen the
  // index by path. Keep the more specific tree diagnostics below.
  const checked = (snapshot: string) => {
    if (!indexStat && stat && readdirSync(sessions).filter(name => STORE_ID.test(name)).length === 1) return { snapshot, soleStore: true };
    try {
      checkPreflightLayout(dataDir, index, indexText);
      return { snapshot };
    } catch (error) {
      return problem('session-layout-refused', messageOf(error));
    }
  };
  if (!stat) return checked(`${indexText}\0absent`);
  if (stat.isSymbolicLink()) return problem('sessions-symlink', `${sessions} is a symlink; ${why}`);
  if (!stat.isDirectory()) return problem('sessions-not-directory', `${sessions} is not a directory; ${why}`);
  const expected = join(realpathSync(dataDir), 'sessions');
  const actual = realpathSync(sessions);
  if (actual !== expected) return problem('sessions-outside', `${sessions} resolves to ${actual}, not ${expected}; ${why}`);
  const entries: string[] = [];
  const pending = [''];
  while (pending.length) {
    const rel = pending.pop()!;
    for (const name of readdirSync(join(sessions, rel)).sort()) {
      const childRel = rel ? join(rel, name) : name;
      const path = join(sessions, childRel);
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st) return problem('sessions-changed', `${path} disappeared while the layout was read`);
      if (st.isSymbolicLink()) return problem('sessions-symlink-inside', `${path} is a symlink; ${why}`);
      if (!st.isDirectory() && !st.isFile()) return problem('sessions-special-file', `${path} is not a directory or regular file; ${why}`);
      if (st.dev !== stat.dev) return problem('sessions-mount-point', `${path} is on another filesystem; ${why}`);
      entries.push(`${childRel}\0${st.ino}\0${st.isDirectory() ? 'd' : 'f'}`);
      if (st.isDirectory()) pending.push(childRel);
    }
  }
  return checked([indexText, ...entries.sort()].join('\n'));
}

/**
 * With no sessions.json beside one store, a start selects that store again
 * only if it is whole and settled. This asks the Host's own check the same,
 * with the store checks of the extension the start would load, and selects
 * nothing.
 */
async function checkReselection(dataDir: string, recipe: Recipe, storeChecks: readonly unknown[], hostEnv: NodeJS.ProcessEnv, scratch?: string) {
  try {
    const here = releaseHere(hostEnv);
    const current = here && currentForStart(here.root);
    await checkSoleStore(dataDir, {
      trialOver: current && current !== here!.release ? current : null,
      agentName: sidecar => resolveAgentName({ explicit: recipe.agent.name, sidecar, default: 'agent' }).name,
      storeChecks, say: () => {}, ...(scratch ? { scratch } : {}),
    });
  } catch (error) {
    throw new Refusal('session-not-reselectable', messageOf(error));
  }
}

/** mcpl-servers.json of the working directory, as read for the check. */
interface ServerFiles {
  readonly serversPath: string;
  readonly servers: InputFile;
}

/**
 * Read the optional mcpl-servers.json from the process's working directory
 * (src/index.ts loadMcplServers(DEFAULT_CONFIG_PATH), absent is no servers).
 * One present but not a regular file is refused. The agent overlay beside it
 * is not read: a start leaves out what it can't use of it (src/mcpl-config.ts
 * overlayAtStart), so nothing there keeps the agent from starting.
 */
function readServerFiles(): ServerFiles {
  const serversPath = resolve(MCPL_SERVERS_FILE_NAME);
  const servers = readInputFile(serversPath);
  if (servers.state === 'not-regular') {
    throw new Refusal('server-file-not-regular', `${serversPath} is not a regular file (a symlink, FIFO, socket, device or directory is refused, not read)`);
  }
  if (servers.state === 'unreadable') throw new Refusal('server-files-invalid', servers.message);
  return { serversPath, servers };
}

const textOf = (file: InputFile) => file.state === 'regular' ? file.text : undefined;

/**
 * The server set src/index.ts hands the registered toolIsolation at start:
 * the operator's servers, the recipe's merged with mcpl-servers.json, each
 * with the Host's child env, from the text read by readServerFiles (the
 * Host's loaders given that text, not the path). Reading the files starts
 * nothing. (The start path also attaches an identity accessProvider to a
 * server declaring `access`; that is not a field admission accepts on a closed
 * kind, and `open` admits any field, so the verdict is the same without it.)
 */
function startServerSet(recipe: Recipe, files: ServerFiles, timeZone: string): McplServerConfig[] {
  const merged = mergeRecipeServers(
    (recipe.mcpServers ?? {}) as unknown as Record<string, Record<string, unknown>>,
    loadMcplServersText(files.serversPath, textOf(files.servers)) as unknown as Array<{ id: string } & Record<string, unknown>>,
  );
  return merged.map((server) => ({
    ...server,
    env: composeMcplChildEnv(server.env as Record<string, string> | undefined, timeZone),
  })) as unknown as McplServerConfig[];
}

/** Context for turning an admission refusal into a code and counts. */
interface AdmissionContext {
  readonly servers: readonly McplServerConfig[];
  readonly optIns: ResolvedBundleMemoryConfig['ordinaryConnectors'];
}

const PILOT_REFUSAL = 'bundle-memory does not support this pilot configuration: ';

/** The extension's fixed refusal reasons (extensions/bundle-memory/dispatch.ts), by code. */
const ADMISSION_REASONS: ReadonlyArray<readonly [RegExp, FailureCode]> = [
  [/^requires the bundle-memory strategy and no companion extensions/, 'companion-extensions'],
  [/^modules\.workspace[ .]/, 'workspace-reaches-memory'],
  [/^agent\.toolPresentation is/, 'tool-presentation'],
  [/^modules\.(?:setup|selfUpdate|heartbeat|instructions|retrieval)\b/, 'module-not-supported'],
  [/^conversations: /, 'incompatible-features'],
  [/^requires exactly one resolved connector/, 'connector-set'],
  [/^recipe mcpServers\.\S+ sets "id"/, 'connector-embedded-id'],
  [/^two resolved connectors share the id/, 'duplicate-connector-id'],
  [/^requires an absolute, operator-pinned legacy stdio launcher: serve/, 'memory-launcher'],
  [/^connector and bundlePath must name the same directory/, 'memory-bundle-mismatch'],
  [/^requires one OKFy bundle in a standalone Git checkout/, 'bundle-not-standalone'],
  [/^the Host session store and bundle must not overlap/, 'store-bundle-overlap'],
  [/^requires literal enabledTools including unmasked/, 'memory-enabled-tools'],
  [/^two resolved connectors share the toolPrefix/, 'duplicate-tool-prefix'],
];

/** The fixed reasons for an ordinary connector (extensions/bundle-memory/ordinary-connectors.ts). */
const CONNECTOR_REASONS: ReadonlyArray<readonly [RegExp, FailureCode]> = [
  [/^has unsupported fields: /, 'connector-unsupported-fields'],
  [/^requires an explicit literal toolPrefix/, 'connector-tool-prefix'],
  [/^requires an absolute, operator-pinned legacy MCPL stdio launcher/, 'connector-launcher'],
  [/^requires literal enabledTools/, 'connector-enabled-tools'],
  [/^must not name a path inside the bundle or the Host session store/, 'connector-protected-path'],
  [/^requires args \[/, 'shell-frontend-args'],
  [/^requires the pinned /, 'shell-frontend-package'],
  [/^sets env other than the frontend's own options: /, 'shell-env'],
  [/^must reach a local session daemon/, 'shell-daemon-address'],
  [/^must not set ZULIP_UPLOAD_ROOTS/, 'zulip-upload-roots'],
  [/^writes under [A-Z_]+, which resolves to the relative path/, 'zulip-relative-state-path'],
  [/^writes under [A-Z_]+, which is inside/, 'connector-protected-path'],
  [/^names its state files after a session id/, 'zulip-session-id'],
];

/**
 * A fixed code and counts for a refusal of the extension's admission. The
 * message only selects among fixed codes; the only counts (connector-set) come
 * from the server set, never from the message. Nothing of the message, and no
 * name, is copied.
 */
function classifyAdmission(err: unknown, ctx: AdmissionContext): { code: FailureCode; facts?: PreflightFacts } {
  if (err instanceof Refusal) return { code: err.code, facts: err.facts };
  const message = messageOf(err);
  if (!message.startsWith(PILOT_REFUSAL)) return { code: 'admission-refused' };
  const reason = message.slice(PILOT_REFUSAL.length);
  const connector = /^ordinary (?:zulip|shell|open) connector "[^"]*" ([\s\S]*)$/.exec(reason);
  if (connector) {
    const why = connector[1]!;
    return { code: CONNECTOR_REASONS.find(([pattern]) => pattern.test(why))?.[1] ?? 'connector-refused' };
  }
  const code = ADMISSION_REASONS.find(([pattern]) => pattern.test(reason))?.[1] ?? 'admission-refused';
  if (code === 'connector-set') {
    // Computed from the server set, not the message.
    const facts: PreflightFacts = {
      notOptedIn: ctx.servers.filter(s => s.id !== 'memory' && !Object.hasOwn(ctx.optIns, s.id)).length,
    };
    const memory = ctx.servers.filter(s => s.id === 'memory').length;
    if (memory !== 1) facts.memoryConnectors = memory;
    return { code, facts };
  }
  return { code };
}

function parseFrontmatterBlock(text: string): string | null {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  return match?.[1] ?? null;
}

function checkBundlePolicyFiles(bundleRoot: string, timelineFiles: boolean): PreflightCheck {
  const fail = (code: FailureCode, detail: string): PreflightCheck =>
    ({ name: 'bundle-policy', ok: false, code, detail });
  const protocolPath = join(bundleRoot, 'protocols', 'memory.md');
  if (!existsSync(protocolPath)) {
    return fail('protocol-missing', `missing packaged protocol file ${protocolPath}`);
  }
  const purposePath = join(bundleRoot, 'meta', 'purpose.md');
  if (!existsSync(purposePath)) return fail('purpose-missing', `missing ${purposePath}`);
  const purposeFm = parseFrontmatterBlock(readFileSync(purposePath, 'utf8'));
  if (!purposeFm) return fail('purpose-no-frontmatter', `${purposePath} has no YAML frontmatter`);
  if (!/^write_policy:\s*proposals\s*$/m.test(purposeFm)) {
    return fail('purpose-write-policy', `${purposePath} must declare write_policy: proposals`);
  }
  const directBlock = purposeFm.match(/^direct:\s*\r?\n((?:[ \t]+[^\r\n]*\r?\n?)*)/m)?.[1] ?? '';
  const hasPrefixes =
    /^\s+prefixes:\s*\[[^\]]*['"]?core\/['"]?[^\]]*\]/m.test(directBlock) &&
    /^\s+prefixes:\s*\[[^\]]*['"]?notes\/['"]?[^\]]*\]/m.test(directBlock)
      ? true
      : /^\s+prefixes:\s*\r?\n(?:\s+-\s+[^\r\n]+\r?\n)*\s+-\s+['"]?core\/['"]?\s*(?:\r?\n|$)/m.test(directBlock) &&
        /^\s+prefixes:\s*\r?\n(?:\s+-\s+[^\r\n]+\r?\n)*\s+-\s+['"]?notes\/['"]?\s*(?:\r?\n|$)/m.test(directBlock);
  if (!hasPrefixes || /^\s+types:/m.test(directBlock)) {
    return fail('purpose-direct-prefixes', `${purposePath} must configure direct.prefixes with core/ and notes/ (without direct.types)`);
  }
  const planPath = join(bundleRoot, 'meta', 'extraction-plan.md');
  if (existsSync(planPath)) {
    const planFm = parseFrontmatterBlock(readFileSync(planPath, 'utf8'));
    if (planFm && /^types:\s*(?:\[.*\]|\s*$)/m.test(planFm)) {
      const hasInlineMemory = /^types:\s*\[[^\]]*['"]?Memory['"]?[^\]]*\]/m.test(planFm);
      const hasBlockMemory = /^types:\s*\r?\n(?:\s*-\s+[^\r\n]+\r?\n)*\s*-\s+['"]?Memory['"]?\s*(?:\r?\n|$)/m.test(planFm);
      if (!hasInlineMemory && !hasBlockMemory) {
        return fail('plan-types-without-memory', `${planPath} declares types without Memory (direct Review notes would fail with E_UNKNOWN_TYPE)`);
      }
    }
  }
  // The start's own refusal (strategy.ts TimelineTypeUndeclaredError), on the same reading of the declaration.
  const declared = existsSync(planPath) ? parseDeclaredConceptTypes(readFileSync(planPath, 'utf8')) : null;
  if (timelineFiles && timelineTypeFault(declared) !== null) {
    return fail('plan-types-without-timeline',
      `${planPath} does not declare the type timeline, which nativeReview.v1TimelineFiles writes (every page would fail with E_UNKNOWN_TYPE)`);
  }
  return {
    name: 'bundle-policy',
    ok: true,
    code: 'ok',
    detail: 'write_policy=proposals, direct.prefixes=[core/, notes/], protocols/memory.md present',
  };
}

function checkProviderPresence(recipe: Recipe, hostEnv: NodeJS.ProcessEnv): PreflightCheck {
  const provider = resolveProvider(recipe);
  // The provider name can come from a ${VAR}: the CLI prints only the code.
  const credentials = (present: boolean, envNames: string[], label: string): PreflightCheck => ({
    name: 'provider',
    ok: present,
    code: present ? 'ok' : 'provider-credentials-missing',
    detail: present ? `${label} present (not read)` : `missing ${envNames.join(' / ')}`,
  });
  if (provider === 'mock') {
    return { name: 'provider', ok: true, code: 'ok', detail: 'mock (offline; no API key or network required)' };
  }
  if (provider === 'anthropic') {
    return credentials(Boolean(hostEnv.ANTHROPIC_API_KEY || hostEnv.ANTHROPIC_AUTH_TOKEN || hostEnv.ANTHROPIC_OAUTH_CREDENTIALS_FILE),
      ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_CREDENTIALS_FILE'], 'anthropic credentials variable');
  }
  if (provider === 'openai-responses') {
    return credentials(Boolean(hostEnv.OPENAI_API_KEY), ['OPENAI_API_KEY'], 'openai-responses OPENAI_API_KEY');
  }
  if (provider === 'openrouter') {
    return credentials(Boolean(hostEnv.OPENROUTER_API_KEY), ['OPENROUTER_API_KEY'], 'openrouter OPENROUTER_API_KEY');
  }
  if (provider === 'bedrock') {
    return credentials(Boolean(hostEnv.AWS_ACCESS_KEY_ID && hostEnv.AWS_SECRET_ACCESS_KEY),
      ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'], 'bedrock AWS credential variables');
  }
  if (provider === 'openai-codex') {
    return {
      name: 'provider',
      ok: true,
      code: 'ok',
      detail: 'openai-codex (interactive subscription login or Codex gate checked at runtime)',
    };
  }
  return { name: 'provider', ok: true, code: 'ok', detail: `${provider} (configured in recipe)` };
}

const OKFY_REQUIRED_TOOLS = ['okfy_show', 'okfy_query', 'okfy_write'] as const;

async function probeOkfyStdioLauncher(reviewServer: McplServerConfig): Promise<PreflightCheck> {
  try {
    accessSync(reviewServer.command!, constants.X_OK);
  } catch (err) {
    return {
      name: 'okfy-launcher',
      ok: false,
      code: 'launcher-not-executable',
      detail: `launcher is not executable (${reviewServer.command}): ${messageOf(err)}`,
    };
  }

  let connection: McplServerConnection | null = null;
  try {
    connection = await McplServerConnection.connect(reviewServer, { version: '0.5.0' });
    const { tools } = await connection.sendToolsList();
    const names = new Set(tools.map((tool) => tool.name));
    const missing = OKFY_REQUIRED_TOOLS.filter((name) => !names.has(name));
    if (missing.length > 0) {
      return {
        name: 'okfy-launcher',
        ok: false,
        code: 'launcher-missing-tools',
        facts: { missing: missing.length },
        detail: `OKFy MCP launcher missing required tools: ${missing.join(', ')}`,
      };
    }
    return {
      name: 'okfy-launcher',
      ok: true,
      code: 'ok',
      facts: { tools: tools.length },
      detail: `stdio handshake OK (${tools.length} tools advertised, including okfy_show/okfy_query/okfy_write)`,
    };
  } catch (err) {
    if (err instanceof McplUnreapedLaunchError) {
      await err.connection.close().catch(() => {});
    }
    return {
      name: 'okfy-launcher',
      ok: false,
      code: 'launcher-probe-failed',
      detail: `OKFy stdio launcher probe failed: ${messageOf(err)}`,
    };
  } finally {
    await connection?.close().catch(() => {});
  }
}

export async function runBundleMemoryPreflight(options: PreflightOptions): Promise<PreflightResult> {
  if (Object.hasOwn(options, 'cwd')) {
    // Removed: an emulated cwd checked other files than the start would
    // (an overlay's relative args still resolved against process.cwd()).
    throw new Error('runBundleMemoryPreflight takes no cwd option: run the preflight CLI in the service directory');
  }
  return runPreflight(options);
}

/** An agent that remembers by the Host's own summaries alone: the default strategy by its name, and nothing of bundle-memory. */
const keepsNoBundle = (recipe: Recipe): boolean => recipe.agent.strategy?.type === 'autobiographical' && Object.keys(recipe.extensions ?? {}).length === 0;

/**
 * Admission of such an agent, for a service whose launcher runs this check for every build: the store is laid out as a start takes
 * it, and the server files can be read. There is no memory to keep the other connectors from.
 */
async function admitWithoutBundle(recipe: Recipe, recipePath: string, recipeFile: InputFile, checks: PreflightCheck[],
  options: PreflightOptions, hostEnv: NodeJS.ProcessEnv): Promise<PreflightResult> {
  const provider = resolveProvider(recipe);
  const dataDir = resolve(options.dataDir ?? (hostEnv.DATA_DIR || './data'));
  try {
    const layout = inspectLayout(dataDir);
    if (layout.problem) throw layout.problem;
    const serverFiles = readServerFiles();
    let servers: McplServerConfig[];
    try {
      servers = startServerSet(recipe, serverFiles, resolveTimeZone((recipe.agent.timezone as string | undefined) ?? hostEnv.AGENT_TIMEZONE));
    } catch (err) {
      throw new Refusal('server-files-invalid', messageOf(err));
    }
    if (layout.soleStore) await checkReselection(dataDir, recipe, [], hostEnv, options.scratchDir);
    const again = inspectLayout(dataDir);
    if (again.problem || again.snapshot !== layout.snapshot) throw new Refusal('layout-changed', `${dataDir} changed while the preflight ran`);
    if (!sameInput(readInputFile(recipePath), recipeFile)) throw new Refusal('recipe-changed', `${recipePath} changed while the preflight ran`);
    if (!sameInput(readServerFiles().servers, serverFiles.servers)) throw new Refusal('server-files-changed', 'mcpl-servers.json changed while the preflight ran');
    checks.push({
      name: 'host-isolation', ok: true, code: 'ok',
      facts: { connectors: servers.length, ...(layout.soleStore ? { reselects: true } : {}) },
      detail: `no memory bundle (data dir ${dataDir}); connectors: ${servers.map(({ id }) => id).join(', ') || 'none'}` +
        (layout.soleStore ? '; sessions.json is missing, and a start would select the one store there again' : ''),
    });
    return { ok: true, recipePath, provider, checks };
  } catch (err) {
    const { code, facts } = err instanceof Refusal ? { code: err.code, facts: err.facts } : { code: 'admission-error' as const, facts: undefined };
    checks.push({ name: 'host-isolation', ok: false, code, ...withFacts(facts), detail: messageOf(err) });
    return { ok: false, recipePath, provider, checks };
  }
}

async function runPreflight(options: PreflightOptions): Promise<PreflightResult> {
  const hostEnv = options.hostEnv ?? process.env;
  const recipePath = resolve(options.recipePath);
  const checks: PreflightCheck[] = [];
  const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(options.recipePath);

  let recipe: Recipe;
  let agreedEntry: string;
  let recipeFile: InputFile;
  try {
    if (isUrl) {
      throw new Refusal('recipe-url', 'the recipe must be a local file (the Cook runtime recipe), not a URL; nothing was fetched');
    }
    // The recipe is required (the loader: "Recipe file not found").
    recipeFile = readInputFile(recipePath);
    if (recipeFile.state === 'absent') throw new Refusal('recipe-not-found', `Recipe file not found: ${recipePath}`);
    if (recipeFile.state === 'not-regular') {
      throw new Refusal('recipe-not-regular', `${recipePath} is not a regular file (a symlink, FIFO, socket, device or directory is refused, not read)`);
    }
    if (recipeFile.state === 'unreadable') throw new Refusal('recipe-unreadable', recipeFile.message);
    // The Host's loader on the text read above (it does not open the path
    // again), without its system-prompt fetch; a URL-valued prompt is refused
    // below as non-empty, never dereferenced.
    refuseWrittenGuidance(recipeFile.text);
    recipe = (await loadRecipeFileText(recipePath, recipeFile.text, { fetchSystemPrompt: false })).recipe;
    if (options.admissionOnly && keepsNoBundle(recipe)) {
      const fit = runningFit(recipe, process.env.MODEL || undefined);
      if (fit.checked && !fit.fits) throw new Refusal('recipe-context-unfit', fit.refusal);
      checks.push({ name: 'recipe', ok: true, code: 'ok', detail: `${recipe.name} (${recipePath}), without bundle-memory` });
      return await admitWithoutBundle(recipe, recipePath, recipeFile, checks, options, hostEnv);
    }
    refuseRecipeFault(recipe);
    if (recipe.agent.strategy?.type !== 'bundle-memory' && recipe.agent.strategy?.type !== WITH_SUMMARIES) {
      throw new Refusal('recipe-strategy',
        `recipe strategy is ${JSON.stringify(recipe.agent.strategy?.type ?? null)}, expected "bundle-memory"`);
    }
    if ((recipe.agent.systemPrompt ?? '') !== '') {
      throw new Refusal('recipe-system-prompt',
        'bundle-memory requires an empty agent.systemPrompt (DNA owns the system prompt; a URL is refused, not fetched)');
    }
    // The loader's own context-fit refusal, which it skips without the fetch.
    const fit = runningFit(recipe, process.env.MODEL || undefined);
    if (fit.checked && !fit.fits) throw new Refusal('recipe-context-unfit', fit.refusal);
    agreedEntry = agreedExtensionEntry(recipe);
    checks.push({ name: 'recipe', ok: true, code: 'ok', detail: `${recipe.name} (${recipePath})` });
  } catch (err) {
    const { code, facts } = classifyRecipeError(err);
    checks.push({ name: 'recipe', ok: false, code, ...withFacts(facts), detail: messageOf(err) });
    return { ok: false, recipePath, checks };
  }

  const provider = resolveProvider(recipe);
  const timeZone = resolveTimeZone((recipe.agent.timezone as string | undefined) ?? hostEnv.AGENT_TIMEZONE);
  // As the Host: DATA_DIR, else ./data, from the working directory.
  const dataDir = resolve(options.dataDir ?? (hostEnv.DATA_DIR || './data'));
  // The Host protects its active session's store, <DATA_DIR>/sessions/<id>.
  // Which session will be active is not known here, so the whole sessions
  // tree is protected: stricter than start, never looser. Nothing is created.
  const storePath = join(dataDir, 'sessions');

  let reviewServer: McplServerConfig | undefined;
  let bundleRoot: string;
  let expectedDnaSha: string | undefined;
  let timelineFiles = false;
  let admission: AdmissionContext | undefined;
  try {
    const extEntry = recipe.extensions!['bundle-memory']!;
    let resolvedConfig: ResolvedBundleMemoryConfig;
    try {
      resolvedConfig = resolveBundleMemoryConfig(extEntry.config ?? {});
      refuseRemovedReviewModes(resolvedConfig);
    } catch (err) {
      throw new Refusal('bundle-memory-config-invalid', messageOf(err));
    }
    expectedDnaSha = resolvedConfig.dnaSha256;
    timelineFiles = resolvedConfig.nativeReview.v1TimelineFiles === true;
    const layout = inspectLayout(dataDir);
    if (layout.problem) throw layout.problem;

    const serverFiles = readServerFiles();
    let servers: McplServerConfig[];
    try {
      servers = startServerSet(recipe, serverFiles, timeZone);
    } catch (err) {
      throw new Refusal('server-files-invalid', messageOf(err));
    }
    admission = { servers, optIns: resolvedConfig.ordinaryConnectors };

    // Only this build's bundle-memory extension (checked above, before
    // import), imported by the canonical path that was checked.
    extEntry.path = agreedEntry;
    // For the session a start would open, whose entry can name a bundle of its own.
    const lost = layout.soleStore ? soleStoreOf(dataDir) : undefined;
    const memory = lost === undefined ? selectedMemory(dataDir) : (await loadExtensions(recipe)).sessionMemory?.madeFor(lost);
    const bundlePath = sessionBundlePath(resolvedConfig.bundlePath, memory);
    const extensions = await loadExtensions(recipe, undefined, memory);
    if (!extensions.toolIsolation) {
      throw new Refusal('extension-no-tool-isolation', 'bundle-memory extension did not register toolIsolation');
    }

    // The verdict: the function the recipe's extension registered, which the
    // Host calls at start (src/index.ts) with the same servers. It applies the
    // recipe's ordinaryConnectors opt-ins itself and only validates config.
    const admitted = isolateTools(extensions, recipe, servers, storePath)!;
    if (!options.admissionOnly) {
      // The checks below need the Review launcher, which the registered
      // function does not return; this Host tree derives it. A refusal here,
      // after the extension admitted the recipe, means the script and the
      // extension come from different builds.
      try {
        reviewServer = isolateMemoryTools(recipe, servers, resolvedConfig.bundlePath, storePath,
          resolvedConfig.ordinaryConnectors, false, bundlePath).reviewServer;
      } catch (err) {
        throw new Refusal('host-tree-disagrees', 'the recipe\'s extension admits this recipe but the Host tree beside this script does not ' +
          `(run the preflight from the build that will start): ${messageOf(err)}`);
      }
    }
    bundleRoot = realpathSync(bundlePath);
    // A refusal of the start's own (facts-turn-on.ts), while the agent still runs on what it has.
    const types = ownTypes(resolvedConfig);
    if (types.length) {
      const fault = turnOnFault(new BundleStore({ bundlePath: bundleRoot, dnaSha256: '' }), types);
      if (fault !== null) throw new Refusal('facts-not-turned-on', `the setting ${types.join(' and the setting ')} could not be turned on: ${fault}`);
    }
    if (layout.soleStore) await checkReselection(dataDir, recipe, extensions.storeChecks, hostEnv, options.scratchDir);

    // A snapshot of stable files: fail closed on any difference observed
    // since the checks above.
    const again = inspectLayout(dataDir);
    if (again.problem || again.snapshot !== layout.snapshot) {
      throw new Refusal('layout-changed', `${dataDir} changed while the preflight ran`);
    }
    if (!sameInput(readInputFile(recipePath), recipeFile)) {
      throw new Refusal('recipe-changed', `${recipePath} changed while the preflight ran`);
    }
    const filesAgain = readServerFiles();
    if (!sameInput(filesAgain.servers, serverFiles.servers)) {
      throw new Refusal('server-files-changed', 'mcpl-servers.json changed while the preflight ran');
    }
    if (realpathSync(BUILD_EXTENSION_ENTRY) !== agreedEntry) {
      throw new Refusal('build-changed', `${BUILD_EXTENSION_ENTRY} changed while the preflight ran`);
    }

    const ordinary = admitted.servers.filter(server => server.id !== 'memory');
    checks.push({
      name: 'host-isolation',
      ok: true,
      code: 'ok',
      facts: { connectors: ordinary.length, ...(layout.soleStore ? { reselects: true } : {}) },
      detail: `stdio memory connector -> ${bundleRoot} (data dir ${dataDir}, sessions tree protected)` +
        (ordinary.length
          ? `; admitted ordinary connectors: ${ordinary.map(({ id }) => `${id} (${resolvedConfig.ordinaryConnectors[id]?.kind ?? 'unknown kind'})`).join(', ')}`
          : '; no ordinary connectors') +
        (layout.soleStore ? '; sessions.json is missing, and a start would select the one store there again' : ''),
    });
  } catch (err) {
    const { code, facts } = admission
      ? classifyAdmission(err, admission)
      : err instanceof Refusal ? { code: err.code, facts: err.facts } : { code: 'admission-error' as const, facts: undefined };
    checks.push({ name: 'host-isolation', ok: false, code, ...withFacts(facts), detail: messageOf(err) });
    return { ok: false, recipePath, provider, checks };
  }

  if (options.admissionOnly) {
    return { ok: true, recipePath, bundlePath: bundleRoot, provider, checks };
  }
  // Set above whenever admission passed outside admission-only mode.
  const reviewLauncher = reviewServer!;

  let dnaSha256: string | undefined;
  try {
    let manifest: { sha256: string; files: readonly unknown[] };
    let faults: readonly string[] = [];
    try {
      if (expectedDnaSha === undefined) {
        // gitPublication: as the start takes it. What is wrong with a file stops no agent, which then goes on with the DNA that it has.
        const store = new BundleStore({ bundlePath: bundleRoot });
        const found = committedDna(store, store.gitHead(), null, null);
        manifest = found.dna ?? found.usable;
        faults = found.faults;
      } else manifest = readDnaManifest(bundleRoot);
    } catch (err) {
      throw new Refusal('dna-manifest-unreadable', messageOf(err));
    }
    if (expectedDnaSha !== undefined && manifest.sha256 !== expectedDnaSha) {
      throw new Refusal('dna-mismatch', `DNA digest mismatch: disk=${manifest.sha256}, recipe=${expectedDnaSha}`);
    }
    dnaSha256 = manifest.sha256;
    checks.push({
      name: 'dna-manifest',
      ok: true,
      code: 'ok',
      facts: { files: manifest.files.length },
      detail: expectedDnaSha !== undefined ? `${manifest.files.length} file(s) match dnaSha256 ${dnaSha256}`
        : `${manifest.files.length} committed file(s) can be used${faults.length ? `; not taken: ${faults.join('; ')}` : ''}`,
    });
  } catch (err) {
    const refusal = err instanceof Refusal ? err : new Refusal('dna-manifest-unreadable', messageOf(err));
    checks.push({ name: 'dna-manifest', ok: false, code: refusal.code, ...withFacts(refusal.facts), detail: refusal.message });
  }

  checks.push(checkBundlePolicyFiles(bundleRoot, timelineFiles));

  const gitCheck = checkEffectiveOkfyGitIdentity(bundleRoot, reviewLauncher, timeZone, hostEnv);
  if (gitCheck.ok) {
    checks.push({
      name: 'git-committer-identity',
      ok: true,
      code: 'ok',
      detail: `usable in effective OKFy child context: ${gitCheck.ident}`,
    });
  } else {
    checks.push({
      name: 'git-committer-identity',
      ok: false,
      code: 'git-identity-missing',
      detail: `${gitCheck.reason}\n${formatMissingGitIdentityHint(bundleRoot)}`,
    });
  }

  checks.push(await probeOkfyStdioLauncher(reviewLauncher));
  checks.push(checkProviderPresence(recipe, hostEnv));

  const ok = checks.every((check) => check.ok);
  return {
    ok,
    recipePath,
    bundlePath: bundleRoot,
    dnaSha256,
    gitCommitterIdent: gitCheck.ident,
    provider,
    checks,
  };
}

/**
 * The CLI's report: per check its name, result, fixed code and count/boolean
 * facts. No free text, no path (not even the recipe path), no name, whether
 * the preflight passed or failed.
 */
export function preflightReport(result: PreflightResult): PublicReport {
  return {
    ok: result.ok,
    checks: result.checks.map(({ name, ok, code, facts }) => ({ name, ok, code, ...withFacts(facts) })),
  };
}

/**
 * The check child the CLI parent starts:
 *   bun preflight-bundle-memory-check.ts --report-file <file> <recipe.json> [--data-dir <dir>] [--admission-only]
 * It runs in the parent's working directory and environment, with stdin,
 * stdout and stderr /dev/null (the parent reads none of them). It writes
 * exactly one encoded report to <file>, which must not exist yet (created
 * 0600, O_EXCL, O_NOFOLLOW), and exits 0; on any unexpected error it exits
 * non-zero without a report.
 */
async function childMain(argv: string[]): Promise<never> {
  const die = () => process.exit(70);
  process.on('uncaughtException', die);
  process.on('unhandledRejection', die);
  let reportFile: string | undefined;
  let recipePath: string | undefined;
  let dataDir: string | undefined;
  let admissionOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--report-file') reportFile = argv[++i];
    else if (arg === '--data-dir') dataDir = argv[++i];
    else if (arg === '--admission-only') admissionOnly = true;
    else if (!arg.startsWith('-') && recipePath === undefined) recipePath = arg;
    else die();
  }
  if (!reportFile || !recipePath) die();
  let encoded: string;
  try {
    encoded = encodeReport(preflightReport(await runBundleMemoryPreflight({
      recipePath: recipePath!, dataDir, admissionOnly,
      // The parent's private directory, which it removes even if this process is killed.
      scratchDir: dirname(reportFile!),
    })));
  } catch {
    return die();
  }
  try {
    const fd = openSync(reportFile!, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const bytes = Buffer.from(encoded, 'utf8');
    for (let off = 0; off < bytes.length;) off += writeSync(fd, bytes, off);
    closeSync(fd);
  } catch {
    return die();
  }
  return process.exit(0);
}

if (import.meta.main) await childMain(process.argv.slice(2));
