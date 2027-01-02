import type { ContextLimits } from './context-limits.js';
import { FACTS_PREFIX, inFactsFolder, type Facts } from './facts.js';
import { inRulesFolder, RULES_PREFIX } from './rules-language.js';
import type { FactsOption } from './facts-read.js';
import { factsOnDisk, FactsKept } from './notes-scope.js';
import type { StandingWindow } from './types.js';
import type { V1TimelineReadSource } from './timeline-read.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { writableMemoryId, type ReviewMemory } from './okfy.js';
import type { Sequence, StoredMessage } from '@animalabs/context-manager';
import { requestOriginOf } from '@animalabs/agent-framework';
import type { Membrane, MembraneConfig, NormalizedRequest } from '@animalabs/membrane';
import type { BranchMemory, EndedTopic, TopicEnd, ProviderRoute, ProviderRouteSpec } from './host-api.js';
import type { CompileRead, PrivateMainRoundOpener } from './native-review.js';
import type { ReviewWriteTrigger } from './write-origin.js';
import type { PrivateTailCompactor } from './review-compaction.js';
import type { PublicationJournal } from './publication-journal.js';
import type {
  DnaInUse,
  BundleGenerationRecord,
  CoreSnapshot,
  DnaVerificationResult,
  PendingGeneration,
  ResolvedBundleMemoryConfig,
  ReviewWriteHoldReason,
  ReviewWriterIdentity,
} from './types.js';
import { DEFAULT_ROLLOVER_ALERT_KIND } from './types.js';
import type { NativeReviewFailureCode } from './review-runner.js';
import { BundleStore, coreTextBytes, withoutCorePage } from './bundle-store.js';
import { verifiedDna } from './dna-in-use.js';
import type { AgentNote } from './memory-edits.js';
import { GUIDE_CORE } from './guides.js';
import {
  REVIEW_PASS_FAILED_CLEAR_KIND,
  REVIEW_PASS_FAILED_KIND,
  reviewPassCategory,
  reviewPassText,
  type ReviewPassCategory,
  type ReviewWriteSettlement,
} from './notices/review-pass-notice.js';
import { REVIEW_EVIDENCE_INCOMPLETE_KIND, reviewEvidenceText } from './notices/review-evidence-notice.js';
import { LATE_BUDGET_UNKNOWN, LATE_ROUTE_FAILED } from './late-budget.js';
import { currentPrivateProviderAttempt } from './host-private-attempts.js';
import { DEFAULT_REVIEW_PROMPTS, hostText, ReviewPrompts } from './review-prompts.js';
import { IDLE_REVIEW_INSTRUCTIONS, REVIEW_INSTRUCTIONS, TIMELINE_RECORD_INSTRUCTIONS } from './memory-words.js';

export const DEFAULT_REVIEW_WRITE_ALERT_KIND = 'bundle-review-write-uncertain';
/** A fixed lowercase stage token (a native pass's failure detail or correction code). */
const NATIVE_STAGE_TOKEN = /^[a-z][a-z0-9-]{0,63}$/;
/** The refusals a pass corrected (ReviewProgress.corrections), comma-separated: a code, or a code with its field and size. */
const CORRECTION_LABELS = /^(?:[a-z][a-z0-9-]{0,63}(?:\/[A-Za-z0-9[\].:>-]{1,64})?(?:,(?!$)|$))+$/;
export const correctionLabels = (value: string | undefined): string | undefined =>
  value !== undefined && CORRECTION_LABELS.test(value) ? value : undefined;

export type NativeReviewPassCode =
  | NativeReviewFailureCode
  | 'credited'
  | 'withdrawn'
  | 'round-exceeds-ceiling'
  | 'credit-unproven'
  | 'write-unconfirmed'
  | 'write-incomplete'
  | 'credit-revalidation-refused'
  | 'persistence-failed'
  | 'pass-failed'
  | 'internal-failure';

/**
 * What a native pass's outcome line may name beside its code: fixed tokens
 * and bounded counts only (never provider text, an error message or content).
 */
export interface NativeReviewPassStage {
  /** The pass's local ordinal in this process. */
  pass?: number;
  detail?: string;
  round?: number;
  /** How the failed round's private stream ended (privateRoundFailureCause). */
  cause?: string;
  correction?: string;
  /** A credited no_change: concepts whose latest read in the pass was cut at the show cap (incompleteEvidence). */
  truncatedReads?: number;
}

/** A non-negative safe integer, else undefined. */
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The outcome line's fields after code: `detail=... round=... pass=... cause=... correction=...`. */
export function nativeReviewPassSuffix(stage: NativeReviewPassStage): string {
  const token = (value: string | undefined) => value !== undefined && NATIVE_STAGE_TOKEN.test(value) ? value : undefined;
  const detail = token(stage.detail);
  const correction = correctionLabels(stage.correction);
  const cause = token(stage.cause);
  const round = stage.round !== undefined && Number.isSafeInteger(stage.round) && stage.round > 0 ? stage.round : undefined;
  const pass = stage.pass !== undefined && Number.isSafeInteger(stage.pass) && stage.pass > 0 ? stage.pass : undefined;
  const parts: string[] = [];
  if (detail) parts.push(`detail=${detail}`);
  if (round) parts.push(`round=${round}`);
  if (pass) parts.push(`pass=${pass}`);
  if (cause) parts.push(`cause=${cause}`);
  if (correction) parts.push(`correction=${correction}`);
  const truncatedReads = count(stage.truncatedReads);
  if (truncatedReads) parts.push(`truncated-reads=${truncatedReads}`);
  return parts.map((p) => ` ${p}`).join('');
}

export interface UnreconciledReviewWrite {
  readonly conceptId: string;
  readonly operationId?: string;
  readonly activeGeneration: `gen.${number}`;
  readonly reviewedThroughSequence: Sequence;
  readonly anchor?: Sequence;
  /**
   * True when a durable write journal backs this stop: it survives a restart
   * and is cleared only by explicit reconciliation. Absent: in-memory only.
   */
  readonly durable?: true;
  readonly cause?: ReviewWriteHoldReason;
  /**
   * gitPublication: the Host itself holds Review for this (a code of the
   * strategy's), no write of a plan is in doubt. Only such a stop is lifted
   * without a plan's evidence, and only its `bundle-publication-held` notice speaks of it.
   */
  readonly publication?: string;
}

export type OpsNotifier = (
  kind: string,
  agentName: string,
  message: string,
  data?: Record<string, unknown>,
) => void;

export type V1HeldTurn =
  | { kind: 'none' | 'other' | 'unknown' }
  | { kind: 'initial'; same: () => boolean; rows: readonly string[] };

/**
 * nativeReview.v1GapReview: where a late Review's request goes.
 * `agent`: nothing was configured, the agent's own Membrane and model.
 * `own`: the route the Host built for v1GapReviewProvider / v1GapReviewModel.
 * `unavailable`: a route was configured and is not there. The agent's own Membrane and model stand in for it.
 */
export type LateReviewRoute =
  | { kind: 'agent' }
  | { kind: 'own'; provider: string; model: string; membrane: Membrane; /** It sends through the agent's own adapter. */ ownAdapter?: true }
  | { kind: 'unavailable'; provider: string; code: string };

/** The route the configuration asks for, opened through the Host (ModuleFactoryContext.providerRoute). */
export function resolveLateReviewRoute(
  cfg: { v1GapReviewModel?: string; v1GapReviewProvider?: string },
  open: ((spec: ProviderRouteSpec) => ProviderRoute) | undefined,
): LateReviewRoute {
  if (cfg.v1GapReviewProvider === undefined && cfg.v1GapReviewModel === undefined) return { kind: 'agent' };
  const named = cfg.v1GapReviewProvider ?? 'the agent\'s provider';
  if (!open) return { kind: 'unavailable', provider: named, code: 'host-opens-no-route' };
  let route: ProviderRoute;
  try {
    route = open({
      ...(cfg.v1GapReviewProvider !== undefined ? { provider: cfg.v1GapReviewProvider } : {}),
      ...(cfg.v1GapReviewModel !== undefined ? { model: cfg.v1GapReviewModel } : {}),
    });
  } catch {
    return { kind: 'unavailable', provider: named, code: 'route-not-built' };
  }
  return route.ok
    ? { kind: 'own', provider: route.provider, model: route.model, membrane: route.membrane, ...(route.ownAdapter ? { ownAdapter: true as const } : {}) }
    : { kind: 'unavailable', provider: route.provider, code: route.code };
}

