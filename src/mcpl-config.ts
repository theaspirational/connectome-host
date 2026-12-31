import { chmodSync, existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { renamePath } from './update/rename-path.js';
import { serviceNameFault } from './modules/identity-module.js';
import { resolve, dirname } from 'node:path';
import { agentOverlayPath } from './update/agent-overlay-path.js';
import { namesEnvReference, type RecipeToolLifecycle } from './recipe.js';
import { parseToolLifecycle } from './recipe-schema.js';
import { parseHandWrittenJson } from './hand-written-json.js';
import { prefixesMeet, resolveServerBinding, serverConfigProblems } from '@animalabs/agent-framework';
import { isServerPresentation, SERVER_PRESENTATIONS_TEXT, type ServerPresentation } from './server-presentation.js';

/** The servers file's name; the Host reads it from its working directory. */
export const MCPL_SERVERS_FILE_NAME = 'mcpl-servers.json';

/** Default config file path, resolved from cwd. */
export const DEFAULT_CONFIG_PATH = resolve(process.cwd(), MCPL_SERVERS_FILE_NAME);

/**
 * JSON.parse's message can quote a stretch of the text it refuses, and the
 * file can hold a token in an env block.
 */
function parseServersFile(path: string): unknown {
  return parseServersText(path, readFileSync(path, 'utf-8'));
}

function parseServersText(path: string, raw: string): unknown {
  let parsed: unknown;
  try {
    parsed = parseHandWrittenJson(raw);
  } catch (error) {
    if (error instanceof SyntaxError) throw new SyntaxError(`${path} isn't valid JSON`);
    throw error;
  }
  if (parsed === null) throw new TypeError(`${path} holds null, not an object with mcplServers`);
  return parsed;
}

/**
 * Serializable subset of McplServerConfig.
 */
export interface ServerFileEntry {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Opt in to the full host environment for stdio servers. Requires an
   * agent-framework version with inheritEnv support; prefer explicit env. */
  inheritEnv?: boolean;
  toolPrefix?: string;
  reconnect?: boolean;
  reconnectIntervalMs?: number;
  reconnectMaxIntervalMs?: number;
  enabledFeatureSets?: string[];
  disabledFeatureSets?: string[];
  enabledTools?: string[];
  disabledTools?: string[];
  /** @deprecated One-time migration input for legacy installations. */
  channelSubscription?: 'auto' | 'manual' | string[];
  /**
   * Name of a network access grant (an archipelago audience, e.g.
   * "eidoverse"). Purely declarative here: at load/deploy time the host
   * attaches a credential provider that fetches something fresh on every
   * dial via the identity module. `access` is a name, not a secret.
   */
  access?: string;
  /** MCPL tool lifecycle (RFC-007) policy — see RecipeMcpServer.toolLifecycle. */
  toolLifecycle?: RecipeToolLifecycle;
  /** MCPL RFC-014 tool hints (on by default from agent-framework 0.29.0) — see RecipeMcpServer.toolHints. */
  toolHints?: boolean;
  /** How the server is presented to agents at first — see RecipeMcpServer.presentation. */
  presentation?: ServerPresentation;
}

export interface McplServersFile {
  mcplServers: Record<string, ServerFileEntry>;
}

export type LoadedServerConfig = ServerFileEntry & { id: string };

export function loadMcplServers(configPath: string): LoadedServerConfig[] {
  if (!existsSync(configPath)) return [];
  return loadMcplServersText(configPath, readFileSync(configPath, 'utf-8'));
}

/**
 * loadMcplServers on the text of `configPath` a caller has already read
 * (undefined: the file is absent, as loadMcplServers treats a missing file):
 * the same parse, ./ and ../ args resolved against the file's directory,
 * without opening the path again.
 */
export function loadMcplServersText(configPath: string, raw: string | undefined): LoadedServerConfig[] {
  if (raw === undefined) return [];

  const parsed = parseServersText(configPath, raw) as McplServersFile;
  if (!parsed.mcplServers || typeof parsed.mcplServers !== 'object') return [];

  const configDir = dirname(resolve(configPath));
  const servers: LoadedServerConfig[] = [];

  for (const [id, entry] of Object.entries(parsed.mcplServers)) {
    const args = entry.args?.map(arg => {
      if (arg.startsWith('./') || arg.startsWith('../')) {
        return resolve(configDir, arg);
      }
      return arg;
    });

    servers.push({
      id,
      command: entry.command,
      args,
      env: entry.env,
      ...(entry.inheritEnv !== undefined
        ? { inheritEnv: checkedInheritEnv(entry.inheritEnv, `mcpl-servers.json: mcplServers.${id}`) }
        : {}),
      toolPrefix: entry.toolPrefix,
      reconnect: entry.reconnect,
      reconnectIntervalMs: entry.reconnectIntervalMs,
      reconnectMaxIntervalMs: entry.reconnectMaxIntervalMs,
      enabledFeatureSets: entry.enabledFeatureSets,
      disabledFeatureSets: entry.disabledFeatureSets,
      enabledTools: entry.enabledTools,
      disabledTools: entry.disabledTools,
      channelSubscription: entry.channelSubscription,
      ...(entry.toolLifecycle !== undefined ? { toolLifecycle: checkedToolLifecycle(entry.toolLifecycle, id) } : {}),
      ...(entry.toolHints !== undefined ? { toolHints: checkedToolHints(entry.toolHints, id) } : {}),
      ...(entry.presentation !== undefined ? { presentation: checkedPresentation(entry.presentation, id) } : {}),
    });
  }

  return servers;
}

function checkedInheritEnv(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${where}.inheritEnv must be a boolean`);
  return value;
}

function checkedToolHints(value: unknown, id: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`mcpl-servers.json: mcplServers.${id}.toolHints must be true or false`);
  return value;
}

function checkedPresentation(value: unknown, id: string): ServerPresentation {
  if (!isServerPresentation(value)) {
    throw new Error(`mcpl-servers.json: mcplServers.${id}.presentation must be ${SERVER_PRESENTATIONS_TEXT}`);
  }
  return value;
}

function checkedToolLifecycle(value: unknown, id: string): RecipeToolLifecycle {
  return parseToolLifecycle(value, `mcpl-servers.json: mcplServers.${id}.toolLifecycle`);
}

/**
 * Policy fields a recipe may set on a server it takes from
 * mcpl-servers.json by id.
 */
export const RECIPE_OVERRIDABLE_SERVER_FIELDS = [
  'channelSubscription', 'toolPrefix', 'enabledFeatureSets', 'disabledFeatureSets',
  'enabledTools', 'disabledTools', 'reconnect', 'reconnectIntervalMs', 'reconnectMaxIntervalMs',
  'inheritEnv',
  // A recipe may adopt WebSocket transport for a file-defined server.
  'url', 'transport', 'token', 'access', 'tokenCommand',
  // MCPL RFC-007: observation of the agent's other tool calls is per-recipe
  // policy, like tool toggles — not a property of where the server came from.
  'toolLifecycle',
  // MCPL RFC-014: whether the host reads the server's tool hints, and so
  // whether its toolsets open and close, is how the agent is shown its
  // tools, which is the recipe's to decide.
  'toolHints',
  // How the server is presented to agents at first (full, tab, closed tab):
  // how the agent is shown its tools, likewise the recipe's to decide.
  'presentation',
] as const;

export function applyRecipeServerOverrides<T extends Record<string, unknown>>(
  fileEntry: T,
  recipeEntry: Record<string, unknown>,
): T & Record<string, unknown> {
  const merged: Record<string, unknown> = { ...fileEntry };
  for (const field of RECIPE_OVERRIDABLE_SERVER_FIELDS) {
    if (recipeEntry[field] !== undefined) merged[field] = recipeEntry[field];
  }
  return merged as T & Record<string, unknown>;
}

type MergedServer = { id: string; command?: string; url?: string; [k: string]: unknown };

export function mergeRecipeServers(
  recipeServers: Record<string, Record<string, unknown>>,
  fileServers: ReadonlyArray<{ id: string } & Record<string, unknown>>,
): MergedServer[] {
  const fileById = new Map(fileServers.map((s) => [s.id, s]));
  const out: MergedServer[] = [];
  for (const [id, recipeEntry] of Object.entries(recipeServers)) {
    const fileEntry = fileById.get(id);
    if (fileEntry) {
      out.push(applyRecipeServerOverrides(fileEntry, recipeEntry) as MergedServer);
    } else if (recipeEntry.command || recipeEntry.url) {
      out.push({ id, ...recipeEntry } as MergedServer);
    } else {
      throw new Error(
        `Recipe mcpServers.${id} has no "command" or "url", and mcpl-servers.json defines no "${id}" ` +
          `server for it to refer to`,
      );
    }
  }
  return out;
}

export { AGENT_OVERLAY_FILE_NAME, AGENT_OVERLAY_FILE_ENV } from './update/agent-overlay-path.js';

/** The agent overlay's path: MCPL_AGENT_OVERLAY_FILE where the environment
 *  sets it, else mcpl-servers.agent.json, resolved from the working
 *  directory. */
export const DEFAULT_AGENT_OVERLAY_PATH = agentOverlayPath(process.cwd(), process.env);

/** The overlay that this host's start read, which an extension's tool isolation can name (overlayFile). */
export const overlayInUse = { path: DEFAULT_AGENT_OVERLAY_PATH };

/**
 * An overlay entry is either a full server definition (agent-deployed, loads
 * unconditionally — no recipe opt-in needed) or a tombstone `{disabled: true}`
 * that suppresses a recipe/file server the agent unloaded.
 *
 * Unlike `ServerFileEntry`, `command` is optional here: an entry has a
 * `command` (stdio) or a `url` (WebSocket), or both with a `transport`
 * saying which, and tombstones have neither.
 */
export interface AgentOverlayEntry extends Partial<ServerFileEntry> {
  /** WebSocket URL (WebSocket transport). */
  url?: string;
  transport?: 'stdio' | 'websocket';
  /** Bearer token for WebSocket auth. */
  token?: string;
  /** Tombstone: suppress a recipe/file server the agent unloaded. */
  disabled?: boolean;
  /**
   * The entry changes the operator's definition of its id and holds only what
   * it changes: `env` by name (null takes a name out), every other field whole
   * (null takes it out). It is laid over the operator's definition as each
   * start reads it, so a token that the agent never saw stays, and so does a
   * launcher's path that an update moved.
   */
  merge?: boolean;
}

export interface AgentOverlayFile {
  mcplServers: Record<string, AgentOverlayEntry>;
}

export class OverlayUnreadableError extends Error {
  constructor(readonly path: string, readonly problem: 'not-json' | 'null-root') {
    super(
      `the agent overlay ${path} ${problem === 'not-json' ? 'isn\'t valid JSON' : 'isn\'t an object with mcplServers'}: ` +
        'a start then loads the operator\'s servers alone',
    );
  }
}

export function readAgentOverlayFile(overlayPath: string): {
  servers: Record<string, AgentOverlayEntry>;
  otherKeys: string[];
  notes: string[];
} {
  if (!existsSync(overlayPath)) return { servers: {}, otherKeys: [], notes: [] };
  // A FIFO or a device would hold the start.
  if (!statSync(overlayPath).isFile()) throw new Error('it isn\'t a file');
  return readAgentOverlayText(overlayPath, readFileSync(overlayPath, 'utf-8'));
}

/**
 * readAgentOverlayFile on the text of `overlayPath` a caller has already read
 * (undefined: the file is absent, as readAgentOverlayFile treats a missing
 * file), without opening the path again.
 */
export function readAgentOverlayText(overlayPath: string, raw: string | undefined): {
  servers: Record<string, AgentOverlayEntry>;
  otherKeys: string[];
  notes: string[];
} {
  if (raw === undefined) return { servers: {}, otherKeys: [], notes: [] };
  let parsed: unknown;
  try {
    parsed = parseHandWrittenJson(raw);
  } catch {
    throw new OverlayUnreadableError(overlayPath, 'not-json');
  }
  if (parsed === null) throw new OverlayUnreadableError(overlayPath, 'null-root');
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { servers: {}, otherKeys: [], notes: ['has a root that isn\'t an object, so it holds no entries, as main read it'] };
  }
  const otherKeys = Object.keys(parsed).filter((k) => k !== 'mcplServers');
  const servers = (parsed as { mcplServers?: unknown }).mcplServers;
  if (servers === undefined || servers === null) return { servers: {}, otherKeys, notes: [] };
  if (Array.isArray(servers)) {
    return {
      servers: Object.fromEntries(servers.map((entry, i) => [String(i), entry])) as Record<string, AgentOverlayEntry>,
      otherKeys,
      notes: ['has an mcplServers that\'s a list, so its items are entries named by position ("0", "1", …), as main read them'],
    };
  }
  if (typeof servers !== 'object') {
    return { servers: {}, otherKeys, notes: ['has an mcplServers that isn\'t a map of entries, so nothing in it loads, as on main'] };
  }
  return { servers: servers as Record<string, AgentOverlayEntry>, otherKeys, notes: [] };
}

export function readAgentOverlay(overlayPath: string): Record<string, AgentOverlayEntry> {
  return readAgentOverlayFile(overlayPath).servers;
}

const OVERLAY_NAME_LIST_FIELDS = [
  'enabledFeatureSets',
  'disabledFeatureSets',
  'enabledTools',
  'disabledTools',
  'disabledCapabilities',
] as const;

export type OverlayEntryReading =
  | { entry: AgentOverlayEntry; notes: string[]; problem?: undefined }
  | { problem: string; entry?: undefined; notes?: undefined };

const isPlain = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/** JSON writes null in place of Infinity or NaN (a call's 1e400 parses as
 *  Infinity), so neither counts as plain to write. */
const isPlainToWrite = (v: unknown): v is string | number | boolean =>
  isPlain(v) && !(typeof v === 'number' && !Number.isFinite(v));

export const NAMES_NOTHING = 'it names no command to run and no url to dial';

/**
 * Fields only the operator's own config grants: the boot reads an agent
 * overlay entry without them, and the startup warnings name each one an
 * entry sets, with where the operator grants it.
 */
export const OPERATOR_ONLY_OVERLAY_FIELDS = ['enabledCapabilities', 'toolLifecycle', 'inheritEnv', 'allowHostCommands', 'tokenCommand'] as const;
type OperatorOnlyField = (typeof OPERATOR_ONLY_OVERLAY_FIELDS)[number];

const OPERATOR_FIELD_HOME: Record<OperatorOnlyField, string> = {
  enabledCapabilities: "a server the recipe defines itself, with its own command or url and an id mcpl-servers.json doesn't define",
  toolLifecycle: 'mcpl-servers.json for a server the recipe names, or the recipe',
  inheritEnv: 'mcpl-servers.json for a server the recipe names, or the recipe',
  allowHostCommands: "a server the recipe defines itself, with its own command or url and an id mcpl-servers.json doesn't define",
  tokenCommand: 'the recipe',
};

/** agent-framework drops every advertised capability a disabledCapabilities
 *  pattern matches, whatever the enabled list says (capability-mask.ts). */
const NARROW_INSTEAD = '; to narrow what the server may advertise, list what to deny in its disabledCapabilities';

/** A list sets something even when it's empty: agent-framework reads any
 *  enabledCapabilities list as a mask of what the server may advertise, and
 *  an empty one lets nothing through. */
function setsSomething(value: unknown): boolean {
  return Boolean(value);
}

export function readOverlayEntry(raw: unknown, opts: { strict?: boolean } = {}): OverlayEntryReading {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { problem: 'it isn\'t an object' };
  const e: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if (e.disabled === true) return { entry: { disabled: true }, notes: [] };
  if (e.disabled) return { problem: 'its disabled is neither true nor false' };
  if (e.merge !== undefined && typeof e.merge !== 'boolean') return { problem: 'its merge is neither true nor false' };
  if (e.merge === true) {
    // What it comes to over the operator's definition is judged there (readOverlayEntryOver).
    if (e.env !== undefined && e.env !== null && (typeof e.env !== 'object' || Array.isArray(e.env))) return { problem: 'its env isn\'t a map of names to values' };
    return { entry: e as AgentOverlayEntry, notes: [] };
  }
  delete e.merge;
  if (opts.strict) {
    const problems: string[] = [];
    for (const k of ['command', 'url', 'token', 'access', 'toolPrefix']) {
      if (e[k] !== undefined && typeof e[k] !== 'string') problems.push(`its ${k} isn't text`);
    }
    if (typeof e.access === 'string' && serviceNameFault(e.access) !== undefined) problems.push(`its access ${serviceNameFault(e.access)}`);
    if (e.transport !== undefined && e.transport !== 'stdio' && e.transport !== 'websocket') {
      problems.push('its transport is neither stdio nor websocket');
    }
    if (e.args !== undefined && (!Array.isArray(e.args) || !e.args.every((a) => typeof a === 'string'))) {
      problems.push('its args aren\'t a list of text');
    }
    if (e.env !== undefined) {
      if (e.env === null || typeof e.env !== 'object' || Array.isArray(e.env)) {
        problems.push('its env isn\'t a map of names to values');
      } else {
        const odd = Object.entries(e.env as Record<string, unknown>).filter(([, v]) => !isPlainToWrite(v)).map(([k]) => k);
        if (odd.length > 0) problems.push(`its env ${odd.join(', ')} ${odd.length === 1 ? 'isn\'t' : 'aren\'t'} text, a finite number or true/false`);
      }
    }
    for (const k of OVERLAY_NAME_LIST_FIELDS) {
      if (e[k] === undefined) continue;
      if (!Array.isArray(e[k])) {
        problems.push(`its ${k} isn't a list of names`);
        continue;
      }
      const items = e[k] as unknown[];
      if (!items.every((x) => typeof x === 'string')) problems.push(`its ${k} isn't a list of names`);
      if (items.some((x) => typeof x === 'string' && x.trim() === '')) {
        problems.push(`its ${k} holds an empty name, which matches nothing`);
      }
    }
    if (e.reconnect !== undefined && typeof e.reconnect !== 'boolean') problems.push('its reconnect is neither true nor false');
    if (e.toolHints !== undefined && typeof e.toolHints !== 'boolean') problems.push('its toolHints is neither true nor false');
    if (e.presentation !== undefined && !isServerPresentation(e.presentation)) {
      problems.push(`its presentation isn't ${SERVER_PRESENTATIONS_TEXT}`);
    }
    if (problems.length > 0) return { problem: problems.join('; ') };
  }
  // agent-framework's create() throws on it, which would stop the start; read as unset, it would take away the credential it may ask for.
  if (e.credentialRequired != null && typeof e.credentialRequired !== 'boolean') return { problem: 'its credentialRequired is neither true nor false' };
  const notes: string[] = [];
  if (e.args) {
    if (!Array.isArray(e.args) || !e.args.every(isPlain)) return { problem: 'its args aren\'t a list of text, numbers or true/false' };
    if (!e.args.every((a) => typeof a === 'string')) {
      e.args = e.args.map(String);
      notes.push('its args hold numbers or true/false, read as their text, where the host used to stop the start');
    }
  }
  for (const k of OVERLAY_NAME_LIST_FIELDS) {
    if (typeof e[k] === 'string' && e[k] !== '') {
      e[k] = [e[k]];
      notes.push(`its ${k} is one name, read as a list of one`);
    }
  }
  // agent-framework refuses a server whose reconnect is anything but true,
  // false or null.
  if (e.reconnect === null) e.reconnect = false;
  else if (e.reconnect !== undefined && typeof e.reconnect !== 'boolean') {
    const read = typeof e.reconnect === 'string' && e.reconnect.trim().toLowerCase() === 'false' ? false : Boolean(e.reconnect);
    notes.push(`its reconnect isn't true or false, so it's read as ${read}: write true or false, without quotes`);
    e.reconnect = read;
  }
  if (e.toolHints !== undefined && typeof e.toolHints !== 'boolean') {
    notes.push('its toolHints isn\'t true or false, so it\'s left out and the server gets the default: write true or false, without quotes');
    delete e.toolHints;
  }
  if (e.presentation !== undefined && !isServerPresentation(e.presentation)) {
    notes.push(`its presentation isn't ${SERVER_PRESENTATIONS_TEXT}, so it's left out, which configures the server in full: write one of those`);
    delete e.presentation;
  }
  for (const k of OPERATOR_ONLY_OVERLAY_FIELDS) {
    if (setsSomething(e[k])) notes.push(`its ${k} is left out, since only the operator's config grants that: set it in ${OPERATOR_FIELD_HOME[k]}${k === 'enabledCapabilities' ? NARROW_INSTEAD : ''}`);
  }
  if (typeof e.toolPrefix === 'number' || typeof e.toolPrefix === 'boolean') {
    notes.push(`its toolPrefix is ${typeof e.toolPrefix === 'number' ? 'a number' : 'true or false'}, read as its text, so calls to its tools reach it`);
    e.toolPrefix = String(e.toolPrefix);
  } else if (e.toolPrefix !== null && typeof e.toolPrefix === 'object') {
    notes.push('its toolPrefix isn\'t text, so its tools take the default prefix, which calls to them reach');
    delete e.toolPrefix;
  }
  if (Array.isArray(e.disabledCapabilities) && e.disabledCapabilities.some((c) => { try { String(c); return false; } catch { return true; } })) {
    notes.push('its disabledCapabilities holds an item that can\'t be read as text, which denies nothing, where the host used to stop the start');
  }
  // agent-framework refuses a null transport (resolveServerBinding).
  if (e.transport === null) delete e.transport;
  if (!e.command && !e.url) return { problem: NAMES_NOTHING };
  if (openedBy(e) === null) notes.push('the framework refuses it as written (its own line at the start says why)');
  return { entry: e as AgentOverlayEntry, notes };
}

