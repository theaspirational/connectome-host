import type {
  Module,
  ModuleContext,
  ProcessEvent,
  ProcessState,
  EventResponse,
  ToolDefinition,
  ToolCall,
  ToolResult,
  AgentFramework,
  McplServerConfig,
} from '@animalabs/agent-framework';
import { prefixesMeet, resolveTimeZone, toolLine } from '@animalabs/agent-framework';
import { statSync } from 'node:fs';
import { hostNoteMetadata } from '../speaker.js';
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_AGENT_OVERLAY_PATH,
  readMcplServersFile,
  readAgentOverlay,
  saveAgentOverlay,
  resolveOverlayEntry,
  composeOverlay,
  serverProvisions,
  lostByReplacement,
  composeMcplChildEnv,
  cleartextCredential,
  cleartextCarrierText,
  overlayEntryProblem,
  overlayEntryReplaces,
  overlayEntryTombstones,
  hostVariableReferences,
  OverlayUnreadableError,
  NAMES_NOTHING,
  changedDefinition,
  readOverlayEntryOver,
  setAsideOverlay,
  type AgentOverlayEntry,
  type OverlayAtStart,
  type ServerProvisions,
} from '../mcpl-config.js';
import { unknownToolResult } from './unknown-tool.js';
import { shown } from './shown.js';
import { nameAndVersion } from './about-module.js';
import { isServerPresentation, SERVER_PRESENTATIONS, SERVER_PRESENTATIONS_TEXT } from '../server-presentation.js';

export interface McplAdminModuleConfig {
  timeZone?: string;
  overlayPath?: string;
  configPath?: string;
  /** How long a server that replaced a running one must stay connected before its deploy counts as done. */
  settleMs?: number;
}

type ServerDefinition = { id: string } & Record<string, unknown>;
type Overlay = Record<string, AgentOverlayEntry>;

/** What this start made of the connectors. */
export interface McplStart {
  /** The operator's definitions as written. */
  operators: readonly ServerDefinition[];
  /** The operator's servers as the framework gets them; one that the host keeps to itself is missing. */
  base: readonly McplServerConfig[];
  /** Every server as the framework gets it. */
  servers: readonly McplServerConfig[];
  overlay: OverlayAtStart;
  /** The file that the overlay was read from. */
  overlayPath?: string;
  /** An agent's definition as the framework gets it, or a throw that says why it can't be used. Null: it has none of its own. */
  admit: ((server: ServerDefinition) => ServerDefinition) | null;
}

function ok(text: string): ToolResult {
  return { success: true, data: text };
}

function fail(text: string): ToolResult {
  return { success: false, error: text, isError: true };
}

/** agent-framework prefixes each of the module's tools with its name, so the
 *  agent calls `mcpl-admin--mcpl_list`. */
const MODULE_NAME = 'mcpl-admin';
const tool = (name: string): string => `${MODULE_NAME}--${name}`;
const LIST = tool('mcpl_list');
const DEPLOY = tool('mcpl_deploy');
const RESTART = tool('mcpl_restart');
const UNLOAD = tool('mcpl_unload');

const sentence = (text: string): string => `${text.trim().replace(/\.+$/, '')}.`;
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

function reasonText(error: unknown): string {
  if (error instanceof OverlayUnreadableError) {
    return `your overlay file, ${error.path}, ` +
      (error.problem === 'not-json' ? 'isn\'t valid JSON' : 'holds null, not an object with mcplServers');
  }
  return error instanceof Error ? error.message : String(error);
}

/** What becomes of an overlay file that isn't one: nobody has to repair it. */
const OVERLAY_REPAIR = `The next ${DEPLOY} or ${UNLOAD} that persists sets that file aside and starts a new one, so ` +
  'deploy again what you still need.';

/** EMFILE and ENFILE: too many files open, in this process or in the
 *  system. */
const OWN_FAILURES = new Set(['EMFILE', 'ENFILE']);

function readRepair(error: unknown, name?: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && OWN_FAILURES.has(code)) {
    return 'This host has too many files open, which can pass: ' + (name
      ? `call ${name} again shortly, and if it fails the same way, ask your operator.`
      : `call ${LIST} shortly to read it, and if it still can't, ask your operator.`);
  }
  return `Ask your operator to fix it${name ? `, then call ${name} again` : ''}.`;
}

/** writeFileSync truncates the file at its open, so a failure after the open
 *  can leave it cut short. */
const BEFORE_WRITE = new Set([
  'EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EROFS', 'ELOOP', 'ENAMETOOLONG', 'EMFILE', 'ENFILE', 'ETXTBSY',
  'EBUSY',
]);

function partway(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && !BEFORE_WRITE.has(code);
}

/** EIO can come from the read before the write, or from the close after the
 *  whole content went out. */
const PARTWAY_TEXT = ' Your overlay file holds its old content still or, where it can only be written in place, can be ' +
  `cut short. ${LIST} shows the entries it holds, or why it can't be read.`;

const LOAD = `${DEPLOY} with \`merge: true\` and its id alone`;

const UNLOAD_REMEDY = `${UNLOAD} unloads it.`;

/** agent-framework's restart reconnects with the configuration stored at the
 *  server's last connect, whether it succeeded or not, so only a deploy
 *  corrects a wrong command, args or url. */
const CONNECT_REMEDY = `If its command, args, env or url is wrong, call ${DEPLOY} with \`merge: true\` and the ` +
  `corrected field alone; if the server itself needs fixing (its build, say), call ` +
  `${RESTART} once it's fixed. ${UNLOAD_REMEDY}`;

interface CallProgress {
  changed: boolean;
}

export class McplAdminModule implements Module {
  readonly name = MODULE_NAME;

  private framework: AgentFramework | null = null;
  private overlayPath: string;
  private configPath: string;
  private timeZone: string;
  private settleMs: number;
  private atStart: McplStart | null = null;
  /** The configuration the framework holds for each server, that of its last connect: while the server is connected, the one that works. */
  private readonly held = new Map<string, McplServerConfig>();
  private ctx: ModuleContext | null = null;
  private startNote: string | undefined;

  constructor(config?: McplAdminModuleConfig) {
    this.overlayPath = config?.overlayPath ?? DEFAULT_AGENT_OVERLAY_PATH;
    this.configPath = config?.configPath ?? DEFAULT_CONFIG_PATH;
    this.timeZone = resolveTimeZone(config?.timeZone);
    this.settleMs = config?.settleMs ?? 2_000;
  }

  /** Settles once `fallBackAtStart` has looked at each connector of the agent's. */
  fellBack: Promise<void> = Promise.resolve();

  /** What the start made of the connectors, before the framework is created. */
  setStart(start: McplStart): void {
    this.atStart = start;
    if (start.overlayPath !== undefined) this.overlayPath = start.overlayPath;
    this.setOperatorServers(start.operators);
    this.held.clear();
    for (const server of start.servers) this.held.set(server.id, server);
    const { unused, skipped } = start.overlay;
    const lines = unused !== undefined
      ? [`${capital(unused)}, so none of your changes to connectors is in use, and the operator's connectors run. ${OVERLAY_REPAIR}`]
      : skipped.map(({ id, why }) => `- ${id}: ${sentence(why)}${this.operatorServers.has(id) ? ' The operator\'s definition runs in its place.' : ''}`);
    this.startNote = lines.length === 0 ? undefined
      : `[mcpl-admin] The host started without some of your connectors:\n${lines.join('\n')}` +
        (unused === undefined ? `\n${DEPLOY} corrects an entry, and ${UNLOAD} removes it.` : '');
  }

