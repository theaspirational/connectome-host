import { existsSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { McplServerConfig } from '@animalabs/agent-framework';

/**
 * Opt-in ordinary (non-memory) connectors for a bundle-memory agent.
 *
 * Three kinds are accepted, each only when named explicitly: a Zulip chat
 * connector, the stock terminal-sessions shell, and `open`. All are
 * ordinary-turn connectors: their tools are never offered to, and their
 * servers never reach, the Memory Review request, which stays a tool-free
 * Host-authored completion.
 *
 * `open` is the operator's statement that the connector is trusted as
 * configured (any transport, protocol, launcher and tool list). The Host
 * checks only what protects memory: the tool prefix cannot claim `memory`,
 * no path it names lies inside the bundle or the Host session store, and
 * the server-initiated capabilities stay masked like for every other kind.
 */
export type OrdinaryConnectorKind = 'zulip' | 'shell' | 'open';
export type ResolvedOrdinaryConnectors = Readonly<Record<string, { kind: OrdinaryConnectorKind }>>;

/**
 * What `kind: "shell"` means, for a trusted private pilot (the pilot README's
 * "Ordinary shell" section says the same at length). The Host checks the
 * connector's config; it does not confine what a command does.
 */
export const SHELL_TRUST =
  'an ordinary shell command runs as the terminal-sessions daemon\'s OS user, with that user\'s full local rights ' +
  '(in the documented deployment, the Host user that owns the DNA, the OKFy bundle and the Chronicle store); ' +
  'there is no isolation, confinement or added privilege, and memory changes go through Memory Review by instruction, ' +
  'not by enforcement';

/**
 * The stock shell as our agents pin it: theaspirational/terminal-sessions-mcp
 * commit 4d4f879 (package term-sessions-mcp 1.7.3), launched as
 * `<node> <root>/dist/src/mcp/mcp-stdio-server.js --disable-screenshot`
 * (connectome-agents `connectors/terminal-sessions-mcp.yml`). The package
 * check names the frontend; it does not attest its bytes.
 */
export const SHELL_PACKAGE = { name: 'term-sessions-mcp', version: '1.7.3' } as const;
export const SHELL_FRONTEND = 'dist/src/mcp/mcp-stdio-server.js';
export const SHELL_FRONTEND_FLAGS = ['--disable-screenshot'] as const;

/**
 * Tools of that frontend (`src/mcp/mcp-stdio-server.ts`) a shell opt-in may
 * enable. `takeScreenshot` (renders through a browser the payload does not
 * ship, writing an image wherever the caller names) and `killAll` (ends every
 * session on the daemon, other agents' included) are not admitted.
 */
export const SHELL_TOOLS: ReadonlySet<string> = new Set([
  'runCommand', 'launch', 'tailLogs', 'searchLogs', 'sendInput', 'sendSignal', 'listSessions', 'killSession',
]);

/** The frontend's own options (plus the Host's AGENT_TIMEZONE); any other
 * env key, NODE_OPTIONS included, is refused. */
export const SHELL_ENV: ReadonlySet<string> = new Set([
  'SESSION_SERVER_TOKEN', 'SESSION_SERVER_TOKEN_FILE', 'SESSION_SERVER_URL', 'SESSION_SERVER_HOST', 'SESSION_SERVER_PORT',
  'AGENT_TIMEZONE',
]);

// WHATWG URL hostnames (lowercased, IPv4 normalized, IPv6 bracketed).
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Tool names of the Zulip connector (zulip_mcp `src/tools.ts`). This list
 * makes the opt-in Zulip-specific: a launcher listing any other name (a
 * shell's `exec`, an OKFy `okfy_write`) cannot be enabled through it. It does
 * not attest the launcher binary; the operator pins that, as for OKFy.
 */
export const ZULIP_TOOLS: ReadonlySet<string> = new Set([
  'start_monitoring', 'stop_monitoring', 'listen', 'unlisten', 'get_monitored_channels', 'get_channel_history',
  'get_unread_messages', 'send_message', 'send_dm', 'upload_file', 'edit_message', 'move_messages', 'delete_message',
  'list_streams', 'get_stream_topics', 'list_users', 'get_user_profile', 'add_reaction', 'remove_reaction',
  'list_emojis', 'set_reaction_visibility', 'find_user', 'fetch_history', 'fetch_around', 'channel_missed',
  'filters_get', 'filters_update', 'mute_channel', 'unmute_channel', 'refresh_channels', 'fetch_attachment',
]);

/** Server-initiated paths into model requests; masked so ordinary and Review
 * requests stay Host-authored. Channel ingress and publish are unaffected. */
export const ORDINARY_MASKED_CAPABILITIES = ['contextHooks', 'inferenceRequest'] as const;

const ORDINARY_FIELDS = new Set([
  'id', 'toolPrefix', 'command', 'args', 'env', 'enabledTools', 'disabledTools', 'transport', 'protocol',
  'presentation', 'toolHints', 'requestTimeoutMs', 'channelSubscription', 'enabledFeatureSets', 'disabledFeatureSets',
  'enabledCapabilities', 'disabledCapabilities', 'reconnect', 'reconnectIntervalMs', 'reconnectMaxIntervalMs',
]);

function refuseConfig(reason: string): never {
  throw new Error('bundle-memory ordinaryConnectors: ' + reason);
}

export function resolveOrdinaryConnectors(raw: unknown): ResolvedOrdinaryConnectors {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuseConfig('expected an object keyed by connector id');
  const out: Record<string, { kind: OrdinaryConnectorKind }> = {};
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-z][a-z0-9_]*$/.test(id) || id.startsWith('memory')) refuseConfig(`invalid connector id "${id}"`);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        Object.keys(entry).some(key => key !== 'kind')) refuseConfig(`"${id}" must be exactly { "kind": ... }`);
    const kind = (entry as { kind?: unknown }).kind;
    if (kind !== 'zulip' && kind !== 'shell' && kind !== 'open') {
      refuseConfig(`"${id}": only kinds "zulip", "shell" and "open" are supported`);
    }
    out[id] = { kind };
  }
  return out;
}