export function overlayEntryProblem(entry: unknown, opts: { strict?: boolean } = {}): string | null {
  return readOverlayEntry(entry, opts).problem ?? null;
}

type ServerDefinition = { id: string } & Record<string, unknown>;

/** A changed entry that says what is run or dialled, or with what environment or credential, is the agent's own server from then on. */
const RUN_FIELDS = ['command', 'args', 'env', 'url', 'transport', 'protocol', 'token', 'access'] as const;
const changesWhatRuns = (entry: AgentOverlayEntry): boolean => RUN_FIELDS.some((k) => (entry as Record<string, unknown>)[k] !== undefined);

/** `changes` laid over `base`: `env` by name, every other field whole, null taking a name or a field out. */
export function changedDefinition(base: Record<string, unknown>, changes: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(changes)) {
    if (v === undefined || k === 'merge' || k === 'disabled' || k === 'id') continue;
    if (v === null) delete out[k];
    else if (k === 'env') {
      const env = { ...(base.env as Record<string, unknown> | undefined) };
      for (const [name, value] of Object.entries(v as Record<string, unknown>)) {
        if (value === null) delete env[name];
        else env[name] = value;
      }
      out.env = env;
    } else out[k] = v;
  }
  return out;
}

/** readOverlayEntry for an entry that can change the operator's definition: what it comes to over it, as a whole entry. */
export function readOverlayEntryOver(raw: unknown, operator: ServerDefinition | undefined, opts: { strict?: boolean } = {}): OverlayEntryReading {
  const reading = readOverlayEntry(raw, opts);
  if (reading.entry?.merge !== true) return reading;
  if (operator === undefined) return { problem: 'it changes a server that the operator doesn\'t define' };
  const base: Record<string, unknown> = { ...operator };
  delete base.id;
  const granted: Record<string, unknown> = {};
  for (const k of OPERATOR_ONLY_OVERLAY_FIELDS) {
    if (base[k] !== undefined) granted[k] = base[k];
    delete base[k];
  }
  const changes: Record<string, unknown> = { ...reading.entry };
  for (const k of OPERATOR_ONLY_OVERLAY_FIELDS) delete changes[k];
  const whole = readOverlayEntry(changedDefinition(base, changes), opts);
  if (whole.entry === undefined) return whole;
  if (changesWhatRuns(reading.entry)) return whole;
  // What the operator denies stays denied beside what the operator grants: the agent's file narrows, never widens.
  const denied = (list: unknown): unknown[] => Array.isArray(list) ? list : [];
  if (denied(base.disabledCapabilities).length > 0) {
    granted.disabledCapabilities = [...new Set([...denied(base.disabledCapabilities), ...denied((whole.entry as Record<string, unknown>).disabledCapabilities)])];
  }
  return { entry: { ...whole.entry, ...granted }, notes: whole.notes };
}

