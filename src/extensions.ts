/**
 * Recipe extensions — the loading seam for deployment-specific code.
 *
 * A recipe may declare an `extensions` block mapping a name to a local
 * TypeScript/JavaScript module that registers custom context strategies
 * and/or framework modules:
 *
 *   "extensions": {
 *     "zk-strategy": {
 *       "kind": "strategy",
 *       "path": "./extensions/zk-strategy/index.ts",
 *       "config": { "floodWindowMs": 250 }
 *     }
 *   }
 *
 * The entry module must export a `register` function (named or default):
 *
 *   export function register(api: ExtensionApi, config: Record<string, unknown>) {
 *     api.registerStrategy('zk', (ctx) => new ZkStrategy({ ...ctx.config }));
 *     api.registerModule((ctx) => new ZkFeederModule(config));
 *   }
 *
 * It resolves nothing, fetches nothing, and negotiates no versions — it
 * imports a local path and calls `register`. The invariant "this path
 * exists and is compatible with the host's dependency tree" is established
 * at install time by build tooling (connectome-cook), not here. Extensions
 * run in-process. One whose imports resolve to the host's node_modules
 * gets the exact @animalabs/* versions the host ships, so `extends
 * AutobiographicalStrategy` resolves against them; nothing here checks
 * that they do.
 *
 * `kind` declares the extension's primary purpose. It gates recipe
 * validation (a non-built-in `agent.strategy.type` is only accepted when at
 * least one `kind: "strategy"` extension is declared) and informs build
 * tooling; it does NOT restrict what `register` may call — a strategy
 * extension may also register a companion module.
 */

import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';
import { inRunningApp } from './own-code/store.js';
import { HOST_ROOT } from './update/host.js';
import type { AutobiographicalConfig, ContextEntry } from '@animalabs/context-manager';
import type { ContextStrategy, McplServerConfig, Module } from '@animalabs/agent-framework';
import type { MembraneHooks, NormalizedRequest } from '@animalabs/membrane';
import type { Recipe, RecipeExtension, RecipeStrategy } from './recipe.js';
import type { ExtensionHold } from './web/update-text.js';
import type { ProviderRoute, ProviderRouteSpec } from './provider-route.js';
import type { WebNoticeRenderer } from './web/ops-alert-notices.js';
import {
  currentPrivateProviderAttempt, isPrivateAttemptViewSupported, markPrivateSafe, privateSafeProviderError,
  runPrivateProviderAttempt, type PrivateProviderAttempt,
} from './private-provider-attempt.js';
export type {
  PrivateCallCause, PrivateCompletionEvidence, PrivateProviderAttempt, ReportedInputTransformation,
} from './private-provider-attempt.js';
export type { OpsAlertDisplay, OpsAlertView, WebNotice, WebNoticeRenderer } from './web/ops-alert-notices.js';
export type { ProviderRoute, ProviderRouteRefusal, ProviderRouteSpec } from './provider-route.js';
import type { NoticeHomeClass } from './modules/notice-home-classes.js';
import { NOTICE_HOME_RESERVED_NAMES } from './modules/notice-home.js';
export type {
  NoticeHomeAlert, NoticeHomeClass, NoticeHomeClassClear, NoticeHomeClassified, NoticeHomeClassRecord, NoticeHomeDetail,
} from './modules/notice-home-classes.js';

/** The window of the agent as it stands, for a fork of it (StrategyFactoryContext.fork). */
export interface ForkedWindow {
  /** The first row of the window, and the notes that open it. */
  anchor: number;
  opening: readonly ContextEntry[];
  /** The agent's name in the rows. */
  participant: string;
  /** What a request of the agent holds beside its messages, in tokens: the system prompt and the tools. Absent before its first one. */
  beside?: number;
  /** The agent's context limit now, its reply included, in tokens. */
  limit: number;
  maxMessageTokens?: number;
}

export interface StrategyFactoryContext {
  /** The recipe's `agent.strategy` block as the load gives it, with every
   *  key and value it holds — including keys the built-in schema doesn't
   *  know about. */
  config: RecipeStrategy & Record<string, unknown>;
  /** Resolved agent model id (recipe/env fallback chain already applied). */
  model: string;
  /** Resolved IANA time zone for the session. */
  timeZone: string;
  /** The options that the Host builds its own autobiographical strategy with for this recipe (the `agent.strategy` fields it knows, and its
   *  defaults for the others): for a strategy that extends context-manager's AutobiographicalStrategy. */
  autobiographical: () => Partial<AutobiographicalConfig>;
  /** Set where the instance is for a fork of the agent that goes on beside it. It makes the strategy the Host has for such a fork:
   *  the agent's window as it stands, and a summary of the older part once the fork has outgrown its room. */
  fork?: (from: ForkedWindow) => ContextStrategy;
}

