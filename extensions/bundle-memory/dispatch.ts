import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { globMatch, type McplServerConfig } from '@animalabs/agent-framework';
import type { HostRecipe as Recipe } from './host-api.js';
import type { MemoryReads } from './memory-tools.js';
import { ordinaryMemoryTools } from './notes-scope.js';
import { publicationScratchPath } from './okfy.js';
import { PUBLICATION_SCRATCH_ENV } from './publication-link.js';
import { canonical, isolateOrdinaryConnector, maskOrdinaryConnector, type ResolvedOrdinaryConnectors } from './ordinary-connectors.js';
import { sessionBundlePath, sessionBundles } from './session-bundle.js';
import { WITH_SUMMARIES } from './recipe-checks.js';

/**
 * The Host's modules that this memory does not go with, and why. Every other one does: what an agent is given beside its memory
 * is its person's choice. What each does to the conversation is an ordinary call and its result, which a Review reads as any other,
 * and the memory's own tools stay closed to it (denyToolsAtDispatch).
 */
const NOT_BESIDE_MEMORY: Readonly<Record<string, string>> = {
  setup: 'it is the talk that makes a new agent, and this one is made',
  selfUpdate: 'what installed this agent updates it, with its memory and the way back; the agent asks its person for an update',
};
/** The agent's own connectors and its changes to the operator's, in the Host's working directory. */
export const AGENT_CONNECTORS_FILE = 'own-connectors.json';
const STDIO_FIELDS = new Set([
  'id', 'toolPrefix', 'command', 'args', 'env', 'enabledTools', 'disabledTools',
  'presentation', 'transport', 'protocol', 'toolHints', 'requestTimeoutMs',
]);

// The session may not have been created yet. Resolve whatever exists before
// comparing paths, preserving any missing components.
/** Whether the agent is offered `history--search`: the recipe has the history module and allows the agent its search. */
export function offersHistorySearch(recipe: Recipe): boolean {
  const { allowedTools: allowed, withheldTools: withheld } = recipe.agent;
  return Boolean(recipe.modules?.history) && (!Array.isArray(allowed) || allowed.includes('history--search')) && !withheld?.includes('history--search');
}

/** The mounts the Host makes where `modules.workspace` is true or left out (its buildWorkspaceMounts). */
const DEFAULT_MOUNTS = [{ name: 'input', path: './input' }, { name: 'products', path: './output' }];

/**
 * Why `modules.workspace` gives the agent a way past the Host into its memory or the session store, or null. The memory is
 * changed by a Review and read from its commits, and a file tool over it would do neither. Symlinks are resolved, a path that
 * is not there yet by what is there of it; a mount is refused inside a kept folder and around one.
 */
export function workspaceReach(workspace: unknown, kept: ReadonlyArray<readonly [what: string, path: string]>): string | null {
  if (workspace === false) return null;
  const { mounts = DEFAULT_MOUNTS, configMount, outsideMounts } = (typeof workspace === 'object' && workspace !== null ? workspace : {}) as
    { mounts?: ReadonlyArray<{ name: string; path: string }>; configMount?: boolean; outsideMounts?: string };
  if (outsideMounts !== undefined) return 'modules.workspace.outsideMounts lets the file tools reach the memory folder: remove it, and give each folder the agent needs a mount';
  if (configMount) return 'modules.workspace.configMount is a mount inside the Host session store: remove it (the wake tools change the same rules)';
  for (const { name, path } of mounts) {
    const met = overlap(path, kept);
    if (met !== null) {
      return `modules.workspace mount "${name}" (${canonical(resolve(path))}) reaches ${met}: give it a folder that neither holds that one nor lies in it`;
    }
  }
  return null;
}

/** The first of `kept` that `path` is, holds or lies in, by where each really is; or null. */
function overlap(path: string, kept: ReadonlyArray<readonly [what: string, path: string]>): string | null {
  const at = canonical(resolve(path));
  const within = (inner: string, outer: string) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
  for (const [what, keptPath] of kept) {
    const folder = canonical(resolve(keptPath));
    if (within(at, folder) || within(folder, at)) return `${what} (${folder})`;
  }
  return null;
}