/**
 * Whether a URL's hostname, as the WHATWG parser gives it (lowercased, an
 * IPv6 address in brackets, an IPv4 address without a trailing dot), names
 * this machine: `localhost`, 127.0.0.0/8, `::1` and IPv4-mapped 127.0.0.0/8
 * addresses, which are loopback addresses, and the unspecified `0.0.0.0`,
 * `::` and `::ffff:0.0.0.0`, which aren't, but which Linux and macOS connect
 * to locally. Any other name, `localhost.` and names under `.localhost`
 * included, goes to a resolver that may not answer with this machine.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[(.*)\]$/, '$1');
  return host === 'localhost' || host === '::1' || host === '0.0.0.0' || host === '::'
    || host === '::ffff:0:0'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host);
}

export function cleartextCredential(
  entry: { url?: unknown; token?: unknown; access?: unknown; command?: unknown; transport?: unknown },
): { carrier: 'access' | 'token' | 'url'; host: string } | undefined {
  if (openedBy(entry) !== 'dial') return undefined;
  // Parsed as the transport parses it: an older overlay entry read leniently
  // can hold a url that isn't a string, which the URL constructor coerces.
  let url: URL;
  try {
    url = new URL(entry.url as string);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'ws:' || isLoopbackHost(url.hostname)) return undefined;
  // A token counts as any value the transport would send but a blank one,
  // which holds no secret (in query mode it sends a token of spaces, and an
  // empty parameter; in header mode it sends neither). A grant counts
  // whenever it's given, since its name, even a blank one, says nothing
  // about the credential it resolves to.
  const given = (v: unknown): boolean => (typeof v === 'string' ? v.trim() !== '' : Boolean(v));
  const granted = typeof entry.access === 'string' ? entry.access !== '' : Boolean(entry.access);
  const carrier = granted ? 'access'
    : given(entry.token) ? 'token'
    : url.username !== '' || url.password !== '' || url.searchParams.getAll('token').some(given) ? 'url'
    : undefined;
  return carrier ? { carrier, host: url.host } : undefined;
}

export function cleartextCarrierText(carrier: 'access' | 'token' | 'url', access?: unknown): string {
  if (carrier === 'access') return `the credential of its access grant ${JSON.stringify(String(access))}`;
  if (carrier === 'token') return 'its token';
  return "the user, password or token parameter in its url";
}

export function overlayEntryTombstones(entry: unknown): boolean {
  return readOverlayEntry(entry).entry?.disabled === true;
}

/**
 * Writes the overlay whole or not at all: a file beside it, renamed over it, so a crash never leaves one cut short. A symlink
 * at its path stays one, the mode stays the file's (it can hold tokens), and where the path itself can't be replaced, such as
 * a single-file bind mount, the content is written in place.
 */