/** Must build a new instance for each call: the agent and each fork of it need
 *  one of their own. */
export type StrategyFactory = (ctx: StrategyFactoryContext) => ContextStrategy;

export interface ModuleFactoryContext {
  timeZone: string;
  /** Session store path (Chronicle data dir) — same value createFramework uses. */
  storePath: string;
  /** Resolved agent model id. */
  model: string;
  /** The recipe's `agent.denyTools`. A module that sets `denyToolsAtDispatch`
   *  on an agent it derives replaces the inherited list, so it should add these.
   *  An entry of its own passes to that agent's subagents only if the tool is in
   *  the tool list when they start. A server's dynamic (toolset) tools, and the
   *  tools of a server that connects later, aren't. */
  denyTools: readonly string[];
  /** The declaring extension entry's `config` blob, verbatim. */
  config: Record<string, unknown>;
  /** The name the framework runs the recipe's agent under. */
  agentName: string;
  /** A new instance of the agent's context strategy for each call, voiced as
   *  the agent: for a fork `deriveAgent` makes in its default `shared` mode,
   *  one call per fork. The host's compression alerts don't watch it. */
  strategyFactory: () => ContextStrategy;
  /** Open a second provider route for the module's own requests, beside the
   *  agent's (provider-route.ts): the agent's provider with another model, or
   *  another provider the host holds a credential for. Opening one sends
   *  nothing; one that can't be built is a refusal with a fixed code. Absent
   *  where the host opens none (a harness, a test). */
  providerRoute?: (spec: ProviderRouteSpec) => ProviderRoute;
}

export type ModuleFactory = (ctx: ModuleFactoryContext) => Module;

/**
 * Sees each provider request the host's Membrane is about to send: `request`
 * is the formatted body of that round, `normalized` the input it was built
 * from. It refuses one by throwing; the call then fails with that error and
 * nothing is sent. It must not change either argument, and what it returns
 * is ignored.
 */
export type RequestGuard = (request: unknown, normalized: NormalizedRequest) => void;

/** What the agent gets once an extension has isolated its tools. */
export interface ToolIsolationResult {
  /** The connector set the framework connects in place of the resolved one. A
   *  server left out is one whose tools the extension answers itself. */
  servers: McplServerConfig[];
  /** Tools that stay offered to the model but are refused when the agent
   *  calls them (agent-framework's AgentConfig.denyToolsAtDispatch), added to
   *  the agent's own. */
  denyToolsAtDispatch: string[];
  /** An absolute path of a folder for the whole text of cut tool results
   *  (agent-framework's FrameworkConfig.toolResultFiles), where one of the
   *  servers is a shell of this account, which can read it. */
  toolResultDirectory?: string;
  /** Takes a connector that the agent deployed or changed, at a start and at
   *  a deploy, and gives it as the framework connects it, or throws why it
   *  can't be used, which leaves that one out and stops nothing. Left out:
   *  the agent has no connectors of its own. */
  admitServer?: (server: McplServerConfig) => McplServerConfig;
  /** The name of the file, in the data directory, that keeps the agent's
   *  connectors in place of mcpl-servers.agent.json, where an earlier release
   *  of the extension would refuse to start over them. */
  overlayFile?: string;
}

/**
 * Given the recipe, the operator's resolved connector set (recipe servers and
 * mcpl-servers.json, with nothing the host would drop yet taken out) and the
 * session's store path, before the framework creates or connects anything. It
 * refuses a set by throwing, which stops the framework's creation. The agent's
 * overlay comes after it, through `admitServer`.
 */
export type ToolIsolation = (recipe: Recipe, servers: McplServerConfig[], storePath: string) => ToolIsolationResult;

/** The agent config the framework gets under a tool isolation: its dispatch
 *  denials are added to the agent's own, never replacing them; every other
 *  field passes through untouched. */
export function withToolIsolation<T extends { denyToolsAtDispatch?: string[] }>(
  agent: T,
  isolated: Pick<ToolIsolationResult, 'denyToolsAtDispatch'> | undefined,
): T {
  if (!isolated || isolated.denyToolsAtDispatch.length === 0) return agent;
  return { ...agent, denyToolsAtDispatch: [...new Set([...(agent.denyToolsAtDispatch ?? []), ...isolated.denyToolsAtDispatch])] };
}