export interface BundleRuntimeHooks {
  isHostQuiesced?: () => boolean;
  isTurnActiveOrParked?: () => boolean;
  /**
   * nativeReview.v1HandoffWake: true while the resident has a turn alive, a wake parked on admission or a
   * request waiting to start, or the host is quiesced (AF `getHostModeStatus`). Then an ordinary wake is on
   * its way and the Host adds none. Absent, or failing: taken as true.
   */
  isWakeWaiting?: () => boolean;
  /**
   * nativeReview.v1HandoffWake: hand the module the wake of the move credited through `through`. True when
   * the framework took the event; the row is stored and the turn requested when the module is given it.
   * Absent: the Host cannot wake, and the caller is told so.
   */
  askHandoffWake?: (through: Sequence) => boolean;
  /**
   * Queue again the wake of the resident's stored message `id`, which went with the process that held it (AF
   * `wakeForStoredMessage`): true when a turn was asked for. Absent, as with an AF without it: the message is answered
   * when the next one comes.
   */
  wakeStoredMessage?: (id: string) => boolean;
  /**
   * AF's own account of the resident's turn waiting in a budget hold
   * (`getBudgetHoldWitness`). `none`: no turn waits there. `initial`: AF
   * recorded the hold as an initial ordinary start refused at the admission
   * (`initialAssembledWakeRows` is a list) with no own rows; `same` says
   * whether that very hold still stands, `rows` which stored messages woke
   * it, as far as AF knows them. `other`: any other waiting turn (a
   * continuation, a retry, a re-hold, a start refused at its compile): AF
   * gives no positive account that it sent nothing, and empty own rows are
   * not one. `unknown`: AF cannot say.
   */
  heldTurn?: () => V1HeldTurn;
  /**
   * AF's account of what the resident has read (`getAnsweredWatermark`): the answer says of one stored message whether no
   * request that was answered carried it. Null, or false for a message: AF cannot say. AF keeps none across a restart.
   */
  unreadMessages?: () => ((message: Pick<StoredMessage, 'id' | 'sequence'>) => boolean) | null;
  /**
   * End the resident's turn that waits in a budget hold (AF `abortInference`): true when AF names that
   * hold, no turn was alive or parked on admission, AF says it stopped a turn and that hold no longer
   * stands. Never stops a turn that runs, and nothing at all without AF's account of the hold. Nothing
   * stored is changed by it. Absent: the Host cannot end a turn, and the caller is told so.
   */
  endHeldTurn?: (reason: string) => boolean;
  getUsableBudgetTokens?: () => number | null;
  /** The context budget the agent set for itself, where it is in force and is not the recipe's; else null. */
  getOwnContextBudgetTokens?: () => number | null;
  /** Put the recipe's context budget in force in place of the agent's own, and tell the agent `note`: true when it is. */
  giveUpOwnContextBudget?: (note: string) => boolean;
  /** The agent's configured context limit (AF `contextBudgetTokens`), or null when unknown. */
  getConfiguredContextLimitTokens?: () => number | null;
  /**
   * Native Review prototype: open a private pass on the resident's own main
   * inference round (AF companion `openPrivateMainRound`): a non-committing
   * compile of the current stored context, assembled once by the assembly an
   * ordinary start uses (not guaranteed equal to the next ordinary request:
   * a due clock row, a pending fold/compression commit or trigger-specific
   * options can differ), and a `send` through the shared round opener. Absent on an AF
   * without that seam: the native pass then declines (no preview stand-in).
   */
  openPrivateMainRound?: PrivateMainRoundOpener;
  /**
   * nativeReview.compaction: AF compactPrivateTail and context-manager compactTranscript, when the installed
   * packages have both (detectPrivateTailCompactor). Absent or null: no pass folds its tail.
   */
  privateTailCompactor?: PrivateTailCompactor | null;
}

/** `notes`: what stands for the window's messages before the span (window-compaction.ts), each a message of its own before it. */
export interface ReviewAssemblySource { readonly startSequence: Sequence; readonly endSequence: Sequence; readonly notes?: readonly string[] }

/**
 * One native Review request assembly (BundleMemoryCoordinator.withReviewAssembly).
 * `source`: the bounded stored span its dry-run select is served, or null
 * when the request is the whole active window as ordinarily selected.
 */
export interface ReviewAssemblyScope {
  readonly source: ReviewAssemblySource | null;
  /** False once the assembly has settled: a scope is never used after its own operation. */
  open: boolean;
  /** Dry-run selects served the bounded source inside this assembly. */
  selects: number;
  /**
   * Every dry-run select inside this assembly, bounded or not: what it read
   * (CompileRead, digests only). Exactly one is the opening's own compile;
   * any other number names no single compile.
   */
  readonly reads: CompileRead[];
  /** What the assembled request holds before the window, in tokens (ContextBesideMemory). */
  leadTokens: number;
}

/**
 * The memory pack of the system text: the DNA under its heading (prompts.dnaPreamble), then the core files under
 * theirs (prompts.corePreamble, which a recipe may have name the generation, {tag}), each file under "## core/<path>.md".
 * A bundle without DNA has no heading of it either: the pack then opens with corePreamble.
 */
function renderPack(dna: string, tag: string, core: string, p: ReviewPrompts): string {
  return (dna ? renderPackDna(dna, p) + '\n' : '') + p.text('corePreamble', { tag }) + '\n\n' + core;
}

/** The system text of a request as it is handed to the adapter. */
function systemTextOf(raw: unknown): string {
  const system = (raw as { system?: unknown } | null | undefined)?.system;
  const text: unknown = Array.isArray(system) ? system.map(b => b?.type === 'text' ? b.text : '\0').join('') : system;
  return typeof text === 'string' ? text : '';
}

function renderPackDna(dna: string, p: ReviewPrompts): string {
  return p.text('dnaPreamble') + '\n\n' + dna;
}

/**
 * What every pack of this memory holds, whatever its generation: the DNA under its heading, or without DNA the text over the core,
 * in the parts around the generation's tag. A formatted request that does not open with the first carries no verified pack.
 */
function packMarks(dna: string, p: ReviewPrompts): string[] {
  return (dna ? [renderPackDna(dna, p)] : p.text('corePreamble', { tag: '\0' }).split('\0')).map(part => part.trim());
}

/** How an agent of the Host has the memory (BundleMemoryModule.packKindOf): as its owner, as a fork that reads the same pack, or not at all. */
export type PackKind = 'own' | 'fork' | 'none' | 'unknown';

/**
 * Shared state bridge between BundleMemoryModule (gatherContext / ops alerts)
 * and BundleMemoryStrategy (fail-closed select / rollover / Memory Review).
 */