/** `path` with its links resolved as far as it exists, a link to what is not there yet too. */
export function canonical(path: string, links = 0): string {
  // On Windows one folder has names in any case, and short ones: the native call gives the one it has on the disk.
  if (existsSync(path)) return process.platform === 'win32' ? realpathSync.native(path) : realpathSync(path);
  const parent = dirname(path);
  if (parent === path) return path;
  const at = join(canonical(parent, links), basename(path));
  let target: string;
  // No link, or nothing that can be looked at: a connector's value that only looks like a path, for one.
  try { target = readlinkSync(at); } catch { return at; }
  return links > 40 ? at : canonical(resolve(dirname(at), target), links + 1);
}

// Only a path at or under a protected root is refused: an ancestor such as
// HOME names neither root's contents.
const within = (path: string, root: string) => path === root || path.startsWith(root + sep);

/**
 * Where stock zulip_mcp (pin 04d78976, `src/index.ts`) writes: its state
 * directory (`ZULIP_STATE_DIR`, or `$HOME/.zulip_mcp_state` when unset or
 * empty) holds `<session>.json`, `<session>.delivery.json`, control claims and,
 * unless `ZULIP_FILTERS_FILE` is set, `<session>.filters.json`; the filters
 * plane creates its file's directory and renames into it. The child's HOME is
 * its configured `env.HOME`, else the Host's (AF passes HOME through to stdio
 * children). This names the stock options only; it is not a sandbox of what a
 * launcher may write.
 */
export function zulipWritablePaths(env: Record<string, unknown>, hostHome = process.env.HOME ?? homedir()) {
  // The child reads each value as the string spawn() gives it.
  const read = (name: string) => (env[name] === undefined || env[name] === null ? '' : String(env[name]));
  const home = env.HOME === undefined ? hostHome : read('HOME');
  const paths = [{
    option: read('ZULIP_STATE_DIR') ? 'ZULIP_STATE_DIR' : 'the default state directory $HOME/.zulip_mcp_state',
    path: read('ZULIP_STATE_DIR') || join(home, '.zulip_mcp_state'),
  }];
  if (read('ZULIP_FILTERS_FILE')) paths.push({ option: 'ZULIP_FILTERS_FILE', path: read('ZULIP_FILTERS_FILE') });
  return paths;
}

/** The session id stock zulip_mcp names its state files after, where the
 * env decides it (with ZULIP_RC_PATH and no ZULIP_SESSION_ID, the zuliprc
 * email does, which is not read here). */
function zulipSessionIdFromEnv(env: Record<string, unknown>): string | undefined {
  const read = (name: string) => (env[name] === undefined || env[name] === null ? '' : String(env[name]));
  if (read('ZULIP_SESSION_ID')) return read('ZULIP_SESSION_ID');
  return read('ZULIP_RC_PATH') ? undefined : read('ZULIP_USERNAME') || read('ZULIP_EMAIL') || undefined;
}