export interface RecipeValidatorContext {
  /** The recipe the host is about to run (or would run with a resident's own
   *  setting applied): `${NAME}` references substituted, paths resolved, and
   *  every field past the host's own checks. */
  recipe: Recipe;
  /** The name of the registering extension's entry under `extensions`. */
  name: string;
  /** That entry's `config` in `recipe`. */
  config: Record<string, unknown>;
  /** The model the agent runs: the environment's MODEL, else the recipe's, else its provider's default. */
  model: string;
  /** The max_tokens each of the agent's requests carries: agent.maxTokens, else the host's default for this
   *  recipe and model. */
  maxTokens: number;
  /** That entry's `config` as the recipe's author wrote it, before `${NAME}`
   *  references were substituted: what it is in the recipe file or the saved
   *  recipe. Undefined where the host has no written document (the built-in
   *  recipe). */
  writtenConfig: unknown;
}

/**
 * Checks what only the extension knows about a recipe: its own `config`, and
 * how that config fits the recipe's other fields. Returns the fault, one or
 * more sentences that say what is wrong and how to fix it, or undefined when
 * the recipe is fine. A throw counts as a fault with its message.
 */
export type RecipeValidator = (ctx: RecipeValidatorContext) => string | undefined;

/**
 * The host's private provider attempts (private-provider-attempt.ts): a
 * module's provider calls made inside `run` are recorded head-only by the
 * host's log wrappers (no request, response or error text), refused before
 * sending by a wrapper that can't keep them out of its log, and their errors
 * reach the host's observers only in a private-safe form.
 */
export interface PrivateProviderAttempts {
  /** Run `fn` as one private attempt; the calls it starts (in its async context) are private. */
  run<T>(label: string, fn: (attempt: PrivateProviderAttempt) => Promise<T>): Promise<T>;
  /** The attempt the caller runs inside, if any. */
  current(): PrivateProviderAttempt | undefined;
  /** Whether the host registered `membrane` as one a private attempt may send through. */
  supportsView(membrane: unknown): boolean;
  /** The private-safe form of an attempt's error: its classification, fixed text. */
  safeError(error: unknown): Error;
  /** Mark an error whose text is fixed (no provider or private text) as private-safe. */
  markSafe<E extends Error>(error: E): E;
}

const PRIVATE_PROVIDER_ATTEMPTS: PrivateProviderAttempts = {
  run: runPrivateProviderAttempt,
  current: currentPrivateProviderAttempt,
  supportsView: isPrivateAttemptViewSupported,
  safeError: privateSafeProviderError,
  markSafe: markPrivateSafe,
};

/** A session store as a StoreCheck reads it, from a private copy. */
export interface StoredStates {
  /** The namespace of the recipe's agent, which its strategy's states start with. */
  namespace: string;
  /** Every state the store has. */
  ids: readonly string[];
  /** The store's last sequence. */
  sequence: number;
  /** A state's value, or null when it has none. */
  read(id: string): unknown;
  /** The store's own records of a type, of every branch, in order; null or undefined for a missing record. */
  records(type: string): ReadonlyArray<{ sequence: number; payload: Buffer } | null | undefined>;
}

/**
 * What an extension says of its own states in a store whose sessions.json is
 * missing, before the Host selects that store again (session-reselect.ts) and
 * in a preflight. `covers` are the ids it knows and has looked at: the Host
 * refuses any other state it doesn't know. `unsettled` says what stops the
 * selection, each as a clause ("the memory state owes a window move"): work
 * the next start would go on with, and anything that isn't known. It must
 * change nothing anywhere. A throw also stops the selection.
 */
export type StoreCheck = (stored: StoredStates) => { covers: readonly string[]; unsettled: readonly string[] };

/**
 * An extension whose agent's memory lies outside the session store, one folder for each session that began with
 * `/session new`. The Host keeps the name that `make` answers in the session's entry (SessionMeta.memory), so that
 * whoever is the selected session, its memory is the one in use; a session without one uses the recipe's.
 */
export interface SessionMemory {
  /** The folder of the memory that an entry names, or of the recipe's. Throws for a name that is none of the agent's. */
  folder(memory: string | undefined): string;
  /** Make the memory of a new session, whole and on disk, before anything names it. Throws with nothing left where it can't. */
  make(sessionId: string): string;
  /** The memory that was made for a session, where its entry is lost. */
  madeFor(sessionId: string): string | undefined;
  /** Why the memory that an entry names, or the recipe's, could not be opened as it is, for a switch to refuse before anything
   *  stops; null where nothing speaks against it. */
  refusal?(memory: string | undefined): string | null;
  /** What the memory of a conversation that is left stops doing until it is in use again, a sentence for the operator; null for nothing. */
  rests?(): string | null;
}

/**
 * An extension whose agent's memory lies outside the session store and goes along when a command moves the conversation to
 * another branch of it (/branchto, /restore, /checkout, the Web UI's rollback). The extension moves it itself, when its
 * strategy is initialized on the new branch; the Host asks before the move and says afterwards what became of it.
 */