export function saveAgentOverlay(
  overlayPath: string,
  servers: Record<string, AgentOverlayEntry>,
): void {
  writeServersFile(overlayPath, servers);
}

/** Moves an overlay file that can't be read as one aside, so that a new one can be written; returns where it is now. */
export function setAsideOverlay(overlayPath: string): string {
  let aside = `${overlayPath}.unreadable`;
  for (let n = 2; existsSync(aside); n++) aside = `${overlayPath}.unreadable-${n}`;
  renamePath(overlayPath, aside);
  return aside;
}

function writeServersFile(path: string, servers: Record<string, unknown>): void {
  let root: Record<string, unknown> = {};
  if (existsSync(path)) {
    let parsed: unknown;
    try {
      parsed = parseHandWrittenJson(readFileSync(path, 'utf-8'));
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`${path} isn't valid JSON, so it wasn't overwritten`);
      throw error;
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) root = parsed as Record<string, unknown>;
  }
  const text = JSON.stringify({ ...root, mcplServers: servers }, null, 2) + '\n';
  if (!existsSync(path) && lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    // A link whose file isn't there yet: the write makes that file, where a rename would take the link's place.
    writeFileSync(path, text, { encoding: 'utf-8', mode: 0o600 });
    return;
  }
  const target = existsSync(path) ? realpathSync(path) : path;
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
  const beside = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(beside, text, { encoding: 'utf-8', mode });
    chmodSync(beside, mode);
    renamePath(beside, target);
  } catch (error) {
    rmSync(beside, { force: true });
    if (!IN_PLACE.has(String((error as { code?: unknown }).code))) throw error;
    // writeFileSync's mode applies only to a file it creates.
    writeFileSync(target, text, { encoding: 'utf-8', mode: 0o600 });
  }
}