export class BundleMemoryCoordinator {
  readonly config: ResolvedBundleMemoryConfig;
  readonly store: BundleStore;
  /** Whose memory this is, as the module tells it from the framework's registry. */
  packKindOf: (agentName: string) => PackKind = () => 'own';
  /** Opens a fresh private Review client (bound by the module); used only to reopen after a writer drain. */
  reviewOpener?: () => Promise<ReviewMemory>;
  /** gitPublication: the open store's attempts, and the strategy's settling of them (both bound by the strategy). */
  publications: PublicationJournal | null = null;
  releasePublications: (() => Promise<void>) | null = null;
  /** gitPublication: the memory at a branch move of the conversation, for the operator's commands (bound by the strategy). */
  branchMemory: BranchMemory | null = null;
  /** `/newtopic` (TopicMemory.end), bound by the strategy. */
  endTopic: ((topic: EndedTopic) => Promise<TopicEnd>) | null = null;
  /** gitPublication: what in the memory ledger stands against a write that is about to be sent, or null (bound by the strategy). */
  ledgerBeforeWrite: (() => Promise<string | null>) | null = null;
  /** Whether the agent has `history--search` (offersHistorySearch, set at tool isolation): the notes that open a window then name it. */
  historySearchAvailable = false;
  /** The agent's time zone (`agent.timezone`, or the machine's), set when the extension is loaded. */
  timeZone = 'UTC';
  /** The recipe's agent.retry, for the private Review rounds (privateRoundRetrySettings). */
  reviewRetry: MembraneConfig['retry'];
  /** The recipe's soft and hard limit (set at tool isolation), or null where it names none. */
  contextLimits: ContextLimits | null = null;
  /** The agent's older messages are folded into summaries (with-summaries.ts), each written by a request of the agent's own. */
  foldsIntoSummaries = false;
  /** The strategy's: a turn of the agent has ended, here because the provider refused its request as too long (`tooLong`). */
  onTurnEnded: ((tooLong: boolean) => void) | null = null;
  /** The recipe's agent.contextBudgetTokens (set at tool isolation), for the first start, which has no framework yet to ask. */
  recipeContextTokens?: number;
  /** The recipe's agent.maxTokens (set at tool isolation), for the same start. */
  recipeReplyTokens?: number;
  /** The extension's config as the recipe has it, for the checks of a context budget that the agent sets (own-budget.ts). */
  recipeConfig?: Record<string, unknown>;
  /**
   * The recipe's provider (set at tool isolation): the route a provider reading belongs to, and which form of a
   * request the wire carries (request-prefix.ts). While unknown, no reading is used.
   */
  provider?: string;
  /**
   * Random identity of this running Host instance, never persisted except
   * inside a plan's journal. A journal naming another one was written by an
   * instance (an earlier process) that no longer holds its writer.
   */
  private readonly writerHostId: string = randomUUID();
  private reviewMemoryValue?: ReviewMemory;
  private reviewWriterEpoch = 0;
  /** Epochs whose client close resolved: AF's verdict that the writer process exited. */
  private readonly reapedReviewWriterEpochs = new Set<number>();
  /** Clients detached without that verdict; closeReviewWriter() retries them. */
  private unreapedReviewWriters: Array<{ epoch: number; memory: ReviewMemory }> = [];
  private readonly logNativeReviewPass = process.env.CONNECTOME_NATIVE_REVIEW_OUTCOME === '1';

  private dnaResult: DnaVerificationResult = {
    ok: false,
    code: 'missing',
    reason: 'verified DNA has not been loaded yet',
  };
  private diskCoreAlertActive = false;
  private formattedDnaAlertActive = false;
  private packAlertActive = false;
  private dnaAlertActive = false;
  private lastDnaAlertReason: string | null = null;

  private generationDnaSha?: string;
  /** gitPublication: the DNA of the window, as the strategy installed it, and the text of each that this process had in use (assertDna). */
  private dnaInUse: DnaInUse | null = null;
  private readonly dnaTexts = new Map<string, string>();
  /** gitPublication, as a window is about to open: takes up what was committed since the last look (bound by the strategy). */
  takeCommitted: (() => void) | null = null;
  /** What was to be said before a sink was bound. */
  private early: Array<{ kind: string; message: string; data?: Record<string, unknown> }> = [];
  private gatheredPending: PendingGeneration | null = null;
  /**
   * The native Review request assembly an asynchronous call chain belongs to
   * (see withReviewAssembly). Carried by the chain itself, never by a field
   * of this object: an ordinary turn, wake or preview running at the same
   * time is not inside it.
   */
  private readonly reviewAssemblies = new AsyncLocalStorage<ReviewAssemblyScope>();
  private activeCore: CoreSnapshot = { text: '', sha256: '', files: [] };
  private activeGeneration: BundleGenerationRecord = {
    gen: 0,
    tag: 'gen.0',
    gitCommit: null,
    coreSha256: '',
    reviewedThroughSequence: 0,
    activatedAt: 0,
    provenanceCount: 0,
  };
  private pendingGeneration: PendingGeneration | null = null;

  private ordinaryTurnsPaused = false;
  private pauseReason: string | null = null;
  private rolloverAlertActive = false;
  private reviewInFlight = false;
  private unreconciledWrite: UnreconciledReviewWrite | null = null;
  /** Failure categories raised since the last credited native pass (at most one notice per category). */
  private readonly nativePassFailures = new Set<ReviewPassCategory>();
  /** The stop's one notice has not reached a bound sink yet (latched before the runtime was bound). */
  private unreconciledNoticeDue = false;

  private notifyOpsFn: OpsNotifier | null = null;
  private agentName = 'agent';
  private runtimeHooks: BundleRuntimeHooks = {};
  private stopped = false;
  private willRolloverFn: (() => boolean) | null = null;
  private standingWindowFn: (() => StandingWindow) | null = null;
  private pausedPackDecisionFn: (() => boolean | null) | null = null;
  private ordinaryRequestFn: ((raw: unknown, normalized?: NormalizedRequest) => void) | null = null;
  private timelineReaderFn: (() => V1TimelineReadSource | null) | null = null;
  private handoffWakeTakerFn: ((through: Sequence) => boolean) | null = null;
  private lateRoute: LateReviewRoute | null = null;
  private readonly lateRouteNoticesSent = new Set<string>();

  constructor(config: ResolvedBundleMemoryConfig) {
    this.config = config;
    this.store = new BundleStore(config);
    // Keys only: the recipe's texts themselves stay out of the log.
    const own = Object.entries(config.prompts ?? {}).filter(([key, text]) => text !== hostText(key) && text !== hostText(key, true)).map(([key]) => key).sort();
    if (own.length > 0) console.log(`[bundle-memory] Texts that the recipe words in its own way: ${own.join(', ')}`);
  }

  private reviewPromptsCache: { summaries: boolean; texts: ReviewPrompts } | undefined;

  /** The Review texts: the recipe's prompts over the Host's defaults. */
  /** The `facts` option as it runs, or undefined when it is off. */
  get facts(): FactsOption | undefined {
    return this.config.facts ? { timeZone: this.timeZone, ...(this.config.rules ? { rules: true as const } : {}) } : undefined;
  }
  private factsKept: FactsKept | null = null;
  /** The facts of the pages as they are on disk, with the `facts` option on. Throws where the notes cannot be read. */
  diskFacts(): Facts {
    if (this.factsKept?.option.timeZone !== this.timeZone) this.factsKept = new FactsKept(this.facts ?? { timeZone: this.timeZone });
    return factsOnDisk(this.config.bundlePath, this.factsKept!);
  }
  /** The pages of facts, and of rules with that option on, with a change that is not committed: somebody is at work on them, and OKFy writes on none of them. */
  changedFacts(): string[] {
    if (!this.config.gitPublication) return [];
    // The folder, and the pages of the type that stand elsewhere. A page that Git does not have yet is no less somebody's.
    const { pages, rules } = this.diskFacts();
    const at = [FACTS_PREFIX, ...(this.config.rules ? [RULES_PREFIX] : []), ...[...pages, ...rules].flatMap(({ id }) => (inFactsFolder(id) || inRulesFolder(id) ? [] : [`${id}.md`]))];
    return [['diff', '--name-only', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', 'HEAD'], ['ls-files', '--others', '-z']].flatMap(command => {
      const { status, stdout } = this.store.gitAnswer([...command, '--', ...at]);
      return status !== 0 ? [] : stdout.toString('utf8').split('\0').filter(path => path.endsWith('.md')).map(path => path.slice(0, -3));
    });
  }
  /** Whether a page is the Host's by the `facts` option: one in its folder, or of the type of facts as they were read last; so with `rules`. */
  isFactsPage(id: string): boolean {
    return this.config.facts === true && (inFactsFolder(id) || (this.config.rules === true && inRulesFolder(id)) || this.factsKept?.has(id) === true);
  }

  get reviewPrompts(): ReviewPrompts {
    if (this.reviewPromptsCache?.summaries !== this.foldsIntoSummaries) {
      const own = this.config.prompts ?? {};
      this.reviewPromptsCache = { summaries: this.foldsIntoSummaries,
        texts: this.config.prompts || this.foldsIntoSummaries ? new ReviewPrompts(own, this.foldsIntoSummaries) : DEFAULT_REVIEW_PROMPTS };
    }
    return this.reviewPromptsCache!.texts;
  }