export interface BranchMemory {
  /** Why the conversation should not be moved now, a sentence for the operator, or null. Nothing has moved yet. `to`: the
   *  branch, where the move is to one that is there. */
  refusal(to?: string): Promise<string | null>;
  /** Asked once the move that `refusal` allowed has ended, however: what it did with the memory, in lines for the answer. */
  told(): string[];
}

/**
 * An extension that writes the old topic into the agent's memory when `/newtopic` ends it. The Host asks it first, with the agent idle
 * and no turn alive.
 */
export interface TopicMemory {
  /**
   * End the topic of `agentName`. Null, at once: it keeps no memory of that agent, and the Host goes on as without an extension.
   * `words`: what was written after the command. The extension calls one of the other two at most, once, and at once (before it awaits
   * anything), so that no turn is alive and every row after it is of the new topic:
   * `store` puts the words into the conversation as the agent's own row; one that throws stored nothing.
   * `reset`, where the agent's context is context-manager's, resets its head window as without an extension, with the words or the
   * summary it writes; false where it couldn't. The Host tells the operator what came of it.
   */
  end(agentName: string, topic: { words?: string; store?: () => void; reset: () => Promise<boolean> }): Promise<TopicEnd> | null;
}

/** What became of the topic. */
export interface TopicEnd {
  /** Undefined: it has ended. Else why not, in a clause for the operator; it can quote the provider. */
  failed?: string;
  /** What else the operator is told, a sentence each. */
  lines: string[];
}

export interface ExtensionApi {
  /** The memory that the session's entry names (SessionMemory); absent for the recipe's own. An extension is loaded anew for each session. */
  readonly sessionMemory?: string;
  /** Keep the memory of each session apart (SessionMemory). One extension per recipe may register it. */
  registerSessionMemory(memory: SessionMemory): void;
  /** Let the memory have its say when a command moves the conversation (BranchMemory). One extension per recipe may register it. */
  registerBranchMemory(memory: BranchMemory): void;
  /** Write the old topic into the memory when `/newtopic` ends it (TopicMemory). One extension per recipe may register it. */
  registerTopicMemory(memory: TopicMemory): void;
  /** The host's private provider attempts, for a module that runs background
   *  rounds whose content must stay out of the host's logs. Calling it
   *  declares that the extension runs them: a host on a Codex subscription
   *  then reads the existing login at start, since a private call never
   *  starts a login or a refresh. */
  usePrivateProviderAttempts(): PrivateProviderAttempts;
  /** Run `guard` before every provider request the host sends: the agent's
   *  turns and every other request through its Membrane (subagents, session
   *  naming), and each request through a module's provider route. With a guard registered the host sends no request of its own
   *  at start, so it doesn't probe the account's thinking binding and leaves
   *  such thinking out. */
  registerRequestGuard(guard: RequestGuard): void;
  /** Decide the agent's connector set and the tools refused at dispatch
   *  (ToolIsolation). One extension per recipe may register one. */
  registerToolIsolation(isolate: ToolIsolation): void;
  /** Check each recipe the host would run with this extension (RecipeValidator):
   *  the operator's recipe at start, which a fault refuses, and the recipe with
   *  each of a resident's own settings, which a fault leaves unused. */
  registerRecipeValidator(validate: RecipeValidator): void;
  /** Look at the extension's own states in a store the host may select again (StoreCheck). */
  registerStoreCheck(check: StoreCheck): void;
  /** Asked before the Host makes the first session of a data directory that
   *  has none, or finishes one an interrupted first start left: why it must
   *  not, for the operator, or null. A reason, or a throw, refuses the start
   *  with nothing made. It must change nothing anywhere. */
  registerFirstStartCheck(check: () => string | null): void;
  /** Show the ops alerts of `kind` (`ops:alert` traces) in the Web UI as
   *  `render` gives them: its text and data in place of the producer's, and
   *  whether the ops strip shows a row and in which tone (WebNotice). Each
   *  kind is rendered by one extension; a `<kind>-clear` alert still clears
   *  the row. With `{ clear: true }`, `render` gets that clear alert too, and
   *  its text and data reach clients as it renders them (the row still goes);
   *  otherwise the clear reaches them as its producer sent it. */
  registerWebNotice(kind: string, render: WebNoticeRenderer, options?: { clear?: boolean }): void;
  /** Register a context-strategy factory under a `agent.strategy.type` name.
   *  Built-in names and duplicate registrations are rejected. With `subagents: 'compacting'`, the subagents of an agent that runs it
   *  summarize their older messages as their context fills (StreamCompaction), instead of having the default strategy. */
  registerStrategy(type: string, factory: StrategyFactory, options?: { subagents?: 'compacting' }): void;
  /** Register a framework-module factory. Instantiated after the built-in
   *  module list is assembled; if the instance has a `setFramework` method
   *  it is called after framework creation (same duck-typed contract the
   *  built-in modules use). */
  registerModule(factory: ModuleFactory): void;
  /** Serve `handler` at `/ext/<path>` on the Web UI, to the operator only. A
   *  write must come from the Web UI's own origin; another site can cause a
   *  GET, so a GET must change nothing. */
  registerWebRoute(path: string, handler: WebRouteHandler): void;
  /** Load a JavaScript module file, by absolute path, in the operator's Web UI page. */
  registerWebScript(file: string): void;
  /** Tell the ops alerts of `kind` (`ops:alert` traces) in the service home
   *  (`modules.notices.home`) as `homeClass` classes them: under its own
   *  name, tracked as an incident or posted once as an announcement, with its
   *  fixed text; its clear closes them on `<kind>-clear`. An alert it doesn't
   *  claim is told as an alert of an unknown kind. Each kind is classed by
   *  one extension; the home's own kinds are not classed. */
  registerNoticeHomeClass(kind: string, homeClass: NoticeHomeClass): void;
  /** Tell the host how much work the extension has under way, over all its
   *  instances; what to count is in docs/fleet-protocol.md §1.3. While it is
   *  above 0, `connectome stop-if-idle` is refused as busy, and a restart or an
   *  update that an agent armed, and `--exit-when-idle`, wait, with no time
   *  limit. No other stop, no restart a person asks for and no session switch
   *  waits for this work. A function that throws or returns no count refuses
   *  stop-if-idle, but holds none of those that wait: the host logs it and goes
   *  ahead. Call it before `register()` returns or, if it returns a Promise, as
   *  an async one does, before that settles. It throws once `register()` has
   *  returned anything else, another thenable included, or once the host has
   *  seen the Promise settle, which can be a few microtasks later. Absent on
   *  older hosts, so call `api.reportWork?.(…)`. */
  reportWork(count: () => number): void;
  /** True once a stop that heeds `reportWork` has begun, which is before any
   *  module's `stop()` runs: start no work from then on. Those are stop-if-idle,
   *  a restart or an update that an agent armed, and `--exit-when-idle`. Any
   *  other stop leaves it false. Read it from `api` each time. */
  readonly stopClaimed: boolean;
}