  /**
   * A connector of the operator's that the agent changed and that doesn't connect at the start runs with the operator's
   * definition instead, until the agent deploys it again. The agent's entry stays in its file. Of its own that don't
   * connect, the agent is told.
   */
  async fallBackAtStart(): Promise<void> {
    const start = this.atStart;
    if (!start) return;
    for (const id of start.overlay.own) {
      const operators = start.base.find((server) => server.id === id);
      await this.forServer({ id }, async () => {
        const framework = this.framework;
        // Its entry can be another by now, since the agent can deploy at once.
        if (!framework || this.held.get(id) !== start.servers.find((server) => server.id === id)) return ok('');
        const status = await this.settled(framework, id);
        // A server that goes away because the host stops hasn't failed.
        if (framework.stopping || !status || status.connected || status.retrying || status.closedTab) return ok('');
        const tell = (text: string): ToolResult => {
          console.warn(text);
          this.ctx?.addMessage('user', [{ type: 'text', text }], hostNoteMetadata('connectors'));
          return ok('');
        };
        if (!operators) {
          return tell(`[mcpl-admin] Your connector "${id}" didn't connect at this start, so its tools are missing. Each start waits for it, ` +
            `up to half a minute. ${RESTART} tries it again, ${DEPLOY} with \`merge: true\` corrects it, and ${UNLOAD} removes it.`);
        }
        let result: string;
        try {
          this.held.set(id, operators);
          await framework.restartMcplServer(id, operators);
          result = 'It runs with the operator\'s definition now.';
        } catch (error) {
          result = `The operator's definition doesn't connect either: ${sentence(reasonText(error))}`;
        }
        return tell(`[mcpl-admin] The connector "${id}" didn't connect with your changes at this start. ${result} Your changes are ` +
          `still in your overlay: ${DEPLOY} with \`merge: true\` corrects them or, with only the id, tries them again, and ${UNLOAD} removes them.`);
      }).catch((error) => console.warn(`[mcpl-admin] "${id}": ${reasonText(error)}`));
    }
  }

  /** The server's state once it has stayed as it is for a moment: one that connects and dies at once isn't connected. */
  private async settled(framework: AgentFramework, id: string): Promise<ReturnType<AgentFramework['listMcplServers']>[number] | undefined> {
    const until = Date.now() + this.settleMs;
    for (;;) {
      const status = framework.listMcplServers().find((s) => s.id === id);
      if (!status?.connected || Date.now() >= until) return status;
      await new Promise((done) => setTimeout(done, Math.min(100, this.settleMs)));
    }
  }

  /** Whether the host keeps this server to itself, as an agent's memory. */
  private keptByHost(id: string): boolean {
    return this.atStart !== null && this.operatorServers.has(id) && !this.atStart.base.some((server) => server.id === id);
  }

  setFramework(framework: AgentFramework): void {
    this.framework = framework;
  }

  private identity: { accessFor(audience?: string): Promise<string>; accessFaultForAgent?(named: string): string | undefined } | null = null;
  setIdentity(identity: { accessFor(audience?: string): Promise<string>; accessFaultForAgent?(named: string): string | undefined } | null): void {
    this.identity = identity;
  }

  private operatorServers = new Map<string, ServerProvisions>();
  private operatorDefinitions: Array<{ id: string } & Record<string, unknown>> = [];
  setOperatorServers(servers: ReadonlyArray<{ id: string } & Record<string, unknown>>): void {
    this.operatorDefinitions = [...servers];
    this.operatorServers = new Map(servers.map((server) => [server.id, serverProvisions(server)]));
  }

  private configuredPresentation(id: string, overlay: Record<string, AgentOverlayEntry> | null): string {
    if (overlay === null) return 'unknown';
    const own = entryOf(overlay, id);
    if (own && overlayEntryReplaces(own) && (own.merge !== true || own.presentation != null)) return isServerPresentation(own.presentation) ? own.presentation : 'full';
    const operator = this.operatorDefinitions.find((d) => d.id === id)?.presentation;
    return isServerPresentation(operator) ? operator : 'full';
  }

  private replacement(id: string, overlay: Record<string, AgentOverlayEntry>): { lost: string | null } | null {
    const entry = entryOf(overlay, id);
    const operator = this.operatorServers.get(id);
    if (!operator || !overlayEntryReplaces(entry)) return null;
    return { lost: lostByReplacement(operator, entry) };
  }

  private skippedAdvice(id: string): string {
    return this.operatorServers.has(id)
      ? `redeploy with ${DEPLOY} to replace it, or ${UNLOAD} it to go back to the operator's definition`
      : `redeploy with ${DEPLOY}, or ${UNLOAD} it`;
  }

  private tombstoneAdvice(id: string): string {
    return this.operatorServers.has(id)
      ? `${LOAD} loads the operator's definition again`
      : `redeploy with ${DEPLOY} to restore it`;
  }

  private overlayNote(id: string, overlay: Record<string, AgentOverlayEntry>, onDeploy: boolean): string {
    const entry = Object.hasOwn(overlay, id) ? overlay[id] : undefined;
    const problem = entry === undefined ? null : this.entryProblem(id, entry);
    if (problem !== null) {
      return ` Your overlay entry for "${id}" is malformed (${problem}), so the next host start skips it` +
        `${this.operatorServers.has(id) ? ' and loads the operator\'s definition' : ''}; ${this.skippedAdvice(id)}.`;
    }
    if (!onDeploy && overlayEntryTombstones(entry)) {
      return ` Your overlay tombstones "${id}", so the next host start leaves it unloaded; ${this.tombstoneAdvice(id)}.`;
    }
    if (!overlayEntryReplaces(entry)) return '';
    if (entry.merge === true) {
      const lost = this.replacement(id, overlay)?.lost;
      return lost ? ` With your changes "${id}" runs without the operator's ${lost}, which an agent's own launcher, environment or credentials don't get.` : '';
    }
    const replacement = this.replacement(id, overlay);
    const refs = hostVariableReferences(entry);
    const literal = refs.length === 0 ? '' :
      `Your entry names a host variable in ${refs.join(', ')}, and only a recipe substitutes those, ` +
      'so the server gets that text as written.';
    const sentences: string[] = [];
    if (replacement?.lost) {
      sentences.push(
        `Your overlay entry replaces the operator's definition of "${id}" and lacks its ${replacement.lost}, ` +
        'so the server, run from your entry, gets none of the operator\'s values for them.',
        literal || 'Naming a host variable in your entry wouldn\'t fill them in, since only a recipe substitutes those.',
        `To go back to the operator's definition, ${UNLOAD} "${id}": that removes your entry, and the ` +
        `operator's loads again at the next host start, or now with ${LOAD}.`,
      );
    } else {
      if (replacement && onDeploy) sentences.push(`Your overlay entry replaces the operator's definition of "${id}".`);
      if (literal) {
        sentences.push(literal, 'If the server needs the variable\'s value, ask your operator to add the server to the recipe, ' +
          'which fills host variables in.');
      }
    }
    return sentences.length > 0 ? ` ${sentences.join(' ')}` : '';
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    if (this.startNote !== undefined) {
      ctx.addMessage('user', [{ type: 'text', text: this.startNote }], hostNoteMetadata('connectors'));
      this.startNote = undefined;
    }
  }

  async stop(): Promise<void> {
    this.ctx = null;
    this.framework = null;
  }

  getTools(): ToolDefinition[] {
    return this.definitions();
  }

  toolPlacement(_toolName: string): 'builtin' {
    return 'builtin';
  }