/** The file can't be replaced, or nothing can be made beside it; it may still take a write. */
const IN_PLACE = new Set(['EBUSY', 'EXDEV', 'EACCES', 'EPERM', 'EROFS']);

/**
 * Capabilities an agent-deployed server is never granted by default: the
 * consequential surfaces — context hooks (observation of and injection into
 * the agent's own inference), server-initiated inference, and inference
 * lifecycle. Bare parents: the config mask's subtree matching denies
 * everything beneath them, present and future. An operator who wants a
 * self-deployed server to hold one of these moves the server into the
 * recipe, where `enabledCapabilities` is theirs to write.
 */
export const AGENT_DEPLOY_DENIED_CAPABILITIES: readonly string[] = [
  'contextHooks',
  'inferenceRequest',
  'inferenceLifecycle',
  // MCPL RFC-007: observing the agent's OTHER tool calls (and their
  // arguments) is an operator grant. The bare parent masks both leaves, so a
  // toolLifecycle block the agent writes cannot re-grant them either.
  'toolLifecycle',
];

/** OpenAI strict function calling forces every schema property, so an
 *  agent's tool call arrives with `[]` where it meant "unspecified". */
const OVERLAY_LIST_FIELDS = [
  'enabledFeatureSets',
  'disabledFeatureSets',
  'enabledTools',
  'disabledTools',
] as const;

/**
 * A relative `./` or `../` arg resolves against the working directory:
 * agent-framework spawns a stdio server with no cwd of its own.
 *
 * agent-framework reads `enabledTools: []` as all tools, and a present but
 * empty `enabledFeatureSets` as deny-all (MCPL §5.3). Tool patterns are
 * whole-name globs, `*` any run. A feature-set pattern's `*` stands for
 * exactly one dot-separated segment, and a pattern only matches names with
 * as many segments, so `disabledFeatureSets: ["*"]` denies `channels` but not
 * `memory.retrieval`.
 */
export function resolveOverlayEntry(
  id: string,
  entry: AgentOverlayEntry,
  /** The operator's definition of the id, which an entry with `merge` changes. */
  operator?: ServerDefinition,
): ({ id: string; command?: string; url?: string } & Record<string, unknown>) | null {
  const read = readOverlayEntryOver(entry, operator).entry;
  if (!read || read.disabled === true) return null;
  // Its launcher, environment and credentials are the operator's as they stand, and so is what the operator granted it.
  if (readOverlayEntry(entry).entry?.merge === true && !changesWhatRuns(entry)) return { ...(read as Record<string, unknown>), id };
  const { disabled: _d, ...fields } = read;
  const rec = fields as Record<string, unknown>;
  for (const k of OVERLAY_LIST_FIELDS) {
    if (Array.isArray(rec[k]) && (rec[k] as unknown[]).length === 0) delete rec[k];
  }
  for (const k of OPERATOR_ONLY_OVERLAY_FIELDS) delete rec[k];
  // A server's id is its key.
  delete rec.id;
  if (read.url && rec.reconnect === undefined) rec.reconnect = true;
  const denied = new Set<string>([
    ...AGENT_DEPLOY_DENIED_CAPABILITIES,
    // Each item as String() reads it, so a nested list such as [["channels"]]
    // still denies "channels". String() throws on a parsed object whose own
    // toString isn't a function, and such an item names nothing.
    ...(Array.isArray(rec.disabledCapabilities)
      ? (rec.disabledCapabilities as unknown[]).flatMap((c) => { try { return [String(c)]; } catch { return []; } })
      : []),
  ]);
  return {
    id,
    ...rec,
    disabledCapabilities: [...denied].sort(),
    ...(Array.isArray(rec.args)
      ? {
          args: (rec.args as string[]).map(arg =>
            arg.startsWith('./') || arg.startsWith('../') ? resolve(process.cwd(), arg) : arg,
          ),
        }
      : {}),
  };
}