export type WebRouteHandler = (req: Request) => Response | Promise<Response>;

export interface RegisteredModule {
  /** Name of the extension entry that registered this factory. */
  extensionName: string;
  factory: ModuleFactory;
  /** The extension entry's `config`, passed to the factory context. */
  config: Record<string, unknown>;
}

export interface ExtensionRegistry {
  strategies: Map<string, StrategyFactory>;
  /** The strategy types whose agent's subagents compact (registerStrategy). */
  compactingSubagents: Set<string>;
  modules: RegisteredModule[];
  /** In registration order. */
  requestGuards: RequestGuard[];
  toolIsolation?: { extensionName: string; isolate: ToolIsolation };
  /** In registration order, each with the name of the extension entry that registered it. */
  recipeValidators: Array<{ extensionName: string; validate: RecipeValidator }>;
  /** In registration order. */
  storeChecks: StoreCheck[];
  /** In registration order. */
  firstStartChecks: Array<() => string | null>;
  sessionMemory?: SessionMemory;
  branchMemory?: BranchMemory;
  topicMemory?: TopicMemory;
  /** By ops alert kind; a `<kind>-clear` key where the renderer takes its clear too. */
  webNotices: Map<string, WebNoticeRenderer>;
  /** By path under `/ext/`; the page loads each one under `scripts/`. */
  webRoutes: Map<string, WebRouteHandler>;
  /** An extension runs private provider attempts (usePrivateProviderAttempts). */
  privateProviderAttempts: boolean;
  /** By ops alert kind. */
  noticeHomeClasses: Map<string, NoticeHomeClass>;
}

const WEB_ROUTE_PATH = /^(?!scripts\/)[\w-][\w.-]*(\/[\w-][\w.-]*)*$/;
export interface LoadedExtension {
  extensionName: string;
  reporters: Array<() => unknown>;
}

export interface ExtensionWork {
  loaded: LoadedExtension[];
  stopClaimed: boolean;
}

export function newExtensionWork(): ExtensionWork {
  return { loaded: [], stopClaimed: false };
}

export function extensionsWithoutReport(declared: string[], work: ExtensionWork): string[] {
  const loaded = new Set(work.loaded.map((each) => each.extensionName));
  const silent = work.loaded.filter((each) => each.reporters.length === 0).map((each) => each.extensionName);
  return [...new Set([...declared.filter((name) => !loaded.has(name)), ...silent])];
}