  /** The guidance of the Reviews (memory-words.ts): the recipe's, and where it has none the Host's own, for what this memory does at all.
   *  A memory with neither a timeline nor summaries has none of the Host's: both wordings send the agent to one of the two. */
  get guidance(): { review?: string; record?: string; idle?: string } {
    const { readBeforeWrite, reviewInstructions, nativeReview: { pilotItinerary, v1Timeline, v1IdleReview, v1TimelineHandoffInstructions } } = this.config;
    const way = this.foldsIntoSummaries ? 'summaries' : v1Timeline ? 'timeline' : undefined;
    const review = reviewInstructions ?? (way && readBeforeWrite.enabled && !pilotItinerary ? REVIEW_INSTRUCTIONS[way] : undefined);
    const record = v1TimelineHandoffInstructions ?? (way === 'timeline' ? TIMELINE_RECORD_INSTRUCTIONS : undefined);
    const idle = v1IdleReview && (v1IdleReview.instructions ?? (way && IDLE_REVIEW_INSTRUCTIONS[way]));
    return {
      ...(review !== undefined ? { review } : {}), ...(record !== undefined ? { record } : {}), ...(idle !== undefined ? { idle } : {}),
    };
  }

  bindRuntime(agentName: string, notifyOps: OpsNotifier | null, hooks?: BundleRuntimeHooks): void {
    this.agentName = agentName;
    this.notifyOpsFn = notifyOps;
    if (hooks !== undefined) {
      this.runtimeHooks = hooks;
    }
    if (notifyOps) for (const { kind, message, data } of this.early.splice(0)) this.notify(kind, agentName, message, data);
    if (notifyOps && this.unreconciledNoticeDue && this.unreconciledWrite) {
      this.announceUnreconciledWrite(this.unreconciledWrite);
    }
  }

  /** The agent name the runtime bound this coordinator to. */
  getAgentName(): string {
    return this.agentName;
  }

  /** The private Review client (the only OKFy writer this Host owns), when one is open. */
  get reviewMemory(): ReviewMemory | undefined {
    return this.reviewMemoryValue;
  }

  set reviewMemory(memory: ReviewMemory | undefined) {
    const previous = this.reviewMemoryValue;
    if (previous === memory) return;
    // A client replaced or dropped without closeReviewWriter() has no exit verdict yet.
    if (previous) this.unreapedReviewWriters.push({ epoch: this.reviewWriterEpoch, memory: previous });
    this.reviewMemoryValue = memory;
    if (memory) this.reviewWriterEpoch++;
  }

  /** Identity of the open writer, recorded in a plan's journal before its first dispatch. */
  reviewWriterIdentity(): ReviewWriterIdentity | null {
    return this.reviewMemoryValue ? { host: this.writerHostId, epoch: this.reviewWriterEpoch } : null;
  }

  /**
   * Close the Review client and every earlier one not yet confirmed exited.
   * `ReviewMemory.close()` resolves only on the framework's verdict that the
   * child process exited (AF `McplServerConnection.close()`); a rejection
   * leaves that writer unreaped and this call rejects.
   */
  async closeReviewWriter(): Promise<void> {
    const current = this.reviewMemoryValue;
    if (current) {
      this.unreapedReviewWriters.push({ epoch: this.reviewWriterEpoch, memory: current });
      this.reviewMemoryValue = undefined;
    }
    let failure: unknown;
    let failed = false;
    for (const held of [...this.unreapedReviewWriters]) {
      try {
        await held.memory.close();
        this.reapedReviewWriterEpochs.add(held.epoch);
        this.unreapedReviewWriters = this.unreapedReviewWriters.filter(other => other !== held);
      } catch (err) {
        if (!failed) failure = err;
        failed = true;
      }
    }
    if (failed) throw failure;
  }

  /**
   * True only for a writer this very Host process launched and whose exit
   * the framework confirmed. A writer of another Host process (an earlier
   * run) can never be proven exited here.
   */
  isReviewWriterReaped(writer: ReviewWriterIdentity): boolean {
    return writer.host === this.writerHostId && this.reapedReviewWriterEpochs.has(writer.epoch);
  }

  isOwnReviewWriter(writer: ReviewWriterIdentity): boolean {
    return writer.host === this.writerHostId && Number.isSafeInteger(writer.epoch) &&
      writer.epoch >= 1 && writer.epoch <= this.reviewWriterEpoch;
  }

  /** Open a fresh Review client after a drain. False when none was opened (stopped, no opener, one open, or one unreaped). */
  async reopenReviewWriter(): Promise<boolean> {
    if (this.stopped || this.reviewMemoryValue || !this.reviewOpener || this.unreapedReviewWriters.length > 0) return false;
    const opened = await this.reviewOpener();
    if (this.stopped || this.reviewMemoryValue) {
      await opened.close();
      return false;
    }
    this.reviewMemory = opened;
    return true;
  }

  setStopped(stopped: boolean): void {
    this.stopped = stopped;
  }

  isStopped(): boolean {
    return this.stopped;
  }

  isHostQuiesced(): boolean {
    return this.runtimeHooks.isHostQuiesced?.() === true;
  }

  isTurnActiveOrParked(): boolean {
    return this.runtimeHooks.isTurnActiveOrParked?.() === true;
  }

  /** BundleRuntimeHooks.isWakeWaiting; true without the hook or when it fails. */
  isWakeWaiting(): boolean {
    try {
      return this.runtimeHooks.isWakeWaiting?.() !== false;
    } catch {
      return true;
    }
  }

  /** BundleRuntimeHooks.askHandoffWake; false without the hook or when it fails. */
  askHandoffWake(through: Sequence): boolean {
    try {
      return this.runtimeHooks.askHandoffWake?.(through) === true;
    } catch {
      return false;
    }
  }

  /**
   * nativeReview.v1HandoffWake: the bound strategy's answer to "is this the wake you asked for, not yet
   * taken?". The module stores a row only on a yes, and a yes is given once.
   */
  bindHandoffWakeTaker(fn: ((through: Sequence) => boolean) | null): void {
    this.handoffWakeTakerFn = fn;
  }

  takeHandoffWake(through: Sequence): boolean {
    try {
      return this.handoffWakeTakerFn?.(through) === true;
    } catch {
      return false;
    }
  }

  /** BundleRuntimeHooks.wakeStoredMessage; false without the hook or when it fails. */
  wakeStoredMessage(id: string): boolean {
    try {
      return this.runtimeHooks.wakeStoredMessage?.(id) === true;
    } catch {
      return false;
    }
  }

  /** BundleRuntimeHooks.endHeldTurn; false without the hook or when it fails. */
  endHeldTurn(reason: string): boolean {
    try {
      return this.runtimeHooks.endHeldTurn?.(reason) === true;
    } catch {
      return false;
    }
  }

  /** BundleRuntimeHooks.heldTurn; `unknown` without the hook or when it fails. */
  heldTurn(): V1HeldTurn {
    try {
      return this.runtimeHooks.heldTurn?.() ?? { kind: 'unknown' };
    } catch {
      return { kind: 'unknown' };
    }
  }

  /** BundleRuntimeHooks.unreadMessages; null without the hook or when it fails. */
  unreadMessages(): ((message: Pick<StoredMessage, 'id' | 'sequence'>) => boolean) | null {
    try {
      return this.runtimeHooks.unreadMessages?.() ?? null;
    } catch {
      return null;
    }
  }

  /** How far the agent's own budget, set before its person set a lower hard limit, is over that limit: until it is given up nothing counts it. */
  private overHardLimit(): number {
    const live = this.runtimeHooks.getConfiguredContextLimitTokens?.() ?? null;
    return this.contextLimits === null || live === null ? 0 : Math.max(0, live - this.contextLimits.hard);
  }

  getUsableBudgetTokens(): number | null {
    const usable = this.runtimeHooks.getUsableBudgetTokens?.() ?? null;
    return usable === null ? null : Math.max(0, usable - this.overHardLimit());
  }

  getOwnContextBudgetTokens(): number | null {
    return this.runtimeHooks.getOwnContextBudgetTokens?.() ?? null;
  }