  private definitions(): ToolDefinition[] {
    return [
      {
        name: 'mcpl_list',
        description:
          'List all MCPL servers: connection/retry state, whether policy was established, ' +
          'the effective grant, masked/denied capability paths, host-command authority, ' +
          'validated manifest revision/fetch/negotiation freshness, tool count, each tool\'s ' +
          'effective class and where it came from, target, and config source, and what a deploy can change: its ' +
          'feature-set and tool lists and the names of its environment variables (their values aren\'t shown, but a folder is).',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'mcpl_deploy',
        description:
          // The listing of the settings toolset shows the first sentence alone.
          'Add a connector, or with merge: true change only the given fields of one, the operator\'s too: yours to do without asking. ' +
          'It is an MCPL server; it is persisted to your agent overlay (survives host ' +
          'restarts) and hot-connected now — its tools work at once, and the answer lists the new ones. ' +
          'To change a server that exists, the operator\'s included, give `merge: true` and only what changes: ' +
          'the rest stays, such as its token. A list field is given whole; `env` is merged by name, ' +
          'and null takes a name out. `reset` undoes your own changes: it names fields, or `env.NAME`, that go back to what the ' +
          'operator set, or go where only you set them. With only `id`, `merge: true` loads the server as it is defined, such as an ' +
          'operator\'s that you unloaded. If a running server doesn\'t connect with its new settings, the host puts its last ' +
          'working ones back and says why. Without `merge` the entry is replaced whole. ' +
          'For a new server provide either `command` (stdio, spawned as the host user) or `url` ' +
          '(WebSocket). Relative ./ args resolve against the host working directory. ' +
          'Sensible defaults: omit (or pass empty) the list fields and every feature ' +
          'set and tool the server offers is available; an empty array means ' +
          '"unspecified", never deny-all. Deny-all for tools is disabledTools: ["*"]; ' +
          'in feature-set patterns `*` matches exactly one dot-separated segment, so ' +
          'deny every set with disabledFeatureSets: ["*", "*.*", "*.*.*"] (names up ' +
          'to three segments). Self-deployed servers get channels + tools ' +
          'only — consequential capabilities (context hooks around your inference, ' +
          'server-initiated inference, inference lifecycle) are host-masked; a server ' +
          'that genuinely needs one is an operator conversation, not a deploy flag.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Unique server id (also the default tool prefix: mcpl--<id>).' },
            merge: { type: 'boolean', description: 'true changes only the given fields of the server that has this id. Default: false, the entry is replaced whole.' },
            command: { type: 'string', description: 'Executable to spawn (stdio transport). Mutually exclusive with url.' },
            args: { type: 'array', items: { type: 'string' }, description: 'Arguments for the command.' },
            env: { type: 'object', description: 'Environment variables for the spawned process. With `merge`, only those that change; null takes one out.' },
            url: { type: 'string', description: 'WebSocket URL (websocket transport). Mutually exclusive with command. A user, password or `token` parameter in it is a credential, which mcpl_deploy takes only over wss://, or ws:// to this machine (for example, localhost or a loopback address).' },
            token: { type: 'string', description: 'Token for WebSocket auth, sent as the url\'s `token` parameter (only when the operator hands you one — prefer `access`). mcpl_deploy takes it only with a wss:// url, or ws:// to this machine (for example, localhost or a loopback address).' },
            access: { type: 'string', description: 'Name of a host-managed access grant (e.g. "eidoverse"): the host attaches your standing credentials to the connection automatically. Nothing for you to obtain or handle. mcpl_deploy takes it only with a wss:// url, or ws:// to this machine (for example, localhost or a loopback address).' },
            toolPrefix: { type: 'string', description: 'Tool namespace prefix. Default: mcpl--<id>.' },
            reconnect: { type: 'boolean', description: 'Auto-reconnect on transport failure. Default: true for websocket URLs (a bounced server comes back on its own), false for stdio. Note: does NOT respawn a crashed child — use mcpl_restart for that.' },
            enabledFeatureSets: { type: 'array', items: { type: 'string' }, description: 'Feature-set allowlist (* wildcard). Omit or pass [] for all offered.' },
            disabledFeatureSets: { type: 'array', items: { type: 'string' }, description: 'Feature-set deny-list; wins over enabled.' },
            enabledTools: { type: 'array', items: { type: 'string' }, description: 'Tool allow-list (bare names, * wildcard). Omit or pass [] for all offered.' },
            disabledTools: { type: 'array', items: { type: 'string' }, description: 'Tool deny-list; wins over enabledTools.' },
            reset: { type: 'array', items: { type: 'string' }, description: 'With `merge`: names of fields, or env.NAME, whose value of yours is taken out.' },
            presentation: {
              type: 'string',
              enum: [...SERVER_PRESENTATIONS],
              description: 'How the server starts out. "full" (the default): its tools in the tool list. "tab": ' +
                'connected and its events still arrive, but its tools start out of the tool list: ' +
                'toolsets--open {"server": id} lists them for toolsets--act, and toolsets--open ' +
                '{"server": id, "full": true} puts them back in the list. "closed-tab": a tab that also starts out ' +
                'disconnected; the deploy itself connects it now. If your tool list lacks toolsets--open or ' +
                'toolsets--act, you aren\'t shown tabs.',
            },
          },
          required: ['id'],
        },
      },
      {
        name: 'mcpl_restart',
        description:
          'Restart an MCPL server: kill the process and respawn it with its current ' +
          'config. Use after rebuilding a server\'s dist, or to recover a crashed ' +
          'server (reconnect:true does not respawn dead children — this does). ' +
          'CAUTION: restarting the server that carries your active conversation ' +
          '(e.g. discord) briefly interrupts your own message delivery; it reconnects ' +
          'within a few seconds.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Server id to restart.' },
          },
          required: ['id'],
        },
      },
      {
        name: 'mcpl_unload',
        description:
          'Unload an MCPL server: disconnect it and remove its tools from your ' +
          'toolset. By default this persists (an unloaded recipe server stays ' +
          'unloaded after host restarts; an agent-deployed server, or your changes to a recipe ' +
          'server, are deleted from your overlay). Pass persist:false to unload for this session only. ' +
          'WARNING: unloading the server that carries your conversation (e.g. ' +
          'discord) cuts your own communication channel — you would need another ' +
          'route (or a human) to get it back.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Server id to unload.' },
            persist: { type: 'boolean', description: 'Persist across host restarts (default true).' },
          },
          required: ['id'],
        },
      },
    ];
  }

  async handleToolCall(call: ToolCall): Promise<ToolResult> {
    const input = (call.input ?? {}) as Record<string, unknown>;
    const progress: CallProgress = { changed: false };
    try {
      switch (call.name) {
        case 'mcpl_list':
          return this.handleList();
        case 'mcpl_deploy':
          return await this.forServer(input, () => this.handleDeploy(input, progress));
        case 'mcpl_restart':
          return await this.forServer(input, () => this.handleRestart(input, progress));
        case 'mcpl_unload':
          return await this.forServer(input, () => this.handleUnload(input, progress));
        default:
          return unknownToolResult(this, call.name);
      }
    } catch (error) {
      if (progress.changed) {
        return fail(
          `${tool(call.name)} failed partway: ${sentence(reasonText(error))} What it changed before then stays ` +
          `changed; ${LIST} shows each server's state.`,
        );
      }
      const failed = call.name === 'mcpl_list' ? 'failed' : 'failed, and nothing was changed';
      return fail(`${tool(call.name)} ${failed}: ${sentence(reasonText(error))}`);
    }
  }

  private readonly serverQueues = new Map<string, Promise<void>>();

  private forServer(input: Record<string, unknown>, work: () => Promise<ToolResult>): Promise<ToolResult> {
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!id) return work();
    const run = (this.serverQueues.get(id) ?? Promise.resolve()).then(work);
    const tail = run.then(() => undefined, () => undefined);
    this.serverQueues.set(id, tail);
    void tail.then(() => { if (this.serverQueues.get(id) === tail) this.serverQueues.delete(id); });
    return run;
  }

  async onProcess(_event: ProcessEvent, _state: ProcessState): Promise<EventResponse> {
    return {};
  }

  private requireFramework(): AgentFramework {
    if (!this.framework) throw new Error('the MCPL admin tools have stopped, so they can\'t act');
    return this.framework;
  }

  private handleList(): ToolResult {
    const framework = this.requireFramework();
    const live = framework.listMcplServers() as Array<
      ReturnType<AgentFramework['listMcplServers']>[number] & {
        retrying?: boolean;
        policyEstablished?: boolean;
        effectiveGrant?: string[];
        maskedCapabilities?: string[];
        deniedCapabilities?: string[];
        allowHostCommands?: boolean;
        manifestState?: {
          lastValidatedRevision: string | null;
          lastFetchedAt: number | null;
          lastNegotiatedAt: number | null;
        };
        toolClasses?: ServerToolClass[];
        /** agent-framework 0.29: kept disconnected as a closed tab until it's opened. */
        closedTab?: boolean;
      }
    >;
    const notes: string[] = [];
    let overlay: Record<string, AgentOverlayEntry> | null = null;
    try {
      overlay = readAgentOverlay(this.overlayPath);
    } catch (error) {
      notes.push(capital(this.unusableOverlay(error, 'this list can\'t show your overlay\'s own entries, or which servers they define')));
    }
    let fileServers: ReturnType<typeof readMcplServersFile> | null = null;
    try {
      fileServers = readMcplServersFile(this.configPath);
    } catch (error) {
      const system = typeof (error as { code?: unknown } | null)?.code === 'string';
      notes.push(
        `The operator's server file${system ? `, ${this.configPath},` : ''} couldn't be read (${reasonText(error)}), so ` +
        'this list can\'t show which servers it defines. The next host start will stop on the file ' +
        `${system ? 'while it can\'t be read' : 'until it\'s fixed'}, before it loads any server, so what this list says ` +
        'a start loads holds once a start gets past the file, if the file still defines what it did at this host\'s ' +
        `start. ${system ? readRepair(error) : 'It\'s theirs to fix, so ' +
        'ask your operator.'} Of these tools, only this listing reads it.`,
      );
    }

    const lines: string[] = [];
    for (const s of live) {
      let source: string;
      if (overlay === null) {
        source = 'unknown';
      } else if (overlayEntryReplaces(entryOf(overlay, s.id))) {
        const replacement = this.replacement(s.id, overlay);
        const own = entryOf(overlay, s.id)!;
        source = own.merge === true
          ? `agent-overlay (changes the operator's definition: ${this.changedNames(own)}${replacement?.lost ? `; lacks its ${replacement.lost}` : ''})`
          : replacement
          ? `agent-overlay (replaces the operator's definition${replacement.lost ? `; lacks its ${replacement.lost}` : ''})`
          : 'agent-overlay';
      } else {
        source = fileServers === null ? 'unknown' : Object.hasOwn(fileServers, s.id) ? 'file/recipe' : 'recipe';
      }
      const target = s.command ?? s.url ?? '?';
      const connectionState = s.closedTab
        ? `CLOSED TAB (disconnected until it's opened: toolsets--open {"server": "${s.id}"}, or ${RESTART} connects it)`
        : s.connected ? 'CONNECTED' : s.retrying ? 'RETRYING' : 'DISCONNECTED';
      const policyState = s.policyEstablished === undefined
        ? 'unknown'
        : s.policyEstablished ? 'established' : 'not-established';
      const hostCommands = s.allowHostCommands === undefined
        ? 'unknown'
        : s.allowHostCommands ? 'allow' : 'deny';
      const server = s.serverInfo ? JSON.stringify(nameAndVersion(s.serverInfo)) : 'unknown';
      lines.push(
        `${s.id}: ${connectionState} — server=${server}, policy=${policyState}, ` +
        `grant=${formatCapabilityList(s.effectiveGrant)}, ` +
        `masked=${formatCapabilityList(s.maskedCapabilities)}, ` +
        `denied=${formatCapabilityList(s.deniedCapabilities)}, ` +
        `hostCommands=${hostCommands}, ` +
        `manifest=${formatManifestState(s.manifestState)}; ${s.toolCount} tools, ` +
        `classes=${formatServerToolClasses(s.toolClasses)}, ` +
        `presentation=${this.configuredPresentation(s.id, overlay)}, ` +
        `prefix=${s.toolPrefix}, ${this.changeable(s.id)}source=${source}, ${target}`,
      );
    }

    const liveIds = new Set(live.map(s => s.id));
    for (const [id, entry] of Object.entries(overlay ?? {})) {
      const problem = this.entryProblem(id, entry);
      if (problem !== null) {
        lines.push(
          `${id}: MALFORMED in your overlay (${problem}), so the boot skips it` +
          `${this.operatorServers.has(id) ? ' and loads the operator\'s definition' : ''} — ${this.skippedAdvice(id)}`,
        );
      } else if (overlayEntryTombstones(entry)) {
        lines.push(liveIds.has(id)
          ? `${id}: TOMBSTONED in your overlay, still connected this session; the next host start leaves it unloaded — ${this.tombstoneAdvice(id)}`
          : `${id}: UNLOADED (tombstoned in your overlay — ${this.tombstoneAdvice(id)})`);
      } else if (!liveIds.has(id)) {
        lines.push(
          `${id}: NOT LOADED (in your overlay but not connected: the next host start loads it, and ${LOAD} loads it now)`,
        );
      }
    }

    if (live.length > 0) {
      notes.unshift('Each presentation= is as configured, which isn\'t necessarily how that server is shown to you now.');
    }
    const closing = notes.map((n) => `\n${n}`).join('');
    if (lines.length === 0) {
      return ok(`No MCPL servers are loaded.${overlay ? ` Use ${DEPLOY} to add one.` : ''}${closing}`);
    }
    return ok(`MCPL servers (${lines.length}):\n` + lines.map(l => `  ${l}`).join('\n') + closing);
  }

  /** What's wrong with an entry, over the operator's definition where it changes that one. */
  private entryProblem(id: string, entry: unknown): string | null {
    return readOverlayEntryOver(entry, this.operatorDefinitions.find((d) => d.id === id)).problem ?? null;
  }

  private changedNames(entry: AgentOverlayEntry): string {
    const names = Object.entries(entry).filter(([k, v]) => k !== 'merge' && v !== undefined)
      .map(([k, v]) => k === 'env' && v !== null ? `env ${Object.keys(v as object).sort().join(', ')}` : k);
    return names.length > 0 ? names.join('; ') : 'nothing yet';
  }

  /** What a deploy with `merge` can change of the server as it runs. A value of env can be a secret; a folder's path isn't. */
  private changeable(id: string): string {
    const config = this.held.get(id);
    if (!config) return '';
    const isFolder = (value: string): boolean => { try { return value.startsWith('/') && statSync(value).isDirectory(); } catch { return false; } };
    const env = Object.entries(config.env ?? {}).sort(([a], [b]) => a < b ? -1 : 1)
      .map(([name, value]) => isFolder(String(value)) ? `${name}=${value}` : name);
    const lists = (['enabledFeatureSets', 'disabledFeatureSets', 'enabledTools', 'disabledTools'] as const)
      .flatMap((k) => config[k] ? [`${k}=${formatCapabilityList(config[k])}`] : []);
    return [`env=${formatCapabilityList(env)}`, ...lists].join(', ') + ', ';
  }

  private declared(name: string): string[] {
    return Object.keys((this.definitions().find((d) => d.name === name)!.inputSchema as { properties: object }).properties);
  }

  private undeclared(name: string, input: Record<string, unknown>): { keys: string[]; text: string } | null {
    const declared = this.declared(name);
    const keys = Object.keys(input).filter((k) => input[k] !== undefined && !declared.includes(k));
    if (keys.length === 0) return null;
    return {
      keys,
      text: `${keys.map((k) => JSON.stringify(k)).join(', ')} ${keys.length === 1 ? 'isn\'t a field' : 'aren\'t fields'} ` +
        `of ${tool(name)}, which takes ${declared.join(', ')}.`,
    };
  }

  private async handleDeploy(input: Record<string, unknown>, progress: CallProgress): Promise<ToolResult> {
    const framework = this.requireFramework();
    const problems: string[] = [];
    const undeclared = this.undeclared('mcpl_deploy', input);
    if (undeclared) problems.push(undeclared.text);
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    let idOk = false;
    if (!id) {
      problems.push(
        '`id` is missing or empty, or isn\'t text: give the server\'s name as text, such as "my-server", in letters, ' +
        'digits, _ and -, since it becomes part of its tools\' names.',
      );
    } else if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
      const cleaned = id.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
      problems.push(
        `The id ${JSON.stringify(id)} has characters other than letters, digits, _ and -, and it becomes part of ` +
        `tool names: use one such as ${JSON.stringify(cleaned && cleaned !== '__proto__' ? cleaned : 'my-server')}.`,
      );
    } else if (id === '__proto__') {
      // `overlay["__proto__"] = entry` sets the overlay's prototype.
      problems.push(
        '"__proto__" can\'t be a server id, since JavaScript reads it as an object\'s prototype rather than a name: ' +
        'choose another.',
      );
    } else if (this.keptByHost(id)) {
      problems.push(`The host keeps "${id}" to itself, so it isn't yours to change here: give another id.`);
    } else {
      idOk = true;
    }
    if (input.merge !== undefined && input.merge !== null && typeof input.merge !== 'boolean') {
      problems.push(`\`merge\` is true or false, not ${shown(input.merge)}.`);
    }
    const merge = input.merge === true;
    if (input.reset !== undefined && input.reset !== null && !Array.isArray(input.reset)) problems.push('`reset` is a list of names, such as ["env.NAME", "enabledTools"].');
    else if (!merge && Array.isArray(input.reset) && input.reset.length > 0) problems.push('`reset` goes with `merge: true`: without it the entry is replaced whole.');

    const given = (v: unknown): boolean => v !== undefined && v !== null;
    const givenText = (v: unknown): boolean => given(v) && !(typeof v === 'string' && v.trim() === '');
    const givenList = (v: unknown): boolean => given(v) && !(Array.isArray(v) && v.length === 0);
    const list = (v: unknown): unknown =>
      Array.isArray(v) ? v.map((x) => (typeof x === 'number' || typeof x === 'boolean' ? String(x) : x)) : v;

    const command = givenText(input.command) ? input.command : undefined;
    const url = givenText(input.url) ? input.url : undefined;
    if (command === undefined && url === undefined && !merge) {
      problems.push(
        (id !== '' && (this.operatorServers.has(id) || framework.listMcplServers().some((s) => s.id === id))
          ? `There is a server "${id}" already: to change only what you gave, and keep the rest, add \`merge: true\`. To replace it whole: `
          : '') +
        'Neither `command` nor `url` was given, or both were empty: give `command`, the executable to spawn for a ' +
        'stdio server, or `url`, the ws:// or wss:// address of a WebSocket server.',
      );
    } else if (command !== undefined && url !== undefined) {
      problems.push(
        'Both `command` and `url` were given: give one, since a server is either spawned from a command (stdio) or ' +
        'dialled at a url (WebSocket).',
      );
    }
    if (typeof url === 'string') {
      let scheme: string | null = null;
      try {
        scheme = new URL(url).protocol;
      } catch {
      }
      if (scheme !== 'ws:' && scheme !== 'wss:') {
        problems.push(
          `\`url\` ${scheme === null ? 'doesn\'t parse as a url' : `begins ${JSON.stringify(scheme)}, not ws: or wss:`}. ` +
          'Give the server\'s ws:// or wss:// address.',
        );
      }
    }

    const fields: Record<string, unknown> = {};
    if (command !== undefined) fields.command = command;
    if (url !== undefined) { fields.url = url; fields.transport = 'websocket'; }
    if (merge && command !== undefined) { fields.url = null; fields.transport = null; }
    if (merge && url !== undefined) { fields.command = null; fields.args = null; }
    if (givenList(input.args)) fields.args = list(input.args);
    if (givenList(input.env)) fields.env = input.env;
    if (givenText(input.token)) fields.token = input.token;
    if (typeof input.access === 'string' ? input.access.trim() !== '' : given(input.access)) {
      if (typeof input.access === 'string' && !this.identity) {
        problems.push(
          '`access` names a host-managed access grant, but this host has no identity configured to supply its ' +
          'credential: leave `access` out, give the server\'s `token` instead (taken only over wss://, or ws:// to ' +
          'this machine), or ask your operator to enable identity (recipe `identity`).',
        );
      } else {
        const named = typeof input.access === 'string' ? input.access.trim() : undefined;
        // A stdio server never uses its access, so its home isn't checked; a dialled one's is.
        const fault = named !== undefined && !givenText(input.command) ? this.identity?.accessFaultForAgent?.(named) : undefined;
        if (fault !== undefined) problems.push(`\`access\` "${named}" ${fault}`);
        // Kept in the entry either way, so the strict check below also names a missing service name, in the same answer.
        fields.access = named ?? input.access;
      }
    }
    if (givenText(input.toolPrefix)) fields.toolPrefix = input.toolPrefix;
    if (given(input.reconnect)) fields.reconnect = input.reconnect;
    for (const k of ['enabledFeatureSets', 'disabledFeatureSets', 'enabledTools', 'disabledTools']) {
      if (givenList(input[k])) fields[k] = list(input[k]);
    }
    if (givenText(input.presentation)) {
      if (isServerPresentation(input.presentation)) fields.presentation = input.presentation;
      else {
        problems.push(
          `\`presentation\` is ${JSON.stringify(input.presentation)}, which isn't ${SERVER_PRESENTATIONS_TEXT}: leave it out ` +
          'for "full", the default.',
        );
      }
    }

    let overlay: Overlay;
    let asideNote = '';
    try {
      overlay = readAgentOverlay(this.overlayPath);
    } catch (error) {
      if (!(error instanceof OverlayUnreadableError)) {
        return fail(`Nothing was deployed or saved: ${this.unusableOverlay(error, 'your entry can\'t be saved in it', DEPLOY)}`);
      }
      overlay = {};
      asideNote = reasonText(error);
    }

    const named = new Set(Object.keys(fields));
    const operator = this.operatorDefinitions.find((d) => d.id === id);
    const previous = entryOf(overlay, id);
    // Alone, the fields are the entry. With `merge` they change the agent's own entry or, over the operator's, become one that holds
    // the changes alone, so what the agent never saw stays, and what an update of the operator's definition moves is followed.
    let entry = fields as AgentOverlayEntry;
    let wholeOperators = false;
    if (merge && idOk) {
      const own = previous !== undefined && this.entryProblem(id, previous) === null && !overlayEntryTombstones(previous) ? previous : undefined;
      const reset = Array.isArray(input.reset) ? input.reset.map(String) : [];
      const kept = withoutFields(own as Record<string, unknown> | undefined, reset);
      const absent = reset.filter((name) => !hasField(own as Record<string, unknown> | undefined, name));
      if (absent.length > 0) problems.push(`\`reset\` names what you haven't set: ${absent.join(', ')}. ${LIST} shows your changes.`);
      if (own !== undefined && own.merge !== true) entry = changedDefinition(kept, fields) as AgentOverlayEntry;
      else if (operator !== undefined) {
        entry = { ...kept, ...fields, merge: true } as AgentOverlayEntry;
        const env = { ...(kept.env as object | undefined), ...(fields.env && typeof fields.env === 'object' ? fields.env as object : undefined) };
        if (Object.keys(env).length > 0) entry.env = env as Record<string, string>;
        else delete entry.env;
        wholeOperators = Object.keys(entry).every((k) => k === 'merge');
      } else {
        problems.push(`There is no server "${id}" to change: ${LIST} shows those there are, and without \`merge\` this adds one.`);
      }
    }
    // Judged as the whole that it comes to: nulls that take something out are gone by then.
    const reading = readOverlayEntryOver(entry, operator, { strict: true });
    const effective = (reading.entry ?? {}) as AgentOverlayEntry;
    const problem = reading.problem ?? null;
    const malformed = problem !== null && (merge ? problems.length === 0 : problem !== NAMES_NOTHING);
    if (malformed) problems.push(`The entry would be malformed: ${problem}.`);
    if (idOk && reading.entry !== undefined) fields.toolPrefix = effective.toolPrefix;

    if (typeof fields.toolPrefix === 'string' || (idOk && fields.toolPrefix === undefined)) {
      const prefix = typeof fields.toolPrefix === 'string' ? fields.toolPrefix : `mcpl--${id}`;
      const holder = this.prefixHolder(framework, id, prefix, overlay);
      if (holder) {
        problems.push(
          `Its tool prefix "${prefix}"${fields.toolPrefix === undefined ? ', the default for this id,' : ''} is ` +
          `${holder}, and agent-framework refuses a prefix two hold: give \`toolPrefix\` a name of its own.`,
        );
      }
    }
    if (problems.length > 0) {
      return fail(
        `Nothing was deployed or saved: ${problems.join(' ')} Correct ${problems.length === 1 ? 'it' : 'each'}` +
        `${malformed ? ' (or leave out a field the server can do without)' : ''} and call ${DEPLOY} again.`,
      );
    }

    let config: McplServerConfig;
    try {
      config = this.composed(id, entry, operator);
    } catch (error) {
      return fail(`Nothing was deployed or saved: "${id}" can't be used as given: ${sentence(reasonText(error))}`);
    }

    // The operator's own address and credential are the operator's choice.
    const cleartext = merge && !['url', 'token', 'access'].some((k) => fields[k] !== undefined) ? undefined : cleartextCredential(effective);
    if (cleartext) {
      const configured = framework.listMcplServers().some(s => s.id === id);
      return fail(
        `Nothing was deployed: ${cleartextCarrierText(cleartext.carrier, effective.access)} would go to ${cleartext.host} ` +
        'over unencrypted ws://, where anyone on the network between can read it, so nothing was saved.' +
        (configured ? ` The server already configured as "${id}" is unchanged.` : '') +
        ' Use a wss:// url, or, if that network is private, ask your operator to add the server to the recipe.',
      );
    }

    if (wholeOperators) delete overlay[id];
    else overlay[id] = entry;
    const before = framework.listMcplServers().find(s => s.id === id);
    const alreadyLoaded = before !== undefined;
    const lastWorking = before?.connected ? this.held.get(id) : undefined;
    // An empty value isn't an instruction: some models' tool calls carry one for every field that they leave out.
    const empty = merge ? Object.keys(input).filter((k) => !['id', 'merge', 'reset'].includes(k) && given(input[k]) && !named.has(k)) : [];
    const emptyNote = empty.length === 0 ? '' : ` Left as ${empty.length === 1 ? 'it was, since it came' : 'they were, since they came'} empty: ${empty.join(', ')}; ` +
      '`reset` takes a field out.';
    const toolsBefore = new Set(framework.getAllTools().map((t) => t.name));
    progress.changed = true;
    try {
      if (asideNote) asideNote = ` Before that, ${asideNote}, so it was set aside as ${setAsideOverlay(this.overlayPath)}: what it held isn't in use any more.`;
      saveAgentOverlay(this.overlayPath, overlay);
    } catch (error) {
      // Bun's errors from the write itself (ENOSPC, say) name no file.
      const cut = partway(error);
      return fail(
        `${cut ? 'Saving' : 'Nothing was deployed: saving'} your overlay file, ${this.overlayPath}, failed ` +
        `(${reasonText(error)}), so no server was connected or restarted. ` +
        (cut
          ? `Once that's fixed, call ${DEPLOY} again; if you can't fix it, ask your operator.${PARTWAY_TEXT}`
          : readRepair(error, DEPLOY)),
      );
    }

    const note = emptyNote + this.overlayNote(id, overlay, true) + asideNote;
    let failure: string | undefined;
    // Also where it doesn't connect now: it can later, by a restart or by its own retries.
    this.held.set(id, config);
    try {
      if (alreadyLoaded) {
        await framework.restartMcplServer(id, config);
      } else {
        await framework.connectMcplServer(config);
      }
    } catch (error) {
      failure = reasonText(error);
      if (lastWorking === undefined) {
        return fail(
          `Server "${id}" was saved to your overlay, but ${alreadyLoaded ? 'restarting it with that entry' : 'connecting it'} ` +
          `failed: ${sentence(failure)} ${this.afterFailure(framework, id, false)}${note}`,
        );
      }
    }

    // Only a server that replaced a working one waits: there is something to go back to.
    const status = lastWorking !== undefined && failure === undefined ? await this.settled(framework, id)
      : framework.listMcplServers().find(s => s.id === id);
    if (lastWorking !== undefined && framework.stopping) {
      return fail(`"${id}" wasn't tried to the end, since the host is stopping: your change is saved, and the next start tries it.`);
    }
    if (lastWorking !== undefined && (failure !== undefined || !status?.connected)) {
      return fail(await this.goBack(framework, id, previous, lastWorking, failure ?? 'it connected and went away again at once') + asideNote);
    }
    if (!status?.connected) {
      return fail(
        `Server "${id}" was saved to your overlay, but it isn't connected` +
        `${status?.retrying ? `; it keeps retrying on its own, so it may still connect, which ${LIST} shows` : ''}. ` +
        `${CONNECT_REMEDY}${note}`,
      );
    }
    const tab = effective.presentation === 'tab' || effective.presentation === 'closed-tab'
      ? ` It's saved as a ${effective.presentation}, whose tools start out of the tool list of an agent that may call ` +
        `toolsets--open and toolsets--act: toolsets--open {"server": "${id}"} lists them for toolsets--act.`
      : this.newTools(framework, status.toolPrefix, toolsBefore);
    return ok(
      `${alreadyLoaded ? 'Redeployed' : 'Deployed'} server "${id}" — connected, ` +
      `${status.toolCount} tools under prefix ${status.toolPrefix}.${tab} ` +
      (wholeOperators ? `It runs with the operator's definition, as the next host start loads it.${asideNote}`
        : `Persisted to your agent overlay (survives host restarts).${note}`),
    );
  }

  /** The tools that a deploy brought. The tool list that a turn's requests carry is set when the turn begins. */
  private newTools(framework: AgentFramework, prefix: string, before: ReadonlySet<string>): string {
    const tools = framework.getAllTools();
    const brought = tools.filter((t) => t.name.startsWith(`${prefix}--`) && !before.has(t.name));
    if (brought.length === 0) return '';
    const act = tools.some((t) => t.name === 'toolsets--act');
    return ` New tools, in your tool list from your next turn${act ? '; in this turn call them with toolsets--act {tool, args}' : ''}:\n` +
      `${brought.map((t) => toolLine(t)).join('\n')}\n`;
  }

  /** An agent's entry as the framework gets it, or a throw that says why it can't be used. */
  private composed(id: string, entry: AgentOverlayEntry, operator: ServerDefinition | undefined): McplServerConfig {
    const server = resolveOverlayEntry(id, entry, operator)!;
    if (this.atStart) {
      if (this.atStart.admit === null) throw new Error('this agent has no connectors of its own here');
      return this.atStart.admit(server) as unknown as McplServerConfig;
    }
    const config = server as unknown as McplServerConfig;
    // agent-framework adds its reaction-suppression default to a stdio child's
    // env unless the env declares a baseline.
    config.env = composeMcplChildEnv(config.env as Record<string, string> | undefined, this.timeZone);
    if (typeof server.access === 'string' && server.access && this.identity) {
      const identity = this.identity;
      const audience = server.access;
      // agent-framework calls accessProvider at every dial.
      config.accessProvider = () => identity.accessFor(audience);
    }
    return config;
  }

  /** Puts back the entry and the configuration that a server ran with before a deploy it didn't connect with. */
  private async goBack(framework: AgentFramework, id: string, previous: AgentOverlayEntry | undefined, lastWorking: McplServerConfig, why: string): Promise<string> {
    const head = `"${id}" didn't connect with the new settings: ${sentence(why)}`;
    let file = 'Your overlay is as it was before';
    try {
      const overlay = readAgentOverlay(this.overlayPath);
      if (previous === undefined) delete overlay[id];
      else overlay[id] = previous;
      saveAgentOverlay(this.overlayPath, overlay);
    } catch (error) {
      file = `Your overlay file couldn't be put back (${reasonText(error)}), so the next host start tries the new settings again`;
    }
    this.held.set(id, lastWorking);
    // A restart refused before it took the running server down left it as it was.
    if (framework.listMcplServers().find((s) => s.id === id)?.connected) {
      return `${head} It still runs with its last working settings. ${file}.`;
    }
    try {
      await framework.restartMcplServer(id, lastWorking);
    } catch (error) {
      return `${head} The host put its last working settings back, but it doesn't connect with them now either: ` +
        `${sentence(reasonText(error))} ${file}. If the cause is outside, such as the network, call ${RESTART} once it has passed.`;
    }
    const status = framework.listMcplServers().find((s) => s.id === id);
    return `${head} The host put its last working settings back, and it is ${status?.connected ? `connected with them, ${status.toolCount} tools` : 'not connected yet'}. ${file}.`;
  }

  private async handleRestart(input: Record<string, unknown>, progress: CallProgress): Promise<ToolResult> {
    const framework = this.requireFramework();
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    const problems: string[] = [];
    if (!id) problems.push(`${RESTART} needs \`id\` as text, the server's id as ${LIST} shows it.`);
    if (this.keptByHost(id)) problems.push(`the host keeps "${id}" to itself and restarts it when it must.`);
    const undeclared = this.undeclared('mcpl_restart', input);
    if (undeclared) {
      const forDeploy = undeclared.keys.filter((k) => this.declared('mcpl_deploy').includes(k));
      problems.push(undeclared.text + (forDeploy.length === 0 ? '' :
        ` ${DEPLOY} takes ${forDeploy.join(', ')}: with \`merge: true\` it changes ${forDeploy.length === 1 ? 'it' : 'them'} alone.`));
    }
    if (problems.length > 0) return fail(`Nothing was restarted: ${problems.join(' ')}`);

    let overlay: Record<string, AgentOverlayEntry> | null = null;
    let unreadable = '';
    try {
      overlay = readAgentOverlay(this.overlayPath);
    } catch (error) {
      // A file that isn't one is set aside by the next deploy; one the system doesn't give refuses it.
      unreadable = ` ${capital(this.unusableOverlay(error, 'nothing is said here about your entry' +
        (error instanceof OverlayUnreadableError ? '' : `, and ${DEPLOY} and an ${UNLOAD} that persists are refused`)))}`;
    }
    // agent-framework restarts only a server it holds a configuration for, and
    // listMcplServers lists exactly those.
    const loaded = framework.listMcplServers().map((s) => s.id);
    if (!loaded.includes(id)) {
      return fail(
        `Nothing was restarted: no server "${id}" is loaded in this session. ` +
        `${loaded.length > 0 ? `Loaded: ${loaded.map((s) => `"${s}"`).join(', ')}.` : 'None is loaded.'}` +
        `${overlay ? this.notLoadedAdvice(id, overlay) : unreadable}`,
      );
    }
    let note = unreadable;
    if (overlay) {
      note = this.overlayNote(id, overlay, false);
      if (note && overlayEntryReplaces(entryOf(overlay, id))) {
        note += ' That describes your overlay file as it is now. The restart reconnects with the configuration of the ' +
          `server's last connect, at this host's start or your last ${DEPLOY} of it, so a hand edit made since then ` +
          `takes effect at the next host start, unless a later ${DEPLOY} replaces it.`;
      }
    }
    progress.changed = true;
    try {
      await framework.restartMcplServer(id);
    } catch (error) {
      return fail(
        `The restart of "${id}" didn't complete: ${sentence(reasonText(error))} ` +
        `${this.afterFailure(framework, id, true, overlay ?? undefined)}${note}`,
      );
    }
    const status = framework.listMcplServers().find(s => s.id === id);
    if (!status?.connected) {
      return fail(
        `Restarted server "${id}", but it isn't connected` +
        `${status?.retrying ? `; it keeps retrying on its own, so it may still connect, which ${LIST} shows` : ''}. ` +
        `${this.restartRemedy(id, overlay)}${note}`,
      );
    }
    return ok(`Restarted server "${id}" — connected, ${status.toolCount} tools.${note}`);
  }

  private afterFailure(
    framework: AgentFramework,
    id: string,
    restart: boolean,
    restartOf?: Record<string, AgentOverlayEntry>,
  ): string {
    let status: { connected: boolean; retrying: boolean } | undefined;
    try {
      status = framework.listMcplServers().find((s) => s.id === id);
    } catch {
      return `What state it's in now couldn't be read: ${LIST} shows it, and if that fails too, ask your operator.`;
    }
    if (status?.connected) {
      return restart
        ? `It's still running as it was: once the cause is fixed, call ${RESTART} again.`
        : 'It\'s still running its previous configuration: your new entry is saved, and the next host start loads ' +
          `it, but it isn't in effect now. Once the cause is fixed, call ${DEPLOY} again to apply it.`;
    }
    if (!status) {
      if (restart) {
        return `It isn't loaded in this session any more, so ${RESTART} can't reach it.` +
          (restartOf
            ? this.notLoadedAdvice(id, restartOf, false)
            : this.operatorServers.has(id)
              ? ` ${LOAD} loads your operator's definition again.`
              : ` ${DEPLOY} with each of its fields loads it again.`);
      }
      return `It isn't loaded in this session, so ${RESTART} can't reach it. Your entry is saved, so the next host ` +
        `start loads it; once the cause is fixed, call ${DEPLOY} again to load it now. ${UNLOAD} removes the saved ` +
        'entry.';
    }
    const retrying = status.retrying ? `; it keeps retrying on its own, so it may still connect, which ${LIST} shows` : '';
    if (restart) return `It isn't connected${retrying}. ${this.restartRemedy(id, restartOf ?? null)}`;
    return `It isn't connected${retrying}. Your entry is saved, and the next host start loads it; once the cause is ` +
      `fixed, call ${DEPLOY} again to apply it now. ${UNLOAD_REMEDY}`;
  }

  /** agent-framework's create() refuses a tool prefix two holders share, so the
   *  next start would stop on it; connectMcplServer refuses it too, but only
   *  after the save. */
  private prefixHolder(
    framework: AgentFramework,
    id: string,
    prefix: string,
    overlay: Record<string, AgentOverlayEntry>,
  ): string | null {
    if (framework.getModule(prefix) || prefix === 'toolsets') return `the name of the host's module "${prefix}"`;
    const prefixOf = (s: { id: string; toolPrefix?: unknown }): string =>
      typeof s.toolPrefix === 'string' ? s.toolPrefix : `mcpl--${s.id}`;
    const others = Object.fromEntries(Object.entries(overlay).filter(([key]) => key !== id));
    const nextStart = composeOverlay(this.operatorDefinitions, others);
    const other = [...nextStart, ...framework.listMcplServers()].find((s) => s.id !== id && prefixesMeet(prefixOf(s), prefix));
    return other ? `held by server "${other.id}"` : null;
  }

  private restartRemedy(id: string, overlay: Record<string, AgentOverlayEntry> | null): string {
    if (overlay !== null) return CONNECT_REMEDY;
    return `If its command, args, env or url is wrong, ${DEPLOY} ${this.operatorServers.has(id) ? 'with `merge: true` and the corrected field alone' : 'with each of its fields'} ` +
      `corrects it; if the server itself needs fixing (its build, say), call ${RESTART} once it's fixed. ` +
      `${UNLOAD} with \`persist: false\` unloads it for this session.`;
  }

  private notLoadedAdvice(id: string, overlay: Record<string, AgentOverlayEntry>, note = true): string {
    const entry = entryOf(overlay, id);
    if (entry !== undefined && (this.entryProblem(id, entry) !== null || overlayEntryTombstones(entry))) {
      return note ? this.overlayNote(id, overlay, false) : '';
    }
    if (overlayEntryReplaces(entry)) {
      return ` Your overlay has an entry for "${id}", so the next host start loads it; ${LOAD} loads it now.`;
    }
    if (this.operatorServers.has(id)) {
      return ` Your operator defines "${id}", so the next host start loads it again; ${LOAD} loads it now.`;
    }
    return ` Neither your overlay nor your operator defines "${id}".`;
  }

  private unusableOverlay(error: unknown, so?: string, again?: string): string {
    const unreadable = error instanceof OverlayUnreadableError;
    return `${unreadable ? reasonText(error) : `your overlay file, ${this.overlayPath}, couldn't be read (${reasonText(error)})`}` +
      `${so ? `, so ${so}` : ''}. While it is so, a host start loads the operator's servers alone. ` +
      (unreadable ? OVERLAY_REPAIR : readRepair(error, again));
  }

  private nextStart(id: string, overlay: Record<string, AgentOverlayEntry>): string {
    const entry = entryOf(overlay, id);
    if (overlayEntryTombstones(entry)) return 'your overlay tombstones it, so the next host start leaves it unloaded.';
    if (overlayEntryReplaces(entry)) return 'your overlay entry loads it again at the next host start.';
    if (this.operatorServers.has(id)) return 'the operator\'s definition loads it again at the next host start.';
    return 'nothing loads it at the next host start.';
  }

  private async handleUnload(input: Record<string, unknown>, progress: CallProgress): Promise<ToolResult> {
    const framework = this.requireFramework();
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    const problems: string[] = [];
    if (!id) problems.push(`${UNLOAD} needs \`id\` as text, the server's id as ${LIST} shows it.`);
    // `overlay["__proto__"] = …` would set the prototype.
    if (id === '__proto__') {
      problems.push(
        'your overlay can\'t record "__proto__", which JavaScript reads as an object\'s prototype rather than a name, ' +
        'so no server by that id can be unloaded here.',
      );
    }
    const undeclared = this.undeclared('mcpl_unload', input);
    if (undeclared) problems.push(undeclared.text);
    if (input.persist !== undefined && input.persist !== null && typeof input.persist !== 'boolean') {
      problems.push(`\`persist\` is true or false, not ${shown(input.persist)}.`);
    }
    if (this.keptByHost(id)) problems.push(`the host keeps "${id}" to itself, so it isn't yours to unload.`);
    if (problems.length > 0) return fail(`Nothing was unloaded: ${problems.join(' ')}`);
    const persist = input.persist !== false;

    const loaded = framework.listMcplServers().map((s) => s.id);
    const known = loaded.includes(id);
    const operator = this.operatorServers.has(id);
    const loadedText = loaded.length > 0 ? `Loaded: ${loaded.map((s) => `"${s}"`).join(', ')}.` : 'None is loaded.';
    let read: { overlay: Record<string, AgentOverlayEntry> } | { error: unknown };
    try {
      read = { overlay: readAgentOverlay(this.overlayPath) };
    } catch (error) {
      read = { error };
    }
    if ('error' in read && !known && !operator) {
      return fail(
        `Nothing was unloaded: no server "${id}" is loaded or defined by your operator. ${loadedText} ` +
        capital(this.unusableOverlay(read.error, `whether it names "${id}" isn't known`, `${UNLOAD} "${id}"`)),
      );
    }
    let asideNote = '';
    if ('error' in read && persist && read.error instanceof OverlayUnreadableError) {
      const why = reasonText(read.error);
      asideNote = ` Before that, ${why}, so it was set aside as ${setAsideOverlay(this.overlayPath)}: what it held isn't in use any more.`;
      read = { overlay: {} };
      progress.changed = true;
    }
    if ('error' in read) {
      if (persist) {
        return fail(
          'Nothing was unloaded: ' +
          this.unusableOverlay(read.error, 'the unload can\'t be recorded in it', `${UNLOAD} "${id}"`) +
          (known ? ` To stop "${id}" for this session in the meantime, call ${UNLOAD} with \`persist: false\`.` : ''),
        );
      }
    } else if (!known && !operator && entryOf(read.overlay, id) === undefined) {
      return fail(`Nothing was unloaded: no server "${id}" is loaded, defined by your operator, or in your overlay. ${loadedText}`);
    }

    if (known) {
      progress.changed = true;
      try {
        await framework.disconnectMcplServer(id);
        this.held.delete(id);
      } catch (error) {
        return fail(
          `Server "${id}" couldn't be disconnected: ${sentence(reasonText(error))} It may still be loaded in this ` +
          `session, and this unload changed nothing in your overlay. ${LIST} shows whether it's loaded; call ` +
          `${UNLOAD} "${id}" again to retry.`,
        );
      }
    }
    const head = known
      ? `Unloaded server "${id}" — its tools are gone from your toolset.`
      : `Server "${id}" wasn't loaded in this session.`;
    if ('error' in read) return ok(`${head} Session-only. ${capital(this.unusableOverlay(read.error))}`);
    const overlay = read.overlay;
    if (!persist) return ok(`${head} Session-only: ${this.nextStart(id, overlay)}`);

    progress.changed = true;
    let held: Record<string, AgentOverlayEntry>;
    try {
      held = known ? readAgentOverlay(this.overlayPath) : overlay;
    } catch (error) {
      return fail(`${head} But ${this.unusableOverlay(error, 'the unload isn\'t recorded', `${UNLOAD} "${id}"`)}`);
    }
    const current = { ...held };
    try {
      const entry = entryOf(current, id);
      const problem = entry === undefined ? null : this.entryProblem(id, entry);
      if (entry !== undefined && !overlayEntryTombstones(entry)) {
        // One that a start skips had the operator's definition running: taking it out changes nothing more.
        const restores = operator && (problem !== null || overlayEntryReplaces(entry));
        delete current[id];
        saveAgentOverlay(this.overlayPath, current);
        return ok(`${head} ${restores
          ? `Removed from your agent overlay; the operator's definition of "${id}" loads again at the next host start, or now with ${LOAD}.`
          : 'Removed from your agent overlay.'}${asideNote}`);
      }
      current[id] = { disabled: true };
      saveAgentOverlay(this.overlayPath, current);
      return ok(`${head} Tombstoned in your overlay — it stays unloaded across host restarts; ${this.tombstoneAdvice(id)}.${asideNote}`);
    } catch (error) {
      // Bun's errors from the write itself (ENOSPC, say) name no file.
      return fail(
        `${head} ${partway(error)
          ? `But saving your overlay file, ${this.overlayPath}, failed (${reasonText(error)}).${PARTWAY_TEXT} If the ` +
            `file doesn't hold the unload, ${UNLOAD} "${id}" again records it once the file can be read and written.`
          : `But your overlay file, ${this.overlayPath}, couldn't be updated (${reasonText(error)}), so the unload isn't ` +
            `recorded: ${this.nextStart(id, held)} ${readRepair(error, `${UNLOAD} "${id}"`)}`}`,
      );
    }
  }
}

/** Whether an entry sets the field `name`, or the environment variable of `env.NAME`. */
function hasField(entry: Record<string, unknown> | undefined, name: string): boolean {
  if (entry === undefined || name === 'merge') return false;
  if (!name.startsWith('env.')) return Object.hasOwn(entry, name);
  return typeof entry.env === 'object' && entry.env !== null && Object.hasOwn(entry.env, name.slice(4));
}

function withoutFields(entry: Record<string, unknown> | undefined, names: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { ...entry };
  for (const name of names) {
    if (!hasField(out, name)) continue;
    if (name.startsWith('env.')) {
      const { [name.slice(4)]: _taken, ...env } = out.env as Record<string, unknown>;
      if (Object.keys(env).length > 0) out.env = env;
      else delete out.env;
    } else {
      delete out[name];
      // What runs it is one choice: a command with its args, or a url.
      if (name === 'command' || name === 'url') for (const k of ['command', 'args', 'url', 'transport']) if (out[k] === null || k !== 'args') delete out[k];
    }
  }
  return out;
}

function entryOf(overlay: Record<string, AgentOverlayEntry>, id: string): AgentOverlayEntry | undefined {
  return Object.hasOwn(overlay, id) ? overlay[id] : undefined;
}

/** One of a server's tools with its effective class (MCPL RFC-008 §5-6). */
interface ServerToolClass {
  tool: string;
  serverTool: string;
  class: string[];
  source: 'override' | 'host' | 'server' | 'none';
}

/** Sources: `server` is the server's own `_meta["mcpl/class"]`, `override`
 *  the operator's recipe override; agent-framework never shows an unclassed
 *  tool's arguments to lifecycle observers. */
function formatServerToolClasses(rows: ServerToolClass[] | undefined): string {
  if (rows === undefined) return 'unknown';
  const groups = new Map<string, string[]>();
  for (const r of rows) {
    const key = r.class.length === 0 ? 'unclassed' : `${r.class.join('+')}/${r.source}`;
    const names = groups.get(key) ?? [];
    names.push(r.serverTool || r.tool);
    groups.set(key, names);
  }
  const parts = [...groups.entries()].map(([key, names]) => `${key}: ${names.join(',')}`);
  return `{${parts.join('; ')}}`;
}

function formatCapabilityList(paths: string[] | undefined): string {
  if (paths === undefined) return 'unknown';
  return `[${paths.join(',')}]`;
}

function formatManifestState(state: {
  lastValidatedRevision: string | null;
  lastFetchedAt: number | null;
  lastNegotiatedAt: number | null;
} | undefined): string {
  if (state === undefined) return 'unknown';
  return `{revision=${formatManifestRevision(state.lastValidatedRevision)},` +
    `fetchedAt=${formatManifestTimestamp(state.lastFetchedAt)},` +
    `negotiatedAt=${formatManifestTimestamp(state.lastNegotiatedAt)}}`;
}

/** The manifest revision is an opaque, server-authored string (MCPL RFC-003
 *  §3). */
function formatManifestRevision(revision: string | null): string {
  if (revision === null) return 'none';
  const bounded = revision.length <= 64 ? revision : `${revision.slice(0, 61)}...`;
  return JSON.stringify(bounded);
}

function formatManifestTimestamp(timestamp: number | null): string {
  if (timestamp === null) return 'none';
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? 'invalid' : date.toISOString();
}