export function extensionAtWork(work: ExtensionWork): string | null {
  let atWork: string | null = null;
  for (const { extensionName, reporters } of work.loaded) {
    for (const report of reporters) {
      if (readReport(extensionName, report) > 0) atWork ??= extensionName;
    }
  }
  return atWork;
}

export interface ExtensionReports {
  atWork: string[];
  unreadable: Array<{ extensionName: string; why: string }>;
}

export function readExtensionReports(work: ExtensionWork): ExtensionReports {
  const atWork = new Set<string>();
  const unreadable: ExtensionReports['unreadable'] = [];
  for (const { extensionName, reporters } of work.loaded) {
    for (const report of reporters) {
      try {
        if (readReport(extensionName, report) > 0) atWork.add(extensionName);
      } catch (err) {
        unreadable.push({ extensionName, why: err instanceof Error ? err.message : 'its reportWork function failed' });
      }
    }
  }
  return { atWork: [...atWork], unreadable };
}

export const EXTENSION_QUIET_MS = 500;

export class ExtensionHolds {
  private request: string | null = null;
  private readonly held = new Map<string, { since: string; seenAt: number; idleAt: number | null }>();
  private readonly unreadableNamed = new Set<string>();

  constructor(private readonly work: ExtensionWork, private readonly monotonic: () => number = () => performance.now()) {}

  look(request: string): ExtensionReports & { holds: ExtensionHold[] } {
    if (request !== this.request) {
      this.held.clear();
      this.unreadableNamed.clear();
    }
    this.request = request;
    const reports = readExtensionReports(this.work);
    const now = this.monotonic();
    for (const name of reports.atWork) {
      this.held.set(name, { since: this.held.get(name)?.since ?? new Date().toISOString(), seenAt: now, idleAt: null });
    }
    const notIdle = new Set([...reports.atWork, ...reports.unreadable.map((each) => each.extensionName)]);
    for (const [name, hold] of this.held) {
      if (notIdle.has(name)) continue;
      hold.idleAt ??= now;
      if (now - hold.idleAt >= EXTENSION_QUIET_MS) this.held.delete(name);
    }
    const holding = [...this.held].filter(([, { seenAt }]) => now - seenAt < EXTENSION_QUIET_MS);
    return { ...reports, holds: holding.map(([extension, { since }]) => ({ extension, since })) };
  }

  firstUnreadable(extensionName: string): boolean {
    if (this.unreadableNamed.has(extensionName)) return false;
    this.unreadableNamed.add(extensionName);
    return true;
  }
}