  giveUpOwnContextBudget(note: string): boolean {
    return this.runtimeHooks.giveUpOwnContextBudget?.(note) === true;
  }

  getConfiguredContextLimitTokens(): number | null {
    const value = this.runtimeHooks.getConfiguredContextLimitTokens?.() ?? null;
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value - this.overHardLimit() : null;
  }

  /** Null when no shared private main-round opener is bound (no framework yet, or an AF without the seam). */
  get privateMainRoundOpener(): PrivateMainRoundOpener | null {
    return this.runtimeHooks.openPrivateMainRound ?? null;
  }

  /** Null when the installed packages cannot fold a private tail (nativeReview.compaction stays off). */
  get privateTailCompactor(): PrivateTailCompactor | null {
    return this.runtimeHooks.privateTailCompactor ?? null;
  }

  /** Bounded ops notice through the bound framework sink (ops:alert trace, failures.log, webhook). */
  notice(kind: string, message: string, data?: Record<string, unknown>): void {
    this.notify(kind, this.agentName, message, data);
  }

  /** As `notice`, also on the Host's log, and kept for the sink where none is bound yet (a start reads the memory before that). */
  tell(kind: string, message: string, data?: Record<string, unknown>): void {
    console.warn(`[bundle-memory] ${message}`);
    if (this.notifyOpsFn) this.notify(kind, this.agentName, message, data);
    else this.early.push({ kind, message, ...(data ? { data } : {}) });
  }

  /** What the agent is to be told of its memory (memory-edits.ts), until the module stores it. */
  readonly agentNotes: AgentNote[] = [];
  /** The committed DNA that can't be used, as the last look found it: the module has the agent told of it in each window. */
  dnaFaultNote: AgentNote | null = null;
  /** Where the window of this conversation begins, from the bound strategy. */
  windowStart: (() => Sequence) | null = null;
  /** Asks the module to store them. */
  askNotes: (() => void) | null = null;

  /** One message for the agent itself, which then tells its person; `about` names the thing, and of one thing it is told once. */
  tellAgent(about: string, text: string): void {
    this.agentNotes.push({ about: [about], text });
    this.askNotes?.();
  }

  /**
   * The settled outcome of one native pass. Optional stderr log
   * (CONNECTOME_NATIVE_REVIEW_OUTCOME=1) of every code; otherwise only a
   * real pass failure is reported, as one bounded fixed-text ops notice per
   * failure category until a later native pass is credited (which clears it).
   * Not reported here: withdrawals (yielding to ordinary work), and outcomes
   * already reported by their own notice (budget block, unproven credit,
   * uncertain write). A credited no_change whose latest read of some
   * requested concepts was truncated (`stage.truncatedReads`) is named once,
   * on the Host log and as its own fixed-text notice (counts only:
   * notices/review-evidence-notice.ts). Not a provider event or Chronicle
   * write; not persisted.
   */
  recordNativeReviewPass(
    code: NativeReviewPassCode,
    pressureRecovery = false,
    stage: NativeReviewPassStage = {},
    trigger?: ReviewWriteTrigger,
  ): void {
    const detail = stage.detail !== undefined && NATIVE_STAGE_TOKEN.test(stage.detail) ? stage.detail : undefined;
    const suffix = nativeReviewPassSuffix(stage);
    if (this.logNativeReviewPass) {
      try {
        process.stderr.write(`[bundle-memory] native-review-outcome=${code}${suffix}\n`);
      } catch {
        // The diagnostic must not change an application result.
      }
    } else if (reviewPassCategory(code) !== null) {
      // The Host log always names a failed pass's fixed stage (codes only).
      try {
        console.warn(`[bundle-memory] native review pass failed: ${code}${suffix}`);
      } catch {
        // The log must not change an application result.
      }
    } else if (code === 'credited' && count(stage.truncatedReads)) {
      // A credited no_change on incomplete evidence: counts only, no concept ID or content.
      try {
        console.warn(`[bundle-memory] native review pass credited no change with incomplete evidence:${suffix}`);
      } catch {
        // The log must not change an application result.
      }
    } else if (code === 'withdrawn' && stage.cause !== undefined) {
      // A withdrawal that cut a private round's stream: the Host closed that
      // downlink itself (fixed tokens only), so it is named beside a failure.
      try {
        console.warn(`[bundle-memory] native review pass withdrawn:${suffix}`);
      } catch {
        // The log must not change an application result.
      }
    }
    try {
      this.reportNativeReviewPass(code, pressureRecovery, detail, trigger);
    } catch {
      // Reporting must not change an application result.
    }
    const truncatedReads = count(stage.truncatedReads);
    if (code === 'credited' && truncatedReads) {
      try {
        const rbw = this.config.readBeforeWrite;
        const pass = stage.pass !== undefined && Number.isSafeInteger(stage.pass) && stage.pass > 0 ? stage.pass : undefined;
        const data = {
          truncatedReads,
          ...(rbw.enabled ? { maxShowChars: rbw.maxShowChars } : {}),
          ...(pass !== undefined ? { pass } : {}),
        };
        this.notify(REVIEW_EVIDENCE_INCOMPLETE_KIND, this.agentName, reviewEvidenceText(data), data);
      } catch {
        // Reporting must not change an application result.
      }
    }
  }

  /** Opt-in (CONNECTOME_NATIVE_REVIEW_OUTCOME=1) per-round private diagnostic: see nativeReviewRoundDiagnosticLine. */
  get nativeRoundDiagnosticsEnabled(): boolean {
    return this.logNativeReviewPass;
  }

  /**
   * One opt-in per-round diagnostic line (nativeReviewRoundDiagnosticLine) to
   * this process's stderr only: never an ops notice, a Home post, an
   * operator-log entry or a Chronicle write.
   */
  recordNativeReviewRoundDiagnostic(line: string): void {
    if (!this.logNativeReviewPass) return;
    try {
      process.stderr.write(`${line.replace(/[\r\n]+/g, ' ')}\n`);
    } catch {
      // The diagnostic must not change an application result.
    }
  }

  private reportNativeReviewPass(code: NativeReviewPassCode, pressureRecovery: boolean, detail?: string, trigger?: ReviewWriteTrigger): void {
    if (code === 'credited') {
      if (this.nativePassFailures.size === 0) return;
      this.nativePassFailures.clear();
      this.notify(REVIEW_PASS_FAILED_CLEAR_KIND, this.agentName, 'A later Native Memory Review pass was credited');
      return;
    }
    const category = reviewPassCategory(code);
    // An ambiguous write has its own reconciliation notice; a second, mirrored one is not raised.
    if (category === null || this.unreconciledWrite !== null || this.nativePassFailures.has(category)) return;
    this.nativePassFailures.add(category);
    const data = { code, category, ...(detail ? { detail } : {}), ...(trigger && trigger !== 'unknown' ? { trigger } : {}), ...(pressureRecovery ? { pressureRecovery: true as const } : {}) };
    this.notify(REVIEW_PASS_FAILED_KIND, this.agentName, reviewPassText({ outcome: 'failed', ...data }), data);
  }

  /**
   * What an exception said during a reconciliation: one bounded printable
   * line on this process's stderr. Never an ops notice, an operator-log
   * entry, a socket reply or a Chronicle write.
   */
  recordReconcileDiagnostic(code: string, err: unknown): void {
    try {
      const detail = (err instanceof Error ? err.message : String(err)).replace(/[^\x20-\x7e]+/g, ' ').slice(0, 240);
      process.stderr.write(`[bundle-memory] reconcile-diagnostic code=${code} detail=${detail}\n`);
    } catch {
      // The diagnostic must not change a reconciliation result.
    }
  }

  /**
   * While ordinary turns are paused, the exact pending pack decision when the
   * strategy can give one (a due v1 window start), or null for the ordinary
   * paused rule (gather the pending pack).
   */
  bindPausedPackDecision(fn: (() => boolean | null) | null): void {
    this.pausedPackDecisionFn = fn;
  }