export function applyAgentOverlay<T extends { id: string }>(
  servers: T[],
  overlayPath: string,
): Array<T | ({ id: string } & Record<string, unknown>)> {
  return composeOverlay(servers, readAgentOverlay(overlayPath));
}

export function composeOverlay<T extends { id: string }>(
  servers: T[],
  overlay: Record<string, AgentOverlayEntry>,
): Array<T | ({ id: string } & Record<string, unknown>)> {
  if (Object.keys(overlay).length === 0) return servers;

  const result: Array<T | ({ id: string } & Record<string, unknown>)> =
    servers.filter(s => !overlayEntryTombstones(Object.hasOwn(overlay, s.id) ? overlay[s.id] : undefined));

  for (const [id, entry] of Object.entries(overlay)) {
    const loaded = resolveOverlayEntry(id, entry, servers.find(s => s.id === id) as ServerDefinition | undefined);
    if (!loaded) continue;
    const idx = result.findIndex(s => s.id === id);
    if (idx >= 0) result[idx] = loaded;
    else result.push(loaded);
  }

  return result;
}

/** What a start makes of the agent's overlay. */
export interface OverlayAtStart {
  servers: ServerDefinition[];
  /** The ids whose definition is the agent's, or changed by it. */
  own: string[];
  /** Entries that aren't used, each with why; the operator's definition of the id, where there is one, stays. */
  skipped: Array<{ id: string; why: string; malformed?: true }>;
  /** Why the whole overlay isn't used. */
  unused?: string;
}

/**
 * The connector set of a start: `base` (the operator's servers as the framework gets them) with the agent's overlay over it,
 * entry by entry. No entry stops the start: one that can't be used is left out, with why. The file stays as it is.
 */
export function overlayAtStart(input: {
  /** The operator's definitions as written, for the entries that change one. */
  operator: readonly ServerDefinition[];
  base: readonly ServerDefinition[];
  overlayPath: string;
  /** An agent's definition as the framework gets it, or a throw that says why it can't be used. Null: the agent has no servers of its own here. */
  admit: ((server: ServerDefinition) => ServerDefinition) | null;
  /** Names that no tool prefix may take. */
  taken?: Iterable<string>;
}): OverlayAtStart {
  const servers = [...input.base];
  let overlay: Record<string, AgentOverlayEntry>;
  try {
    overlay = readAgentOverlay(input.overlayPath);
  } catch (error) {
    return { servers, own: [], skipped: [], unused: error instanceof OverlayUnreadableError
      ? `${error.path} ${error.problem === 'not-json' ? 'isn\'t valid JSON' : 'isn\'t an object with mcplServers'}`
      : `${input.overlayPath} can't be read (${error instanceof Error ? error.message : String(error)})` };
  }
  const own: string[] = [], skipped: OverlayAtStart['skipped'] = [];
  const taken = new Set(input.taken);
  const prefixOf = (s: ServerDefinition): string => typeof s.toolPrefix === 'string' ? s.toolPrefix : `mcpl--${s.id}`;
  let waiting = Object.entries(overlay), met: Array<{ of: [string, AgentOverlayEntry]; why: string }> = [];
  const take = ([id, entry]: [string, AgentOverlayEntry]): void => {
    const at = servers.findIndex((s) => s.id === id);
    if (input.admit === null) {
      skipped.push({ id, why: 'this agent isn\'t let change its connectors here (modules.mcplAdmin, or an extension that isolates its tools)' });
      return;
    }
    const operator = input.operator.find((s) => s.id === id);
    const reading = readOverlayEntryOver(entry, operator);
    if (reading.problem !== undefined) {
      skipped.push({ id, why: reading.problem, malformed: true });
      return;
    }
    if (reading.entry.disabled === true) {
      if (at >= 0) servers.splice(at, 1);
      return;
    }
    if (operator !== undefined && openedBy(reading.entry, { operator: true }) === null) {
      skipped.push({ id, why: 'the framework refuses it as written' });
      return;
    }
    try {
      const server = input.admit(resolveOverlayEntry(id, entry, operator)!);
      const prefix = prefixOf(server);
      if (taken.has(prefix)) throw new Error(`its tool prefix "${prefix}" is the name of a module of the host`);
      const other = servers.find((s) => s.id !== id && prefixesMeet(prefix, prefixOf(s)));
      if (other) {
        met.push({ of: [id, entry], why: `its tool prefix "${prefix}" meets that of "${other.id}" ("${prefixOf(other)}")` });
        return;
      }
      if (at >= 0) servers[at] = server;
      else servers.push(server);
      own.push(id);
    } catch (error) {
      skipped.push({ id, why: error instanceof Error ? error.message : String(error) });
    }
  };
  // The file's order isn't the order of the deploys: an entry whose prefix another one frees, by its own change or its tombstone, is taken after it.
  for (;;) {
    met = [];
    waiting.forEach(take);
    if (met.length === 0 || met.length === waiting.length) break;
    waiting = met.map(({ of }) => of);
  }
  for (const { of: [id], why } of met) skipped.push({ id, why });
  return { servers, own, skipped };
}

export interface ServerProvisions {
  env: string[];
  token: boolean;
  access: string | null;
  inheritEnv: boolean;
  grants: GrantField[];
}

type GrantField = Exclude<OperatorOnlyField, 'inheritEnv'>;

/** As agent-framework reads each operator-only field: host commands only for
 *  true; capabilities for any list, which masks what the server may
 *  advertise, an empty one letting nothing through, and whose patterns grant
 *  the paths denied by default (capability-mask.ts, capability-grant.ts); and
 *  tool lifecycle for an `observe` or `inputs` policy object (configGrants).
 *  create() refuses an allowHostCommands such as "true", and the framework
 *  can't read an enabledCapabilities that isn't a list (its negotiation calls
 *  `.some` on it and throws). */
function grantsThrough(field: GrantField, value: unknown): boolean {
  const isPolicy = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);
  switch (field) {
    case 'allowHostCommands': return value === true;
    case 'enabledCapabilities':
    case 'tokenCommand': return Array.isArray(value);
    case 'toolLifecycle': {
      if (!isPolicy(value)) return false;
      const block = value as Record<string, unknown>;
      return isPolicy(block.observe) || isPolicy(block.inputs);
    }
  }
}