/** The daemon address the stock frontend (4d4f879 `src/mcp/mcp-stdio-server.ts`)
 * dials: `SESSION_SERVER_URL` when set and nonempty (HOST/PORT are then
 * unused), else the string `ws://$SESSION_SERVER_HOST:$SESSION_SERVER_PORT`
 * (defaults localhost and 3100), interpolated as given: a bare IPv6 host is
 * not bracketed. Its client (`src/client/websocket-client.ts`) appends
 * `?token=` (or `&token=` after any `?`) to that original string and `ws`
 * parses the result with WHATWG URL. So the check is on that same string:
 * no `?` or `#` delimiter at all (a trailing bare `#` leaves URL.hash empty
 * but swallows the token), and both the string as given (the tokenless dial)
 * and that string with `?token=<synthetic>` appended (the token dial) must
 * parse as a plain ws:// loopback address with a port in 1-65535, the latter
 * carrying exactly the token query. Parsing before the append is not enough:
 * WHATWG strips a trailing space from `ws://localhost:3100 ` but not from
 * `ws://localhost:3100 ?token=...`, where it lands in the port. Returns why
 * not, or undefined. This names the address only; the daemon's own bind and
 * authentication are the operator's. */
function shellAddressProblem(env: Record<string, unknown>): string | undefined {
  const read = (name: string) => (env[name] === undefined || env[name] === null ? '' : String(env[name]));
  const fromUrl = read('SESSION_SERVER_URL') !== '';
  const option = fromUrl ? 'SESSION_SERVER_URL' : 'SESSION_SERVER_HOST/SESSION_SERVER_PORT';
  const address = fromUrl
    ? read('SESSION_SERVER_URL')
    : `ws://${read('SESSION_SERVER_HOST') || 'localhost'}:${read('SESSION_SERVER_PORT') || '3100'}`;
  if (/[?#]/.test(address)) return `${option} must not contain a query or fragment delimiter (? or #): the client appends the token query`;
  const tokenQuery = `?token=${SYNTHETIC_ADDRESS_TOKEN}`;
  for (const dialled of [address, `${address}${tokenQuery}`]) {
    let url: URL;
    try { url = new URL(dialled); } catch {
      return `${option} gives ${fromUrl ? 'a string' : 'an address'} that is not a URL as given or with the client's token query appended (bracket an IPv6 host, e.g. [::1]; ports are 1-65535 with no spaces)`;
    }
    if (url.protocol !== 'ws:' || !LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password ||
        !/^\/?$/.test(url.pathname)) {
      return `${option} must give a plain ws:// loopback address (localhost, 127.0.0.1 or [::1]; no credentials or path)`;
    }
    const port = Number(url.port || '80');
    if (!(port >= 1 && port <= 65535)) return `${option} must give a port in 1-65535`;
    if (dialled !== address && (url.search !== tokenQuery || url.hash)) {
      return `${option} must leave the appended token as the whole query`;
    }
  }
  return undefined;
}

/** Stand-in token for the admission parse only; never sent or logged. Real
 * tokens are percent-encoded by the client, so their characters cannot change
 * where the appended query starts. */
const SYNTHETIC_ADDRESS_TOKEN = 'synthetic-admission-check';

/** The memory folder, the session store and OKFy's private clones of the memory (gitPublication). */
export type ProtectedRoots = readonly string[];

function protectedPathOf(protectedRoots: ProtectedRoots): (value: string) => boolean {
  const roots = protectedRoots.map(path => canonical(resolve(path)));
  return (value) => {
    const path = canonical(value);
    return roots.some(root => within(path, root));
  };
}

/** What protects the memory from any connector, whoever configured it: no path of the memory or the session store in what starts it,
 * and none of the capabilities that reach the agent's requests to its model. */
export function maskOrdinaryConnector(server: McplServerConfig, refuse: (reason: string) => never, roots: ProtectedRoots): McplServerConfig {
  const protectedPath = protectedPathOf(roots);
  // `--dir=/a/path` and `DIR=/a/path` too.
  const args = (server.args ?? []).flatMap(arg => typeof arg === 'string' && /^[\w-]+=/.test(arg) ? [arg.slice(arg.indexOf('=') + 1)] : [arg]);
  for (const value of [server.command, ...args, ...Object.values(server.env ?? {})]) {
    // A connector runs in the Host's working directory, so a relative path is one from there.
    if (typeof value !== 'string' || !(isAbsolute(value) || /^[^\s:]*\//.test(value))) continue;
    if (protectedPath(resolve(value))) refuse('must not name a path inside the bundle or the Host session store, or in the private clones of its publications');
  }
  return { ...server, disabledCapabilities: [...new Set([...(server.disabledCapabilities ?? []), ...ORDINARY_MASKED_CAPABILITIES])] };
}

/**
 * Validate one resolved ordinary connector and return the config AF gets.
 * The connector's own enabledTools/disabledTools and the agent's permissions
 * pass through unchanged; only toolHints and the masked capabilities are
 * tightened.
 */
export function isolateOrdinaryConnector(
  server: McplServerConfig,
  kind: OrdinaryConnectorKind,
  protectedRoots: ProtectedRoots,
): McplServerConfig {
  const refuse = (reason: string): never => {
    throw new Error(`bundle-memory does not support this pilot configuration: ordinary ${kind} connector "${server.id}" ${reason}`);
  };
  const open = kind === 'open';
  const extra = open ? [] : Object.keys(server).filter(key => !ORDINARY_FIELDS.has(key));
  if (extra.length) refuse('has unsupported fields: ' + extra.sort().join(', '));
  const prefix = server.toolPrefix;
  if (typeof prefix !== 'string' || !/^[a-z][a-z0-9_]*$/.test(prefix) || prefix.startsWith('memory')) {
    refuse('requires an explicit literal toolPrefix ([a-z][a-z0-9_]*) not starting with "memory"');
  }
  if (!open && (!server.command || !isAbsolute(server.command) ||
      (server.transport !== undefined && server.transport !== 'stdio') ||
      (server.protocol !== undefined && server.protocol !== 'legacy') ||
      (server.presentation !== undefined && server.presentation !== 'full') || server.toolHints === true)) {
    refuse('requires an absolute, operator-pinned legacy MCPL stdio launcher with full presentation and no tool hints');
  }
  const allowed = kind === 'shell' ? SHELL_TOOLS : ZULIP_TOOLS;
  const enabled = server.enabledTools;
  if (!open && (!enabled?.length || enabled.some(name => !allowed.has(name)))) {
    refuse(kind === 'shell'
      ? 'requires literal enabledTools naming only admitted terminal-sessions tools (' + [...SHELL_TOOLS].join(', ') + ')'
      : 'requires literal enabledTools naming only Zulip connector tools');
  }
  const env = server.env ?? {};
  const masked = maskOrdinaryConnector(server, refuse, protectedRoots);
  const protectedPath = protectedPathOf(protectedRoots);
  if (kind === 'shell') {
    const args = server.args ?? [];
    const frontend = args[0];
    if (args.length !== 1 + SHELL_FRONTEND_FLAGS.length || typeof frontend !== 'string' || !isAbsolute(frontend) ||
        !frontend.endsWith(sep + SHELL_FRONTEND) || SHELL_FRONTEND_FLAGS.some((flag, i) => args[i + 1] !== flag)) {
      refuse(`requires args [<root>/${SHELL_FRONTEND}, ${SHELL_FRONTEND_FLAGS.join(', ')}] (the pinned stdio frontend)`);
    }
    let pkg: { name?: unknown; version?: unknown } | undefined;
    try {
      pkg = JSON.parse(readFileSync(join(frontend.slice(0, -SHELL_FRONTEND.length), 'package.json'), 'utf8'));
    } catch { /* refused below */ }
    if (pkg?.name !== SHELL_PACKAGE.name || pkg?.version !== SHELL_PACKAGE.version) {
      refuse(`requires the pinned ${SHELL_PACKAGE.name} ${SHELL_PACKAGE.version} frontend (its package.json names another package or version)`);
    }
    const keys = Object.keys(env).filter(key => !SHELL_ENV.has(key));
    if (keys.length) refuse('sets env other than the frontend\'s own options: ' + keys.sort().join(', '));
    const address = shellAddressProblem(env);
    if (address) refuse(`must reach a local session daemon: ${address}`);
  } else if (kind === 'zulip') {
    if (env.ZULIP_UPLOAD_ROOTS !== undefined) refuse('must not set ZULIP_UPLOAD_ROOTS (local-file attachments)');
    for (const { option, path } of zulipWritablePaths(env)) {
      if (!isAbsolute(path)) {
        refuse(`writes under ${option}, which resolves to the relative path ${JSON.stringify(path)}: ` +
          'the child inherits the Host\'s working directory, so set an absolute path outside the bundle and the Host session store');
      }
      if (protectedPath(path)) refuse(`writes under ${option}, which is inside the bundle or the Host session store`);
    }
    const sessionId = zulipSessionIdFromEnv(env);
    if (sessionId !== undefined && /[/\0]/.test(sessionId)) {
      refuse('names its state files after a session id containing a path separator: set ZULIP_SESSION_ID to a plain name');
    }
  }
  return open ? masked : { ...masked, toolHints: false };
}