  /**
   * The strategy's observer of an ordinary provider request that passed
   * assertProviderPack, so one that goes to transport next (a private Review
   * round is not reported): the request as handed to the adapter, and as
   * assembled where the guard was given it.
   */
  bindOrdinaryRequestObserver(fn: ((raw: unknown, normalized?: NormalizedRequest) => void) | null): void {
    this.ordinaryRequestFn = fn;
  }

  /**
   * nativeReview.v1TimelineTool: the bound strategy's read of its own timeline, for the module's tool. The
   * tool has no other way to a timeline: what it shows is what this returns.
   */
  bindTimelineReader(fn: (() => V1TimelineReadSource | null) | null): void {
    this.timelineReaderFn = fn;
  }

  /** The bound strategy's timeline, or null when there is none to read. */
  readTimeline(): V1TimelineReadSource | null {
    return this.timelineReaderFn?.() ?? null;
  }

  /** nativeReview.v1GapReview: the route the extension resolved at start (resolveLateReviewRoute). */
  bindLateReviewRoute(route: LateReviewRoute): void {
    this.lateRoute = route;
  }

  /** nativeReview.v1GapReview: where a late Review's request goes, as configured. A configured route that nobody bound is unavailable. */
  lateReviewRoute(): LateReviewRoute {
    if (this.lateRoute) return this.lateRoute;
    return resolveLateReviewRoute(this.config.nativeReview, undefined);
  }

  /**
   * The route configured for Gap Reviews cannot be used (`code`), and the agent's own model does them. One notice per
   * process and code. Fixed words and codes only.
   */
  reportLateReviewByAgentModel(provider: string, code: string): void {
    if (this.lateRouteNoticesSent.has(code)) return;
    this.lateRouteNoticesSent.add(code);
    const message = `Gap Reviews go by the agent's own model: the route configured for them (${provider}) cannot be used (${code}).` +
      (code === LATE_BUDGET_UNKNOWN ? ' Its context window is not known: set nativeReview.v1GapReviewCeilingTokens to a size it accepts.' : '') +
      (code === LATE_ROUTE_FAILED ? ' It is asked again in a day.' : '');
    console.warn(`[bundle-memory] ${message}`);
    this.notify('bundle-late-review-route-unavailable', this.agentName, message, { provider, code });
  }

  /** One notice per process: nothing says how large a request the agent's own model takes, so no Gap Review is sent. */
  reportLateReviewBudgetUnknown(): void {
    if (this.lateRouteNoticesSent.has('agent')) return;
    this.lateRouteNoticesSent.add('agent');
    const message = `Gap Review waits: the agent has no context limit (contextBudgetTokens), and the window of its model is not known (${LATE_BUDGET_UNKNOWN}). ` +
      'The gaps, and Timeline records that are missing, stay pending; nothing was sent.';
    console.warn(`[bundle-memory] ${message}`);
    this.notify('bundle-late-review-route-unavailable', this.agentName, message, { provider: 'agent', code: LATE_BUDGET_UNKNOWN });
  }

  /** The bound strategy's window as it stands, for a fork of the agent (MemoryForkStrategy). */
  bindStandingWindow(fn: (() => StandingWindow) | null): void {
    this.standingWindowFn = fn;
  }

  standingWindow(): StandingWindow {
    if (!this.standingWindowFn) throw new Error('bundle-memory: a fork needs the running conversation of the agent, and there is none');
    return this.standingWindowFn();
  }

  bindRolloverPredictor(fn: (() => boolean) | null): void {
    this.willRolloverFn = fn;
  }

  /**
   * Reload and verify protected DNA from disk. Emits ops alert on failure
   * (deduplicated per reason) and emits `-clear` on recovery.
   * Under gitPublication nothing is read and nothing fails: it is the DNA of the window, from the memory state.
   */
  refreshAndVerifyDna(agentName?: string): DnaVerificationResult {
    if (this.config.gitPublication) return this.dnaResult;
    const targetAgent = agentName ?? this.agentName;
    const result = this.store.loadVerifiedDna();
    this.dnaResult = result;

    if (!result.ok) {
      if (!this.dnaAlertActive || this.lastDnaAlertReason !== result.reason) {
        this.dnaAlertActive = true;
        this.lastDnaAlertReason = result.reason;
        this.notify(
          this.config.dnaAlertKind,
          targetAgent,
          `Ordinary inference blocked: verified DNA could not be loaded (${result.code}: ${result.reason})`,
          { code: result.code, dnaPath: 'dna' },
        );
      }
      return result;
    }

    if (this.dnaAlertActive) {
      this.dnaAlertActive = false;
      this.lastDnaAlertReason = null;
      this.notify(
        `${this.config.dnaAlertKind}-clear`,
        targetAgent,
        `Verified DNA loaded (${result.files.map(file => file.path).join(', ') || 'none'}); DNA verification restored`,
        { sha256: result.sha256 },
      );
    }

    return result;
  }

  /** The core as a request shows it: the page on facts and rules stays in Git while they are off, and out of the request (guides.ts). Its digest is that of all files. */
  shownCore(core: CoreSnapshot): CoreSnapshot {
    return this.config.rules ? core : withoutCorePage(core, GUIDE_CORE);
  }

  pack(pending = false): string {
    const next = pending && this.config.gitPublication ? this.pendingGeneration?.dna : undefined;
    const dna = next ? verifiedDna(next) : this.dnaResult;
    if (!dna.ok) throw new Error('No verified DNA');
    const generation = pending ? this.pendingGeneration : this.activeGeneration;
    if (!generation) throw new Error('No pending generation');
    const core = pending ? this.windowCore() : this.activeCore;
    if ((!next && dna.sha256 !== this.generationDnaSha) ||
        core.sha256 !== generation.coreSha256)
      throw this.packError('Snapshot differs from memory generation');
    return renderPack(dna.text, generation.tag, this.shownCore(core).text, this.reviewPrompts);
  }

  /**
   * Run one native Review request assembly as its own operation. Only work
   * that descends from `assemble` (the opener's gather and its dry-run
   * select) sees the scope, and only until `assemble` settles; anything else
   * running meanwhile (an ordinary turn, a wake, a preview) sees none. The
   * scope is closed on every exit, so nothing started inside can use it later.
   */
  async withReviewAssembly<T>(
    source: ReviewAssemblyScope['source'],
    assemble: (scope: ReviewAssemblyScope) => Promise<T>,
  ): Promise<T> {
    const scope: ReviewAssemblyScope = { source, open: true, selects: 0, reads: [], leadTokens: 0 };
    try {
      return await this.reviewAssemblies.run(scope, () => assemble(scope));
    } finally {
      scope.open = false;
    }
  }

  /** The open native Review assembly the caller runs inside, if any. */
  currentReviewAssembly(): ReviewAssemblyScope | null {
    const scope = this.reviewAssemblies.getStore();
    return scope?.open === true ? scope : null;
  }

  gatherPack(): string {
    // A native Review request is assembled on the active generation, also
    // while ordinary turns are paused: the pending pack is gathered only for
    // an ordinary turn that may activate it at a real rollover. Its gather is
    // its own: it neither counts as nor replaces what an ordinary turn gathered.
    // While paused with a v1 window start due, the pending pack is gathered
    // only when the next select can actually activate it (the start's exact
    // coherent cut, or an over-budget pressure rollover): a pack the select
    // would not activate is refused by the request guard, costing the turn
    // an ordinary provider attempt for nothing.
    if (this.currentReviewAssembly()) return this.pack();
    this.gatheredPending = null;
    /** Whether the select that follows opens a window. Null: paused, with no start due that could be judged. */
    const opens = (): boolean | null => this.isOrdinaryTurnsPaused()
      ? (this.pausedPackDecisionFn?.() ?? null)
      : this.config.nativeReview.v1Window === true && this.willRolloverFn?.() === true;
    const free = !this.hasUnreconciledWrite() && !this.isReviewInFlight();
    // A commit made after the last look is in the window too. Before the decision, which then is about what is pending now.
    if (free && this.takeCommitted && opens() === true) this.takeCommitted();
    const pending = this.pendingGeneration && free && (opens() ?? true) ? this.pendingGeneration : null;
    const text = this.pack(!!pending);
    this.gatheredPending = pending;
    return text;
  }

  hasGatheredPending(pending: PendingGeneration): boolean {
    return this.gatheredPending === pending;
  }