export function serverProvisions(definition: Record<string, unknown>): ServerProvisions {
  const env = definition.env && typeof definition.env === 'object' ? Object.keys(definition.env) : [];
  const access = typeof definition.access === 'string' ? definition.access : '';
  return {
    env: env.sort(),
    token: Boolean(definition.token),
    access: access || null,
    inheritEnv: definition.inheritEnv === true,
    grants: OPERATOR_ONLY_OVERLAY_FIELDS.filter((k): k is GrantField => k !== 'inheritEnv' && grantsThrough(k, definition[k])),
  };
}

const LACKED_GRANT: Record<GrantField, string> = {
  enabledCapabilities: 'enabled capabilities (enabledCapabilities)',
  toolLifecycle: 'tool lifecycle (toolLifecycle)',
  allowHostCommands: 'host commands (allowHostCommands)',
  tokenCommand: 'token command (tokenCommand)',
};

const namesHostVariable = (text: unknown): boolean => typeof text === 'string' && namesEnvReference(text);

/** agent-framework spreads an env that isn't a map into names such as "0",
 *  none a name a definition maps. */
const envOf = (entry: AgentOverlayEntry): Record<string, unknown> =>
  entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env) ? entry.env : {};

/** By agent-framework's own rules (resolveServerBinding and
 *  serverConfigProblems): 'dial' for its url, 'spawn' for its command, or
 *  null for an entry it refuses when it connects. An agent overlay entry is
 *  read without the operator-only fields, as the boot reads it; the
 *  operator's own server (`operator: true`) goes to the framework with every
 *  field, so one the framework refuses for them (MCPL behaviour asked of a
 *  modern http(s) server) is null here too. */
export const openedBy = (entry: { transport?: unknown; url?: unknown; command?: unknown }, opts: { operator?: boolean } = {}): 'dial' | 'spawn' | null => {
  try {
    const config: Record<string, unknown> = { id: '', ...entry };
    if (!opts.operator) for (const k of OPERATOR_ONLY_OVERLAY_FIELDS) delete config[k];
    const passed = config as unknown as Parameters<typeof serverConfigProblems>[0];
    if (serverConfigProblems(passed).length > 0) return null;
    return resolveServerBinding(passed).transport === 'stdio' ? 'spawn' : 'dial';
  } catch {
    return null;
  }
};

export function hostVariableReferences(raw: AgentOverlayEntry): string[] {
  const refs: string[] = [];
  const entry = readOverlayEntry(raw).entry;
  if (!entry) return refs;
  const opened = openedBy(entry);
  if (opened === 'spawn') {
    if (namesHostVariable(entry.command)) refs.push('command');
    if (Array.isArray(entry.args) && entry.args.some(namesHostVariable)) refs.push('args');
    const env = envOf(entry);
    for (const name of Object.keys(env).sort()) {
      if (namesHostVariable(env[name]) && !hostSetsOverServer(name)) refs.push(`env ${name}`);
    }
  } else if (opened === 'dial') {
    if (namesHostVariable(entry.url)) refs.push('url');
    if (namesHostVariable(entry.token)) refs.push('token');
    if (namesHostVariable(entry.access)) refs.push('access');
  }
  return refs;
}

/**
 * agent-framework gives a stdio child its declared env and, for a short
 * allowlist (PATH, HOME, locale, proxies and the like), the host's own values.
 */
export function lostByReplacement(operator: ServerProvisions, raw: AgentOverlayEntry): string | null {
  const lost: string[] = [];
  const entry = readOverlayEntry(raw).entry;
  if (!entry || entry.disabled === true) return null;
  if (entry.merge === true) {
    if (!changesWhatRuns(entry)) return null;
    const grants = [...(operator.inheritEnv ? ['inherited host environment (inheritEnv)'] : []), ...operator.grants.map((k) => LACKED_GRANT[k])];
    return grants.length > 0 ? grants.join('; ') : null;
  }
  const opened = openedBy(entry);
  if (opened === null) return null;
  if (opened === 'spawn') {
    const declared = new Set(
      Object.entries(envOf(entry)).filter(([, value]) => !namesHostVariable(value)).map(([name]) => name),
    );
    const missing = operator.env.filter((name) => !declared.has(name) && !hostSetsOverServer(name));
    if (missing.length > 0) lost.push(`env ${missing.join(', ')}`);
    if (operator.inheritEnv) lost.push('inherited host environment (inheritEnv)');
  } else if (opened === 'dial') {
    const token = Boolean(entry.token) && !namesHostVariable(entry.token);
    if (operator.token && !token) lost.push('token');
    const access = typeof entry.access === 'string' ? entry.access : '';
    if (operator.access && access !== operator.access) lost.push(`access grant "${operator.access}"`);
  }
  for (const k of operator.grants) lost.push(LACKED_GRANT[k]);
  return lost.length > 0 ? lost.join('; ') : null;
}

function hostSetsOverServer(name: string): boolean {
  const mapped = '\u0000mapped';
  return composeMcplChildEnv({ [name]: mapped }, '')[name] !== mapped;
}

export function overlayEntryReplaces(entry: unknown): entry is AgentOverlayEntry {
  const read = entry === undefined ? undefined : readOverlayEntry(entry).entry;
  return read !== undefined && read.disabled !== true;
}

/** The operator's servers as the host dials them: the recipe's, with
 *  `mcpl-servers.json`'s behind an entry that names one by id alone. The start
 *  check and createFramework read this one list, so the two can't drift. */
export function operatorServers(
  recipe: { mcpServers?: unknown },
  configPath: string = DEFAULT_CONFIG_PATH,
): Array<{ id: string } & Record<string, unknown>> {
  return mergeRecipeServers(
    (recipe.mcpServers ?? {}) as Record<string, Record<string, unknown>>,
    loadMcplServers(configPath) as unknown as Array<{ id: string } & Record<string, unknown>>,
  );
}

/** Why the host can't start on its recipe's access grants, or undefined: the
 *  first server whose access `fault` refuses, named with the way out, unless
 *  the agent overlay tombstones or replaces it (nothing dials the recipe's
 *  access then, and the boot's lines cover the overlay's); and an audience
 *  `fault` refuses, first. Everything it reads is known once the recipe
 *  resolves, so the start asks before loading extensions or probing. */