function readReport(extensionName: string, report: () => unknown): number {
  let count: unknown;
  try {
    count = report();
  } catch (err) {
    throw new Error(
      `extension "${extensionName}": its reportWork function threw: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (typeof count === 'number' && Number.isInteger(count) && count >= 0) return count;
  if (count instanceof Promise) count.catch(() => {});
  throw new Error(
    `extension "${extensionName}": its reportWork function returned ${typeof count === 'number' ? count : `a value of type ${typeof count}`}, not a count`,
  );
}

export const BUILTIN_STRATEGY_TYPES = ['autobiographical', 'passthrough', 'frontdesk'] as const;

export function isBuiltinStrategyType(type: string): boolean {
  return (BUILTIN_STRATEGY_TYPES as readonly string[]).includes(type);
}

/** `build`, refusing an instance it already returned: a strategy holds the
 *  state of one context manager, and detaching it from one detaches it from
 *  all, so a shared one would stop the agent's compression with its fork's. */
export function freshStrategies(build: () => ContextStrategy): () => ContextStrategy {
  const returned = new WeakSet<ContextStrategy>();
  return () => {
    const strategy = build();
    if (returned.has(strategy)) {
      throw new Error('the strategy factory an extension registered returned an instance already in use; it must build a new one for each call');
    }
    returned.add(strategy);
    return strategy;
  };
}

export function emptyExtensionRegistry(): ExtensionRegistry {
  return {
    strategies: new Map(), compactingSubagents: new Set(), modules: [], requestGuards: [], recipeValidators: [], storeChecks: [], firstStartChecks: [], webNotices: new Map(), webRoutes: new Map(),
    privateProviderAttempts: false, noticeHomeClasses: new Map(),
  };
}

/** Membrane hooks that run the guards `current()` gives, in order, before each
 *  request. Read on each request, so a session switch's newly loaded
 *  extensions guard the Membrane the host keeps. */
export function requestGuardHooks(current: () => readonly RequestGuard[]): { hooks: MembraneHooks } {
  return {
    hooks: {
      beforeRequest(normalized, formatted) {
        for (const guard of current()) guard(formatted, normalized);
        return undefined;
      },
    },
  };
}

/** `memory`: what the entry of the session they are loaded for names (SessionMeta.memory). */
export async function loadExtensions(recipe: Recipe, work: ExtensionWork = newExtensionWork(), memory?: string): Promise<ExtensionRegistry> {
  const registry = emptyExtensionRegistry();
  for (const [name, ext] of Object.entries(recipe.extensions ?? {})) {
    await loadOneExtension(name, ext, registry, work, memory);
  }
  return registry;
}

async function loadOneExtension(
  name: string,
  ext: RecipeExtension,
  registry: ExtensionRegistry,
  work: ExtensionWork,
  memory: string | undefined,
): Promise<void> {
  if (!isAbsolute(ext.path)) {
    throw new Error(
      `extension "${name}": path "${ext.path}" is not absolute. ` +
      `Relative paths are resolved by loadRecipe against the recipe file's directory; ` +
      `URL-loaded recipes must use absolute extension paths.`,
    );
  }

  let mod: Record<string, unknown>;
  try {
    mod = await import(pathToFileURL(inRunningApp(ext.path, HOST_ROOT)).href) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `extension "${name}": failed to import ${ext.path}: ` +
      `${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  const register = (mod.register ?? mod.default) as unknown;
  if (typeof register !== 'function') {
    throw new Error(
      `extension "${name}" (${ext.path}) must export a "register" function ` +
      `(named export or default export); got ${typeof register}.`,
    );
  }

  const config = ext.config ?? {};
  const loaded: LoadedExtension = { extensionName: name, reporters: [] };
  let registering = true;
  const api: ExtensionApi = {
    ...(memory !== undefined ? { sessionMemory: memory } : {}),
    registerSessionMemory(sessionMemory) {
      if (registry.sessionMemory) throw new Error(`extension "${name}": another extension keeps the memory of each session already`);
      registry.sessionMemory = sessionMemory;
    },
    registerBranchMemory(branchMemory) {
      if (registry.branchMemory) throw new Error(`extension "${name}": another extension moves its memory with the conversation already`);
      registry.branchMemory = branchMemory;
    },
    registerTopicMemory(topicMemory) {
      if (registry.topicMemory) throw new Error(`extension "${name}": another extension writes the old topic into its memory already`);
      registry.topicMemory = topicMemory;
    },
    usePrivateProviderAttempts() {
      registry.privateProviderAttempts = true;
      return PRIVATE_PROVIDER_ATTEMPTS;
    },
    registerRequestGuard(guard) {
      if (typeof guard !== 'function') {
        throw new Error(`extension "${name}": registerRequestGuard requires a function`);
      }
      registry.requestGuards.push(guard);
    },
    registerToolIsolation(isolate) {
      if (typeof isolate !== 'function') {
        throw new Error(`extension "${name}": registerToolIsolation requires a function`);
      }
      if (registry.toolIsolation) {
        throw new Error(
          `extension "${name}": tools are already isolated by extension "${registry.toolIsolation.extensionName}"; only one extension can isolate them`,
        );
      }
      registry.toolIsolation = { extensionName: name, isolate };
    },
    registerRecipeValidator(validate) {
      if (typeof validate !== 'function') {
        throw new Error(`extension "${name}": registerRecipeValidator requires a function`);
      }
      registry.recipeValidators.push({ extensionName: name, validate });
    },
    registerStoreCheck(check) {
      if (typeof check !== 'function') {
        throw new Error(`extension "${name}": registerStoreCheck requires a function`);
      }
      registry.storeChecks.push(check);
    },
    registerFirstStartCheck(check) {
      if (typeof check !== 'function') {
        throw new Error(`extension "${name}": registerFirstStartCheck requires a function`);
      }
      registry.firstStartChecks.push(check);
    },
    registerWebNotice(kind, render, options) {
      if (typeof kind !== 'string' || !kind.trim() || kind.endsWith('-clear')) {
        throw new Error(`extension "${name}": registerWebNotice requires an ops alert kind that doesn't end in "-clear", got ${JSON.stringify(kind)}`);
      }
      if (typeof render !== 'function') {
        throw new Error(`extension "${name}": registerWebNotice("${kind}") requires a render function`);
      }
      if (registry.webNotices.has(kind)) {
        throw new Error(`extension "${name}": a web notice for ops alert kind "${kind}" is already registered`);
      }
      registry.webNotices.set(kind, render);
      if (options?.clear === true) registry.webNotices.set(`${kind}-clear`, render);
    },
    registerStrategy(type, factory, options) {
      if (typeof type !== 'string' || !type) {
        throw new Error(`extension "${name}": registerStrategy requires a non-empty type name`);
      }
      if (isBuiltinStrategyType(type)) {
        throw new Error(
          `extension "${name}": strategy type "${type}" collides with a built-in strategy`,
        );
      }
      if (registry.strategies.has(type)) {
        throw new Error(
          `extension "${name}": strategy type "${type}" is already registered by another extension`,
        );
      }
      if (typeof factory !== 'function') {
        throw new Error(`extension "${name}": registerStrategy("${type}") requires a factory function`);
      }
      registry.strategies.set(type, factory);
      if (options?.subagents === 'compacting') registry.compactingSubagents.add(type);
    },
    registerModule(factory) {
      if (typeof factory !== 'function') {
        throw new Error(`extension "${name}": registerModule requires a factory function`);
      }
      registry.modules.push({ extensionName: name, factory, config });
    },
    registerWebRoute(path, handler) {
      if (!WEB_ROUTE_PATH.test(path)) {
        throw new Error(`extension "${name}": registerWebRoute path ${JSON.stringify(path)} must be segments of letters, digits, "_", "-" and "." that don't start with ".", outside "scripts/"`);
      }
      if (registry.webRoutes.has(path)) {
        throw new Error(`extension "${name}": web route "${path}" is already registered`);
      }
      registry.webRoutes.set(path, handler);
    },
    registerWebScript(file) {
      if (!isAbsolute(file)) {
        throw new Error(`extension "${name}": registerWebScript requires an absolute path`);
      }
      registry.webRoutes.set(`scripts/${registry.webRoutes.size}.js`, async () =>
        new Response(await readFile(file), { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' } }));
    },
    registerNoticeHomeClass(kind, homeClass) {
      if (typeof kind !== 'string' || !kind.trim() || kind.endsWith('-clear')) {
        throw new Error(`extension "${name}": registerNoticeHomeClass requires an ops alert kind that doesn't end in "-clear", got ${JSON.stringify(kind)}`);
      }
      if (NOTICE_HOME_RESERVED_NAMES.includes(kind)) {
        throw new Error(`extension "${name}": registerNoticeHomeClass("${kind}"): the service home tells that kind itself`);
      }
      if (!homeClass || typeof homeClass.classify !== 'function' || typeof homeClass.text !== 'function' ||
          (homeClass.clear !== undefined && typeof homeClass.clear !== 'function') ||
          (homeClass.covers !== undefined && typeof homeClass.covers !== 'function')) {
        throw new Error(`extension "${name}": registerNoticeHomeClass("${kind}") requires a class with classify and text functions ` +
          '(and clear and covers, if given, as functions)');
      }
      if (registry.noticeHomeClasses.has(kind)) {
        throw new Error(`extension "${name}": a service home class for ops alert kind "${kind}" is already registered`);
      }
      registry.noticeHomeClasses.set(kind, homeClass);
    },
    reportWork(count) {
      if (!registering) {
        throw new Error(`extension "${name}": reportWork was called after register() had finished; call it from register(), once for all instances`);
      }
      if (typeof count !== 'function') {
        throw new Error(`extension "${name}": reportWork requires a function that returns a count`);
      }
      loaded.reporters.push(count);
    },
    get stopClaimed() {
      return work.stopClaimed;
    },
  };

  work.loaded.push(loaded);
  try {
    const result = (register as (api: ExtensionApi, config: Record<string, unknown>) => unknown)(api, config);
    registering = types.isPromise(result);
    await Promise.resolve(result);
  } catch (err) {
    throw new Error(
      `extension "${name}" (${ext.path}): register() threw: ` +
      `${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    registering = false;
  }
}

/** The registry's tool isolation applied to `servers`, its result checked:
 *  undefined when no extension registered one. */
export function isolateTools(
  registry: ExtensionRegistry,
  recipe: Recipe,
  servers: McplServerConfig[],
  storePath: string,
): ToolIsolationResult | undefined {
  if (!registry.toolIsolation) return undefined;
  const { extensionName, isolate } = registry.toolIsolation;
  const result = isolate(recipe, servers, storePath) as Partial<ToolIsolationResult> | undefined;
  if (!Array.isArray(result?.servers) || !Array.isArray(result.denyToolsAtDispatch) ||
      !result.denyToolsAtDispatch.every((tool) => typeof tool === 'string')) {
    throw new Error(`extension "${extensionName}": its tool isolation must return { servers: [...], denyToolsAtDispatch: [...tool names] }`);
  }
  return { servers: result.servers, denyToolsAtDispatch: result.denyToolsAtDispatch,
    ...(result.toolResultDirectory !== undefined ? { toolResultDirectory: result.toolResultDirectory } : {}),
    ...(result.admitServer !== undefined ? { admitServer: result.admitServer } : {}),
    ...(result.overlayFile !== undefined ? { overlayFile: result.overlayFile } : {}) };
}