  /** The active pack for a fork of the agent, or null while there is none that is verified. Raises and settles no notice. */
  packForFork(): string | null {
    const dna = this.config.gitPublication ? this.dnaResult : this.store.loadVerifiedDna();
    if (!dna.ok || dna.sha256 !== this.generationDnaSha || !this.activeGeneration || this.activeCore.sha256 !== this.activeGeneration.coreSha256) return null;
    return renderPack(dna.text, this.activeGeneration.tag, this.shownCore(this.activeCore).text, this.reviewPrompts);
  }

  /**
   * Every provider request of this Host, just before it goes out. One of the agent this memory belongs to carries the active pack
   * exactly, or doesn't go. The framework marks whose each request is (`requestOriginOf`): one of another agent, or of a tool beside
   * the turns, is not this agent's word and passes without the pack, except that a fork goes on under the same verified DNA.
   * A request that names nobody is held to the agent's own rule.
   */
  guardRequest(raw: unknown, normalized?: NormalizedRequest): void {
    const origin = requestOriginOf(normalized);
    const ownSummary = origin?.kind === 'side' && origin.by === 'context' && origin.agent !== undefined && this.packKindOf(origin.agent) === 'own';
    // It is no turn, and the core can have become a newer one since it was put together: the DNA is what it is held to.
    if (ownSummary && this.foldsIntoSummaries) return this.assertDna(raw);
    const kind: PackKind = origin?.kind === 'agent' ? this.packKindOf(origin.agent)
      // The framework's summaries of the agent's own window, and what a connector asks of the model, are held to it as before.
      : origin?.kind === 'side' && !origin.by.startsWith('server:') && !ownSummary ? 'none'
        : 'own';
    // An agent that the framework has no record of is held to the rule of the one this memory belongs to.
    if (kind === 'own' || kind === 'unknown') return this.assertProviderPack(raw, normalized);
    // A fork's own summaries are among these: its strategy writes them by a prompt of their own (StreamCompaction).
    if (kind === 'none') return;
    this.assertDna(raw);
  }

  private assertDna(raw: unknown): void {
    const text = systemTextOf(raw);
    const holds = (dna: string) => packMarks(dna, this.reviewPrompts).every(part => text.includes(part));
    const dna = this.config.gitPublication ? null : this.store.loadVerifiedDna();
    // A request put together before the last window opened has the DNA of that window.
    if (dna === null ? ![...this.dnaTexts.values()].some(holds) : !dna.ok || !holds(dna.text)) {
      throw new Error('Verified memory pack missing from the formatted request of a fork or of a summary');
    }
  }

  assertProviderPack(raw: unknown, normalized?: NormalizedRequest): void {
    const text = systemTextOf(raw);
    const dna = this.refreshAndVerifyDna();
    if (!dna.ok) throw new Error('Verified DNA unavailable');
    const expected = this.pack(); // diagnose an unavailable pack before inspecting the request
    if (!text.trimStart().startsWith(packMarks(dna.text, this.reviewPrompts)[0]!)) {
      if (!this.formattedDnaAlertActive) {
        this.formattedDnaAlertActive = true;
        this.notify('bundle-request-dna-missing', this.agentName, 'Refusing inference: verified DNA missing from formatted request');
      }
      throw new Error('Verified memory pack missing from formatted request');
    }
    if (this.formattedDnaAlertActive) {
      this.formattedDnaAlertActive = false;
      this.notify('bundle-request-dna-missing-clear', this.agentName, 'Verified DNA present in formatted request');
    }
    if (text.trim() !== expected.trim())
      throw this.packError('Incorrect memory generation in formatted request');
    if (this.packAlertActive) {
      this.packAlertActive = false;
      this.notify('bundle-pack-unavailable-clear', this.agentName, 'Verified memory pack present in formatted request');
    }
    // The request carries this window's verified pack and goes to transport
    // next. An observer never refuses it.
    if (this.ordinaryRequestFn && currentPrivateProviderAttempt() === undefined) {
      try { this.ordinaryRequestFn(raw, normalized); } catch { /* observation only */ }
    }
  }

  packError(detail: string): Error {
    if (!this.packAlertActive) {
      this.packAlertActive = true;
      this.notify('bundle-pack-unavailable', this.agentName, detail);
    }
    return new Error(`Memory pack unavailable: ${detail}`);
  }

  getDnaState(): DnaVerificationResult {
    return this.dnaResult;
  }

  isDnaVerified(): boolean {
    return this.dnaResult.ok;
  }

  installActiveCore(core: CoreSnapshot, dnaSha: string): void {
    this.gatheredPending = null;
    this.activeCore = core;
    this.generationDnaSha = dnaSha;
  }

  /** gitPublication: the DNA of the window, ahead of its core (installActiveCore). */
  installDna(dna: DnaInUse): void {
    this.dnaInUse = dna;
    this.dnaResult = verifiedDna(dna);
    // The newest last. Nobody goes on for so many changes with a request put together before them.
    this.dnaTexts.delete(dna.sha256);
    this.dnaTexts.set(dna.sha256, this.dnaResult.text);
    for (const [sha] of this.dnaTexts) if (this.dnaTexts.size > 8) this.dnaTexts.delete(sha);
  }

  /** gitPublication: the DNA of the window, or null before the memory state is read. */
  getDnaInUse(): DnaInUse | null {
    return this.dnaInUse;
  }

  loadDiskCore(verifiedDnaText: string): CoreSnapshot {
    try {
      return this.store.loadCoreSnapshot(verifiedDnaText);
    } catch (err) {
      throw this.diskCoreError(`Cannot read core snapshot: ${err}`);
    }
  }

  /** Only a snapshot matching the last confirmed generation is a write base. */
  confirmedDiskCore() {
    if (!this.dnaResult.ok) throw new Error('No verified DNA');
    return this.verifyDiskCore(this.dnaResult.text, (this.pendingGeneration ?? this.activeGeneration).coreSha256,
      'Out-of-band core change');
  }

  private diskCoreError(detail: string): Error {
    if (!this.diskCoreAlertActive) {
      this.diskCoreAlertActive = true;
      this.notify('bundle-disk-core-unavailable', this.agentName, detail);
    }
    return new Error(`Memory pack unavailable: ${detail}`);
  }

  verifyDiskCore(dnaText: string, confirmedSha: string, mismatch: string): CoreSnapshot {
    const core = this.loadDiskCore(dnaText);
    if (core.sha256 !== confirmedSha) throw this.diskCoreError(mismatch);
    if (this.diskCoreAlertActive) {
      this.diskCoreAlertActive = false;
      this.notify('bundle-disk-core-unavailable-clear', this.agentName, 'On-disk core matches confirmed generation');
    }
    return core;
  }

  /**
   * The core a new window starts with. A turn is not refused for files that are edited, half written by another
   * Host or gone: under gitPublication the confirmed core is then the one in use, or what the commit it was confirmed
   * at holds. The notice about the files stays, and a Review, which writes, still needs them (confirmedDiskCore).
   */
  windowCore(): CoreSnapshot {
    if (!this.dnaResult.ok) throw new Error('No verified DNA');
    return this.confirmedCoreOf(this.dnaResult.text, this.pendingGeneration ?? this.activeGeneration, this.activeCore, 'Out-of-band core change');
  }

  /** As windowCore, for a stored `generation` with the `active` core of its state. */
  confirmedCoreOf(dnaText: string, generation: { gitCommit: string | null; coreSha256: string }, active: CoreSnapshot, mismatch: string): CoreSnapshot {
    try {
      return this.verifyDiskCore(dnaText, generation.coreSha256, mismatch);
    } catch (err) {
      if (!this.config.gitPublication) throw err;
      if (active.sha256 === generation.coreSha256) return active;
      if (generation.gitCommit === null) throw err;
      let committed: CoreSnapshot;
      try {
        committed = this.store.coreSnapshotOfFiles(this.store.committedCoreFiles(generation.gitCommit), dnaText);
      } catch {
        throw err;
      }
      if (committed.sha256 !== generation.coreSha256) throw err;
      return committed;
    }
  }