export function accessHomeRefusal(
  operatorServers: ReadonlyArray<{ id: string } & Record<string, unknown>>,
  overlayPath: string,
  fault: (named: string) => string | undefined,
  audience?: string,
): string | undefined {
  const wayOut = "Name one of this host's homes after the @, or none for the default home, or add the home to modules.identity.homes.";
  const audienceFault = audience ? fault(audience) : undefined;
  if (audienceFault !== undefined) return `modules.identity.audience "${audience}" ${audienceFault}. ${wayOut}`;
  let servers: Record<string, AgentOverlayEntry> = {};
  // One that can't be read isn't used at the start either (overlayAtStart).
  try { ({ servers } = readAgentOverlayFile(overlayPath)); } catch { /* as absent */ }
  for (const server of operatorServers) {
    const access = typeof server.access === 'string' ? server.access : '';
    if (access === '') continue;
    // agent-framework uses an access only on a dial: a stdio server never asks for
    // it, and one it refuses as written gets its own line and no dial.
    if (openedBy(server as { transport?: unknown; url?: unknown; command?: unknown }, { operator: true }) !== 'dial') continue;
    const entry = Object.hasOwn(servers, server.id) ? servers[server.id] : undefined;
    if (overlayEntryTombstones(entry) || overlayEntryReplaces(entry)) continue;
    const accessFault = fault(access);
    if (accessFault !== undefined) {
      return `[mcpl] server "${server.id}": access "${access}" ${accessFault}, so the identity module would refuse its access at every dial ` +
        'and the server would be dialled without it (with its token, or none; one with credentialRequired would fail). ' + wayOut;
    }
  }
  return undefined;
}

export function overlayWarnings(
  operatorServers: ReadonlyArray<{ id: string } & Record<string, unknown>>,
  overlayPath: string,
  /** Why an access can't be this host's (the identity module's accessFault), where it has an identity module: an entry's access naming another home is warned of. */
  fault?: (named: string) => string | undefined,
): string[] {
  const operatorById = new Map(operatorServers.map((server) => [server.id, server]));
  const lines: string[] = [];
  let file: ReturnType<typeof readAgentOverlayFile>;
  try {
    file = readAgentOverlayFile(overlayPath);
  } catch (error) {
    const why = error instanceof OverlayUnreadableError ? error.message
      : `the agent overlay ${overlayPath} can't be read (${error instanceof Error ? error.message : String(error)}): a start then loads the operator's servers alone`;
    return [`[mcpl] ${why}`];
  }
  const { servers, otherKeys, notes } = file;
  for (const note of notes) lines.push(`[mcpl] the agent overlay (${overlayPath}) ${note}`);
  if (otherKeys.length > 0) {
    lines.push(
      `[mcpl] the agent overlay (${overlayPath}) has keys besides mcplServers, ${otherKeys.map((k) => JSON.stringify(k)).join(', ')}, ` +
      'which the boot ignores: an entry or tombstone under a misspelled key doesn\'t load',
    );
  }
  for (const [id, entry] of Object.entries(servers)) {
    const reading = readOverlayEntryOver(entry, operatorById.get(id));
    if (reading.problem !== undefined) {
      lines.push(
        `[mcpl] server "${id}": the agent overlay (${overlayPath}) entry is malformed (${reading.problem}), so the boot skips it` +
        (operatorById.has(id) ? ' and the operator\'s definition loads' : ''),
      );
      continue;
    }
    const read = reading.entry as Record<string, unknown> | undefined;
    const access = read?.disabled === true ? undefined : read?.access;
    const dialled = read !== undefined && openedBy(read as { transport?: unknown; url?: unknown; command?: unknown }) === 'dial';
    // The name's own form first; then, for a dialled server, whether its home is one of this host's.
    const nameFault = typeof access === 'string' ? serviceNameFault(access) : undefined;
    const accessFault = nameFault === undefined && fault !== undefined && dialled && typeof access === 'string' && access !== '' ? fault(access) : undefined;
    if (nameFault !== undefined) {
      lines.push(
        `[mcpl] server "${id}": the agent overlay (${overlayPath}) entry's access "${access}" ${nameFault}, ` +
        'so it can\'t supply a credential; deploy it again with mcpl_deploy and an access of "<name>" or "<name>@<home>"',
      );
    } else if (accessFault !== undefined) {
      lines.push(
        `[mcpl] server "${id}": the agent overlay (${overlayPath}) entry's access "${access}" ${accessFault}, ` +
        'so the identity module refuses its access at every dial and the server is dialled without it (with its token, or none; one with credentialRequired fails); ' +
        `deploy it again with mcpl_deploy and one of those homes after the @, or correct the entry's access in ${overlayPath} and start again`,
      );
    }
    for (const note of reading.notes) {
      lines.push(`[mcpl] server "${id}": the agent overlay (${overlayPath}) entry loads, but ${note}`);
    }
    if (!overlayEntryReplaces(entry)) continue;
    const operator = operatorById.get(id);
    const lost = operator ? lostByReplacement(serverProvisions(operator), entry) : null;
    if (lost) {
      lines.push(
        `[mcpl] server "${id}": the agent overlay (${overlayPath}) replaces the operator's definition ` +
        `and lacks its ${lost}, so the server runs without the operator's values for them`,
      );
    }
    const refs = hostVariableReferences(entry);
    if (refs.length > 0) {
      lines.push(
        `[mcpl] server "${id}": the agent overlay (${overlayPath}) names a host variable in its ` +
        `${refs.join(', ')}, which only a recipe substitutes, so the server gets that text as written`,
      );
    }
  }
  return lines;
}

export function readMcplServersFile(configPath: string): Record<string, ServerFileEntry> {
  if (!existsSync(configPath)) return {};
  return (parseServersFile(configPath) as McplServersFile).mcplServers ?? {};
}

export function saveMcplServers(configPath: string, servers: Record<string, ServerFileEntry>): void {
  writeServersFile(configPath, servers);
}

/**
 * AgentFramework supplies DISCORD_SUPPRESSED_REACTIONS_BASELINE later,
 * where it knows its awareness marker and retained recovery outbox emojis.
 * A host-side refusal-only default would override that complete default.
 * Explicit operator env passes through unchanged, whatever its type. The
 * framework then lets a baseline with tokens, as the Discord adapter parses
 * them, replace its default, and reads any other value (blank, commas
 * alone, null) as unset. A non-string value counts as its string form, so
 * `false` or `0` replaces the default. For an inheritEnv entry, a baseline
 * with tokens in the host's own environment replaces it too.
 */
export function composeMcplChildEnv(
  serverEnv: Record<string, string> | undefined,
  timeZone: string,
): Record<string, string> {
  return {
    ...(serverEnv ?? {}),
    AGENT_TIMEZONE: timeZone,
  };
}
