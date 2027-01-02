/**
 * What this extension uses of the connectome-host it runs in, as the host
 * gives it at run time: the `ExtensionApi` its `register` receives and the
 * contexts its factories and hooks are called with (the host's
 * src/extensions.ts). The extension imports nothing from the host's source;
 * these are structural copies of the parts it uses, and the host's
 * test/bundle-memory-host-api.test.ts checks that the host's own types
 * still fit them.
 */
import type { AutobiographicalConfig, ContextEntry } from '@animalabs/context-manager';
import type { ContextStrategy, McplServerConfig, Module } from '@animalabs/agent-framework';
import type { Membrane, NormalizedRequest } from '@animalabs/membrane';

/** The recipe the host runs, as far as this extension reads it. */
export interface HostRecipe {
  name: string;
  agent: {
    name?: string;
    provider?: string | null;
    model?: string | null;
    formatter?: string;
    systemPrompt: string;
    contextBudgetTokens?: number | null;
    maxTokens?: number;
    /** 'all', or the names of the tools. */
    allowedTools?: unknown;
    denyTools?: string[];
    withheldTools?: string[];
    toolPresentation?: unknown;
    strategy?: { type?: string | null } & Record<string, unknown>;
    [key: string]: unknown;
  };
  modules?: { [key: string]: unknown };
  mcpServers?: Record<string, Record<string, unknown>>;
  extensions?: Record<string, { kind?: string; path: string; config?: Record<string, unknown> }>;
  conversations?: unknown;
  subconscious?: unknown;
  codeExecution?: { enabled?: boolean } & Record<string, unknown>;
  [key: string]: unknown;
}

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
  config: { type?: string | null } & Record<string, unknown>;
  model: string;
  timeZone: string;
  /** The options that the Host builds its own autobiographical strategy with for this recipe. Absent on an earlier Host. */
  autobiographical?: () => Partial<AutobiographicalConfig>;
  /** Set where the instance is for a fork of the agent that goes on beside it. It makes the strategy the Host has for such a fork:
   *  the agent's window as it stands, and a summary of the older part once the fork has outgrown its room. */
  fork?: (from: ForkedWindow) => ContextStrategy;
}

export interface ProviderRouteSpec {
  provider?: string;
  model?: string;
}

export type ProviderRouteRefusal =
  | 'provider-unknown'
  | 'provider-not-supported'
  | 'model-missing'
  | 'credentials-missing'
  | 'adapter-not-built';

export type ProviderRoute =
  | { ok: true; provider: string; model: string; membrane: Membrane; ownAdapter: boolean }
  | { ok: false; provider: string; code: ProviderRouteRefusal };

export interface ModuleFactoryContext {
  timeZone: string;
  storePath: string;
  model: string;
  config: Record<string, unknown>;
  agentName: string;
  strategyFactory: () => ContextStrategy;
  providerRoute?: (spec: ProviderRouteSpec) => ProviderRoute;
}

export interface ToolIsolationResult {
  servers: McplServerConfig[];
  denyToolsAtDispatch: string[];
  toolResultDirectory?: string;
  admitServer?: (server: McplServerConfig) => McplServerConfig;
  overlayFile?: string;
}

export interface RecipeValidatorContext {
  recipe: HostRecipe;
  name: string;
  config: Record<string, unknown>;
  model: string;
  maxTokens: number;
  writtenConfig: unknown;
}

/** A session store as the host reads it for a StoreCheck, from a private copy. */
export interface StoredStates {
  namespace: string;
  ids: readonly string[];
  sequence: number;
  read(id: string): unknown;
  records(type: string): ReadonlyArray<{ sequence: number; payload: Buffer } | null | undefined>;
}

/** What the extension says of its states in a store with no session index. */
export type StoreCheck = (stored: StoredStates) => { covers: readonly string[]; unsettled: readonly string[] };

/** An `ops:alert` as its producer sent it. */
export interface OpsAlertView {
  kind: string;
  agentName: string;
  message: string;
  data?: Record<string, unknown>;
}

/** What the Web UI's clients get of one alert. */
export interface WebNotice {
  message: string;
  data?: Record<string, unknown>;
  tone?: 'error';
  strip?: false;
}

export type WebNoticeRenderer = (alert: OpsAlertView) => WebNotice | null;

export type WebRouteHandler = (req: Request) => Response | Promise<Response>;

/** An `ops:alert` as a service home class reads it. */
export interface NoticeHomeAlert {
  kind: string;
  agentName: string | null;
  message: string;
  data?: Record<string, unknown>;
}

/** Plain JSON values kept on the service home's record. */
export type NoticeHomeDetail = string | number | boolean | null | NoticeHomeDetail[] | { [key: string]: NoticeHomeDetail };

/** What an alert of a service home class is. */
export interface NoticeHomeClassified {
  name: string;
  mode: 'incident' | 'announcement';
  identity?: string;
  detail?: NoticeHomeDetail;
}

/** What a `<kind>-clear` alert closes. */
export interface NoticeHomeClassClear {
  closes: string[] | '*';
  detail?: NoticeHomeDetail;
}