export function isolateMemoryTools(
  recipe: Recipe,
  servers: McplServerConfig[],
  bundlePath: string,
  storePath: string,
  ordinaryConnectors: ResolvedOrdinaryConnectors = {},
  /** gitPublication: the ordinary reader answers from the commit the checked-out branch names (main-reads.ts), not from the working tree. */
  readMain = false,
  /** The bundle of the session, where `/session new` made it one: the recipe and its launcher name `bundlePath`, and all goes to this one. */
  sessionBundle = bundlePath,
) {
  function refuse(reason: string): never {
    throw new Error('bundle-memory does not support this pilot configuration: ' + reason);
  }
  if ((recipe.agent.strategy?.type !== 'bundle-memory' && recipe.agent.strategy?.type !== WITH_SUMMARIES) || Object.keys(recipe.extensions ?? {}).length !== 1) {
    refuse('requires the bundle-memory strategy and no companion extensions');
  }
  // How tools are described to the model, by a file of the operator's: no tool, and not tried beside this memory.
  if (recipe.agent.toolPresentation) refuse('agent.toolPresentation is not supported');
  for (const [name, value] of Object.entries(recipe.modules ?? {})) {
    const why = Object.hasOwn(NOT_BESIDE_MEMORY, name) ? NOT_BESIDE_MEMORY[name] : undefined;
    if (value !== false && value !== undefined && why !== undefined) refuse(`modules.${name}: ${why}`);
  }
  const setting = (name: string): Record<string, unknown> => {
    const value = recipe.modules?.[name];
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
  };
  // Reminders are kept in the agent's own data directory. Another place could be a file of the memory or of the session store.
  const elsewhere = ['statePath', 'importFrom'].filter(key => setting('heartbeat')[key] !== undefined);
  if (elsewhere.length > 0) refuse(`modules.heartbeat.${elsewhere[0]}: reminders are kept in the agent's own data directory`);
  // The system text of the agent's requests is its memory and nothing else (assertProviderPack).
  if (recipe.modules?.instructions && setting('instructions').position !== 'afterUser') {
    refuse('modules.instructions needs "position": "afterUser": the system text of this agent is its memory and nothing else');
  }
  // The Host leaves the module out without a word, and the person would think that it is there.
  if (recipe.modules?.retrieval && !recipe.modules.lessons) refuse('modules.retrieval recalls lessons and needs modules.lessons');
  // On loopback the Host serves the page without a password too: to every program here, the agent's own connectors among them.
  const page: unknown = recipe.modules?.webui;
  if (page && !(typeof page === 'object' && (page as { basicAuth?: unknown }).basicAuth)) refuse('modules.webui needs basicAuth');
  if (recipe.conversations) {
    refuse('conversations: a fork of the agent for each channel ends when its channel is quiet, and what is said to it is in no Memory Review: ' +
      'the memory would never have it. One conversation takes every channel');
  }
  // Each connector beside `memory` must be named by the extension config's
  // ordinaryConnectors opt-in (so a file server cannot add one) and is
  // validated before AF launches anything. The agent's own come after this.
  const memoryServers = servers.filter(s => s.id === 'memory');
  const others = servers.filter(s => s.id !== 'memory');
  const server = memoryServers[0];
  if (memoryServers.length !== 1 || server?.toolPrefix !== 'memory' ||
      others.some(s => !Object.hasOwn(ordinaryConnectors, s.id))) {
    refuse('requires exactly one resolved connector: id and toolPrefix memory' +
      (Object.keys(ordinaryConnectors).length ? ', plus only opted-in ordinaryConnectors' : ''));
  }
  // With an ordinary connector, a recipe connector's identity is its map key.
  // The Host's recipe merge (and overlay resolution) spreads an entry's own
  // `id` over its key, so another entry could otherwise claim an opted-in id.
  // AF keys configs and connections by id, so a duplicate id is refused here,
  // before launch, rather than left to a per-connection failure. Overlay keys
  // are not visible here: a same-key overlay replacement still resolves to one
  // server and is unaffected, and so is a lone overlay entry embedding an id.
  if (others.length) {
    for (const [key, entry] of Object.entries(recipe.mcpServers ?? {})) {
      const embedded = (entry as { id?: unknown }).id;
      if (Object.hasOwn(entry, 'id') && embedded !== key) {
        refuse(`recipe mcpServers.${key} sets "id" ${JSON.stringify(embedded)}; a connector's id is its key`);
      }
    }
    const ids = servers.map(s => s.id);
    const duplicate = ids.find((id, i) => ids.indexOf(id) !== i);
    if (duplicate !== undefined) refuse(`two resolved connectors share the id "${duplicate}"`);
  }
  if (Object.keys(server).some(key => !STDIO_FIELDS.has(key)) ||
      !server.command || !isAbsolute(server.command) ||
      (server.transport !== undefined && server.transport !== 'stdio') ||
      (server.protocol !== undefined && server.protocol !== 'legacy') ||
      (server.presentation !== undefined && server.presentation !== 'full') || server.toolHints === true ||
      server.args?.length !== 2 || server.args[0] !== 'serve' || !isAbsolute(server.args[1]!) ||
      !isAbsolute(bundlePath) || server.env?.OKFY_MCP_JOURNAL !== undefined ||
      server.env?.[PUBLICATION_SCRATCH_ENV] !== undefined) {
    refuse('requires an absolute, operator-pinned legacy stdio launcher: serve <bundle>, no journal, grants or server options');
  }
  if (realpathSync(bundlePath) !== realpathSync(server.args[1]!)) refuse('connector and bundlePath must name the same directory');
  const root = realpathSync(sessionBundle);
  if (root === dirname(root) || existsSync(join(root, 'meta', 'workspace.md')) ||
      !lstatSync(join(root, '.git'), { throwIfNoEntry:false })?.isDirectory()) {
    refuse('requires one OKFy bundle in a standalone Git checkout, not a workspace or linked worktree');
  }
  const store = canonical(resolve(storePath));
  if (root === store || store.startsWith(root + sep) || root.startsWith(store + sep)) {
    refuse('the Host session store and bundle must not overlap');
  }
  // The stores of the other sessions lie beside this one, in the Host's folder of them.
  const stores = basename(dirname(store)) === 'sessions' ? dirname(store) : store;
  const kept = [
    ...[bundlePath, root, ...sessionBundles(bundlePath).map(name => sessionBundlePath(bundlePath, name))].map(path => ['the memory folder', path] as const),
    ['the Host session store', stores],
    ...(readMain ? [['the private clones of the memory', publicationScratchPath(root)] as const] : []),
  ] as const;
  const reach = workspaceReach(recipe.modules?.workspace, kept);
  if (reach !== null) refuse(reach);
  const enabled = server.enabledTools;
  const blocked = (name: string) => server.disabledTools?.some(pattern => globMatch(pattern, name));
  if (!enabled || enabled.some(name => !/^[a-z][a-z0-9_]*$/.test(name)) ||
      ['okfy_show', 'okfy_query', 'okfy_write'].some(name => !enabled.includes(name) || blocked(name))) {
    refuse('requires literal enabledTools including unmasked okfy_show, okfy_query and okfy_write');
  }
  const protectedRoots = [root, store, ...(readMain ? [publicationScratchPath(root)] : [])];
  const ordinary = others.map(other => {
    const { kind } = ordinaryConnectors[other.id]!;
    const recipeServers = recipe.mcpServers ?? {};
    const entry = Object.hasOwn(recipeServers, other.id) ? recipeServers[other.id] : undefined;
    const { sourceMeta, ...runtime } = other as McplServerConfig & { sourceMeta?: unknown };
    // Cook's script externals (stock Zulip, the terminal-sessions shell) carry
    // build provenance, not a launcher option. Match the recipe-owned marker
    // under the connector's own key (the Host merge keeps its reference); a
    // file or overlay must not acquire this exception. Every other shell and
    // Zulip check still runs on the entry without the marker.
    // Leave the recipe and the closed validator untouched.
    const cookKind = kind === 'shell' || (kind === 'zulip' && other.id === 'zulip' && other.toolPrefix === 'zulip');
    const cookMarker = cookKind &&
      entry && 'sourceMeta' in entry && entry.sourceMeta === sourceMeta &&
      sourceMeta !== null && typeof sourceMeta === 'object' &&
      Object.getPrototypeOf(sourceMeta) === Object.prototype &&
      Reflect.ownKeys(sourceMeta).length === 1 && Object.hasOwn(sourceMeta, 'external') &&
      (sourceMeta as { external: unknown }).external === true;
    return isolateOrdinaryConnector(cookMarker ? runtime : other, kind, protectedRoots);
  });
  // Validated prefixes are literal (no "-"), so two meet (AF prefixesMeet) only
  // when equal: one connector's tools would be offered under another's names.
  const prefixes = ordinary.map(s => s.toolPrefix!);
  const shared = prefixes.find((p, i) => prefixes.indexOf(p) !== i);
  if (shared !== undefined) refuse(`two resolved connectors share the toolPrefix "${shared}"`);
  // The whole text of a cut tool result goes beside the session stores, in the Host's own folder, where the agent has a shell to
  // read it with. Without one nothing of the agent's could, so nothing is kept.
  const toolResultDirectory = others.some(other => ordinaryConnectors[other.id]!.kind === 'shell') ? join(dirname(stores), 'tool-results') : undefined;
  const met = toolResultDirectory === undefined ? null : overlap(toolResultDirectory, kept);
  if (met !== null) refuse(`the folder for cut tool results (${toolResultDirectory}) reaches ${met}`);
  const reviewServer = { ...server, args: ['serve', root], toolHints: false };
  const reads: MemoryReads = {
    server: reviewServer, root, readMain,
    // The order OKFy lists them in.
    tools: ['okfy_query', 'okfy_show', 'okfy_overview'].filter(name => enabled.includes(name) && !blocked(name)),
    ...(recipe.agent.strategy.type === WITH_SUMMARIES ? { noTimeline: true } : {}),
  };
  /** What the agent deploys or changes is `open`, and is kept from the memory alone. */
  const admitServer = (own: McplServerConfig): McplServerConfig => {
    if (own.id.startsWith('memory') || own.toolPrefix?.startsWith('memory')) {
      throw new Error('names that begin with "memory" are kept for your memory');
    }
    // Every memory folder and session store of this agent, not only those of the session that is open.
    return maskOrdinaryConnector(own, reason => { throw new Error(`it ${reason}`); }, kept.map(([, path]) => path));
  };
  return {
    reviewServer,
    ...(recipe.modules?.mcplAdmin ? { admitServer } : {}),
    // A release before this one refuses to start over an entry in mcpl-servers.agent.json: under another name the way back stays open.
    overlayFile: AGENT_CONNECTORS_FILE,
    /** The agent's own memory tools (memory-tools.ts). They need no server of the framework's. */
    reads,
    servers: ordinary,
    // AF's fast pre-dispatch path for resident calls (including resolved acts).
    // The module's own checks are authoritative: AF exempts unknown public callers
    // and module callers, and its deny list does not inspect input.
    // With the Web UI the Host has observers--grant: a key to read the whole conversation and the memory from outside. What the
    // agent reads could ask it for one, and nobody would see it given. The person can write a grant into observers.json. So can
    // an agent with a shell or connectors of its own, which run as the Host's account: this closes the easy way only.
    denyToolsAtDispatch: [...enabled.filter(name => !ordinaryMemoryTools.has(name)).map(name => 'memory--' + name),
      ...(recipe.modules?.webui ? ['observers--grant'] : [])],
    ...(toolResultDirectory !== undefined ? { toolResultDirectory } : {}),
  };
}