  /** Compare proposals with the still-visible generation when disk already holds a pending one. */
  activeCoreContents(): string[] {
    return this.activeCore.files.map(file => file.content);
  }

  /** The core text pack() renders for the active generation, in UTF-8 bytes (coreTextBytes); nothing is read. */
  activeCoreTextBytes(): number {
    return coreTextBytes(this.shownCore(this.activeCore));
  }

  getActiveGeneration(): BundleGenerationRecord {
    return this.activeGeneration;
  }

  setActiveGeneration(gen: BundleGenerationRecord): void {
    this.activeGeneration = gen;
  }

  getPendingGeneration(): PendingGeneration | null {
    return this.pendingGeneration;
  }

  setPendingGeneration(pending: PendingGeneration | null): void {
    this.pendingGeneration = pending;
    this.gatheredPending = null;
  }

  isOrdinaryTurnsPaused(): boolean {
    return this.ordinaryTurnsPaused;
  }

  getPauseReason(): string | null {
    return this.pauseReason;
  }

  isReviewInFlight(): boolean {
    return this.reviewInFlight;
  }

  setReviewInFlight(inFlight: boolean): void {
    this.reviewInFlight = inFlight;
  }

  getUnreconciledWrite(): UnreconciledReviewWrite | null {
    return this.unreconciledWrite;
  }

  hasUnreconciledWrite(): boolean {
    return this.unreconciledWrite !== null;
  }

  /**
   * Latch a stop on subsequent Reviews and rollover following an ambiguous
   * dispatched OKFy write or an incomplete write plan. Emits at most one
   * bounded, payload-free operator reconciliation notice.
   *
   * Without `durable` the stop is in-memory only (operator reconciliation is
   * required before restarting the host process). With `durable` the caller
   * has a persisted write journal: the strategy restores this stop on reopen
   * and clears it only through explicit reconciliation.
   */
  recordUnreconciledWrite(info: {
    conceptId: string;
    operationId?: string;
    reviewedThroughSequence: Sequence;
    anchor?: Sequence;
    durable?: boolean;
    cause?: ReviewWriteHoldReason;
    publication?: string;
  }): UnreconciledReviewWrite {
    // A stop of the Host's own for its publications gives way to any other, and never hides one.
    if (this.unreconciledWrite && !this.unreconciledWrite.publication) {
      // A stop that gains a durable journal keeps its identity; only the
      // durability of the record is raised, never lowered.
      if (info.durable && !this.unreconciledWrite.durable) {
        this.unreconciledWrite = Object.freeze({
          ...this.unreconciledWrite,
          durable: true as const,
          ...(info.cause ? { cause: info.cause } : {}),
        });
      }
      return this.unreconciledWrite;
    }
    const conceptId = writableMemoryId.test(info.conceptId)
      ? info.conceptId.slice(0, 128)
      : 'unknown';
    const operationId = info.operationId && /^[0-9a-f-]{36}$/i.test(info.operationId)
      ? info.operationId
      : undefined;
    const record: UnreconciledReviewWrite = Object.freeze({
      conceptId,
      ...(operationId ? { operationId } : {}),
      activeGeneration: this.activeGeneration.tag,
      reviewedThroughSequence: info.reviewedThroughSequence,
      ...(info.anchor !== undefined ? { anchor: info.anchor } : {}),
      ...(info.durable ? { durable: true as const } : {}),
      ...(info.cause ? { cause: info.cause } : {}),
      ...(info.publication ? { publication: info.publication } : {}),
    });
    this.unreconciledWrite = record;
    if (!record.publication) this.announceUnreconciledWrite(record);
    return record;
  }

  private announceUnreconciledWrite(record: UnreconciledReviewWrite): void {
    if (!this.notifyOpsFn) {
      this.unreconciledNoticeDue = true;
      return;
    }
    this.unreconciledNoticeDue = false;
    const opPart = record.operationId ? ` (op=${record.operationId})` : '';
    const subject = record.cause === 'incomplete-plan'
      ? `incomplete Review write plan stopped at ${record.conceptId}${opPart}`
      : `ambiguous OKFy write outcome for ${record.conceptId}${opPart}`;
    const message =
      `Memory Review and rollover stopped: ${subject}; ` +
      `raw window and confirmed frontier (${record.reviewedThroughSequence}) preserved; ` +
      (record.durable
        ? this.config.gitPublication
          ? 'the stop is recorded durably; the Host settles it from the Git history where that says what became of the write, and goes on by itself then'
          : 'the stop is recorded durably and persists across restart; explicit reconciliation is required to resume (no automatic replay)'
        : 'reconcile bundle before restart (in-memory stop only)');
    this.notify(
      DEFAULT_REVIEW_WRITE_ALERT_KIND,
      this.agentName,
      message,
      {
        conceptId: record.conceptId,
        ...(record.operationId ? { operationId: record.operationId } : {}),
        activeGeneration: record.activeGeneration,
        reviewedThroughSequence: record.reviewedThroughSequence,
        ...(record.anchor !== undefined ? { anchor: record.anchor } : {}),
        reconciliationRequired: true,
        inMemoryOnly: !record.durable,
        ...(record.cause ? { cause: record.cause } : {}),
      },
    );
  }

  /**
   * Clear the stop after an explicit reconciliation settled every recorded
   * operation (strategy-owned: the durable journal is already cleared).
   */
  clearUnreconciledWrite(detail: string, pressureStillHeld = false, settlement: ReviewWriteSettlement = {}): void {
    const record = this.unreconciledWrite;
    if (!record) return;
    this.unreconciledWrite = null;
    const announced = !this.unreconciledNoticeDue;
    this.unreconciledNoticeDue = false;
    if (announced && !record.publication) {
      this.notify(`${DEFAULT_REVIEW_WRITE_ALERT_KIND}-clear`, this.agentName, detail, {
        conceptId: record.conceptId,
        ...(record.operationId ? { operationId: record.operationId } : {}),
        activeGeneration: this.activeGeneration.tag,
        reviewedThroughSequence: record.reviewedThroughSequence,
        ...(pressureStillHeld ? { pressureStillHeld: true } : {}),
        ...settlement,
      });
    }
  }

  pauseOrdinaryTurnsSilently(reason: string): void {
    this.ordinaryTurnsPaused = true;
    this.pauseReason = reason;
  }

  /**
   * Pause new ordinary turns when no safe coherent cut fits, while allowing
   * Memory Review to finish. Notifies the configured service channel.
   */
  pauseOrdinaryTurns(reason: string, requiredReviewUpToSequence: Sequence | null): void {
    if (this.unreconciledWrite) {
      this.ordinaryTurnsPaused = true;
      this.pauseReason = reason;
      return;
    }
    const alreadyPausedSameReason = this.ordinaryTurnsPaused && this.pauseReason === reason;
    this.ordinaryTurnsPaused = true;
    this.pauseReason = reason;
    if (!this.rolloverAlertActive || !alreadyPausedSameReason) {
      this.rolloverAlertActive = true;
      this.notify(
        DEFAULT_ROLLOVER_ALERT_KIND,
        this.agentName,
        `Ordinary turns paused pending Memory Review (refusing unsafe unreviewed cut): ${reason}`,
        {
          requiredReviewUpToSequence,
          activeGeneration: this.activeGeneration.tag,
        },
      );
    }
  }

  /**
   * Resume ordinary turns after Memory Review / real rollover clears the block.
   */
  resumeOrdinaryTurns(detail?: string): void {
    if (this.unreconciledWrite) return;
    if (!this.ordinaryTurnsPaused && !this.rolloverAlertActive) return;
    this.ordinaryTurnsPaused = false;
    this.pauseReason = null;
    if (this.rolloverAlertActive) {
      this.rolloverAlertActive = false;
      this.notify(
        `${DEFAULT_ROLLOVER_ALERT_KIND}-clear`,
        this.agentName,
        detail ?? `Safe rollover completed on ${this.activeGeneration.tag}; ordinary turns resumed`,
        { activeGeneration: this.activeGeneration.tag },
      );
    }
  }

  private notify(kind: string, agentName: string, message: string, data?: Record<string, unknown>): void {
    this.notifyOpsFn?.(kind, agentName, message, data);
  }
}