/** A record of a service home class, as its text reads it. */
export interface NoticeHomeClassRecord {
  phase: 'incident' | 'recovery-observed';
  name: string;
  identity: string;
  detail?: NoticeHomeDetail;
}

/** A class of ops alerts for the host's service home (ExtensionApi.registerNoticeHomeClass). */
export interface NoticeHomeClass {
  classify(alert: NoticeHomeAlert): NoticeHomeClassified | null;
  clear?(alert: NoticeHomeAlert): NoticeHomeClassClear | null;
  covers?(alert: NoticeHomeAlert, incident: NoticeHomeClassRecord): boolean;
  text(record: NoticeHomeClassRecord): string | null;
}

/** One private provider attempt, as the host's log wrappers fill it in. */
export interface PrivateProviderAttempt {
  readonly label: string;
  honored: number;
  refused: number;
  unaccountedInput: number;
  reportedInput: readonly ReportedInputTransformation[] | undefined;
  completion: PrivateCompletionEvidence | undefined;
  callCause?: PrivateCallCause | undefined;
  refusedBeforeSend?: 'image-not-carried' | undefined;
}

export type PrivateCallCause =
  | `reader-${string}`
  | 'completion-mismatch'
  | 'missing-completion'
  | 'caller-abort'
  | `classified-${string}`
  | 'unattributed';

export interface PrivateCompletionEvidence {
  readonly protocol: 'anthropic-messages' | 'openai-responses';
  readonly token: string;
}

export interface ReportedInputTransformation {
  readonly type: string;
  readonly path: string;
}

/** The host's private provider attempts (ExtensionApi.usePrivateProviderAttempts). */
export interface PrivateProviderAttempts {
  run<T>(label: string, fn: (attempt: PrivateProviderAttempt) => Promise<T>): Promise<T>;
  current(): PrivateProviderAttempt | undefined;
  supportsView(membrane: unknown): boolean;
  safeError(error: unknown): Error;
  markSafe<E extends Error>(error: E): E;
}

/** What keeps the memory of each session apart (ExtensionApi.registerSessionMemory). */
export interface SessionMemory {
  folder(memory: string | undefined): string;
  make(sessionId: string): string;
  madeFor(sessionId: string): string | undefined;
  refusal?(memory: string | undefined): string | null;
  rests?(): string | null;
}

/** The memory at a branch move of the conversation (ExtensionApi.registerBranchMemory). */
export interface BranchMemory {
  refusal(to?: string): Promise<string | null>;
  told(): string[];
}

/** What ends a topic in the memory at `/newtopic` (ExtensionApi.registerTopicMemory). */
export interface TopicMemory {
  end(agentName: string, topic: EndedTopic): Promise<TopicEnd> | null;
}

export interface EndedTopic {
  /** What was written after the command. */
  words?: string;
  /** Puts them into the conversation. Called at once, before anything awaits, and throws where it stored nothing. */
  store?: () => void;
  /** In place of `store`: context-manager resets the agent's head window, with the words or its own summary. True: it did. */
  reset?: () => Promise<boolean>;
}

export interface TopicEnd {
  /** Why the topic was not written, or undefined. */
  failed?: string;
  lines: string[];
}

/** The parts of the host's ExtensionApi this extension calls. */
export interface ExtensionApi {
  /** What the session's entry in sessions.json names as its memory; absent for the recipe's own. */
  readonly sessionMemory?: string;
  registerRequestGuard(guard: (request: unknown, normalized: NormalizedRequest) => void): void;
  registerToolIsolation(isolate: (recipe: HostRecipe, servers: McplServerConfig[], storePath: string) => ToolIsolationResult): void;
  registerRecipeValidator(validate: (ctx: RecipeValidatorContext) => string | undefined): void;
  registerWebNotice(kind: string, render: WebNoticeRenderer, options?: { clear?: boolean }): void;
  registerStrategy(type: string, factory: (ctx: StrategyFactoryContext) => ContextStrategy, options?: { subagents?: 'compacting' }): void;
  registerModule(factory: (ctx: ModuleFactoryContext) => Module): void;
  registerWebRoute(path: string, handler: WebRouteHandler): void;
  /** Absent on a host that never selects a store without its index. */
  registerStoreCheck?(check: StoreCheck): void;
  /** Absent on a host that asks nothing before it makes its first session; the strategy then refuses at its start. */
  registerFirstStartCheck?(check: () => string | null): void;
  /** Absent on a host whose sessions all use the recipe's memory. */
  registerSessionMemory?(memory: SessionMemory): void;
  /** Absent on a host whose commands don't ask; the memory follows the conversation all the same. */
  registerBranchMemory?(memory: BranchMemory): void;
  /** Absent on a host whose /newtopic knows only context-manager's own reset, which Bundle Memory alone doesn't support. */
  registerTopicMemory?(memory: TopicMemory): void;
  /** Absent on a host whose service home takes no classes. */
  registerNoticeHomeClass?(kind: string, homeClass: NoticeHomeClass): void;
  /** Absent on a host that has no private provider attempts. */
  usePrivateProviderAttempts?(): PrivateProviderAttempts;
}
