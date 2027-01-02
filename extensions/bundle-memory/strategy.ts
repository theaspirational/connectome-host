import type { StandingWindow } from './types.js';
import { turnDeliveryReceipt } from './delivery-receipt.js';
import {
  CompressionWithdrawn,
  OverBudgetError,
  planCacheMarkers,
  type ContextEntry,
  type ContextLogView,
  type ContextStrategy,
  type HotContextSettingsStatus,
  type HotContextSettingsUpdate,
  type MessageStoreView,
  type ReadinessState,
  type Sequence,
  type StoredMessage,
  type StrategyContext,
  type TokenBudget,
} from '@animalabs/context-manager';
import { isDeepStrictEqual } from 'node:util';
import { BundleGitError, inventoryDifference, MEMORY_LEDGER, orderCoreFiles, snapshot } from './bundle-store.js';
import {
  committedDna, DNA_TAKEN_KIND, DNA_UNCOMMITTED_KIND, DNA_UNUSABLE_KIND, diskDna, dnaDraft, dnaTaken, dnaTakenText, NO_DNA, validDnaInUse, verifiedDna,
  type CommittedDna, type DnaTaken,
} from './dna-in-use.js';
import type { InitialBaselineResult, InitialBaselineState } from './initial-baseline.js';
import { acceptInitialBaseline } from './initial-baseline.js';
import {
  leftBehindText, MemoryBranches, obstacleText, type MemoryBranchResult,
} from './memory-branches.js';
import { planRequestSha256, PublicationJournal, type PublicationAttempt, type PublicationContradiction } from './publication-journal.js';
import {
  epochFault, isLedgerMendable, lastEpoch, ledgerFault, ledgerIsOf, lostConversation, missingProposalsText, publicationEvidenceText, reviewDivergedPublication, settlePublications,
  type LedgerReconciliation, type PublicationEvidence, type PublicationLedger,
} from './publication-link.js';
import type { JsStore } from '@animalabs/chronicle';
import type { V1TimelineReadSource } from './timeline-read.js';
import { DEFAULT_REVIEW_PROMPTS } from './review-prompts.js';
import {
  isIdleTimelinePage, timelineClosesGap, timelineFoldState, timelineLead, timelineSourceIds, timelineSourceRow, timelineStretches, timelineTypeFault, TIMELINE_NAMESPACE, type TimelineStretch,
} from './timeline-file.js';
import { FACTS_TYPE } from './facts.js';
import { CannotTurnOn, turnOn } from './facts-turn-on.js';
import { ownTypes } from './rules-language.js';
import { declaresType } from './timeline-file.js';
import {
  LATE_SOURCE_TOTAL_CHARS, LATE_TRANSCRIPT_MAX_CHARS, LATE_TRANSCRIPT_UNCUT, LateSourceReader, buildLateTranscript, lateEntrySummary, lateShortened, lateSourceAllowance,
  renderLateRows,
  type LateTranscript, type LateTranscriptInput, type LateTranscriptStats,
} from './late-transcript.js';
import type {
  BundleGenerationRecord,
  CoreSnapshot,
  DnaInUse,
  DnaVerificationResult,
  OwnerAdoptionRecord,
  PendingGeneration,
  PersistedBundleStrategyState,
  PersistedTimelineRecord,
  PersistedV1ConfirmedEffects,
  PersistedV1HandoffWake,
  PersistedV1WindowMove,
  PersistedV1Pressure,
  PersistedV1GapRetry,
  PersistedV1Recovery,
  ResolvedBundleMemoryConfig,
  ReviewWriteHoldReason,
  ReviewWriteJournal,
  ReviewWriteJournalOp,
  ReviewWriteOpStatus,
  ReviewWriteHoldView,
  ReviewWriteReconcileBinding,
  ReviewWriteReconcileCode,
  ReviewWriteReconciliation,
  V1GapReason,
  V1TimelineCredited,
  V1TimelineEntry,
  V1TimelineFault,
  V1TimelineFaultCode,
  V1TimelineGap,
  V1TimelineLate,
  V1TimelineSkipped,
  V1UnreviewedGap,
} from './types.js';
import {
  DEFAULT_V1_HOLD_TIMEOUT_MS,
  V1_GAP_REASONS,
  V1_CARRY_TURNS_MAX_FRACTION,
  V1_TIMELINE_MAX_OWED_BYTES,
  V1_TIMELINE_MAX_OWED_ENTRIES,
  resolveV1PressureMaxAttempts,
  sameOwnerAdoption,
  v1OrdinaryAdmissionCap,
  v1Starts,
  v1StartsOfSoft,
  reviewCeilingPast,
  validOwnerAdoptions,
  type V1HoldInput,
} from './types.js';
import { pastHardLimit, pauseStart, softLimitUnder } from './context-limits.js';
import { isReviewWriteOrigin, reviewEndText, reviewFiguresText, reviewLabel, type ReviewEnd, type ReviewFigures, type ReviewWriteTrigger } from './write-origin.js';
import { isTopicWords, notStartedText, topicEndedLines, topicGapLines, topicMovedLines, topicStaysLines, topicWordsOf, validNewTopic, type ReviewedTopic } from './new-topic.js';
import type { EndedTopic, TopicEnd } from './host-api.js';
import { V1_HANDOFF_WAKE_MAX_ASKS, V1_HANDOFF_WAKE_PAUSE_MS } from './handoff-wake.js';
import type { Membrane, NormalizedMessage, NormalizedRequest, NormalizedResponse } from '@animalabs/membrane';
import { CLOCK_ROW_KIND, storedBodyDigest, type AnsweredRequestReceipt, type CompactablePrivatePass, type PrivateMainRoundOptions, type PrivateRoundDeferralReason } from '@animalabs/agent-framework';
import { OPERATION_ID_RE } from './okfy.js';
import { digest as sha256Text, SHA256_RE } from './digests.js';
import type { BundleMemoryCoordinator, LateReviewRoute, NativeReviewPassCode, NativeReviewPassStage, ReviewAssemblySource, UnreconciledReviewWrite } from './coordinator.js';
import { correctionLabels } from './coordinator.js';
import { buildAtomicUnits, checkCutAt, getToolResultIds, getToolUseIds, type CutAtBlocker } from './cut-planner.js';
import { isPrivateAttemptViewSupported } from './host-private-attempts.js';
import { effectiveNativeOutputReserveTokens } from './review-room.js';
import { budgetOverHardNote, budgetTooSmallNote, contextBudgetFault } from './own-budget.js';
import { messagesAfter, requestHead, sentRequest, type SentRequest } from './request-prefix.js';
import {
  REVIEW_FAILED_KIND,
  REVIEW_FINISHED_KIND,
  REVIEW_STARTED_KIND,
  reviewFailedText,
  reviewFinishedText,
  reviewStartText,
  type ReviewConfirmedWrites,
  type ReviewFailedCause,
  type ReviewStallCause,
  type ReviewStartReason,
} from './notices/review-start-notice.js';
import { idleReviewCacheWindow, idleReviewStatusText, type IdleReviewCacheWindow } from './notices/idle-review-status.js';
import { MAX_REVIEW_WRITE_JOURNAL_OPS } from './types.js';
import { compactionWindowTokens, knownModelWindowTokens, privateTailFold, summaryRequestOverPack, type NativeReviewCompaction } from './review-compaction.js';
import {
  WINDOW_OVER_CEILING, compactWindow, proveCompactedBoundary, windowCompactionAsk, windowCompactionNote, windowRoomFor,
  type CompactedPart, type WindowRoom,
} from './window-compaction.js';
import {
  LATE_BUDGET_UNKNOWN, LATE_REVIEW_ASSISTANT_PARTICIPANT, LATE_ROUTE_FAILED, lateFoldComplete, lateRouteWindowTokens, resolveLateCeiling,
} from './late-budget.js';
import type { GapHistory } from './bundle-store.js';
import { CLOCK_JUMP_MS, gapDueAt, gapFailed, gapHeld, newGapAccount, type V1GapHeld, type V1GapRetryReason } from './gap-retry.js';
import {
  computeReviewPrefixDigest,
  findReviewableFrontier,
  runMemoryReview,
  waitForResend,
  hasIdleWork,
  idleFoldTaskPlan,
  type IdleFoldTaskPlan,
  type IdleScanCursor,
  type IdleScanSink,
  type MemoryReviewFailure,
  type MemoryReviewOutcome,
  type NativeReviewPassOptions,
  type ReviewPreWriteRevalidation,
  type TimelinePageMissingReason,
} from './review-runner.js';
import {
  estimateNativeRequestTokens,
  NATIVE_REVIEW_HOST_PARTICIPANT,
  NATIVE_REVIEW_BUDGET_ALERT_KIND,
  NATIVE_CREDIT_UNPROVEN_REASON,
  compileReadDigest,
  nativeOpeningFingerprint,
  type CompileRead,
  ceilingFor,
  resolveNativeCeiling,
  type NativeCeiling,
  storedReasoning,
  admitErrorMarks,
  consumePrivateRound,
  PRIVATE_ROUND_MAX_RESENDS,
  privateRoundDeferral,
  privateRoundFailureCause,
  privateRoundFailureStage,
  privateRoundRetryDelay,
  privateRoundRetrySettings,
  type RequestTokenEstimator,
} from './native-review.js';
import {
  keepTimelineRecords, oldestOutstanding, precedingTimeline, recoveredPage, recoverTimelineRecords, stretchContextText, timelineContextText,
  leftOpen, missingRanges, outstandingChain, timelinePageOf, type PrecedingContext, timelineRecordAtCredit, validRecovery, validTimelineRecords, type OutstandingStretch,
} from './timeline-context.js';
import { RECORD_OVER_CEILING, RECORD_SOURCE_UNREAD, recordOnlyOpening, recordOnlyPrompt, writeMissingRecord } from './record-recovery.js';

type ReviewMode = 'overflow' | 'native' | 'late';

/** `/newtopic`: the pause before its Review asks again; how long it waits for turns that are alive; and how often it asks while an
 *  assessment of the Host's own holds the slot, and after a start that came to nothing. */
const TOPIC_START_POLL_MS = 50;
const TOPIC_TURN_WAIT_MS = 600_000;
const TOPIC_START_TRIES = 600;
const TOPIC_DECLINED_TRIES = 3;
/** gitPublication: a Review's writes went out and no answer came. The Host settles them (releasePublications), and credits the Review they prove. */
const TOPIC_WRITES_UNSETTLED = 'it is not known yet whether the last writes of a Memory Review reached the memory. The Host finds that out by itself';
/** What the operator is told of its writes, by the field of ReviewConfirmedWrites. */
const TOPIC_WRITES: Readonly<Record<string, string>> = { notesCreated: 'new notes', notesUpdated: 'changed notes', coreCreated: 'new core pages', coreUpdated: 'changed core pages' };

/** What an operator is told of a missing record (V1RecoveryStanding). */
const V1_RECOVERY_SAID: Record<V1RecoveryStanding, string> = {
  due: 'the Host recovers it now',
  waiting: 'the Host tries again after a pause',
  'attempts-used': 'the tries of this window are spent, the next window gives new ones',
  'write-sent': 'its Gap Review sent a write and did not close it, so the Host does not repeat it',
  'history-ahead': 'the bundle history looks rolled back past and holds a write with no rows, so the Host does not take it',
  'history-unproven': 'the Host cannot show that no earlier pass over it changed a note, so it does not take it',
  'not-closed': 'its Gap Review wrote notes and did not close it, so the Host does not repeat it',
  unaccounted: 'neither a credit nor a recorded gap covers it',
};

/** nativeReview.v1GapReview: the pause after a late Review ends, before the next one starts. */
export const V1_LATE_PAUSE_MS = 60_000;
/**
 * nativeReview.v1GapReview: how often one process takes a gap again after OKFy refused a late write because the
 * note had moved since the pass read it. Each time is a new pass that searches, reads and decides again.
 */
export const V1_LATE_CONFLICT_ATTEMPTS = 3;
/** The label of a late write OKFy refused because its base had moved, with no write of the plan landed (review-runner.ts, okfyRefusalDetail). */
const V1_LATE_BASE_MOVED = 'late-write-refused/okfy-e-write-base-moved';
/** Output tokens of a late Review's round: a plan carries whole notes. */
const V1_LATE_MAX_TOKENS = 16_384;
/** nativeReview.v1GapReview: after a late Review's request failed (its route did not answer), the pause before any late Review, and how often one gap is tried by one process. */
export const V1_LATE_REQUEST_PAUSE_MS = 600_000;
export const V1_LATE_REQUEST_ATTEMPTS = 3;
/** How long the agent's own model does the late Reviews after their configured route failed that often, before that route is asked again. */
export const V1_LATE_ROUTE_REST_MS = 24 * 3_600_000;
/**
 * nativeReview.v1Handoff, the recovery of a missing Timeline record: how often one stretch is tried in one window, and
 * the pause after its first try, doubled after each further one up to the longest. Both are kept across a restart.
 */
export const V1_RECOVERY_ATTEMPTS = 5;
export const V1_RECOVERY_PAUSE_MS = 120_000;
export const V1_RECOVERY_PAUSE_MAX_MS = 3_600_000;
/** Room kept in a recovery's request for the Host's own lines and the notes it reads. */
const V1_RECOVERY_PROTOCOL_TOKENS = 8_000;
/** Stored rows on each side of the stretch offered as its context (late-transcript.ts takes what fits). */
const V1_LATE_CONTEXT_ROWS = 40;

/** How a late Review ended (fixed words). Only `recorded` leaves a timeline entry. */
export type V1LateReviewOutcome = 'recorded' | 'withdrawn' | 'failed' | 'write-unconfirmed' | 'source-too-large' | 'rows-missing' | 'route-unavailable';
export interface V1LateReviewStatus {
  /** `corrected`: the refusals (fixed codes, comma-separated) this pass's corrective rounds answered, when it used any. */
  last: { gap: number | null; outcome: V1LateReviewOutcome; code?: string; corrected?: string } | null;
  /** Gaps this process will not try again (every outcome but `withdrawn` and `recorded` ends here too). */
  tried: number[];
}

/** Where the recovery of the oldest missing Timeline record stands (fixed words). */
export type V1RecoveryStanding =
  /** Taken now or at the next occasion; `waiting`: after its pause. */
  | 'due' | 'waiting'
  /** This window's tries are spent; the next window gives new ones. */
  | 'attempts-used'
  /** Its Gap Review sent a write and did not close it; or closed nothing and wrote notes; or nothing accounts for its rows. */
  | 'write-sent' | 'not-closed' | 'unaccounted'
  /** Its gap has no account that shows that no note was changed (gap-retry.ts). */
  | 'history-unproven'
  /** A write with no rows after the gap's anchor, and a Review of rows this Chronicle does not have (a fork back). */
  | 'history-ahead';
export interface V1RecoveryStatus {
  need: 'record' | 'review';
  fromSequence: Sequence;
  throughSequence: Sequence;
  /** Stretches without a complete record, this one included. */
  outstanding: number;
  attempts: number;
  standing: V1RecoveryStanding;
  /** Set while a gap waits for its long retry: when that is due, the day's cap counted. */
  dueAt?: number;
}
/** A recorded gap no Review closed. `ordinal`: the number of its timeline entry, where the timeline has one. */
interface V1OpenGap {
  ordinal?: number;
  fromSequence: Sequence;
  throughSequence: Sequence;
  recordedAt: string;
  reason: V1GapReason;
  late: V1TimelineCredited[];
}

interface V1GapRetryStand {
  held: V1GapHeld | null;
  long: boolean;
  dueAt: number;
  /** What the bundle's history forbids the pass with, or null. Reads the history. */
  refused: () => V1GapHeld | null;
}

/** What a late pass is of: a recorded gap, or the oldest stretch without a record (v1Handoff). */
interface V1LateTarget {
  need: 'record' | 'review';
  /** The number of its timeline entry. `inTimeline` false: the timeline has none, and no number stands in for it. */
  ordinal?: number;
  inTimeline: boolean;
  fromSequence: Sequence;
  throughSequence: Sequence;
  /** A background Gap Review that is a long retry (gap-retry.ts): counted before anything is sent. */
  long?: true;
  /** Set where the pass recovers a record: its tries are the saved ones. */
  recovery?: OutstandingStretch;
  /** v1Handoff: what precedes the stretch. */
  preceding?: PrecedingContext;
}

/** Native budget notice codes of the v1AutoStart ordinary admission. */
const ADMISSION_HELD_CODE = 'ordinary-admission-held';
const ADMISSION_NO_ROOM_CODE = 'ordinary-admission-no-room';
const ADMISSION_PASSED_CODE = 'ordinary-admission-past-hard-limit';

/** Reassessment delay after AF declines the shared round: doubles per consecutive decline, capped. */
const NATIVE_DECLINE_RETRY_BASE_MS = 60_000;
const NATIVE_DECLINE_RETRY_MAX_MS = 30 * 60_000;

/**
 * A native request is assembled at most this many times per assessment while
 * its source is sized to the Review ceiling (each a local dry-run compile; no
 * provider call).
 */
const NATIVE_SOURCE_MAX_OPENINGS = 3;
/**
 * A failed (not withdrawn, no write in doubt) pass over a blocked window is
 * reassessed at most this many times for the same backlog, after the decline
 * backoff; then it is marked attempted like any other failed pass.
 */
const NATIVE_BLOCKED_RETRY_LIMIT = 2;
const NATIVE_BLOCKED_KEY_PREFIX = 'blocked:';

type AtomicUnits = ReturnType<typeof buildAtomicUnits>;

/**
 * The complete source units a native pass is assembled over when the whole
 * active window cannot be: the first `count` of `units` (contiguous, complete,
 * certain, starting at the first unreviewed unit). Rows before it are
 * reviewed already; rows after it are left for a later pass. Nothing is cut.
 */
interface NativeSourceView {
  units: AtomicUnits;
  count: number;
  startSequence: Sequence;
  endSequence: Sequence;
  tokens: number;
  /** The view is the whole active window. */
  whole: boolean;
}

/**
 * The answer to AF's `admitAssembledRequest` (its AssembledRequestAdmission,
 * restated so this module needs no AF value import).
 */
export type OrdinaryAdmissionVerdict =
  | { admitted: true }
  | { admitted: false; reason: string; budget: number; actual: number };

/** The provider's reported input of one ordinary request, and the request it is of. */
interface V1ProviderReading { anchor: Sequence; branch: string; sent: SentRequest; tokens: number }

/** A request's size, and what it rests on (v1Measure). */
interface V1Measured { tokens: number; basis: 'provider' | 'estimate' }

/** v1AutoStart diagnostics: the last ordinary start admission decided (getLastOrdinaryAdmission). */
export interface OrdinaryAdmissionRecord {
  admitted: boolean;
  /**
   * The size measured: the assembled request's estimate (system, tools,
   * messages), or with `basis: 'provider'` the input reported for the last
   * ordinary request, which this one opens with, plus the estimate of the
   * messages after it.
   */
  actualTokens: number;
  /** v1OrdinaryAdmissionCap of the configured limit; absent without a configured limit (admitted, no cap). */
  capTokens?: number;
  configuredLimitTokens?: number;
  /** Present only when a provider reading measured the request (the estimate is then `estimateTokens`). */
  basis?: 'provider';
  estimateTokens?: number;
}

/**
 * Why a pressure episode leaves the turn held, with nothing moved:
 * - held-input-exceeds-cap: no complete unit precedes the held input, or
 *   the window already moved past B and the input alone is still over the cap;
 * - held-input-exceeds-room: B is handled, but the input held after it is
 *   by itself over the ordinary room (the usable budget beside the reply),
 *   so no window can carry it;
 * - no-coherent-cut: B is not a safe coherent cut now (a held, uncertain or
 *   incomplete unit), or the kept tail does not fit the ordinary budget;
 * - recovery-fault: the memory state could not be read or saved.
 * The two held-input stops stand only where the older held input cannot be
 * skipped (v1SkipHeldInput): a single unit that is too large by itself, or
 * a write awaiting reconciliation.
 */
type V1PressureStop = 'held-input-exceeds-cap' | 'held-input-exceeds-room' | 'no-coherent-cut' | 'recovery-fault';

interface V1PressureEpisode {
  actual: number;
  cap: number;
  limit: number;
  attempts: number;
  /** B: Review covers anchor..B and the window moves past it; null when no complete unit precedes the held input. */
  boundary: Sequence | null;
  startedAt: string;
  /** Settled (credit or gap through B): one ordinary recompile, not permission to send. */
  recompile: boolean;
  reheld: boolean;
  recovering: boolean;
  /** The last attempt's specific failure, for the gap record. */
  lastFailure?: { reason: Exclude<V1GapReason, 'write-unconfirmed'>; cause: string };
  settled?: 'credited' | 'gap';
  stop?: V1PressureStop;
  /** Why the settled move could not start a window when a `no-coherent-cut` stop was set. A fixed label. */
  blocker?: V1MoveBlocker | 'unknown';
  /** The window's last row when a stop was set: a later row lets recovery look again (v1LiftStop). */
  stopTail?: Sequence;
  /** The turn that waited was ended at a stop (v1EndHeldTurn): no turn waits for this episode now. */
  turnEnded?: boolean;
  /** The waiting turn was not ended at the last look at a stop: the stop is looked at again at the next tick. */
  turnNotEnded?: boolean;
  /** At that look AF named a waiting turn (or gave no account), and the Host could not confirm that it ended. */
  turnBlocked?: boolean;
  /** The stop already reported, so a second look that ends the same way is not reported again. */
  stopReported?: V1PressureStop;
  /** An ordinary start was refused in this process, so AF parked a turn for this episode. */
  parkedHere?: boolean;
  /** v1StallCheck: what the episode's progress looked like at the last look, and since when it is the same. */
  quietKey?: string;
  quietSince?: number;
  quietLookAt?: number;
  /** The stall reported for that unchanged state: its label, for the status text. Cleared by any progress. */
  stall?: V1StallCause;
  /**
   * What the episode was held against: absent for the assembled admission
   * cap (v1OrdinaryAdmissionCap); `ordinary-room` when an ordinary
   * select met a window over the usable budget with no safe reviewed cut
   * before the admission ran (`cap` is then that usable budget).
   */
  basis?: 'ordinary-room';
  /**
   * Confirmed writes across credited passes of this episode, when every
   * credited pass of the episode is tracked. Undefined when unknown (e.g.
   * reopened from a legacy persisted record with attempts > 0, or a
   * non-pressure pass credited during the episode).
   */
  confirmedEffects?: PersistedV1ConfirmedEffects;
  /** The messages the held turn is to read and answer (v1UnreadInput, v1NoteHeldWakes): the boundary stays before them, and after a restart they are asked for again. */
  wakeRows?: readonly string[];
}

/** Assessment reasons that no retry can change: the episode records its gap at once. */
const V1_PRESSURE_TERMINAL_NO_START = new Set([
  'configured-limit-unknown', 'shared-round-unavailable', 'private-view-unsupported', 'start-exceeds-ceiling',
  'timeline-context-missing',
]);
/** Fixed lowercase codes only ever enter a gap record. */
const GAP_CAUSE_RE = /^[a-z][a-z0-9-]{0,63}$/;
/** The reason given to AF when a waiting turn is ended at a stop (v1EndHeldTurn). Fixed text. */
const V1_TURN_ENDED_REASON = 'bundle-memory: no context window can carry this turn';
/**
 * How long an episode may stand unchanged while a turn waits before the Host says so (v1StallCheck). Longer
 * than a Review of a full window takes; a wait that long is reported whatever its reason.
 */
export const V1_PRESSURE_STALL_MS = 15 * 60_000;
/**
 * The longest pause between two looks that still counts as watching. Readiness is asked every few seconds; a
 * longer pause means the process was not looking (suspended, or its clock moved), and it cannot say that
 * recovery had its chance in that time, so the count starts again.
 */
export const V1_PRESSURE_STALL_LOOK_MS = 5 * 60_000;
/** What keeps recovery from moving at the look that reports a stall. Fixed labels, in the order recovery asks. */
type V1StallCause = ReviewStallCause;
/** The gap cause of held input skipped because no window could carry it (v1SkipHeldInput). */
const V1_SKIPPED_INPUT_CAUSE = 'held-input-skipped';
/**
 * Why the next window cannot start at its boundary now (v1WindowRollsOnNextSelect, v1NextWindowStart): the
 * exact cut's own blocker, or what kept the cut from being looked at. Fixed labels, for the stop's report.
 */
/** nativeReview.v1SnapshotBeside: one pass's waits after rounds the framework refused at admission (v1BesideDeferred). */
interface V1BesideWait { waitedMs: number; reason: PrivateRoundDeferralReason | null }
type V1MoveBlocker = CutAtBlocker | 'no-boundary' | 'no-row-after-boundary' | 'boundary-before-window' |
  'budget-unknown' | 'store-unavailable' | 'review-in-flight' | 'unreconciled-write' | 'no-settled-move' | 'turn-alive';
/** nativeReview.v1Snapshot: how often a pass that waits for an ordinary turn's end looks again. */
export const V1_SNAPSHOT_TURN_POLL_MS = 250;
/**
 * nativeReview.v1Snapshot: the longest one round of a pass waits for an ordinary turn's end. After it the
 * round is tried as it is, and the framework withdraws it if a turn is still alive: the pass then ends
 * withdrawn, as an early pass without the option does, and the window is assessed again later.
 */
export const V1_SNAPSHOT_TURN_WAIT_MAX_MS = 600_000;
/**
 * nativeReview.v1SnapshotBeside: how long a pass waits after the framework refused its round at admission,
 * before it tries the same round again. All such waits of one pass together are bounded by
 * V1_SNAPSHOT_TURN_WAIT_MAX_MS; after that the next refusal ends the pass withdrawn.
 */
export const V1_BESIDE_DEFER_WAIT_MS = 1_000;
/**
 * nativeReview.v1Snapshot: the Host's sentence added to the note before the latest timeline record when it was
 * written while ordinary turns went on (prompts.latestTimelineNewer).
 */
export const V1_HANDOFF_NOTE_NEWER = DEFAULT_REVIEW_PROMPTS.text('latestTimelineNewer');
/** The most whole turns the next window keeps (v1CarryStart, v1CarryThrough). */
const V1_CARRY_MAX_TURNS = 5;
/**
 * Room left beside kept turns for what the released start adds after they are chosen: AF's own stored note
 * of the hold (about 100 tokens by the estimator) and the framing of one more message.
 */
const V1_CARRY_RELEASE_RESERVE_TOKENS = 512;

/** A pass failure code with its specific stage (`invalid-decision-no-json-object`), when the two still form one cause token. */
function withStageDetail(code: string, detail: string | undefined): string {
  if (detail === undefined) return code;
  const joined = `${code}-${detail}`;
  return GAP_CAUSE_RE.test(joined) ? joined : code;
}

/** Of a request the provider refused as too long, the share that is tried next (context-manager's chain: 85%). */
const REFUSED_WINDOW_SHARE = 0.85;

/** `answer`, or a failure as soon as `signal` ends: the framework cancels the stream of a consumer that has ended. */
function untilAborted<T>(answer: Promise<T>, signal: AbortSignal | undefined, reason: string): Promise<T> {
  return !signal ? answer : Promise.race([answer, new Promise<never>((_, reject) => {
    const end = () => reject(new Error(reason));
    if (signal.aborted) end();
    else signal.addEventListener('abort', end, { once: true });
  })]);
}

/** The stored span a native pass was assembled over, when not the whole active window as selected. */
export interface NativeReviewSource {
  startSequence: Sequence;
  endSequence: Sequence;
  /** Ordinary turns cannot run over this window (over budget, no safe cut). */
  blocked: boolean;
}

/**
 * The v1AutoStart idle + approaching cache TTL start: where it stands.
 * `cache-expiry-unknown`: the host cannot associate a provider cache entry
 * with this request lineage or establish when its TTL began (an aggregate
 * positive cache usage count is evidence that something was cached, not of
 * which prefix or since when), so without the operator's estimate
 * (`cacheTtlMs`, `cacheTtlMarginMs`) this start never begins and is reported.
 * With the estimate, counted from the start of the last request of the last
 * ordinary turn of this window that AF confirmed as ended naturally in this
 * process: `cache-ttl-no-request` (no such turn), `cache-ttl-pending`
 * (before TTL minus margin), `cache-ttl-due` (inside the margin),
 * `cache-ttl-passed` (the TTL is over: nothing left to save),
 * `cache-ttl-used` (a pass was already started for that turn),
 * `cache-ttl-input-waiting` (inside the margin, but the window holds input
 * that turn is not known to have read, see v1InputWaiting; the start waits
 * for the ordinary turn that reads it).
 */
export type V1IdleStartFact =
  | 'cache-expiry-unknown'
  | 'cache-ttl-no-request'
  | 'cache-ttl-pending'
  | 'cache-ttl-due'
  | 'cache-ttl-passed'
  | 'cache-ttl-used'
  | 'cache-ttl-input-waiting';

/** What a native Review assessment measured, for diagnostics and tests. */
export interface NativeReviewAssessment {
  due: boolean;
  reason: string;
  /**
   * Why a due pass began: the start threshold (under v1AutoStart, the
   * assembled ordinary request reaching the hold, v1OrdinaryAdmissionCap), the configured idle delay, a bounded source, or a manual request.
   */
  trigger?: 'pressure' | 'idle' | 'recovery' | 'manual';
  /**
   * v1AutoStart, whole window below the context start: why no idle start
   * began (it is withheld; V1IdleStartFact).
   */
  idleStart?: V1IdleStartFact;
  /**
   * v1AutoStart: the hold (v1OrdinaryAdmissionCap); the assembled ordinary
   * request (prefixTokens, no margin or reserve added) starts the pass at it.
   */
  contextStartTokens?: number;
  /** Bounded source only: its complete units and stored sequence span. */
  sourceUnits?: number;
  sourceFromSequence?: Sequence;
  sourceThroughSequence?: Sequence;
  /** True when ordinary turns cannot run over the window (over budget, no safe cut). */
  blocked?: boolean;
  /** Local assemblies this assessment made. */
  openings?: number;
  /**
   * v1AutoStart, reason `not-eligible`: how far the pass could have been
   * credited and how far it would have run. They differ, so nothing was sent.
   */
  creditableThroughSequence?: Sequence;
  passThroughSequence?: Sequence;
  prefixTokens?: number;
  /** Beside a context that folds (ContextBesideMemory): prefixTokens less what that context holds before the window, for the starts. */
  windowTokens?: number;
  /** v1AutoStart: the provider-based measure the start compared (only when a reading of this window exists). */
  measuredTokens?: number;
  /** nativeReview.v1Handoff: the Timeline record sent beside a request that does not hold it. */
  timelineContextTokens?: number;
  /** nativeReview.compaction: that request is over the ceiling, and the pass begins with notes of its oldest parts (window-compaction.ts). */
  windowCompaction?: boolean;
  suffixReserveTokens?: number;
  lookupReserveTokens?: number;
  outputReserveTokens?: number;
  /** The assembled request's own maxTokens, when it carries one. */
  responseAllowanceTokens?: number;
  startHeadroomTokens?: number;
  ceilingTokens?: number;
  configuredLimitTokens?: number;
}

export class DnaUnavailableError extends Error {
  readonly code: string;
  constructor(code: string, reason: string) {
    super(`Ordinary inference blocked: verified DNA could not be loaded/injected (${code}: ${reason})`);
    this.name = 'DnaUnavailableError';
    this.code = code;
  }
}

/**
 * nativeReview.v1TimelineFiles at start: the bundle does not declare the type of the Host's timeline pages
 * (timelineTypeFault), so every page would be refused (pinned OKFy E_UNKNOWN_TYPE), after the writes of its plan.
 */
export class TimelineTypeUndeclaredError extends Error {
  readonly code = 'timeline-type-undeclared';
  constructor() {
    super('bundle-memory nativeReview.v1TimelineFiles requires the bundle to declare the concept type "timeline" ' +
      '(types in meta/extraction-plan.md); the Host does not start');
    this.name = 'TimelineTypeUndeclaredError';
  }
}

/** The `facts` and `rules` options at start: the bundle does not declare the type of the Host's pages of facts or rules, so every one would be refused. */
export class FactsTypeUndeclaredError extends Error {
  /** A person has to put the memory right, and no program would start here (src/own-code/runs.ts). Any other failure may be this program's own. */
  readonly notTheProgram: boolean;
  constructor(type: string = FACTS_TYPE, cause?: unknown) {
    super(`bundle-memory ${type} requires the bundle to declare the concept type "${type}" in a commit (types in meta/extraction-plan.md), ` +
      `and the Host could not add it${cause instanceof Error ? `: ${cause.message}` : ''}; the Host does not start`, { cause });
    this.notTheProgram = cause instanceof CannotTurnOn;
    this.name = 'FactsTypeUndeclaredError';
  }
}

/** Fixed reason an ordinary select is refused while a v1 window Review runs. */
export const V1_REVIEW_PAUSE_REASON = 'private Memory Review in progress';

/** gitPublication: how long after a settling that did not close everything it is tried again, doubled each time. */
const PUBLICATION_RETRY_MS = 15_000;
const MAX_PUBLICATION_RETRY_MS = 600_000;
/** gitPublication: how long a write that is about to be sent waits, in all, for a ledger that another OKFy client is busy with. */
const LEDGER_BUSY_WAIT_MS = 5_000;
/** gitPublication: stops lifted by the Host itself in a row, with no Review write that went through between them. */
const MAX_PUBLICATION_REPEATS = 4;
/** gitPublication: the pause before each one after those. */
const PUBLICATION_REPEATED_MS = 24 * 3_600_000;

/** gitPublication: why Review writes stay stopped, where no reconciliation code says it. */
const PUBLICATION_HOLD_TEXT = {
  'epoch-stale': 'OKFy\'s publication epoch names a commit that main no longer has, and OKFy refuses every write until they agree, ' +
    'or until it takes main as rewritten',
  'adapter-unsupported': 'the connected OKFy does not publish by Git refs; nothing was sent',
  'adapter-unknown': 'the connected OKFy could not be asked whether it publishes by Git refs; nothing was sent',
  'git-locked': 'a git at work holds a lock file in the .git directory of the memory, or a killed git left it, and nothing can be ' +
    'published beside it. No Review is asked for meanwhile, and Reviews go on by themselves once the file is gone. If no git is ' +
    'at work in that folder, remove the file',
  'memory-branch': 'the conversation went to another branch, and its memory could not follow yet. Until it does, searches show the ' +
    'memory of the branch before, and nothing is written',
  'review-client-lost': 'the connection to OKFy ended and could not be opened again yet',
  'publication-repeated': 'Review writes were interrupted again and again; the next one waits longer each time, in the end a day',
} as const;
/** Until when (`performance.now()`) a busy ledger is waited for, and whether nobody needs the answer any more. */
interface LedgerWait { until: number; gone: () => boolean }
type PublicationHoldCode = keyof typeof PUBLICATION_HOLD_TEXT | ReviewWriteReconcileCode;
const publicationHoldText = (code: string): string =>
  (PUBLICATION_HOLD_TEXT as Record<string, string>)[code] ?? REVIEW_WRITE_RECONCILE_TEXT[code as ReviewWriteReconcileCode] ?? code;

/** State with the write journal set, or with the key removed for null (so a cleared state equals one that never had it). */
function withWriteJournal(
  state: PersistedBundleStrategyState,
  journal: ReviewWriteJournal | null,
): PersistedBundleStrategyState {
  const { reviewWriteJournal: _dropped, ...rest } = state;
  return journal ? { ...rest, reviewWriteJournal: journal } : rest;
}

const COMMIT_RE = /^[0-9a-f]{40,64}$/;
const CONCEPT_ID_RE = /^(?:core|notes)(?:\/[a-z0-9][a-z0-9_-]*)+$/;
const CORE_FILE_RE = /^core(?:\/[a-z0-9][a-z0-9_-]*)+\.md$/;
const HOLD_REASONS: readonly ReviewWriteHoldReason[] = ['uncertain-effect', 'incomplete-plan', 'credit-not-finalized', 'process-lost'];

function exactKeys(value: object, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every(key => keys.includes(key)) && keys.every(key => required.includes(key) || optional.includes(key));
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

type GapRows = Pick<V1UnreviewedGap, 'fromSequence' | 'throughSequence'>;
const overlaps = (a: GapRows, b: GapRows): boolean =>
  a.fromSequence <= b.throughSequence && a.throughSequence >= b.fromSequence;

/** Every attempt that can have published an operation of this plan: the plan's own, and in a record of an earlier Host each write's. */
const attemptsOfPlan = (publications: PublicationJournal | null, journal: ReviewWriteJournal): PublicationAttempt[] =>
  publications ? [journal.planId, ...journal.ops.map(op => op.operationId)].flatMap(id => publications.of(id)) : [];

/**
 * gitPublication: whether the plan is one whole publication (publication-plan.ts): it has the attempt of its plan ID, or it
 * ended before that was opened and says of no operation that it was sent. Without an attempt nothing of it was published.
 */
const isWholePublication = (publications: PublicationJournal | null, journal: ReviewWriteJournal): boolean =>
  publications !== null && (publications.of(journal.planId).length > 0 ||
    (journal.ops.every(op => op.status === 'planned') && attemptsOfPlan(publications, journal).length === 0));

/** The rows an ordinary Review's plan is about, or null. */
function plannedRows(journal: ReviewWriteJournal | null | undefined): GapRows | null {
  const origin = journal?.origin;
  return origin && origin.trigger !== 'gap' && origin.fromSequence !== undefined && origin.throughSequence !== undefined
    ? { fromSequence: origin.fromSequence, throughSequence: origin.throughSequence } : null;
}

/**
 * Strict read of a stored write journal against the state that contains it.
 * Every field must have its exact type and no other field may be present;
 * operations and core paths must be unique; the statuses must be an order
 * the writer can produce; and the record must be bound to this state's
 * active generation, reviewed frontier and confirmed core. Anything else is
 * a reason string: the hold stays and nothing is settled from the record.
 *
 * The recorded core file list is bound here only when no generation is
 * pending (the state then stores the confirmed files). With a pending
 * generation the state stores that core's digest alone, and the journal's
 * own digest field cannot vouch for the list beside it: reconciliation binds
 * the list to that digest from the bundle before it uses it
 * (`reconcileBoundWriteHold`), and keeps the hold when it cannot.
 */
export function readReviewWriteJournal(
  value: unknown,
  state: PersistedBundleStrategyState,
  currentSequence: Sequence,
): { ok: true; journal: ReviewWriteJournal } | { ok: false; reason: string } {
  const bad = (reason: string) => ({ ok: false as const, reason });
  if (!isPlainObject(value)) return bad('not an object');
  if (!exactKeys(value, ['version', 'planId', 'createdAt', 'activeGeneration', 'reviewedThroughSequence',
    'proposedThroughSequence', 'coreBefore', 'coreBeforeSha256', 'writer', 'ops', 'state'],
    ['blockedReason', 'origin', 'originStructured', 'sourceSha256'])) {
    return bad('missing or unknown fields');
  }
  const j = value as unknown as ReviewWriteJournal;
  // Why the Review started (write-origin.ts): absent in a journal made before the field existed, and then
  // nothing is put in its place; present, it is one of the Host's own fixed records.
  if ('origin' in value && !isReviewWriteOrigin(j.origin)) return bad('malformed origin');
  // The form the origin was sent in: only ever `true`, and only beside an origin.
  if ('originStructured' in value && (j.originStructured !== true || !('origin' in value))) return bad('malformed origin form');
  if (j.version !== 2) return bad('unsupported version');
  if (typeof j.planId !== 'string' || !OPERATION_ID_RE.test(j.planId)) return bad('malformed plan ID');
  if (!Number.isSafeInteger(j.createdAt) || j.createdAt < 0) return bad('malformed creation time');
  if (j.state !== 'writing' && j.state !== 'blocked') return bad('malformed state');
  if (j.blockedReason !== undefined && (j.state !== 'blocked' || !HOLD_REASONS.includes(j.blockedReason))) {
    return bad('malformed blocked reason');
  }
  if (!isPlainObject(j.writer) || !exactKeys(j.writer, ['host', 'epoch']) ||
      typeof j.writer.host !== 'string' || !OPERATION_ID_RE.test(j.writer.host) ||
      !Number.isSafeInteger(j.writer.epoch) || j.writer.epoch < 1) {
    return bad('malformed writer identity');
  }

  // Generation and frontier: exactly the containing state's (a hold never moves either).
  if (typeof j.activeGeneration !== 'string' || j.activeGeneration !== state.activeGeneration.tag) {
    return bad('not bound to the active generation');
  }
  if (!Number.isSafeInteger(j.reviewedThroughSequence) || j.reviewedThroughSequence !== state.reviewedThroughSequence) {
    return bad('not bound to the reviewed frontier');
  }
  if (!Number.isSafeInteger(j.proposedThroughSequence) || j.proposedThroughSequence < j.reviewedThroughSequence ||
      j.proposedThroughSequence > currentSequence) {
    return bad('malformed proposed frontier');
  }
  // Only beside bounds that are the plan's own: up to its proposed frontier, after what was reviewed before it.
  if ('sourceSha256' in value && (typeof j.sourceSha256 !== 'string' || !SHA256_RE.test(j.sourceSha256) ||
      !j.origin || j.origin.trigger === 'gap' || j.origin.fromSequence === undefined ||
      j.origin.fromSequence <= j.reviewedThroughSequence || j.origin.throughSequence !== j.proposedThroughSequence)) {
    return bad('malformed source digest');
  }

  // Core: exactly the confirmed generation's.
  if (typeof j.coreBeforeSha256 !== 'string' || !SHA256_RE.test(j.coreBeforeSha256) ||
      j.coreBeforeSha256 !== (state.pendingGeneration ?? state.activeGeneration).coreSha256) {
    return bad('not bound to the confirmed core');
  }
  if (!Array.isArray(j.coreBefore)) return bad('malformed recorded core');
  const corePaths = new Map<string, string>();
  for (const file of j.coreBefore as unknown[]) {
    if (!isPlainObject(file) || !exactKeys(file, ['relativePath', 'sha256']) ||
        typeof file.relativePath !== 'string' || !CORE_FILE_RE.test(file.relativePath) ||
        typeof file.sha256 !== 'string' || !SHA256_RE.test(file.sha256) || corePaths.has(file.relativePath)) {
      return bad('malformed or repeated recorded core file');
    }
    corePaths.set(file.relativePath, file.sha256);
  }
  if (state.pendingGeneration === null) {
    // No pending generation: the confirmed core is the stored active files, file by file.
    if (corePaths.size !== state.activeFiles.length ||
        state.activeFiles.some(f => corePaths.get(f.relativePath) !== sha256Text(f.content))) {
      return bad('recorded core files differ from the active generation');
    }
  }

  // The most any plan may carry (an idle pass, v1IdleReview: its updates, its timeline page and the timeline pages it
  // folds): a journal is read back whatever the recipe says now.
  if (!Array.isArray(j.ops) || j.ops.length < 1 || j.ops.length > MAX_REVIEW_WRITE_JOURNAL_OPS) {
    return bad('malformed operation list');
  }
  const operationIds = new Set<string>([j.planId]);
  const conceptIds = new Set<string>();
  // confirmed*, then at most one in-flight/uncertain/refused, then planned*.
  let phase: 'confirmed' | 'planned' = 'confirmed';
  for (const op of j.ops as unknown[]) {
    if (!isPlainObject(op)) return bad('malformed operation');
    const o = op as unknown as ReviewWriteJournalOp;
    const confirmed = o.status === 'confirmed';
    const deletes = o.mode === 'delete';
    const moves = o.mode === 'move';
    if (!exactKeys(op, ['conceptId', 'mode', 'operationId', 'baseSha256', 'requestSha256', 'status',
      ...(confirmed ? ['commit', 'versionSha256'] : []),
      ...(deletes ? ['bases', ...(o.destination !== undefined ? ['destination'] : [])] : []),
      ...(moves ? ['bases', 'destination'] : [])])) {
      return bad('operation has missing or unknown fields');
    }
    if (typeof o.conceptId !== 'string' || !CONCEPT_ID_RE.test(o.conceptId) || conceptIds.has(o.conceptId)) {
      return bad('malformed or repeated operation target');
    }
    if (typeof o.operationId !== 'string' || !OPERATION_ID_RE.test(o.operationId) || operationIds.has(o.operationId)) {
      return bad('malformed or repeated operation ID');
    }
    if (o.mode !== 'create' && o.mode !== 'update' && o.mode !== 'delete' && o.mode !== 'move' && o.mode !== 'fold') {
      return bad('malformed operation mode');
    }
    // An idle Review fold (v1IdleReview.fold): the Host's own update of a timeline page, at the base the pass read.
    if (o.mode === 'fold' && !o.conceptId.startsWith('notes/timeline/')) return bad('malformed fold operation');
    if (moves) {
      // An idle Review move: a notes/ page to a new notes/ ID outside notes/timeline/, its own base and the new ID's
      // `absent` among the bases sent, every other one a notes/ page whose links the move rewrote, and the old ID's
      // version, once confirmed, absent.
      const bases = o.bases as unknown;
      const notTimeline = (id: unknown) => typeof id === 'string' && id.startsWith('notes/') && !id.startsWith('notes/timeline/');
      if (!notTimeline(o.conceptId) || typeof o.destination !== 'string' || !CONCEPT_ID_RE.test(o.destination) ||
          !notTimeline(o.destination) || o.destination === o.conceptId || !isPlainObject(bases) ||
          (bases as Record<string, unknown>)[o.conceptId] !== o.baseSha256 ||
          (bases as Record<string, unknown>)[o.destination] !== 'absent' ||
          Object.entries(bases as Record<string, unknown>).some(([id, base]) => id !== o.destination &&
            (!CONCEPT_ID_RE.test(id) || !id.startsWith('notes/') || typeof base !== 'string' || !SHA256_RE.test(base))) ||
          (confirmed && o.versionSha256 !== 'absent')) {
        return bad('malformed move operation');
      }
    }
    if (deletes) {
      // An idle Review delete: a notes/ page, its own base among the bases sent, every other one a page whose
      // links the delete rewrote to its destination (never a core/ page; with no destination, none), and its
      // version, once confirmed, absent.
      const bases = o.bases as unknown;
      if (!o.conceptId.startsWith('notes/') || !isPlainObject(bases) ||
          (bases as Record<string, unknown>)[o.conceptId] !== o.baseSha256 ||
          Object.entries(bases as Record<string, unknown>).some(([id, base]) =>
            !CONCEPT_ID_RE.test(id) || id.startsWith('core/') || typeof base !== 'string' || !SHA256_RE.test(base)) ||
          (o.destination !== undefined && (typeof o.destination !== 'string' || !CONCEPT_ID_RE.test(o.destination) ||
            !o.destination.startsWith('notes/') || o.destination === o.conceptId)) ||
          (o.destination === undefined && Object.keys(bases as Record<string, unknown>).length !== 1) ||
          (confirmed && o.versionSha256 !== 'absent')) {
        return bad('malformed delete operation');
      }
    }
    if (typeof o.baseSha256 !== 'string' || (o.mode === 'create' ? o.baseSha256 !== 'absent' : !SHA256_RE.test(o.baseSha256))) {
      return bad('operation base does not fit its mode');
    }
    if (typeof o.requestSha256 !== 'string' || !SHA256_RE.test(o.requestSha256)) return bad('malformed request digest');
    if (confirmed && (typeof o.commit !== 'string' || !COMMIT_RE.test(o.commit) ||
        typeof o.versionSha256 !== 'string' || !(SHA256_RE.test(o.versionSha256) || ((deletes || moves) && o.versionSha256 === 'absent')))) {
      return bad('malformed confirmed receipt');
    }
    if (o.conceptId.startsWith('core/') && (corePaths.get(`${o.conceptId}.md`) ?? 'absent') !== o.baseSha256) {
      return bad('core operation base differs from the recorded core');
    }
    if (o.status === 'confirmed') {
      if (phase !== 'confirmed') return bad('impossible operation order');
    } else if (o.status === 'in-flight' || o.status === 'uncertain' || o.status === 'refused') {
      if (phase !== 'confirmed') return bad('impossible operation order');
      phase = 'planned';
    } else if (o.status === 'planned') {
      phase = 'planned';
    } else {
      return bad('malformed operation status');
    }
    conceptIds.add(o.conceptId);
    operationIds.add(o.operationId);
  }
  return { ok: true, journal: j };
}

/** The one operation a hold is open on: the dispatched one with no recorded outcome, else the first not confirmed, else the first. */
export function openReviewWriteOperation(journal: ReviewWriteJournal): ReviewWriteJournalOp {
  return journal.ops.find(op => op.status === 'in-flight' || op.status === 'uncertain') ??
    journal.ops.find(op => op.status !== 'confirmed') ?? journal.ops[0]!;
}

/**
 * The one fixed sentence of each reconciliation result. A result never
 * carries exception text, a bundle path or bundle bytes: what an exception
 * said goes to the Host's own stderr only (bounded), under the same code.
 */
export const REVIEW_WRITE_RECONCILE_TEXT: Readonly<Record<ReviewWriteReconcileCode, string>> = Object.freeze({
  'reconciled': 'The hold is reconciled: no write dispatched; credited is only what the bundle proves reviewed',
  'already-running': 'A reconciliation of this hold is already running',
  'binding-required': 'Reconciliation requires the exact agent, bundle DNA digest and open operation ID',
  'review-running': 'A Memory Review pass is running',
  'store-unavailable': 'The memory state store is unavailable',
  'binding-mismatch': 'The named agent or bundle is not the one this memory strategy is bound to',
  'no-durable-record': 'The stop has no durable operation record; reconcile the bundle and restart the Host',
  'no-hold': 'No durable Review write hold is recorded',
  'journal-unreadable': 'The stored write journal is unreadable or unbound; the hold stays',
  'operation-mismatch': 'The named operation is not the open operation of this hold',
  'dna-unavailable': 'Verified DNA is unavailable; the hold stays',
  'evidence-unreadable': 'Bundle evidence unreadable; the hold stays',
  'writer-foreign':
    'A dispatched operation has no committed receipt and its writer belonged to another Host process: ' +
    'its exit cannot be proven here, so absence is not settled; the hold stays',
  'writer-exit-unconfirmed': 'The Review writer process could not be confirmed exited; the hold stays',
  'state-changed': 'Memory state changed while the writer was drained; the hold stays',
  'diverged': 'At least one recorded operation matches neither its committed receipt nor its base; inspect the bundle',
  'uncommitted': 'The bundle holds uncommitted bytes for the ledger or a recorded concept; a working-tree receipt is not a commit',
  'writer-unsettled': 'A dispatched operation has no committed receipt and its writer is not proven exited',
  'core-uncommitted': 'On-disk core differs from the committed bundle',
  'core-not-confirmed':
    'On-disk core, with the landed core writes undone, is not the confirmed generation; the hold stays',
  'recorded-core-unbound':
    'The journal\'s recorded core file list is not the confirmed generation\'s core; the hold stays',
  'head-moved': 'The bundle HEAD moved during reconciliation; the hold stays',
  'publication-unsettled':
    'A Git publication is not settled: a writer is not excluded, or the evidence is missing, damaged or unreadable; the hold stays',
  'ledger-unknown': 'OKFy could not say whether the memory ledger holds only committed rows and pending proposals; the hold stays',
  'ledger-changed': 'Committed rows of the memory ledger are altered or missing on disk or in the index; the hold stays',
  'ledger-invalid': 'The memory ledger holds an uncommitted row that is not a pending proposal; the hold stays',
  'ledger-short': 'The memory ledger is shorter than the committed one, and OKFy has not confirmed that it was completed; the hold stays',
  'ledger-fragment': 'The memory ledger ends in an incomplete row, and OKFy has not confirmed that it was set aside; the hold stays',
  'main-not-validated': 'The bundle\'s current main could not be validated as the confirmed memory; the hold stays',
  'save-failed': 'Reconciled state could not be saved; the hold stays',
});

/** The snapshot state a resident's memory state is stored under. */
export function memoryStateId(namespace: string): string {
  return `${namespace}/bundle-memory:okfy-state`;
}

/** The stored memory state exactly as the store holds it, and whether it was ever registered. Throws when the store cannot answer. */
export function readStoredMemoryState(
  store: Pick<JsStore, 'listStates' | 'getStateJson' | 'currentSequence'>,
  stateId: string,
): { registered: boolean; value: unknown; currentSequence: Sequence } {
  return {
    registered: store.listStates().some(s => s.id === stateId),
    value: store.getStateJson(stateId) ?? null,
    currentSequence: store.currentSequence(),
  };
}

/**
 * What is structurally wrong with a stored version 3 state (its DNA binding
 * and write journal aside), or null. Read alike by every start (loadState),
 * initial-baseline.ts and the look at a store with no session index
 * (settled-state.ts).
 */
export function storedStateFault(raw: PersistedBundleStrategyState, currentSequence: Sequence): string | null {
  if (!raw.activeFiles.every(f => f && typeof f.relativePath === 'string' && typeof f.content === 'string'))
    return 'Malformed stored active core';
  const active = snapshot(raw.activeFiles);
  if (active.sha256 !== raw.activeGeneration?.coreSha256)
    return 'Stored active core digest mismatch';
  if (!Number.isSafeInteger(raw.anchor) || raw.anchor < 0 || raw.anchor > currentSequence ||
      !Number.isSafeInteger(raw.reviewedThroughSequence) || raw.reviewedThroughSequence < 0 ||
      raw.reviewedThroughSequence > currentSequence ||
      !Array.isArray(raw.generations) ||
      !Number.isSafeInteger(raw.activeGeneration.gen) || raw.activeGeneration.gen < 0 ||
      raw.activeGeneration.tag !== `gen.${raw.activeGeneration.gen}` ||
      raw.generations.at(-1)?.coreSha256 !== active.sha256 ||
      raw.generations.at(-1)?.gen !== raw.activeGeneration.gen)
    return 'Invalid stored memory frontier';
  if (!validPendingGeneration(raw.pendingGeneration, raw)) return 'Invalid pending generation';
  if (!validV1Pressure(raw.v1Pressure, currentSequence) || !validV1Gaps(raw.v1Gaps, currentSequence))
    return 'Invalid stored v1 pressure episode or gap record';
  // An owed v1 move is never past the credit it was saved with.
  if (!validV1WindowMove(raw.v1WindowMove, raw.reviewedThroughSequence) ||
      (raw.v1CarriedThrough !== undefined && !seqOk(raw.v1CarriedThrough, raw.reviewedThroughSequence)))
    return 'Invalid stored v1 window move';
  if (!validV1Handoff(raw.v1Handoff, currentSequence))
    return 'Invalid stored v1 window handoff';
  // A record ends where a credit does, or where a gap does that a Gap Review closed.
  if (!validTimelineRecords(raw.v1TimelineRecords, handledThrough(raw)))
    return 'Invalid stored Timeline records';
  if (!validRecovery(raw.v1Recovery, currentSequence))
    return 'Invalid stored Timeline recovery account';
  if (!validV1HandoffWake(raw.v1HandoffWake, currentSequence))
    return 'Invalid stored v1 handoff wake record';
  if (!validV1Timeline(raw.v1Timeline))
    return 'Invalid stored v1 timeline record';
  if (!validNewTopic(raw.v1NewTopic, currentSequence))
    return 'Invalid stored end of a topic';
  if (!validOwnerAdoptions(raw.ownerAdoptions, raw.activeGeneration.gen))
    return 'Invalid stored owner adoption record';
  if (!validConfirmedMain(raw.confirmedMain))
    return 'Invalid stored first confirmed version';
  return null;
}

/**
 * A stored version 3 state with every side field that is not of its form rebuilt, and the names of those. What binds the
 * conversation to its memory stays as stored, and storedStateFault goes on to refuse a fault in it: the active core and its
 * generation, the window's start, the reviewed frontier, the write journal. A side field only saves work or says what is
 * owed: what of it is of its form stays, and the rest is found again from the conversation, the timeline and the bundle.
 *
 * - v1Gaps, v1TimelineRecords, ownerAdoptions, v1Recovery: only the rows or accounts at fault go. A lost gap that has a
 *   timeline entry is still open by that; one with no account is retried only as the bundle's history allows (gap-retry.ts).
 * - v1Timeline: goes on at the timeline's own length (`timelineLength`); entries still owed to it are lost.
 * - pendingGeneration, with `committed` (gitPublication) alone: the core committed on top of the active one is taken again
 *   at the next look (adoptCommitted), and so is a DNA.
 * - v1Pressure, v1WindowMove and the rest: none. A window over its room begins an episode anew, a move that is owed no
 *   more is made at the next one, a version not noted yet is validated afresh.
 */
export function rebuildSideFields(raw: PersistedBundleStrategyState, currentSequence: Sequence, timelineLength: number, committed: boolean):
    { state: PersistedBundleStrategyState; rebuilt: string[] } {
  const state = { ...raw };
  const rebuilt: string[] = [];
  const mend = <K extends keyof PersistedBundleStrategyState>(key: K, valid: (value: unknown) => boolean, to?: PersistedBundleStrategyState[K]): void => {
    if (valid(state[key])) return;
    rebuilt.push(key);
    if (to === undefined) delete state[key];
    else state[key] = to;
  };
  const rows = (value: unknown, valid: (rows: unknown[]) => boolean): never[] => (Array.isArray(value) ? value.filter((row) => valid([row])) : []) as never[];
  if (committed) mend('pendingGeneration', (value) => validPendingGeneration(value as PendingGeneration | null, state), null);
  mend('v1Pressure', (value) => validV1Pressure(value, currentSequence));
  mend('v1Gaps', (value) => validV1Gaps(value, currentSequence), rows(state.v1Gaps, (one) => validV1Gaps(one, currentSequence)));
  mend('v1WindowMove', (value) => validV1WindowMove(value, state.reviewedThroughSequence));
  mend('v1CarriedThrough', (value) => value === undefined || seqOk(value, state.reviewedThroughSequence));
  mend('v1Handoff', (value) => validV1Handoff(value, currentSequence));
  const handled = handledThrough(state);
  mend('v1TimelineRecords', (value) => validTimelineRecords(value, handled), rows(state.v1TimelineRecords, (one) => validTimelineRecords(one, handled)));
  mend('v1Recovery', (value) => validRecovery(value, currentSequence), !isPlainObject(state.v1Recovery) ? undefined
    : Object.fromEntries(Object.entries(state.v1Recovery).filter(([key, value]) => validRecovery({ [key]: value }, currentSequence))));
  mend('v1HandoffWake', (value) => validV1HandoffWake(value, currentSequence));
  mend('v1Timeline', validV1Timeline, { next: timelineLength, owed: [] });
  const { gen } = state.activeGeneration;
  mend('ownerAdoptions', (value) => validOwnerAdoptions(value, gen), rows(state.ownerAdoptions, (one) => validOwnerAdoptions(one, gen)));
  mend('confirmedMain', validConfirmedMain);
  mend('v1NewTopic', (value) => validNewTopic(value, currentSequence));
  mend('v1Tidied', (value) => value === undefined || typeof value === 'string');
  return { state, rebuilt };
}

/** The last sequence a Review or a recorded gap covers. */
const handledThrough = (state: PersistedBundleStrategyState): Sequence =>
  (state.v1Gaps ?? []).reduce((max, gap) => Math.max(max, gap.throughSequence), state.reviewedThroughSequence);

function validPendingGeneration(pending: PendingGeneration | null, state: PersistedBundleStrategyState): boolean {
  return pending === null || (!!pending && pending.gen === state.activeGeneration.gen + 1 &&
    pending.tag === `gen.${pending.gen}` && Array.isArray(pending.provenance) &&
    Number.isSafeInteger(pending.reviewedThroughSequence) && (pending.dna === undefined || validDnaInUse(pending.dna)) &&
    // Equal only for core effects staged without credit (an explicit
    // reconciliation or an owner adoption), which never advance the frontier.
    pending.reviewedThroughSequence >= state.activeGeneration.reviewedThroughSequence &&
    pending.reviewedThroughSequence <= state.reviewedThroughSequence);
}

function validConfirmedMain(value: unknown): boolean {
  if (value === undefined) return true;
  return isPlainObject(value) && exactKeys(value, ['branch', 'commit', 'tree']) && typeof value.branch === 'string' && value.branch !== '' &&
    [value.commit, value.tree].every(id => typeof id === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id));
}

function defaultState(core: CoreSnapshot, dnaSha256: string, dna: DnaInUse | null = null): PersistedBundleStrategyState {
  const gen0: BundleGenerationRecord = {
    gen: 0,
    tag: 'gen.0',
    gitCommit: null,
    coreSha256: core.sha256,
    reviewedThroughSequence: 0,
    activatedAt: Date.now(),
    provenanceCount: 0,
  };
  return {
    version: 3,
    dnaSha256,
    ...(dna ? { activeDna: { ...dna, generation: gen0.tag } } : {}),
    activeFiles: core.files,
    anchor: 0,
    reviewedThroughSequence: 0,
    activeGeneration: gen0,
    pendingGeneration: null,
    generations: [gen0],
  };
}

/**
 * The context of an agent whose older messages are folded into summaries by another strategy (with-summaries.ts). The memory then
 * keeps its own window, from its anchor on, which the agent does not see: what is still to be reviewed.
 */
export interface ContextBesideMemory {
  /**
   * The agent's context as it would be sent now, where it holds each of `rows` whole and unchanged and is not over `mostTokens`, with
   * the tokens of what it holds beside them; null where it doesn't. A Review sent over it reads the agent's cached prefix.
   */
  shared(rows: readonly StoredMessage[], mostTokens: number): { entries: ContextEntry[]; leadTokens: number } | null;
  /** How many tokens of the newest messages the agent's context surely holds whole. */
  rawTokens(): number;
}

/**
 * BundleMemoryStrategy — ContextStrategy for bundle memory.
 *
 * Key invariants:
 * - `ownsSystemPrompt = true`: host leaves `agent.systemPrompt = ''` and omits
 *   folding-specific host lines; DNA is the sole text of rules injected first.
 * - Fail-closed DNA gate: refuses `select()` with `DnaUnavailableError` if
 *   verified DNA was not loaded/injected.
 * - Full raw history retained in Chronicle (searchable via existing `HistoryModule`).
 * - Never cuts unreviewed material, never crosses a tool exchange, never treats
 *   uncertain effects as reviewed.
 * - When no safe coherent cut fits, pauses new ordinary turns and notifies the
 *   service channel while allowing Memory Review to finish.
 * - Activates `gen.N` from updated Git-versioned `core/` at a real rollover.
 */
export class BundleMemoryStrategy implements ContextStrategy {
  /** The agent's context, where another strategy lays it out and this one keeps the memory alone; null where this one does both. */
  beside: ContextBesideMemory | null = null;
  readonly name = 'bundle-memory';
  readonly ownsSystemPrompt = true;
  readonly maxMessageTokens?: number;
  readonly renderedForms = ['raw', 'omitted'] as const;

  private readonly config: ResolvedBundleMemoryConfig;
  private readonly coordinator: BundleMemoryCoordinator;
  private readonly model: string;

  private store: JsStore | null = null;
  private stateId = 'bundle-memory:okfy-state';
  /** nativeReview.v1Timeline: the append-only state that holds the timeline, beside the strategy's own. */
  private timelineId = 'bundle-memory:v1-timeline';
  /** The timeline cannot be written in this process (its state could not be registered): nothing is owed to it. */
  private v1TimelineOff = false;
  /** Operator diagnostic for the last successfully saved Review in this process only, never a journal or timeline field. */
  private v1TimelinePageMissing?: TimelinePageMissingReason;
  /**
   * v1IdleReview.fold: the snapshot state that keeps where the idle task list's scans stopped (IdleScanCursor), beside
   * the strategy's own state so that state's shape is unchanged. Registered only with fold on.
   */
  private idleScanId = 'bundle-memory:idle-scan';
  /** The idle scan state is registered in the store; false: the cursor is kept in this process only. */
  private idleScanStored = false;
  /** The cursor this process last saved (also when the store refused it); null: read the stored one. */
  private idleScanMemory: IdleScanCursor | null = null;
  /**
   * Owed entries numbered below this were found in the timeline, each equal to the item at its number, or
   * appended there, by this process's last walk over the owed list. Null before the first walk.
   */
  private v1TimelineVerified: number | null = null;
  /** The last reason an owed entry was not written; null after a write that left nothing owed unwritten. */
  private v1TimelineFault: V1TimelineFault | null = null;
  private branch?: string;
  private storageFault = false;
  private detached = false;
  private lastStrategyCtx: StrategyContext | null = null;
  private lastUsableBudget: number | null = null;
  private lastActivityAt: number | null = null;
  /** v1Snapshot: background Pressure Reviews of the window at `anchor` that were not credited, and when the next may start. */
  private v1PressureFailed: { anchor: Sequence; count: number; notBefore: number } | null = null;
  /** v1IdleReview.quietAfterMs: when the last quiet start began, in this process (a restart forgets it). */
  private v1LastQuietStartAt: number | null = null;
  private state!: PersistedBundleStrategyState;
  private lastSelectionCause: string | undefined;
  /** The last committed request's cache keys (withCacheMarkers): in memory only, null before the first one. */
  private prevCacheKeys: string[] | null = null;
  /** A `/newtopic` is at work (endTopic): the last row of the topic it ends. Until it is done the Host starts no Review or wake of its own. */
  private endingTopic: { through: Sequence } | null = null;
  private activeReviewPromise: Promise<MemoryReviewOutcome | MemoryReviewFailure> | null = null;
  private reconcilingWriteHold = false;
  private activeReviewMode: ReviewMode | null = null;
  /** The pass in flight is a v1 window pass (offeredBoundary), not the prototype or bounded-recovery lane. */
  private activeReviewV1 = false;
  /** The v1 pass in flight's AF ordinary-start hold (released when the pass settles). */
  private activeReviewHold: NativeReviewPassOptions['hold'] | null = null;
  /**
   * The v1 pass in flight was opened without AF's hold (v1EarlyStartFraction):
   * ordinary turns start beside it on the unchanged window, and the pass is
   * withdrawn at its next effect once one is alive or has stored anything.
   */
  private activeReviewYields = false;
  /** nativeReview.v1GapReview: the late pass in flight can be ended (its model round), and whether it has begun to write. */
  private v1LateAbort: AbortController | null = null;
  /**
   * v1IdleReview.fold: step 2 of an Idle Review, owed since step 1 was credited; null: none is owed. Undefined: this
   * process has not looked yet (v1TidyDue derives it from the last Idle record). `tries` sets the pause, `failed` ends them.
   */
  private v1Tidy: { trigger: ReviewWriteTrigger; tries: number; failed: number; notBefore: number } | null | undefined;
  private v1LateWriting = false;
  /** nativeReview.v1GapReview: gaps this process tried and will not try again, the earliest next start, the last outcome. */
  private v1LateTried = new Map<Sequence, number | undefined>();
  /** nativeReview.v1GapReview: what the bundle's history said of a gap, and the held reasons already logged. */
  private v1GapProofs = new Map<string, GapHistory>();
  private v1GapHeldSaid = new Set<string>();
  private v1LateNotBefore = 0;
  /** v1HandoffWake, this process only: the move whose wake needs nothing more (handed to the framework, or a row was stored after the credit). */
  private v1HandoffWakeSettled: Sequence | null = null;
  /** v1HandoffWake, this process only: the move whose wake the module was given (a yes is said once). */
  private v1HandoffWakeTaken: Sequence | null = null;
  /** v1HandoffWake: no ask before this time (after an ask the framework did not take). */
  private v1HandoffWakeNotBefore = 0;
  /** nativeReview.v1GapReview: by gap, how often its late Review's request failed in this process. */
  private v1LateRequestFailures = new Map<number, number>();
  /** Per gap: late passes of this process that ended on a write refused for a moved base. */
  private v1LateConflicts = new Map<number, number>();
  /** nativeReview.v1GapReviewProvider / v1GapReviewModel: requests of the configured route that failed since a pass by it last ended well, and until when the agent's own model stands in for it. */
  private v1LateRouteFailures = 0;
  private v1LateRouteRests = 0;
  private v1LateLast: V1LateReviewStatus['last'] = null;
  /** nativeReview.v1GapReview: the timeline as last read for the late Review, by the number the next entry will take. */
  private v1LateEntriesCache: { next: number; entries: V1TimelineEntry[] } | null = null;
  /** nativeReview.v1Handoff: the oldest stretch without a record, by the state fields it was read from. */
  private v1OutstandingCache: { key: readonly unknown[]; stretch: OutstandingStretch | null } | null = null;
  /** nativeReview.v1Handoff: the end of the gap whose Gap Review is in flight, for the account of its writes (v1Recovery.wrote). */
  private v1LateGapThrough: Sequence | null = null;
  /** nativeReview.v1Handoff: that Gap Review is a long retry, which nothing waits for. */
  private v1LateGapLong = false;
  /**
   * A v1 opening's AF hold ended (whichever way: an unused or replaced
   * opening, a pass that never started, a settled pass, its timeout) with
   * input stored while it stood (a wake it parked), and no ordinary select
   * has served it since: no v1 pass opens again, and so takes the hold again,
   * before one has. Decided when the hold ends (v1HoldEnded), never when a
   * late consumer settles. Cleared by the next committing select.
   */
  private v1YieldToOrdinary = false;
  /** Committing (not dry-run) selects so far: an ordinary select ran between two readings. */
  private committingSelects = 0;
  private pilotReviewAdmission?: () => boolean;
  private pilotReviewSend?: <T>(send: () => Promise<T>) => Promise<T>;
  private pilotReviewSpent = false;
  private lastNativeAttemptedKey: string | null = null;
  private lastNativeAssessedKey: string | null = null;
  private lastNativeAssessment: NativeReviewAssessment | null = null;
  /**
   * After AF declined the shared round (busy, guard or compile work, a hook
   * grant: often transient, and not always visible in the assessment key),
   * the same key may be reassessed from this instant; null otherwise. The
   * delay doubles per consecutive decline, so a lasting decline neither
   * spins maintenance nor repeats the (deduplicated) notice.
   */
  private nativeDeclineRetryAt: number | null = null;
  /** Consecutive withdrawn native passes (reassessment backoff); reset by any pass that is not withdrawn. */
  private nativeWithdrawStreak = 0;
  /** Native passes started in this process (a local ordinal for the pass's outcome line only). */
  private nativePassOrdinal = 0;
  private nativeDeclineStreak = 0;
  private nativeAlertCode: string | null = null;
  /**
   * The one native assessment that may be assembling a request, from before
   * its first await until its pass has begun or it gave up. A competing
   * tick or manual request does not start a second one, and only the owner
   * releases it.
   */
  private nativeAssessmentOwner: object | null = null;
  /** Reassessments used for a failed pass over a blocked window, per backlog. */
  private nativeBlockedRetry: { key: string; count: number } | null = null;
  /** The window pass's own boundary, never a later shared Review frontier. */
  private v1WindowBoundary: Sequence | null = null;
  /** nativeReview.v1Window + v1AutoStart (enabled): the pressure policy below applies. */
  private readonly v1Auto: boolean;
  /**
   * A settled pressure episode's move: rows through this sequence are
   * handled (credited, or recorded as a gap), so the next window may start
   * right after it. Null otherwise.
   */
  private v1MoveThrough: Sequence | null = null;
  /**
   * The settled move through this sequence was decided with no turn alive (v1NoTurnAlive): a tool call with
   * no stored result before it can get none any more, and neither it nor a unit with an uncertain effect
   * holds the move (checkCutAt `relaxed`). Read only while it equals v1MoveThrough. In memory only: after a
   * restart the episode decides it again.
   */
  private v1MoveRelaxed: Sequence | null = null;
  /** Why the last look at the next window start refused it; null when it did not. */
  private v1RollBlocker: V1MoveBlocker | null = null;
  /**
   * nativeReview.v1Snapshot: the credit that owes the move landed while a turn was alive, and the Host
   * has no account yet that that turn ended. The window does not move meanwhile (v1NextWindowStart): the
   * framework compiles a turn once, but a stream restart compiles the same turn again, and that compile
   * keeps the window the turn began on. Ended by the framework's receipt of a stream that ended
   * naturally (v1NoteAnswered) and by a tick that finds no turn alive; every credit sets it anew. A
   * settled pressure episode's move does not read it. In memory only: a restarted Host has no turn alive.
   */
  private v1MoveTurnAlive = false;
  /** What the last admitted ordinary start holds beside its messages (requestHead); null when it can't be told. */
  private v1OrdinaryHead: string | null = null;
  /** Requests the guard has seen: one seen again is a stream's continuation round. Weak keys keep none alive. */
  private v1SeenRequests = new WeakSet<object>();
  /** The last ordinary request handed to the adapter, as digests, until its usage arrives; null when it can't be told. */
  private v1SentRequest: { anchor: Sequence; branch: string; sent: SentRequest } | null = null;
  /**
   * The provider reading of the last ordinary request (AF reportRealInputTokens):
   * its real input, and the request it was. None from the moment a later one
   * is sent. In memory only: a restarted Host has none.
   */
  private v1Reading: V1ProviderReading | null = null;
  /** The longest reply of an ordinary request (agent.maxTokens), as last read from the framework (v1AdmissionCap). */
  private v1ReplyTokens = 0;
  /**
   * agent.mayPassHardLimit: the window whose turn was let go past the hard limit (v1PassHardLimit). `going` until that turn has
   * ended, however it does (v1TurnEnded). `refused` where it was too much for the model's limit too, or for the provider: no
   * turn of the same window is let go again, and its recovery goes on as without the permission.
   */
  private v1Past: { anchor: Sequence; branch: string; state: 'going' | 'refused' } | null = null;
  /**
   * The ordinary stream now open on this window (cacheTtlMs only): the rows
   * its opening compile selected, each with its digest as that select read
   * it (compileReadDigest), the last of them, and when its latest request
   * passed the pack guard (assertProviderPack: built, and handed to
   * transport next). Usage arriving proves nothing about how a call ended,
   * so this is not yet a call to count from.
   */
  private v1OpenStream: {
    anchor: Sequence; branch: string; through: Sequence; requestAt: number | null; selected: ReadonlyMap<string, string | undefined>;
    /** Rows of the window that the opening request held only as a summary (noteFoldedRows). */
    folded?: ReadonlySet<string>;
  } | null = null;
  /**
   * The last ordinary stream of this window that AF's answered-request
   * receipt confirmed (v1NoteAnswered): when its last request began (`at`,
   * the cache TTL's point), when the receipt came (`answeredAt`: the answer
   * was stored, the point the early start's idle time counts from), the
   * last row its opening compile selected, the last row stored when the
   * receipt came (`end`: the stream's own rows lie after `through` and up
   * to it), the rows the receipt names as carried whole by that request
   * (`read`: id to the digest the select read), and whether the cache TTL
   * start was already used for it. Never set by a refused, cut, failed or
   * aborted stream, a Review round, a keepalive, a wake or a stored
   * message. In memory only: a restarted Host has none.
   */
  private v1LastOrdinaryCall: {
    anchor: Sequence; branch: string; at: number; answeredAt: number; through: Sequence; end: Sequence;
    read: ReadonlyMap<string, string>; notices: ReadonlyMap<string, string>; ttlStartUsed: boolean;
    /** A due start that waits for input was logged for this turn (v1InputWaiting). */
    waitLogged?: true;
  } | null = null;
  /**
   * AF's answered-request receipt hook (answered-request.ts). Present only
   * with cacheTtlMs: AF prepares the receipt for a strategy that has it, and
   * without the option nothing reads one.
   */
  noteAnsweredRequest?: (receipt: AnsweredRequestReceipt) => void;
  /** Review model rounds a pressure pass handed to transport (no model start vs a failed model round). */
  private v1PressureRoundsSent = 0;

  /** The last process of this store ended while a turn waited for a Review (restoreV1Pressure, v1WakeLostTurn). */
  private v1LostTurn: readonly string[] | null = null;
  /** Whether this process has looked for a saved episode: one found later is of a branch it switched to, where no process ended. */
  private v1Restored = false;
  /** One episode survives appended/edited rows, refused recompiles and (persisted) a restart. */
  private admissionPressure: V1PressureEpisode | null = null;
  /** nativeReview.v1SnapshotBeside: said once that this framework does not admit a round beside a turn. */
  private v1BesideUnsupportedSaid = false;
  /** v1NoteRequestBeside: the last assembled ordinary request's estimate beside its rows; null before the first one. */
  private v1RequestBeside: number | null = null;
  /** The start that a soft limit too close to the hard one was lowered to, once said in the log. */
  private v1SoftLowered: number | null = null;
  /** The system text and the tools of the last assembled ordinary request. */
  private v1Fixed: Partial<Pick<NormalizedRequest, 'system' | 'tools'>> | null = null;
  /** The window agent-framework asked to be prepared for a smaller context budget (updateHotContextSettings). */
  private preparedWindowTokens: number | undefined;
  // Extra serialized cost attributable to exact copies of stored rows in
  // the refused request. Weak keys keep no message bodies alive.
  private v1RowExtra = new WeakMap<StoredMessage, number>();
  private v1FixedTokens: number | undefined;
  /** Validated once, including for callers that supply a resolved config directly. */
  private readonly v1PressureMaxAttempts: number;
  private lastOrdinaryAdmission: OrdinaryAdmissionRecord | null = null;
  /** An assembled request at context-manager's price. Without a context there is no price: it throws. */
  private readonly nativeRequestEstimator: RequestTokenEstimator = (request) => {
    const store = this.lastStrategyCtx?.messageStore;
    if (!store) throw new Error('the memory strategy has no message store to price a request with');
    return estimateNativeRequestTokens(request, store);
  };
  private uncertainSequences = new Set<Sequence>();
  private readonly now: () => number;

  constructor(
    coordinator: BundleMemoryCoordinator,
    model: string,
    now: () => number = () => Date.now(),
  ) {
    this.coordinator = coordinator;
    this.config = coordinator.config;
    this.v1PressureMaxAttempts = resolveV1PressureMaxAttempts(this.config.nativeReview.v1PressureMaxAttempts);
    this.model = model;
    this.maxMessageTokens = coordinator.config.maxMessageTokens;
    this.now = now;
    const cfg = this.config.nativeReview;
    this.v1Auto = cfg.enabled === true && cfg.v1Window === true && cfg.v1AutoStart === true;
    if (this.v1Auto && cfg.cacheTtlMs !== undefined) this.noteAnsweredRequest = (receipt) => this.v1NoteAnswered(receipt);
  }

  /**
   * v1AutoStart diagnostics: why the idle + approaching cache TTL start does
   * not begin (it is withheld: cache expiry unknown). Null without v1AutoStart.
   */
  getV1IdleStartFact(): V1IdleStartFact | null {
    return this.config.nativeReview.v1AutoStart ? this.v1TtlStart() : null;
  }

  /**
   * v1AutoStart, for an operator: where the cache TTL start of the Idle Review stands, the Host's estimated window
   * for it, and both as one line (notices/idle-review-status.ts). Read-only and in process; not announced, not
   * stored. The anchor is unknown until an ordinary turn of the current window is confirmed. Null without v1AutoStart.
   */
  getV1IdleReviewStatus(): { state: V1IdleStartFact; cacheWindow: IdleReviewCacheWindow; text: string } | null {
    const state = this.getV1IdleStartFact();
    if (state === null) return null;
    const { cacheTtlMs, cacheTtlMarginMs } = this.config.nativeReview;
    // The two states with no turn of this window to count from.
    const anchored = state !== 'cache-expiry-unknown' && state !== 'cache-ttl-no-request';
    const cacheWindow = idleReviewCacheWindow(cacheTtlMs, cacheTtlMarginMs, anchored ? this.v1LastOrdinaryCall?.at : undefined);
    return { state, cacheWindow, text: idleReviewStatusText(cacheWindow, state, this.v1TimelinePageMissing) };
  }

  /**
   * For the Host's terminal, log and status: what a turn the admission holds waits for (src/review-wait.ts). Null when
   * none is held here. Read-only and in process, like the line above.
   */
  getV1ReviewWait(): { state: 'running' | 'held' } | { state: 'blocked'; cause: string } | null {
    const pressure = this.admissionPressure;
    if (!pressure?.parkedHere) return null;
    if (pressure.stop) return { state: 'blocked', cause: pressure.stop };
    return { state: this.activeReviewPromise && this.activeReviewMode === 'native' ? 'running' : 'held' };
  }

  /** Bound only by the fresh Host headless Pilot, never by startup history. */
  bindPilotReviewAdmission(ready: () => boolean, send: <T>(send: () => Promise<T>) => Promise<T>): void {
    if (!this.config.nativeReview.pilotItinerary) return;
    this.pilotReviewAdmission = ready;
    this.pilotReviewSend = send;
  }

  async initialize(ctx: StrategyContext): Promise<void> {
    this.resetV1Memory();
    this.prevCacheKeys = null;
    this.store = ctx.store;
    const cameFrom = this.branch;
    this.branch = ctx.store.currentBranch().name;
    this.lastStrategyCtx = ctx;
    this.detached = false;
    this.lastActivityAt = this.now();
    this.stateId = memoryStateId(ctx.namespace);
    this.storageFault = true;
    // gitPublication: loadState says what the DNA is, and no fault of the files stops a start.
    const dna = this.config.gitPublication ? null : this.coordinator.refreshAndVerifyDna();
    if (dna && !dna.ok) throw new DnaUnavailableError(dna.code, dna.reason);
    if (this.config.nativeReview.v1TimelineFiles || this.config.facts) {
      let declared: string[] | null;
      try {
        declared = this.coordinator.store.declaredConceptTypes();
      } catch {
        declared = null;
      }
      if (this.config.nativeReview.v1TimelineFiles && timelineTypeFault(declared) !== null) throw new TimelineTypeUndeclaredError();
      // Pages of an earlier trial build would be read by nothing, and nobody would know.
      let front: string | null = null;
      try { front = this.config.facts ? this.coordinator.store.conceptFrontmatter('notes/facts/main') : null; } catch { /* no page of the Host's */ }
      if (front !== null && !declaresType(front, FACTS_TYPE)) {
        console.warn('[bundle-memory] notes/facts/main has not the type facts, so its rows are not read: run scripts/facts-by-subject.ts with the agent stopped');
      }
    }
    // A Chronicle with no memory state at all, over a bundle that was published to: refused before anything is stored in it.
    if (this.config.gitPublication && !ctx.store.listStates().some(s => s.id.endsWith(memoryStateId('')))) this.refuseLostConversation();
    try {
      ctx.store.registerState({ id: this.stateId, strategy: 'snapshot' });
    } catch (err) {
      if (!stateExists(err)) throw err;
    }
    this.timelineId = `${ctx.namespace}/bundle-memory:v1-timeline`;
    this.v1TimelineOff = false;
    this.v1LateEntriesCache = null;
    this.v1OutstandingCache = null;
    // Read again on what is opened now: another branch, or a repository that could not be read before.
    this.v1GapProofs.clear();
    this.v1GapHeldSaid.clear();
    this.v1TimelineVerified = null;
    this.v1TimelineFault = null;
    if (this.config.nativeReview.v1Timeline) {
      // The timeline is a record beside the work, never a reason not to start: a store that refuses the
      // state leaves it off for this process.
      try {
        ctx.store.registerState({ id: this.timelineId, strategy: 'append_log' });
      } catch (err) {
        if (!stateExists(err)) {
          this.v1TimelineOff = true;
          console.warn('[bundle-memory] v1 timeline is off for this process: its state could not be registered');
        }
      }
    }
    this.idleScanId = `${ctx.namespace}/bundle-memory:idle-scan`;
    this.idleScanStored = false;
    this.idleScanMemory = null;
    if (this.config.nativeReview.v1IdleReview?.fold === true) {
      // Like the timeline: the cursor is a convenience beside the work, never a reason not to start. A store that
      // refuses the state keeps the cursor in this process; after a restart the scan starts at the first page again.
      try {
        ctx.store.registerState({ id: this.idleScanId, strategy: 'snapshot' });
        this.idleScanStored = true;
      } catch (err) {
        if (stateExists(err)) this.idleScanStored = true;
        else console.warn('[bundle-memory] idle scan cursor is kept in this process only: its state could not be registered');
      }
    }
    const publications = this.config.gitPublication ? new PublicationJournal(ctx.store, ctx.namespace) : null;
    this.memoryBranches = null;
    this.memoryBranchHeld = null;
    if (publications) {
      // Ahead of the state, whose rules and notes are those of the memory of this branch.
      this.memoryBranches = new MemoryBranches(ctx.store, ctx.namespace, this.coordinator.store);
      this.settleMemoryBranch(publications, publications.fault === null && publications.outstanding().length === 0);
    }
    // What the options need in the bundle comes with the first start that has them on (facts-turn-on.ts). After the memory went to this branch: a move
    // that was cut is known by the commit it stopped at.
    let why: unknown;
    try {
      if (this.config.gitPublication || this.config.facts) for (const line of turnOn(this.coordinator.store, ownTypes(this.config))) console.log(`[bundle-memory] ${line}`);
    } catch (error) {
      why = error;
      if (!this.config.facts) console.warn(`[bundle-memory] ${(error as Error).message}`);
    }
    if (this.config.facts) {
      // A page is published from the last commit: a type that is only in the file would cost every row, and only a log would say so.
      let committed: string[] | null = null;
      try { committed = this.coordinator.store.declaredConceptTypes(true); } catch { /* as good as undeclared */ }
      for (const type of ownTypes(this.config)) if (!committed?.includes(type)) throw new FactsTypeUndeclaredError(type, why);
    }
    this.loadState(dna);
    this.flushV1Timeline();
    this.restoreV1Pressure();
    this.coordinator.bindRolloverPredictor(() => this.willRolloverOnNextSelect());
    this.coordinator.bindStandingWindow(() => this.standingWindow());
    this.coordinator.bindPausedPackDecision(() => this.v1PausedPackDecision());
    this.coordinator.bindOrdinaryRequestObserver((raw, normalized) => this.v1NoteOrdinaryRequest(raw, normalized));
    this.coordinator.bindTimelineReader(() => this.v1TimelineSource());
    this.coordinator.onTurnEnded = tooLong => this.v1TurnEnded(tooLong);
    this.coordinator.endTopic = topic => this.endTopic(topic);
    this.coordinator.bindHandoffWakeTaker((through) => this.v1TakeHandoffWake(through));
    this.storageFault = false;
    if (publications) {
      this.coordinator.publications = publications;
      this.coordinator.releasePublications = () => this.releasePublications();
      this.coordinator.branchMemory = { refusal: to => this.branchMoveRefusal(to), told: () => this.branchMoveTold() };
      this.coordinator.ledgerBeforeWrite = () => this.ledgerBeforeWrite();
      this.coordinator.takeCommitted = () => { if (!this.storageFault && this.store && this.onBranch()) this.adoptCommitted(true); };
      this.coordinator.noteCommittedDna = () => this.noteCommittedDna();
      // The stop of a plan that the branch before has on record stays with it, and stands again there. What of it OKFy may still
      // publish is an attempt, which stops the writes of every branch until it is settled.
      const standing = this.coordinator.getUnreconciledWrite();
      if (cameFrom && cameFrom !== this.branch && standing?.durable && !standing.publication && !this.state.reviewWriteJournal) {
        this.coordinator.clearUnreconciledWrite('The plan is on record in another branch of the conversation, and is settled there');
      }
      this.stopForPublications();
      // With no Review client yet, the module asks once it has opened one. A look that began on the branch before says
      // nothing of this one, so its end is waited for.
      if (this.coordinator.reviewMemory || cameFrom) void Promise.resolve(this.releasingPublications).then(() => this.releasePublications());
    }
  }

  /**
   * Whether a wait until `until`, set by this Host's clock and never longer than `longest`, still goes on. One that lies
   * further ahead was set before the clock was put back (CLOCK_JUMP_MS): it is over, not `longest` longer.
   */
  private v1Waits(until: number, longest: number): boolean {
    const left = until - this.now();
    return left > 0 && left <= longest + CLOCK_JUMP_MS;
  }

  /** The time since `at`. One ahead of a clock that was put back is long past (CLOCK_JUMP_MS). */
  private v1Since(at: number): number {
    const passed = this.now() - at;
    return passed >= 0 ? passed : passed >= -CLOCK_JUMP_MS ? 0 : Number.POSITIVE_INFINITY;
  }

  detach(): void {
    this.coordinator.publications = null;
    this.coordinator.releasePublications = null;
    this.coordinator.branchMemory = null;
    this.coordinator.ledgerBeforeWrite = null;
    this.coordinator.takeCommitted = null;
    this.coordinator.noteCommittedDna = null;
    this.memoryBranches = null;
    this.resetV1Memory();
    this.detached = true;
    this.v1LateYield();
    this.store = null;
    this.lastStrategyCtx = null;
    this.coordinator.bindRolloverPredictor(null);
    this.coordinator.bindStandingWindow(null);
    this.coordinator.bindPausedPackDecision(null);
    this.coordinator.bindOrdinaryRequestObserver(null);
    this.coordinator.bindTimelineReader(null);
    this.coordinator.onTurnEnded = null;
    this.coordinator.endTopic = null;
    this.coordinator.bindHandoffWakeTaker(null);
  }

  /**
   * v1AutoStart: rows in sequence order. The store's listing can differ from
   * sequence order (seen live: sequence 29 listed before 23), while the
   * window, boundary B, the Review frontier and every cut are sequence
   * prefixes; every v1 computation reads them in one order. The listing is
   * returned as is when it is already in order, and always without v1AutoStart.
   */
  private v1Rows(rows: StoredMessage[]): StoredMessage[] {
    if (!this.v1Auto) return rows;
    for (let i = 1; i < rows.length; i++) {
      if (rows[i]!.sequence < rows[i - 1]!.sequence) return [...rows].sort((a, b) => a.sequence - b.sequence);
    }
    return rows;
  }

  /** In-memory v1 window and pressure state; the persisted episode is read back by restoreV1Pressure. */
  private resetV1Memory(): void {
    this.v1TimelinePageMissing = undefined;
    if (this.v1Auto) this.v1WindowBoundary = null;
    this.v1MoveThrough = null;
    this.v1MoveRelaxed = null;
    this.v1RollBlocker = null;
    this.v1MoveTurnAlive = false;
    this.v1Past = null;
    this.v1Reading = null;
    this.v1RequestBeside = null;
    this.v1FixedTokens = undefined;
    this.v1RowExtra = new WeakMap();
    this.v1OrdinaryHead = null;
    this.v1SentRequest = null;
    this.v1OpenStream = null;
    this.v1LastOrdinaryCall = null;
    this.v1PressureFailed = null;
    this.v1LostTurn = null;
    this.admissionPressure = null;
    this.v1HandoffWakeSettled = null;
    this.v1HandoffWakeTaken = null;
    this.v1HandoffWakeNotBefore = 0;
  }

  /** nativeReview.v1HandoffWake diagnostics: the stored record of the wake owed now, or null. */
  getV1HandoffWake(): PersistedV1HandoffWake | null {
    const wake = this.state.v1HandoffWake;
    return wake ? { ...wake } : null;
  }

  /**
   * v1HandoffWake: the last stored row, read as every v1 boundary is: in sequence order (v1Rows), whatever
   * the order of the store's listing. Undefined before the first view of the store.
   */
  private v1StoredTail(): Sequence | undefined {
    return this.v1Rows(this.lastStrategyCtx?.messageStore.getAll() ?? []).at(-1)?.sequence;
  }

  /**
   * v1HandoffWake: what stands in the way of a wake now. A Review in flight, a pressure episode, a storage
   * fault, a stop or a write awaiting reconciliation; and, by the framework's own account, a quiesced Host,
   * a turn alive or a request waiting. Asked when the Host is to ask and again when the event is handled.
   */
  private v1HandoffWakeBusy(): boolean {
    return this.activeReviewPromise !== null || this.endingTopic !== null || this.admissionPressure !== null || this.storageFault ||
      this.coordinator.isStopped() || this.coordinator.hasUnreconciledWrite() || this.coordinator.isWakeWaiting();
  }

  /**
   * v1HandoffWake: the record saved with a credited pass's owed move. With a handoff (in the mode "hint":
   * and the Review's explicit hint) and a known last row it is the wake of that move, not yet asked; any
   * other credit ends a record an earlier move left.
   */
  private v1HandoffWakeAtCredit(move: boolean, handoff: string | undefined, through: Sequence, hinted: boolean, snapshot = false): { v1HandoffWake?: PersistedV1HandoffWake | null } {
    const mode = this.config.nativeReview.v1HandoffWake;
    if (move && mode && this.config.nativeReview.v1Handoff && handoff !== undefined && (mode === 'always' || hinted)) {
      let tail: Sequence | undefined;
      try {
        tail = this.v1StoredTail();
      } catch {
        tail = undefined;
      }
      // Without the store's own last row nothing says later whether somebody spoke since: no wake is owed.
      // nativeReview.v1Snapshot: a row stored after the pass's boundary (a message came, a turn ran beside the
      // pass) is newer than the handoff. The resident has acted since, or is about to: no wake of the Host's.
      if (tail !== undefined && tail >= through && !(snapshot && tail > through)) return { v1HandoffWake: { through, tail, asked: 0 } };
    }
    return this.state.v1HandoffWake != null ? { v1HandoffWake: null } : {};
  }

  /** v1HandoffWake: the record of the move that is still owed with its handoff, unless this process is done with it. */
  private v1HandoffWakeOwed(): PersistedV1HandoffWake | null {
    if (!this.v1Auto || !this.config.nativeReview.v1HandoffWake || this.detached) return null;
    const wake = this.state.v1HandoffWake;
    const owed = this.state.v1WindowMove;
    if (!wake || !owed || owed.handoff === undefined || owed.throughSequence !== wake.through ||
        owed.throughSequence < this.state.anchor) return null;
    return this.v1HandoffWakeSettled === wake.through ? null : wake;
  }

  /**
   * v1HandoffWake: true when the Host is to ask now. A row stored after the credit ends the matter for this
   * process (a message came, a turn ran, or the wake's own row is there: never a second one). A turn alive
   * or waiting is the wake; so is a Review in flight, a pressure episode or a write awaiting reconciliation.
   */
  private v1HandoffWakeDue(): boolean {
    const wake = this.v1HandoffWakeOwed();
    if (!wake || wake.asked >= V1_HANDOFF_WAKE_MAX_ASKS || this.v1Waits(this.v1HandoffWakeNotBefore, V1_HANDOFF_WAKE_PAUSE_MS)) return false;
    let tail: Sequence | undefined;
    try {
      tail = this.v1StoredTail();
    } catch {
      return false;
    }
    if (tail === undefined) return false;
    if (tail !== wake.tail) {
      this.v1HandoffWakeSettled = wake.through;
      return false;
    }
    return !this.v1HandoffWakeBusy();
  }

  /**
   * v1HandoffWake: one ask. The count is saved first, so a restart never asks more often than the limit;
   * then the module is handed the wake. Not saved: nothing is asked. Not taken by the framework: asked
   * again after a pause, while the limit allows.
   */
  private v1AskHandoffWake(): void {
    const wake = this.v1HandoffWakeOwed();
    if (!wake) return;
    const prev = this.state;
    const asked = wake.asked + 1;
    this.state = { ...this.state, v1HandoffWake: { ...wake, asked } };
    try {
      this.persistState();
    } catch {
      this.state = prev;
      this.v1HandoffWakeNotBefore = this.now() + V1_HANDOFF_WAKE_PAUSE_MS;
      return;
    }
    if (this.coordinator.askHandoffWake(wake.through)) {
      this.v1HandoffWakeSettled = wake.through;
      console.error(`[bundle-memory] v1 handoff wake asked (through=${wake.through}, ask ${asked}/${V1_HANDOFF_WAKE_MAX_ASKS})`);
      return;
    }
    this.v1HandoffWakeNotBefore = this.now() + V1_HANDOFF_WAKE_PAUSE_MS;
    console.error(`[bundle-memory] v1 handoff wake not taken by the framework (through=${wake.through}, ask ${asked}/${V1_HANDOFF_WAKE_MAX_ASKS})`);
  }

  /**
   * v1HandoffWake, the module's question: is `through` the wake this process asked for and nobody took?
   * Yes once: the move is still owed with its handoff, its ask is saved, no row was stored since the
   * credit, and nothing stands in the way now. Anything else stores nothing.
   */
  private v1TakeHandoffWake(through: Sequence): boolean {
    if (!this.v1Auto || !this.config.nativeReview.v1HandoffWake || this.detached || this.v1HandoffWakeTaken === through) return false;
    const wake = this.state.v1HandoffWake;
    const owed = this.state.v1WindowMove;
    if (!wake || !owed || wake.through !== through || wake.asked < 1 || owed.handoff === undefined ||
        owed.throughSequence !== through || owed.throughSequence < this.state.anchor) return false;
    let tail: Sequence | undefined;
    try {
      tail = this.v1StoredTail();
    } catch {
      return false;
    }
    if (tail !== wake.tail) return false;
    // The ask was made at a quiet moment and is answered later: a quiesce, a turn or
    // a request of another origin, a Review or a pressure episode may have come between. Then nothing is
    // stored. The ask stays counted, so one more may follow after a pause, while the limit allows.
    if (this.v1HandoffWakeBusy()) {
      this.v1HandoffWakeSettled = null;
      this.v1HandoffWakeNotBefore = this.now() + V1_HANDOFF_WAKE_PAUSE_MS;
      console.error(`[bundle-memory] v1 handoff wake not stored, the Host was busy when its event came (through=${through})`);
      return false;
    }
    this.v1HandoffWakeTaken = through;
    this.v1HandoffWakeSettled = through;
    return true;
  }

  /**
   * v1AutoStart: resume a pressure episode a restart interrupted. AF's parked
   * turn did not survive, but its input is stored: the episode keeps its
   * boundary and attempts, and a settled one keeps its pending move, so the
   * next ordinary start runs in the moved window. A credited v1 window pass's
   * saved owed move (v1WindowMove) is restored the same way.
   */
  private restoreV1Pressure(): void {
    if (!this.v1Auto) return;
    // A credited v1 window pass's owed move, saved with its credit. Only
    // that record restores it: the frontier or a pending generation alone
    // never does (a bounded pass credits and stages one too, and state an
    // earlier Host wrote has no record of which pass credited). One the
    // window is already past is stale and restores nothing.
    const owed = this.state.v1WindowMove;
    if (owed && owed.throughSequence >= this.state.anchor) this.v1WindowBoundary = owed.throughSequence;
    const saved = this.state.v1Pressure;
    const first = !this.v1Restored;
    this.v1Restored = true;
    if (!saved) return;
    this.v1LostTurn = first ? saved.wakeRows ?? [] : null;
    // The window moved past B already, or opened with turns through B (v1CarriedThrough): the episode is over, and the
    // admission of the next start decides anew. A crash can fall between that move and the save of the end.
    if (saved.moveThrough === undefined && saved.boundary !== null && this.v1OpensAt() > saved.boundary) return this.saveV1Pressure();
    // Restore confirmed effects only when persisted. A new episode saves zero
    // counts at its start, so a record without them is either legacy or one
    // whose counts a non-pressure credit invalidated (which does not raise
    // the attempt count): at any attempt count, effects stay unknown rather
    // than restart from zero.
    const confirmedEffects: PersistedV1ConfirmedEffects | undefined = saved.confirmedEffects
      ? { ...saved.confirmedEffects }
      : undefined;
    this.admissionPressure = {
      actual: saved.actualTokens, cap: saved.capTokens, limit: saved.limitTokens, attempts: saved.attempts,
      boundary: saved.boundary, startedAt: saved.startedAt,
      recompile: saved.moveThrough !== undefined, reheld: false, recovering: false,
      ...(saved.moveThrough !== undefined ? { settled: 'credited' as const } : {}),
      ...(confirmedEffects ? { confirmedEffects } : {}),
      ...(saved.wakeRows ? { wakeRows: saved.wakeRows } : {}),
    };
    if (saved.moveThrough !== undefined) {
      this.v1MoveThrough = saved.moveThrough;
      this.v1WindowBoundary = saved.moveThrough;
      // Credit or gap: which one is only for notices, already sent.
      if (this.state.reviewedThroughSequence < saved.moveThrough) this.admissionPressure.settled = 'gap';
    }
  }

  /**
   * A turn waited for a Review when the last process ended. Its message is stored, but its wake went with that process, so
   * nobody would answer before the next message. The wakes of the messages the held turn was to read (`wakeRows`: also one that
   * came while the resident wrote its last answer) and of all that was stored since the resident last spoke are asked for
   * again, once: AF merges them into one turn, as at their arrival, and leaves out rows that are no message or woke nobody. The
   * turn meets the restored episode as any other start does, and waits for its Review or opens the window it owes.
   */
  private v1WakeLostTurn(ctx: StrategyContext): void {
    const known = new Set(this.v1LostTurn);
    this.v1LostTurn = null;
    const rows = this.v1Rows(ctx.messageStore.getAll());
    const spoke = rows.map((row) => row.participant).lastIndexOf(this.coordinator.getAgentName());
    const asked = rows.filter((row, i) => (i > spoke || known.has(row.id)) && this.coordinator.wakeStoredMessage(row.id));
    if (asked.length > 0) console.log(`[bundle-memory] ${asked.length} message(s) waited for a Memory Review when the last process ended; their turn is asked for again`);
  }

  /** Save the episode (or its end) with the rest of the state. A failed save is a storage fault. */
  private saveV1Pressure(): void {
    if (!this.v1Auto || !this.store) return;
    const p = this.admissionPressure;
    const record: PersistedV1Pressure | null = p ? {
      boundary: p.boundary, attempts: p.attempts, actualTokens: p.actual, capTokens: p.cap, limitTokens: p.limit,
      startedAt: p.startedAt,
      ...(this.v1MoveThrough !== null ? { moveThrough: this.v1MoveThrough } : {}),
      ...(p.confirmedEffects ? { confirmedEffects: { ...p.confirmedEffects } } : {}),
      ...(p.wakeRows?.length ? { wakeRows: [...p.wakeRows] } : {}),
    } : null;
    if (record === null && !this.state.v1Pressure) return;
    const prev = this.state;
    this.state = { ...this.state, v1Pressure: record };
    try {
      this.persistState();
    } catch {
      this.state = prev;
    }
  }

  onNewMessage(_message: StoredMessage, ctx: StrategyContext): Promise<void> {
    this.lastStrategyCtx = ctx;
    this.lastActivityAt = this.now();
    return Promise.resolve();
  }

  onCompressionHoldsReleased(ctx: StrategyContext): void {
    this.lastStrategyCtx = ctx;
  }

  private assertStore(): void {
    if (this.detached || this.storageFault || !this.store || this.store.currentBranch().name !== this.branch)
      throw new Error('Memory store unavailable or branch changed; refusing to use cached review frontier');
  }

  private effectiveUncertainSequences(
    messageStore: MessageStoreView,
    messages: readonly StoredMessage[],
  ): ReadonlySet<Sequence> {
    const hasHolds = messageStore.hasCompressionHolds?.() === true;
    if (!hasHolds) return this.uncertainSequences;
    const combined = new Set<Sequence>(this.uncertainSequences);
    for (const msg of messages) {
      if (messageStore.isCompressionHeld?.(msg.id) === true) {
        combined.add(msg.sequence);
      }
    }
    return combined;
  }

  private resolveUsableBudget(): number | null {
    const live = this.coordinator.getUsableBudgetTokens();
    if (live !== null) return live;
    return this.lastUsableBudget;
  }

  private willRolloverOnNextSelect(): boolean {
    return this.v1WindowBoundary !== null && this.config.nativeReview.v1Window === true && this.v1WindowRollsOnNextSelect() &&
      !this.coordinator.hasUnreconciledWrite();
  }

  /**
   * v1 window: whether the next ordinary select would start the next window
   * (mirrors select). A settled pressure move also starts it with a write
   * awaiting reconciliation, moving the anchor only (v1StartWindow).
   */
  private v1WindowRollsOnNextSelect(): boolean {
    const refused = (blocker: V1MoveBlocker): false => {
      this.v1RollBlocker = blocker;
      return false;
    };
    if (this.detached || this.storageFault || !this.store || !this.lastStrategyCtx) return refused('store-unavailable');
    if (this.activeReviewPromise !== null || this.coordinator.isReviewInFlight()) return refused('review-in-flight');
    if (this.v1MoveThrough === null && this.coordinator.hasUnreconciledWrite()) return refused('unreconciled-write');
    const usableBudget = this.resolveUsableBudget();
    if (usableBudget === null) return refused('budget-unknown');
    const store = this.lastStrategyCtx.messageStore;
    const activeMessages = this.v1Rows(store.getAll().filter((m) => m.sequence >= this.state.anchor));
    return this.v1NextWindowStart(store, activeMessages, usableBudget) !== null;
  }

  /**
   * The pending pack decision for a gather while ordinary turns are paused
   * and a v1 window start is due (coordinator gatherPack): exactly whether
   * the next ordinary select can activate it, i.e. the v1 start's exact
   * coherent cut (v1NextWindowStart), or an over-budget window that may take
   * an ordinary pressure rollover (decided by its own safe cut in select).
   * Null when no v1 start is due or the window cannot be judged here (the
   * coordinator keeps its ordinary paused rule).
   */
  private v1PausedPackDecision(): boolean | null {
    if (!this.config.nativeReview.v1Window) return null;
    if (this.v1Auto) return this.v1WindowRollsOnNextSelect() && !this.coordinator.hasUnreconciledWrite();
    if (this.v1WindowBoundary === null) return null;
    if (this.detached || this.storageFault || !this.store || !this.lastStrategyCtx) return null;
    const usableBudget = this.resolveUsableBudget();
    if (usableBudget === null) return null;
    if (this.v1WindowRollsOnNextSelect()) return true;
    const store = this.lastStrategyCtx.messageStore;
    const activeMessages = store.getAll().filter((m) => m.sequence >= this.state.anchor);
    return activeMessages.reduce((sum, m) => sum + store.estimateTokens(m), 0) > usableBudget;
  }

  /**
   * v1 window: where the next window starts, or null when it cannot start
   * now. It starts at the first unreviewed row, and only where that exact
   * boundary is a safe coherent cut under the current holds, uncertain
   * effects and atomic units (checkCutAt): every row dropped is reviewed,
   * complete, certain and not held, and the kept tail fits. Used by both the pack prediction
   * (willRolloverOnNextSelect) and the select itself, so the pending core is
   * never gathered for a window that does not start.
   */
  private v1NextWindowStart(
    store: MessageStoreView,
    activeMessages: readonly StoredMessage[],
    usableBudget: number,
  ): Sequence | null {
    const refused = (blocker: V1MoveBlocker): null => {
      this.v1RollBlocker = blocker;
      return null;
    };
    if (this.v1WindowBoundary === null) return refused('no-boundary');
    // v1Snapshot: the turn that was alive at the credit has not ended by the Host's account.
    if (this.v1MoveTurnAlive && this.v1MoveThrough === null) return refused('turn-alive');
    // The boundary the authorizing v1 pass credited, not the latest shared
    // frontier (a bounded pass may have credited further since). A settled
    // pressure episode handled everything through B: credit, or a recorded gap.
    const reviewedThrough = this.v1MoveThrough ?? Math.min(this.v1WindowBoundary, this.state.reviewedThroughSequence);
    const next = activeMessages.find((m) => m.sequence > reviewedThrough);
    if (!next) return refused('no-row-after-boundary');
    if (next.sequence <= this.state.anchor) return refused('boundary-before-window');
    if (usableBudget <= 0) return refused('budget-unknown');
    // The proposed boundary itself is asked (checkCutAt). It used to be asked
    // through findSafeCoherentCut with the proposed tail as the target, which
    // answers with the earliest boundary that keeps no more than the tail: a
    // unit of no tokens just before the boundary (a stored blank reply) made
    // that an earlier one, and a reviewed, coherent boundary was refused.
    const cut = checkCutAt(activeMessages, next.sequence, {
      reviewedThroughSequence: reviewedThrough,
      usableBudgetTokens: usableBudget,
      estimateTokens: (m: StoredMessage) => store.estimateTokens(m),
      uncertainSequences: this.effectiveUncertainSequences(store, activeMessages),
      relaxed: this.v1MoveThrough !== null && this.v1MoveRelaxed === this.v1MoveThrough,
    });
    if (!cut.ok) return refused(cut.blocker);
    this.v1RollBlocker = null;
    return this.v1CarriedStart(store, activeMessages, usableBudget, reviewedThrough) ?? next.sequence;
  }

  /**
   * v1CarryTurnsPercent: the start of the next window where the owed move keeps the last turns its Review read
   * (v1CarryStart), or null: it keeps none, that row is no safe coherent cut now, or a request with them, the note
   * that opens the window and everything stored since would not pass the ordinary admission. A new message
   * never waits for room that kept turns take.
   */
  private v1CarriedStart(
    store: MessageStoreView, activeMessages: readonly StoredMessage[], usableBudget: number, reviewedThrough: Sequence,
  ): Sequence | null {
    const owed = this.state.v1WindowMove;
    const start = owed?.startSequence;
    if (owed == null || start === undefined || owed.throughSequence !== reviewedThrough || start <= this.state.anchor) return null;
    const limit = this.coordinator.getConfiguredContextLimitTokens();
    if (limit === null) return null;
    // Before this process assembled a request, the pack stands for what one holds beside its rows (as in v1HandoffOpens).
    // Where that is too little, the admission holds the start and the window moves past the kept turns too.
    const beside = this.v1RequestBeside ?? this.nativeRequestEstimator({ system: this.coordinator.pack(), messages: [] });
    const cut = checkCutAt(activeMessages, start, {
      reviewedThroughSequence: reviewedThrough,
      usableBudgetTokens: usableBudget,
      estimateTokens: (m: StoredMessage) => store.estimateTokens(m),
      uncertainSequences: this.effectiveUncertainSequences(store, activeMessages),
    });
    if (!cut.ok) return null;
    const kept = activeMessages.filter((m) => m.sequence >= start).reduce((sum, m) => sum + store.estimateTokens(m), 0);
    const note = owed.handoff !== undefined ? this.v1NoteTokens(this.v1HandoffNoteText(owed.handoff, 'kept')) : 0;
    return beside + kept + note + V1_CARRY_RELEASE_RESERVE_TOKENS <= this.v1AdmissionCap(limit) ? start : null;
  }

  /**
   * No turn of this process is alive or about to run except, at most, an
   * initial start that sent nothing and waits in the hold AF names: AF's
   * positive account on both counts (no turn token, continuation or parked
   * admission; the hold, if any, is that initial start, or none stands and
   * this process parked none). Then nothing can store a result for a tool
   * call that has none, and nothing is in flight that an uncertain unit
   * waits for. It says nothing about what such a call did outside: the call
   * is never marked answered and never asked for again.
   */
  private v1NoTurnAlive(pressure: V1PressureEpisode): boolean {
    return this.v1HeldTurnUnsent(pressure) && !this.coordinator.isTurnActiveOrParked();
  }

  /**
   * Whether the settled move (v1WindowBoundary and v1MoveThrough are set to
   * it) starts a window at the next select. Where only a tool call with no
   * stored result or a row stored with an uncertain effect before the
   * boundary refuses it (as such a unit, or as the unit the boundary then
   * falls inside), and no turn is alive (v1NoTurnAlive), the move is decided
   * without them (v1MoveRelaxed): what the episode recorded for the stretch
   * (credit, or a gap) stands, nothing is marked answered, no call is made
   * again. A mark or compression hold kept now refuses it as ever. A
   * decision already made for this boundary is kept; after a restart, which
   * forgets it, it is made again here.
   */
  private v1MoveStarts(pressure: V1PressureEpisode): boolean {
    if (this.v1WindowRollsOnNextSelect()) return true;
    const blocker = this.v1RollBlocker;
    if ((blocker !== 'tool-exchange' && blocker !== 'uncertain-effect' && blocker !== 'not-a-unit-start') ||
        this.v1MoveThrough === null ||
        this.v1MoveRelaxed === this.v1MoveThrough || !this.v1NoTurnAlive(pressure)) return false;
    const prior = this.v1MoveRelaxed;
    this.v1MoveRelaxed = this.v1MoveThrough;
    if (this.v1WindowRollsOnNextSelect()) {
      console.warn(`[bundle-memory] v1 pressure move through sequence ${this.v1MoveThrough}: no turn is alive, so ` +
        `${blocker} before it does not hold the window; nothing is marked answered and no call is made again`);
      return true;
    }
    this.v1MoveRelaxed = prior;
    this.v1RollBlocker = blocker;
    return false;
  }

  /** v1AutoStart diagnostics: why the standing stop's move was refused (a fixed label), or null. */
  getV1StopBlocker(): string | null {
    return this.admissionPressure?.stop ? this.admissionPressure.blocker ?? null : null;
  }

  /**
   * Cheap, synchronous gate for the native pass: no Review, turn, quiesce,
   * stop or ambiguous write; DNA verified; same branch; and an unreviewed
   * complete frontier.
   *
   * An under-budget window is reviewed as the ordinary request (never while
   * ordinary turns are paused for another reason). An over-budget window
   * whose next v1 window can start is left to the move the next ordinary
   * select makes. Any other over-budget window is `blocked`: ordinary turns
   * cannot run until more of it is reviewed, so the pass is assembled over its
   * leading complete unreviewed units instead (assessNativeReview). Never for
   * the Pilot itinerary.
   */
  private nativeGate(ctx: StrategyContext, assessingPilot = false, forced = false):
    | { ok: false }
    | {
        ok: true;
        backlogKey: string;
        assessmentKey: string;
        usableBudget: number | null;
        blocked: boolean;
        activeMessages: StoredMessage[];
        uncertain: ReadonlySet<Sequence>;
        totalTokens: number;
        maxSafeSequence: Sequence;
        /** v1AutoStart pressure: nothing after boundary B is reviewed or credited (v1CreditLimit). */
        creditLimit?: Sequence;
      } {
    if (
      !this.config.nativeReview.enabled ||
      (this.config.nativeReview.pilotItinerary &&
        ((!assessingPilot && this.pilotReviewSpent) || !this.pilotReviewSend || this.pilotReviewAdmission?.() !== true)) ||
      this.activeReviewPromise !== null ||
      (this.endingTopic !== null && !forced && !this.admissionPressure) ||
      this.coordinator.isReviewInFlight() ||
      this.detached ||
      this.storageFault ||
      !this.store ||
      !ctx.membrane ||
      this.coordinator.isStopped() ||
      this.coordinator.hasUnreconciledWrite() ||
      this.coordinator.isHostQuiesced() ||
      this.coordinator.isTurnActiveOrParked() ||
      !this.coordinator.isDnaVerified()
    ) {
      return { ok: false };
    }
    try {
      if (this.store.currentBranch().name !== this.branch) return { ok: false };
    } catch {
      return { ok: false };
    }
    const activeMessages = this.v1Rows(ctx.messageStore.getAll().filter((m) => m.sequence >= this.state.anchor));
    if (activeMessages.length === 0) return { ok: false };
    const estimateTokens = (m: StoredMessage) => ctx.messageStore.estimateTokens(m);
    const usableBudget = this.resolveUsableBudget();
    const totalTokens = activeMessages.reduce((sum, m) => sum + estimateTokens(m), 0);
    const uncertain = this.effectiveUncertainSequences(ctx.messageStore, activeMessages);
    let blocked = false;
    if (usableBudget !== null && totalTokens > usableBudget) {
      if (this.config.nativeReview.pilotItinerary) return { ok: false };
      // If the next ordinary select starts the next window, there's nothing to recover.
      if (this.v1Auto && this.v1NextWindowStart(ctx.messageStore, activeMessages, usableBudget) !== null) return { ok: false };
      blocked = true;
    } else if (this.coordinator.isOrdinaryTurnsPaused()) {
      return { ok: false };
    }
    // A Review credited this window and the next one can open: the next ordinary start opens it. Another Review
    // of it would read the same window again, hold that start, and take the place of the record it opens with.
    if (!forced && this.v1Auto && this.v1WindowBoundary !== null && !this.admissionPressureStands() && usableBudget !== null &&
        this.v1NextWindowStart(ctx.messageStore, activeMessages, usableBudget) !== null) return { ok: false };
    const creditLimit = this.v1CreditLimit();
    const { reviewableMessages, maxSafeSequence } = findReviewableFrontier(
      activeMessages,
      this.state.reviewedThroughSequence,
      estimateTokens,
      uncertain,
      this.config.nativeReview.v1Window === true,
      creditLimit,
    );
    if (reviewableMessages.length === 0 || maxSafeSequence <= this.state.reviewedThroughSequence) {
      return { ok: false };
    }
    const backlogKey =
      `${blocked ? NATIVE_BLOCKED_KEY_PREFIX : ''}${this.branch}:${this.state.anchor}:` +
      `${this.state.reviewedThroughSequence}:${maxSafeSequence}:${reviewableMessages.at(-1)!.id}`;
    if (!forced && this.lastNativeAttemptedKey === backlogKey) return { ok: false };
    const last = activeMessages.at(-1)!;
    const assessmentKey =
      `${backlogKey}:${last.id}:${activeMessages.length}:${this.state.activeGeneration.gen}:` +
      `${this.coordinator.getConfiguredContextLimitTokens() ?? 'none'}`;
    return {
      ok: true, backlogKey, assessmentKey, usableBudget, blocked, activeMessages, uncertain, totalTokens, maxSafeSequence,
      ...(creditLimit !== undefined ? { creditLimit } : {}),
    };
  }

  /**
   * v1AutoStart: while a pressure episode stands, Review covers nothing after
   * its boundary B: the held incoming input (and anything stored after it)
   * is never reviewed or credited by it. So it is with what came after a
   * `/newtopic` that is at work. Neither: no limit.
   */
  private v1CreditLimit(): Sequence | undefined {
    const pressure = this.admissionPressure;
    if (this.v1Auto && !pressure && this.endingTopic) return this.endingTopic.through;
    if (!this.v1Auto || !pressure || pressure.recompile || pressure.boundary === null) return undefined;
    return pressure.boundary;
  }

  /**
   * The leading complete, certain, unreviewed units of the active window
   * whose stored-token estimate fits `budgetTokens` (always at least the
   * first one: whether it fits the ceiling is measured on the assembled
   * request). Fully reviewed leading units are left out of the request, not
   * cut from the window. Null when the window does not start a reviewable unit.
   */
  private planNativeSourceView(
    ctx: StrategyContext,
    gate: { activeMessages: StoredMessage[]; uncertain: ReadonlySet<Sequence>; creditLimit?: Sequence },
    budgetTokens: number,
  ): NativeSourceView | null {
    const reviewed = this.state.reviewedThroughSequence;
    const all = buildAtomicUnits(gate.activeMessages, (m) => ctx.messageStore.estimateTokens(m), gate.uncertain);
    const units: AtomicUnits = [];
    for (const unit of all) {
      if (units.length === 0 && unit.endSeq <= reviewed) continue;
      if (unit.hasIncompleteToolExchange || unit.hasUncertainEffect || unit.startSeq <= reviewed) break;
      // v1AutoStart pressure: never past boundary B.
      if (gate.creditLimit !== undefined && unit.endSeq > gate.creditLimit) break;
      units.push(unit);
    }
    if (units.length === 0) return null;
    let count = 0;
    let tokens = 0;
    for (const unit of units) {
      if (count > 0 && tokens + unit.tokens > budgetTokens) break;
      tokens += unit.tokens;
      count++;
    }
    return this.nativeSourceViewOf(gate.activeMessages, units, count);
  }

  private nativeSourceViewOf(activeMessages: readonly StoredMessage[], units: AtomicUnits, count: number): NativeSourceView {
    const startSequence = units[0]!.startSeq;
    const endSequence = units[count - 1]!.endSeq;
    return {
      units,
      count,
      startSequence,
      endSequence,
      tokens: units.slice(0, count).reduce((sum, unit) => sum + unit.tokens, 0),
      whole: startSequence === activeMessages[0]!.sequence && endSequence === activeMessages.at(-1)!.sequence,
    };
  }

  /**
   * v1AutoStart pressure: the window from the anchor through boundary B, in
   * complete units, whole. Reviewed leading units stay as context. Null when
   * no unreviewed unit is left in it, and when an unreviewed unit before B is
   * incomplete or uncertain: the pass is not sent the part before that unit
   * (it would read and credit a part of the window), it is not sent.
   */
  private planV1PressureView(
    ctx: StrategyContext,
    gate: { activeMessages: StoredMessage[]; uncertain: ReadonlySet<Sequence> },
    through: Sequence,
  ): NativeSourceView | null {
    const reviewed = this.state.reviewedThroughSequence;
    const rows = gate.activeMessages.filter((m) => m.sequence <= through);
    const units: AtomicUnits = [];
    for (const unit of buildAtomicUnits(rows, (m) => ctx.messageStore.estimateTokens(m), gate.uncertain)) {
      if (unit.endSeq <= reviewed) {
        units.push(unit);
        continue;
      }
      if (unit.hasIncompleteToolExchange || unit.hasUncertainEffect || unit.startSeq <= reviewed) return null;
      units.push(unit);
    }
    if (!units.some((u) => u.endSeq > reviewed)) return null;
    return this.nativeSourceViewOf(gate.activeMessages, units, units.length);
  }

  /** Whether the configured native idle delay has passed since the resident last stored or selected anything. */
  private nativeIdleElapsed(): boolean {
    const idle = this.config.nativeReview.idleDelayMs;
    return idle !== undefined && !this.config.nativeReview.pilotItinerary &&
      this.lastActivityAt !== null && this.v1Since(this.lastActivityAt) >= idle;
  }

  /**
   * v1AutoStart: where the idle + approaching cache TTL start stands (see
   * V1IdleStartFact). `cache-ttl-due` only inside the operator's margin
   * before the estimated expiry, counted from the start of the last request
   * of the last confirmed ordinary stream of the current window, once per
   * such stream, and only while the window holds nothing the ordinary agent
   * has not been shown.
   */
  private v1TtlStart(): V1IdleStartFact {
    const { cacheTtlMs: ttl, cacheTtlMarginMs: margin } = this.config.nativeReview;
    if (ttl === undefined || margin === undefined) return 'cache-expiry-unknown';
    const call = this.v1LastOrdinaryCall;
    if (!call || call.anchor !== this.state.anchor || call.branch !== (this.branch ?? '')) return 'cache-ttl-no-request';
    if (call.ttlStartUsed) return 'cache-ttl-used';
    const elapsed = this.v1Since(call.at);
    if (elapsed < ttl - margin) return 'cache-ttl-pending';
    if (elapsed >= ttl) return 'cache-ttl-passed';
    return this.v1InputWaiting(call, 'cache TTL') ? 'cache-ttl-input-waiting' : 'cache-ttl-due';
  }

  /**
   * v1IdleReview.quietAfterMs: whether the quiet start is due. Nothing has been stored or selected for
   * quietAfterMs, the last quiet start of this process is at least quietMinIntervalMs ago, and the Host's
   * local hour is inside quietHours when they are set. No cache estimate, receipt or ordinary turn is needed:
   * the start is for a window nobody uses, and a held turn or the context start come first.
   */
  private v1QuietStartDue(): boolean {
    const quiet = this.config.nativeReview.v1IdleReview?.quiet;
    if (!quiet || this.lastActivityAt === null) return false;
    if (this.v1Since(this.lastActivityAt) < quiet.afterMs) return false;
    if (this.v1LastQuietStartAt !== null && this.v1Since(this.v1LastQuietStartAt) < quiet.minIntervalMs) return false;
    if (quiet.hours) {
      const [from, to] = quiet.hours;
      const hour = new Date(this.now()).getHours();
      if (from < to ? hour < from || hour >= to : hour < from && hour >= to) return false;
    }
    return true;
  }

  /**
   * v1EarlyIdleMs: whether the early start is due. The cache TTL
   * start's rule (v1TtlStart: the same confirmed ordinary turn, once per
   * such turn, never past the estimated expiry, never while the window
   * holds a row that turn is not known to have read or written) with two
   * differences: the wait is `v1EarlyIdleMs` counted from the end of that
   * turn's answer (its receipt), not from the start of its last request,
   * which stays the cache TTL's point; and the ordinary request, as
   * admission measures it (`measuredTokens`, v1Measure), has reached the
   * size of a start in a pause (v1Starts).
   */
  private v1EarlyStartDue(measuredTokens: number | undefined): boolean {
    const { v1EarlyIdleMs: idle, cacheTtlMs: ttl } = this.config.nativeReview;
    if (idle === undefined || ttl === undefined || measuredTokens === undefined) return false;
    const limit = this.coordinator.getConfiguredContextLimitTokens();
    if (limit === null) return false;
    const call = this.v1LastOrdinaryCall;
    if (!call || call.anchor !== this.state.anchor || call.branch !== (this.branch ?? '') || call.ttlStartUsed) return false;
    // Quiet since the answer ended; the cache estimate still runs from the start of its request.
    if (this.v1Since(call.answeredAt) < idle || this.v1Since(call.at) >= ttl) return false;
    if (measuredTokens < this.v1StartsUnder(limit).pause) return false;
    return !this.v1InputWaiting(call, 'early');
  }

  /**
   * Where a Review starts by itself under a limit. Beside a context that folds, it starts before the window's first messages can be
   * folded there: the Review then reads what the agent's last request already cached.
   */
  private v1StartsUnder(limitTokens: number): { background: number; pause: number } {
    const starts = this.v1StartsOfLimits(limitTokens);
    if (!this.beside) return starts;
    const raw = this.v1FixedNow() + this.beside.rawTokens();
    return { background: Math.min(starts.background, raw), pause: Math.min(starts.pause, pauseStart(raw)) };
  }

  /** Of the recipe's soft limit, or of its percents. */
  private v1StartsOfLimits(limitTokens: number): { background: number; pause: number } {
    const { v1PressureStartPercent: pressurePercent, v1EarlyStartFraction: early } = this.config.nativeReview;
    const limits = this.coordinator.contextLimits;
    if (limits) {
      const soft = softLimitUnder(limits, limitTokens), starts = v1StartsOfSoft(soft, this.v1AdmissionCap(limitTokens));
      if (starts.background < soft && this.v1SoftLowered !== starts.background) {
        this.v1SoftLowered = starts.background;
        console.log(`[bundle-memory] the soft limit ${soft} is too close to the hard limit ${limitTokens} for a Review to end before a message waits for it: Reviews start at ${starts.background}`);
      }
      return starts;
    }
    return v1Starts({ limitTokens,
      ...(pressurePercent !== undefined ? { pressurePercent } : {}), ...(early !== undefined ? { earlyPercent: Math.round(early * 100) } : {}) });
  }

  /** What a Review holds beside its window, for the hold (V1HoldInput), under a limit. */
  private v1HoldReserves(limitTokens: number): Omit<V1HoldInput, 'configuredLimitTokens' | 'maxTokens'> {
    const { suffixReserveTokens, lookupReserveTokens, outputReserveTokens, reviewCeilingTokens } = this.config.nativeReview;
    const reply = this.v1ReplyTokens || this.coordinator.recipeReplyTokens || 0;
    const ceiling = reviewCeilingTokens ?? reviewCeilingPast(this.coordinator.contextLimits, { configuredLimitTokens: limitTokens, maxTokens: reply,
      suffixReserveTokens, lookupReserveTokens, ...(outputReserveTokens !== undefined ? { outputReserveTokens } : {}) });
    return { suffixReserveTokens, lookupReserveTokens, ...(outputReserveTokens !== undefined ? { outputReserveTokens } : {}),
      ...(ceiling !== undefined ? { reviewCeilingTokens: ceiling } : {}) };
  }

  /** Where a message begins to wait for the Pressure Review, of the limit and the longest reply in effect. */
  private v1AdmissionCap(limitTokens: number): number {
    const live = this.coordinator.getConfiguredContextLimitTokens(), usable = this.coordinator.getUsableBudgetTokens();
    if (live !== null && usable !== null) this.v1ReplyTokens = live - usable;
    return v1OrdinaryAdmissionCap({ configuredLimitTokens: limitTokens, maxTokens: this.v1ReplyTokens, ...this.v1HoldReserves(limitTokens) });
  }

  /**
   * v1Snapshot: whether the Pressure Review starts in the background now: the last confirmed ordinary
   * turn of this window has ended, its request (`measuredTokens`, v1Measure) reached the start fraction,
   * and the window holds no input that turn is not known to have read (the pass would credit it, and the
   * next window would open without it). No idle time is waited for. Not while a credited pass's move is
   * still to be made: the next ordinary start opens that window. A pass that was not credited waits as a
   * pressure episode's next attempt does, at most as many in one window as one episode has.
   */
  private v1PressureStartDue(measuredTokens: number | undefined): boolean {
    if (this.config.nativeReview.v1Snapshot !== true || measuredTokens === undefined) return false;
    const limit = this.coordinator.getConfiguredContextLimitTokens();
    if (limit === null || measuredTokens < this.v1StartsUnder(limit).background) return false;
    const call = this.v1LastOrdinaryCall;
    if (!call || call.anchor !== this.state.anchor || call.branch !== (this.branch ?? '') || this.v1WindowBoundary !== null) return false;
    const failed = this.v1PressureFailed;
    if (failed?.anchor === this.state.anchor &&
        (failed.count >= this.v1PressureMaxAttempts || this.v1Waits(failed.notBefore, NATIVE_DECLINE_RETRY_MAX_MS))) return false;
    return !this.v1InputWaiting(call, 'context');
  }

  /** The pause after an attempt that failed: doubles with each, capped. */
  private v1RetryPause(attempts: number): number {
    return Math.min(NATIVE_DECLINE_RETRY_MAX_MS, NATIVE_DECLINE_RETRY_BASE_MS * 2 ** (attempts - 1));
  }

  /**
   * Whether the window holds a row that the confirmed turn is not known to
   * have read or written. Every row of the window must be one of:
   * - a row AF's receipt names as carried whole by that turn's opening
   *   request, still stored as the select read it (same digest);
   * - the resident's own output: its participant, stamped by AF as stored
   *   by the resident's own turn (`metadata.ownRowOf`), not a stored
   *   context injection;
   * - a row of that turn's own tool exchange: stamped by AF the same way,
   *   stored after the opening select and by the time the receipt came,
   *   holding tool results and nothing else, each answering a tool call in
   *   the resident's output of that same span;
   * - AF's own `[delivered]` receipt for that turn, naming no draft and no failure, stored
   *   next after the turn's confirmed last reply (turnDeliveryReceipt), whatever channel took
   *   the reply. It also stays in the reviewed window;
   * - a row no request carries anything of (only blank text);
   * - AF's own `opened-by-reply` channel notice that the receipt names as
   *   carried by that turn's continuation (v1ReceiptNotices): stored during
   *   the turn, addressed to the resident, naming the channel the turn's
   *   confirmed send reached, and still stored as it was when the receipt
   *   came (same digest). It stays in the reviewed window. It is kept apart
   *   from what the opening request read, and nothing else is credited by it.
   * Any other row is waiting input: stored after the turn or while it ran
   * by anything but the turn itself, left out of that request and visible
   * now, changed since, mixed with a tool result, a tool result from
   * elsewhere or from a later turn, or read only by a later turn that did
   * not end naturally. A position in the sequence and a row's form prove
   * none of this; only the receipt's list and AF's stamp do. A store that
   * cannot be read counts as holding waiting input.
   * Asked only once a start is otherwise due (`start` names it), so the first
   * yes for a turn is logged with the row that holds the start back.
   */
  private v1InputWaiting(call: {
    through: Sequence; end: Sequence; read: ReadonlyMap<string, string>; notices: ReadonlyMap<string, string>; waitLogged?: true;
  }, start: 'cache TTL' | 'early' | 'context'): boolean {
    const held = (by: string): true => {
      if (!call.waitLogged) {
        call.waitLogged = true;
        console.warn(`[bundle-memory] ${this.coordinator.getAgentName()}: a due Memory Review (${start} start) waits: ${by}. ` +
          'It starts after a turn that reads it.');
      }
      return true;
    };
    try {
      const rows = this.lastStrategyCtx?.messageStore.getAll().filter((m) => m.sequence >= this.state.anchor);
      if (!rows) return held('the window could not be read');
      const own = this.coordinator.getAgentName();
      const meta = (m: StoredMessage) => m.metadata as Record<string, unknown> | undefined;
      const turnStored = (m: StoredMessage) => meta(m)?.ownRowOf === own;
      const output = (m: StoredMessage) => m.participant === own && turnStored(m) && meta(m)?.contextInjection === undefined;
      const inTurn = (m: StoredMessage) => m.sequence > call.through && m.sequence <= call.end;
      const turnCalls = new Set<string>();
      for (const m of rows) {
        if (!output(m) || !inTurn(m)) continue;
        for (const block of m.content) if (block.type === 'tool_use') turnCalls.add(block.id);
      }
      const receipt = turnDeliveryReceipt(rows, own, call);
      const waiting = rows.find((m) => {
        const read = call.read.get(m.id);
        if (m === receipt) return false;
        if (read !== undefined) return compileReadDigest(m) !== read;
        const notice = call.notices.get(m.id);
        if (notice !== undefined) return compileReadDigest(m) !== notice;
        if (output(m)) return false;
        if (m.content.every((block) => block.type === 'text' && (typeof block.text !== 'string' || block.text.trim() === ''))) return false;
        return !(turnStored(m) && inTurn(m) &&
          m.content.every((block) => block.type === 'tool_result' && turnCalls.has(block.toolUseId)));
      });
      if (!waiting) return false;
      // What kind of row it is, never what it says.
      const kind = meta(waiting)?.kind;
      return held(`row ${waiting.sequence} (${typeof kind === 'string' ? kind : 'a message'}) is input the last turn is not known to have read`);
    } catch {
      return held('the window could not be read');
    }
  }

  /**
   * A request that is no private round passed the pack guard: the input its
   * usage will be the reading of, and, of the open stream, its start, as near
   * as the Host sees it.
   */
  private v1NoteOrdinaryRequest(raw: unknown, normalized?: NormalizedRequest): void {
    // Until this request is known, the usage that comes next belongs to none.
    this.v1SentRequest = null;
    const open = this.v1OpenStream;
    // A yielding pass takes no hold: a request seen beside it is an ordinary turn's (a private round is not reported).
    if (this.detached ||
        ((this.activeReviewPromise || this.coordinator.isReviewInFlight()) && !this.activeReviewYields)) return;
    this.v1NoteSentRequest(raw, normalized);
    if (!open) return;
    if (open.anchor !== this.state.anchor || open.branch !== (this.branch ?? '')) return;
    open.requestAt = this.now();
  }

  /**
   * Keep what an ordinary request holds, for its reading. Only one with the
   * head of the last ordinary start asked for admission: a late Review's
   * request passes the same guard and is none, so it leaves the reading.
   */
  private v1NoteSentRequest(raw: unknown, normalized: NormalizedRequest | undefined): void {
    if (!this.v1Auto || !normalized) return;
    const opening = !this.v1SeenRequests.has(normalized);
    this.v1SeenRequests.add(normalized);
    const { provider } = this.coordinator;
    if (this.v1OrdinaryHead === null || requestHead(provider, normalized) !== this.v1OrdinaryHead) return;
    this.v1Reading = null;
    const sent = sentRequest(provider, raw, normalized, opening);
    if (sent) this.v1SentRequest = { anchor: this.state.anchor, branch: this.branch ?? '', sent };
  }

  /**
   * AF's answered-request receipt: the ordinary stream that this window's
   * last committing select opened has ended naturally (`end_turn` or
   * `stop_sequence`; AF gives none for a refusal, a length stop, a
   * containment ending, an abort or a failure). Only now is that stream a
   * call to count the cache TTL from, at the start of its last request. A
   * receipt that does not fit the open stream (another branch or window, a
   * carried row the compile did not select, no request seen) arms nothing.
   * The rows it names as carried whole are kept as what that turn read.
   */
  private v1NoteAnswered(receipt: AnsweredRequestReceipt): void {
    // v1Snapshot: an ordinary stream ended naturally, so the turn that was alive at a credit has ended.
    this.v1MoveTurnAlive = false;
    this.v1TurnEnded();
    const open = this.v1OpenStream;
    this.v1OpenStream = null;
    if (!open || open.requestAt === null || this.detached) return;
    if (open.anchor !== this.state.anchor || open.branch !== (this.branch ?? '') || receipt.branch.name !== open.branch) return;
    // The receipt comes after the stream's last reply is stored: the stream's own rows end here.
    let end: Sequence | undefined;
    let rows: readonly StoredMessage[] | undefined;
    try {
      rows = this.lastStrategyCtx?.messageStore.getAll();
      end = rows?.reduce<Sequence>((max, m) => Math.max(max, m.sequence), open.through);
    } catch {
      end = undefined;
    }
    if (end === undefined || rows === undefined) return;
    const read = new Map<string, string>();
    for (const body of receipt.carried) {
      if (this.beside && body.sequence < open.anchor) continue;
      if (!open.selected.has(body.messageId) || body.sequence > open.through || body.sequence < open.anchor) return;
      const digest = open.selected.get(body.messageId);
      // A row whose content could not be digested is never known to be unchanged.
      if (digest !== undefined) read.set(body.messageId, digest);
    }
    for (const id of open.folded ?? []) {
      const digest = open.selected.get(id);
      if (digest !== undefined) read.set(id, digest);
    }
    const notices = this.v1ReceiptNotices(receipt, rows, open.through, end, read);
    this.v1LastOrdinaryCall = { anchor: open.anchor, branch: open.branch, at: open.requestAt, answeredAt: this.now(),
      through: open.through, end, read, notices, ttlStartUsed: false };
  }

  /**
   * The receipt's `openedByReply` notices that this window holds as AF said:
   * each a row stored after the turn's opening select and by the time the
   * receipt came, at the sequence the receipt names, not one the opening
   * request read, AF's `channel-notice` for an `opened-by-reply` open of
   * exactly the channel the receipt names, addressed to this resident and no
   * one's own row, and stored now exactly as AF's digest says (AF's
   * `storedBodyDigest`, the body AF handed to the continuation: a missing,
   * unreadable or different digest leaves the claim out). Each is then kept
   * with the Host's own digest of it now, so a later change makes it waiting
   * input again. One that does not fit is left out, and
   * stays waiting input; the rest of the receipt is unaffected. A receipt for
   * another agent names none.
   */
  private v1ReceiptNotices(
    receipt: AnsweredRequestReceipt, rows: readonly StoredMessage[], through: Sequence, end: Sequence,
    read: ReadonlyMap<string, string>,
  ): Map<string, string> {
    const notices = new Map<string, string>();
    const own = this.coordinator.getAgentName();
    if (receipt.agentName !== own) return notices;
    for (const notice of receipt.openedByReply ?? []) {
      const row = rows.find((m) => m.id === notice.messageId);
      if (!row || row.sequence !== notice.sequence || row.sequence <= through || row.sequence > end || read.has(row.id)) continue;
      const meta = row.metadata as Record<string, unknown> | undefined;
      const passOn = meta?.passOn as { notice?: unknown; cause?: unknown; serverId?: unknown; channels?: unknown } | undefined;
      const channels = Array.isArray(passOn?.channels) ? passOn.channels as Array<{ channelId?: unknown }> : [];
      const audience = meta?.audience;
      if (meta?.kind !== 'channel-notice' || meta.system !== true || meta.ownRowOf !== undefined
        || !Array.isArray(audience) || !audience.includes(own)
        || passOn?.notice !== 'channel-opened' || passOn.cause !== 'opened-by-reply' || passOn.serverId !== notice.serverId
        || channels.length !== 1 || channels[0]?.channelId !== notice.channelId) continue;
      try {
        if (typeof notice.digest !== 'string' || notice.digest === '' || storedBodyDigest([row]) !== notice.digest) continue;
      } catch {
        continue;
      }
      const digest = compileReadDigest(row);
      if (digest !== undefined) notices.set(row.id, digest);
    }
    return notices;
  }

  /** Beside a context that folds: the window's rows that the request just laid out holds only as a summary. The agent has had them. */
  noteFoldedRows(ids: Iterable<string>): void {
    if (this.v1OpenStream) this.v1OpenStream.folded = new Set(ids);
  }

  private nativeAssessmentPending(ctx: StrategyContext): boolean {
    // As assessReservedNativeReview: a parked wake goes first, so no tick is due.
    if (this.config.nativeReview.v1Window === true && this.v1YieldToOrdinary) return false;
    const gate = this.nativeGate(ctx);
    return gate.ok && this.nativeAssessmentDue(gate.assessmentKey);
  }

  /**
   * A v1 opening's hold has ended (or its opening ended without handing one
   * out). Rows stored since the opening asked for it were stored while it
   * stood, so their wakes were parked: unless an ordinary committing select
   * has run since (no ordinary start runs under the hold, so any such select
   * ran after it ended and served them), the next v1 opening waits for one.
   */
  private v1HoldEnded(ctx: StrategyContext, tailAtOpen: Sequence | undefined, selectsAtOpen: number): void {
    if (this.committingSelects !== selectsAtOpen) return;
    try {
      if (ctx.messageStore.getAll().at(-1)?.sequence !== tailAtOpen) this.v1YieldToOrdinary = true;
    } catch {
      this.v1YieldToOrdinary = true;
    }
  }

  /**
   * A new assessment key; the same one again once a decline's retry delay has
   * passed; or the same one, last found below the start threshold, once the
   * configured idle delay has passed (assessed once: its outcome is recorded
   * under another reason). Due means an assessment is due, not a pass: size
   * and trigger are measured by the assessment itself.
   */
  private nativeAssessmentDue(assessmentKey: string): boolean {
    if (assessmentKey !== this.lastNativeAssessedKey) return true;
    if (this.nativeDeclineRetryAt !== null && !this.v1Waits(this.nativeDeclineRetryAt, NATIVE_DECLINE_RETRY_MAX_MS)) return true;
    if (this.lastNativeAssessment?.reason !== 'below-start-threshold') return false;
    // v1AutoStart: the idle start begins only inside the operator's cache TTL
    // margin; otherwise the same backlog below the context start is not
    // assessed again.
    if (!this.config.nativeReview.v1AutoStart) return this.nativeIdleElapsed();
    const measured = this.lastNativeAssessment.windowTokens ?? this.lastNativeAssessment.prefixTokens;
    return this.v1PressureStartDue(measured) || this.v1TtlStart() === 'cache-ttl-due' || this.v1EarlyStartDue(measured) ||
      this.v1QuietStartDue();
  }

  /**
   * B for a new pressure episode: the end of the last complete, certain unit
   * of the active window that holds one of the resident's own rows. Rows
   * after it are the held incoming input. Null when the window has none.
   *
   * A turn in progress: when that unit is a tool exchange, the resident's
   * turn has not ended (a turn ends with a reply that calls no tool), and
   * the turn that waits is its continuation. B is then the end of the last
   * unit before that turn that holds a final reply (one that incoming input
   * follows; a reply followed by the resident's own next step is an interim
   * one inside the turn, as v1CarryThrough reads it), so that the next window
   * starts with the turn's input and keeps every call it made and every
   * result it got; a window that started after them would show the turn
   * none of its own work. Only where the rows after that reply fit the
   * ordinary room; where they do not, or no final reply precedes the turn
   * in this window, B is the last complete unit as before, and the episode
   * ends the turn where nothing can be moved (v1EndHeldTurn). The choice is
   * made from the stored rows alone, not from AF's account of the hold.
   *
   * `unread` (v1UnreadInput, and what woke the held turn): input that no answered request carried, or that is
   * still to be answered. It can stand before the resident's last row, where it came while that row was written.
   * B then ends before the unit that holds the first of it, so the held turn reads it in the next window, with the
   * answer after it: at the last reply before it, chosen as above, or, where the rows after that reply do not fit
   * the next window, at the last whole unit before it. Only where even the rows from it on do not fit a window, or
   * nothing stands before it, is B what it is without it, and the Review reads it.
   */
  private v1HeldBoundary(limitTokens: number, unread: ReadonlySet<string>): Sequence | null {
    const ctx = this.lastStrategyCtx;
    if (!ctx) return null;
    const store = ctx.messageStore;
    const rows = this.v1Rows(store.getAll().filter((m) => m.sequence >= this.state.anchor));
    const own = this.coordinator.getAgentName();
    const units = buildAtomicUnits(rows, (m) => store.estimateTokens(m), this.effectiveUncertainSequences(store, rows));
    // A stored context injection (AF `metadata.contextInjection`) is not a
    // reply, whoever it names.
    const reply = (m: StoredMessage) => m.participant === own &&
      (m.metadata as Record<string, unknown> | undefined)?.contextInjection === undefined;
    const rowsOf = (i: number) => rows.slice(units[i]!.startIdx, units[i]!.endIdx + 1);
    const whole = (i: number) => !units[i]!.hasIncompleteToolExchange && !units[i]!.hasUncertainEffect;
    const acts = (i: number) => rowsOf(i).some((m) => getToolUseIds(m).length > 0 || getToolResultIds(m).length > 0);
    const after = (i: number) => units.slice(i + 1).reduce((sum, unit) => sum + unit.tokens, 0);
    // The first unit B may not reach, where a row of the resident's stands in it or after it.
    const first = unread.size === 0 ? -1 : units.findIndex((_unit, i) => rowsOf(i).some((m) => unread.has(m.id)));
    const capped = first > 0 && units.some((_unit, i) => i >= first && rowsOf(i).some(reply));
    const nextRoom = capped ? this.v1NextWindowRoom(limitTokens) : 0;
    const end = capped && after(first - 1) <= nextRoom ? first : units.length;
    let last = -1;
    units.forEach((_unit, i) => {
      if (i < end && rowsOf(i).some(reply)) last = i;
    });
    while (last >= 0 && !whole(last)) last--;
    if (end < units.length && (last < 0 || after(last) > nextRoom)) {
      last = end - 1;
      while (last >= 0 && !whole(last)) last--;
      return last < 0 ? null : units[last]!.endSeq;
    }
    if (last < 0) return null;
    if (acts(last)) {
      const injected = (i: number) => rowsOf(i).every((m) =>
        (m.metadata as Record<string, unknown> | undefined)?.contextInjection !== undefined);
      const replies = (i: number) => !acts(i) && rowsOf(i).some(reply);
      // Final: the nearest unit after it that is not an injection is incoming input.
      const final = (i: number) => {
        if (!whole(i) || !replies(i)) return false;
        let next = i + 1;
        while (next < units.length && injected(next)) next++;
        return next < units.length && !acts(next) && !replies(next);
      };
      let before = last - 1;
      while (before >= 0 && !final(before)) before--;
      const room = this.resolveUsableBudget();
      if (before >= 0 && room !== null && after(before) <= (end < units.length ? Math.min(room, nextRoom) : room)) return units[before]!.endSeq;
    }
    return units[last]!.endSeq;
  }

  /** What the rows of a next window may take for its start to be admitted, as the last assembled request says (v1CarryThrough). */
  private v1NextWindowRoom(limitTokens: number): number {
    const beside = this.v1RequestBeside ?? this.nativeRequestEstimator({ system: this.coordinator.pack(), messages: [] });
    return Math.min(this.resolveUsableBudget() ?? limitTokens,
      this.v1AdmissionCap(limitTokens) - beside - this.v1NoteTokens(this.v1SkipNoteText()) - V1_CARRY_RELEASE_RESERVE_TOKENS);
  }

  /**
   * The window's messages from others that no answered request carried, by AF's account (coordinator.unreadMessages): not the
   * resident's own rows, a tool result, AF's rows for the resident or a row with nothing in it. Empty where AF cannot say.
   */
  private v1UnreadInput(): string[] {
    const unread = this.coordinator.unreadMessages();
    if (!unread) return [];
    try {
      const own = this.coordinator.getAgentName();
      const input = (m: StoredMessage) => {
        const meta = m.metadata as Record<string, unknown> | undefined;
        return m.participant !== own && meta?.ownRowOf === undefined && meta?.contextInjection === undefined && getToolResultIds(m).length === 0 &&
          !m.content.every((block) => block.type === 'text' && (typeof block.text !== 'string' || block.text.trim() === ''));
      };
      return (this.lastStrategyCtx?.messageStore.getAll() ?? [])
        .filter((m) => m.sequence >= this.state.anchor && input(m) && unread(m)).map((m) => m.id);
    } catch {
      return [];
    }
  }

  /** What AF says woke the held turn, known only once the turn waits: those messages are its input too (`wakeRows`). */
  private v1NoteHeldWakes(pressure: V1PressureEpisode): void {
    const held = this.coordinator.heldTurn();
    const known = new Set(pressure.wakeRows);
    if (held.kind !== 'initial' || held.rows.every((id) => known.has(id))) return;
    pressure.wakeRows = [...known, ...held.rows.filter((id) => !known.has(id))];
    // Before the first attempt B is still open.
    if (pressure.attempts === 0 && !pressure.settled && this.v1MoveThrough === null)
      pressure.boundary = this.v1PastKept(this.v1HeldBoundary(pressure.limit, new Set(pressure.wakeRows)));
    this.saveV1Pressure();
  }

  /**
   * v1CarryTurnsPercent: a boundary among the turns the window kept is their end. AF's own row after the last reply
   * (its delivery receipt) is one of them, and the Timeline record that covers them ends there.
   */
  private v1PastKept(boundary: Sequence | null): Sequence | null {
    return boundary === null ? null : Math.max(boundary, this.state.v1CarriedThrough ?? boundary);
  }

  /** The episode cannot move the window: the turn stays held, and the specific reason is reported once. */
  private stopV1Pressure(
    pressure: V1PressureEpisode,
    stop: V1PressureStop,
    unsavedGap?: { reason: V1GapReason; cause: string },
  ): void {
    if (this.admissionPressure !== pressure || pressure.stop) return;
    // Why the settled move was refused, as the look that led here said.
    const blocker = stop === 'no-coherent-cut' ? this.v1RollBlocker ?? 'unknown' : undefined;
    // nativeReview.v1Handoff: the window's handoff is given up before any input is.
    if (stop === 'held-input-exceeds-cap' && !unsavedGap && this.v1DropHandoffForHeldInput(pressure)) return;
    // No window can start at the boundary, or none can carry the held input:
    // the window starts at its newest whole units instead, and the turn runs
    // (v1SkipHeldInput). Where that cannot be done either, the turn that
    // waits is ended (v1EndHeldTurn): after a stop none waits.
    // Before any of that the turn may run past the hard limit, where the person allowed it (v1PassHardLimit): the Review that
    // its answer makes possible then reads all of it.
    if (stop !== 'recovery-fault' && this.v1PassHardLimit(pressure)) return;
    if (stop !== 'recovery-fault' && this.v1SkipHeldInput(pressure, unsavedGap)) return;
    pressure.stop = stop;
    pressure.blocker = blocker;
    if (stop !== 'recovery-fault') {
      try {
        pressure.stopTail = this.v1Rows(this.lastStrategyCtx?.messageStore.getAll() ?? []).at(-1)?.sequence;
      } catch {
        pressure.stopTail = undefined;
      }
    }
    const ended = this.v1EndHeldTurn(pressure, stop);
    // Reported once for the stop, and once more if a later look is the one that ends the turn.
    if (pressure.stopReported === stop && !ended) return;
    pressure.stopReported = stop;
    // A turn waits and the Host could not confirm that it ended (v1EndHeldTurn): said as it is, never as held
    // by choice. A storage fault holds by choice.
    const blocked = !ended && pressure.turnBlocked === true;
    const room = stop === 'held-input-exceeds-room' && pressure.boundary !== null ? this.v1HeldInputOverRoom(pressure.boundary) : null;
    const why = stop === 'held-input-exceeds-cap'
      ? 'no complete exchange precedes the held input, so there is nothing to review or move past; the held input alone is over the cap'
      : stop === 'held-input-exceeds-room'
        ? `the input held after sequence ${pressure.boundary ?? '?'} (~${room?.heldTokens ?? '?'} tokens) is by itself over the ` +
          `ordinary room ${room?.roomTokens ?? '?'} (the configured context limit ${pressure.limit} less the reply reserve), ` +
          'so no context window can carry it; the turn cannot run until the input or the configuration changes'
      : stop === 'no-coherent-cut'
        ? `no context window can start after sequence ${pressure.boundary ?? '?'} now (${blocker ?? 'unknown'}), ` +
          'and none at the newest whole messages either'
        : 'the memory state could not be read or saved';
    this.nativeAlert(
      ADMISSION_NO_ROOM_CODE,
      `Ordinary turn ${ended ? 'ended' : blocked ? 'blocked' : 'held'}: v1 pressure recovery stopped (${stop}) after ${pressure.attempts} attempt(s): ${why}. ` +
        (ended ? 'Its stored rows are kept; it has no final answer.'
          : blocked ? 'The Host could not confirm that the waiting turn ended; nothing was dropped and nothing is run again.'
          : 'Nothing was dropped; the input is kept.'),
      { outcome: stop, attempts: pressure.attempts, actualTokens: pressure.actual,
        capTokens: pressure.cap, configuredLimitTokens: pressure.limit,
        ...(blocker ? { moveBlocker: blocker } : {}),
        turn: ended ? 'ended' : blocked ? 'blocked' : 'held',
        ...(pressure.boundary !== null ? { boundarySequence: pressure.boundary } : {}),
        ...(room ? { heldInputTokens: room.heldTokens, ordinaryRoomTokens: room.roomTokens } : {}),
        reviewedThroughSequence: this.state.reviewedThroughSequence },
    );
    console.warn(`[bundle-memory] v1 pressure stop (${stop}${blocker ? `, ${blocker}` : ''}): turn ` +
      `${ended ? 'ended' : blocked ? 'blocked' : 'held'}, boundary ${pressure.boundary ?? 'none'}, ` +
      `tail ${pressure.stopTail ?? 'unknown'}, attempts ${pressure.attempts}`);
    this.announceV1Failed({ ...(stop === 'held-input-exceeds-cap' && !pressure.basis && this.v1FixedTokens !== undefined
        ? { fixedTokens: this.v1FixedTokens } : {}),
      outcome: ended ? 'ended' : blocked ? 'blocked' : 'held', cause: stop, attempts: pressure.attempts,
      actualTokens: pressure.actual, capTokens: pressure.cap,
      ...(room ? { heldInputTokens: room.heldTokens, ordinaryRoomTokens: room.roomTokens } : {}) });
  }

  /** The largest ordinary request past a hard limit of `limitTokens` (agent.mayPassHardLimit), or null where none may go past it. */
  private v1PastCap(limitTokens: number): number | null {
    const past = pastHardLimit(this.coordinator.contextLimits, limitTokens);
    return past === null ? null : v1OrdinaryAdmissionCap({ configuredLimitTokens: past, maxTokens: this.v1ReplyTokens, suffixReserveTokens: 0, lookupReserveTokens: 0 });
  }

  /** What became of a turn of this window that was let go past the hard limit, or null where none was. */
  private v1PastState(): 'going' | 'refused' | null {
    const past = this.v1Past;
    return past !== null && past.anchor === this.state.anchor && past.branch === (this.branch ?? '') ? past.state : null;
  }

  /** The agent's turn has ended; `tooLong`: the provider refused its request as too long. */
  v1TurnEnded(tooLong = false): void {
    if (this.v1Past?.state !== 'going') return;
    if (tooLong) this.v1Past.state = 'refused';
    else this.v1Past = null;
  }

  /**
   * agent.mayPassHardLimit: no window under the hard limit can carry the waiting turn, so it would end without an answer, or
   * without some of its messages. It runs once past the limit instead, as the window stands, where the model's limit leaves room
   * for it with its reply and a margin. Its answer is a reply that a Review can end at, so the next Review moves the window.
   */
  private v1PassHardLimit(pressure: V1PressureEpisode): boolean {
    const cap = this.v1PastCap(pressure.limit);
    // On that basis the messages alone were counted.
    const actual = pressure.actual + (pressure.basis === 'ordinary-room' ? this.v1FixedNow() : 0);
    if (cap === null || this.v1PastState() !== null || pressure.recompile || this.storageFault || actual > cap) return false;
    this.v1Past = { anchor: this.state.anchor, branch: this.branch ?? '', state: 'going' };
    pressure.recompile = true;
    this.nativeDeclineRetryAt = null;
    this.nativeAlertCode = null;
    this.nativeAlert(ADMISSION_PASSED_CODE,
      `Ordinary turn let go past the hard limit: ~${actual} tokens, over ${pressure.cap}. No window under the limit of ${pressure.limit} ` +
        `can carry it, and it stays under the model's limit. The window moves after its answer.`,
      { actualTokens: actual, capTokens: cap, configuredLimitTokens: pressure.limit, attempts: pressure.attempts });
    return true;
  }

  /**
   * After a stop no turn waits. The stop was reached with no window to run
   * the waiting turn in (the settled move was refused, and so was a start at
   * the newest whole units, v1SkipHeldInput), so the turn is ended here,
   * through AF, and the stop is reported with the outcome `ended`. That
   * holds for every waiting turn: a continuation that already called tools,
   * a retry, a start refused at its compile, and an initial start that sent
   * nothing (until unstick-4 that one waited for a later row, and waited for
   * good where the later row changed nothing). Nothing stored is changed:
   * its rows, the Review credit and the episode stay as they are, no tool
   * is run again, and the first later row starts an ordinary turn.
   *
   * The turn counts as ended only when AF said it stopped one and the hold
   * that was looked at no longer stands (BundleRuntimeHooks.endHeldTurn).
   * Otherwise the stop stands and is reported as `blocked` (the Host could
   * not confirm the ending), and
   * the ending is tried again at the following ticks (v1LiftStop looks again
   * while such a turn waits; the hook calls AF again only where that cannot
   * stop another turn); AF shows the window no later row while that turn
   * waits, so where it is never ended, a restart ends it. True only for
   * the call that ended a turn. A turn that starts later and meets the same
   * stop is ended and reported the same way, so none waits unreported.
   */
  private v1EndHeldTurn(pressure: V1PressureEpisode, stop: V1PressureStop): boolean {
    if (stop === 'recovery-fault') return false;
    const held = this.coordinator.heldTurn();
    // AF's account of no waiting turn is taken only where this process parked none for the episode.
    if (held.kind === 'none' && !pressure.parkedHere) return false;
    if (!this.coordinator.endHeldTurn(V1_TURN_ENDED_REASON)) {
      // Not ended at this look: looked at again at the following ticks (v1LiftStop). Logged once, and
      // only where AF names a waiting turn.
      if (held.kind !== 'none' && !pressure.turnNotEnded) {
        console.warn(`[bundle-memory] v1 pressure stop (${stop}): the waiting turn could not be ended at this look; it stays held and the ending is tried again`);
      }
      pressure.turnNotEnded = true;
      // A turn AF names, or, with no account from AF, one this process parked.
      pressure.turnBlocked = held.kind === 'initial' || held.kind === 'other' ||
        (held.kind === 'unknown' && pressure.parkedHere === true);
      return false;
    }
    pressure.turnEnded = true;
    pressure.turnNotEnded = undefined;
    pressure.turnBlocked = undefined;
    // No turn of this process waits for the episode any more (v1HeldTurnUnsent).
    pressure.parkedHere = false;
    console.warn(`[bundle-memory] v1 pressure stop (${stop}): the waiting turn was ended; its rows are kept`);
    return true;
  }

  /**
   * The input held after `through` (every active row after it), when it is
   * by itself over the ordinary room (the usable budget beside the reply):
   * no window that keeps it can fit. Null when it fits or cannot be read.
   */
  private v1HeldInputOverRoom(through: Sequence): { heldTokens: number; roomTokens: number } | null {
    const ctx = this.lastStrategyCtx;
    const room = this.resolveUsableBudget();
    if (!ctx || room === null) return null;
    try {
      const store = ctx.messageStore;
      const held = this.v1Rows(store.getAll().filter((m) => m.sequence >= this.state.anchor && m.sequence > through));
      const heldTokens = held.reduce((sum, m) => sum + store.estimateTokens(m), 0);
      return held.length > 0 && heldTokens > room ? { heldTokens, roomTokens: room } : null;
    } catch {
      return null;
    }
  }

  /** Why a handled B cannot be moved past: the held input over the room, else no coherent cut. */
  private v1NoMoveStop(through: Sequence): V1PressureStop {
    return this.v1HeldInputOverRoom(through) ? 'held-input-exceeds-room' : 'no-coherent-cut';
  }

  /** The gap that stands for a Review write stop, or undefined without one. */
  private v1PressureWriteStop(): { reason: V1GapReason; cause: string } | undefined {
    const hold = this.coordinator.getUnreconciledWrite();
    if (!hold) return undefined;
    if (hold.publication && hold.publication !== 'publication-unsettled') {
      // No plan's write is in doubt: no Review may start. Its own code where it is one of the publications' own.
      return { reason: 'review-not-started',
        cause: Object.hasOwn(PUBLICATION_HOLD_TEXT, hold.publication) ? hold.publication : 'publication-unsettled' };
    }
    const publication = hold.publication !== undefined || (this.coordinator.publications !== null &&
      this.store !== null && this.state.reviewWriteJournal != null && hold.cause !== 'credit-not-finalized' && this.settlesPlanHold(this.coordinator.publications));
    return { reason: 'write-unconfirmed', cause: publication ? 'publication-unsettled'
      : hold.cause === 'incomplete-plan' ? 'incomplete-write-plan' : 'uncertain-write' };
  }

  /**
   * gitPublication: `gap` as the records to save. Where it holds the whole stretch of the plan that awaits its
   * publications, that stretch is a gap of its own, so that its page in main can answer for exactly it
   * (creditProvenRows) and the rows around it stay open for a late Review.
   */
  private v1GapsAroundPlan(gap: V1UnreviewedGap, rows: readonly StoredMessage[]): V1UnreviewedGap[] {
    const source = this.coordinator.publications ? plannedRows(this.state.reviewWriteJournal) : null;
    if (!source || source.fromSequence < gap.fromSequence || source.throughSequence > gap.throughSequence) return [gap];
    const part = (from: Sequence, through: Sequence): V1UnreviewedGap[] => {
      const first = rows.find((m) => m.sequence >= from && m.sequence <= through);
      return first ? [{ ...gap, fromSequence: first.sequence, throughSequence: through }] : [];
    };
    return [
      ...part(gap.fromSequence, source.fromSequence - 1),
      { ...gap, fromSequence: source.fromSequence, throughSequence: source.throughSequence },
      ...part(source.throughSequence + 1, gap.throughSequence),
    ];
  }

  /**
   * The held input cannot be carried by any window (held-input-exceeds-room,
   * held-input-exceeds-cap), so the turn would stay held for good. Instead
   * the next window starts at the longest suffix of whole units that the
   * ordinary admission takes (its cap less what an assembled request
   * holds beside the rows: system pack, tools, the note; at least the newest
   * unit), and the older held input is moved past as a recorded gap: no
   * Review reads it, no credit is given, nothing is deleted. No other limit
   * is applied. Never while a write awaits reconciliation, never from under
   * a waiting turn that already acted (AF's account, coordinator.heldTurn),
   * and not at all where even the newest unit does not pass.
   * `unsavedGap` is the failed Review of
   * the stretch through B that the refused move had not recorded yet; it is
   * recorded as its own gap. The move itself is the settled move of
   * settleV1Pressure (one ordinary recompile; the same coherent-cut guard),
   * so a tool exchange is never split and an incomplete or uncertain unit is
   * never moved past. False when nothing can be skipped: the stop stands.
   */
  private v1SkipHeldInput(pressure: V1PressureEpisode, unsavedGap?: { reason: V1GapReason; cause: string }): boolean {
    const ctx = this.lastStrategyCtx;
    if (!ctx || !this.store || this.storageFault || this.detached || pressure.recompile) return false;
    // A write awaiting reconciliation: nothing more is moved past until it is settled. Under gitPublication the
    // stop may last (OKFy decides when it ends) and the conversation goes on: the move is the anchor's alone, the
    // attempts and the plan stay on record, and the rows are the same recorded gap.
    if (this.coordinator.hasUnreconciledWrite() && !this.coordinator.publications) return false;
    // The turn that waits would run in the moved window. A turn that already acted (a tool call and its result)
    // would run again without its rows and could act twice, so the window moves only on AF's positive account
    // that the waiting turn is an initial start that sent nothing (v1HeldTurnUnsent), checked again before the
    // write.
    if (!this.v1HeldTurnUnsent(pressure)) return false;
    // No turn alive: a tool call with no stored result gets none any more, so it is a unit of its own that
    // the skipped part can hold, recorded with it as unreviewed. Never marked answered, never asked again.
    const closed = this.v1NoTurnAlive(pressure);
    let rows: StoredMessage[];
    let through: Sequence;
    try {
      const store = ctx.messageStore;
      rows = this.v1Rows(store.getAll().filter((m) => m.sequence >= this.state.anchor));
      // Whole units only: a tool exchange, and every row of one stored body (its shards), stay together.
      const units: Array<{ endSeq: Sequence; tokens: number }> = [];
      // Only a skipped row frees its serialized overhead. An older image
      // or a large escaped payload can otherwise look like a permanent
      // system prompt, leaving no room even for a short new message.
      let extra = 0;
      const price = (m: StoredMessage) => {
        const added = this.v1RowExtra.get(m) ?? 0;
        extra += added;
        return store.estimateTokens(m) + added;
      };
      let lastEnd = -1;
      for (const unit of buildAtomicUnits(rows, price, this.effectiveUncertainSequences(store, rows),
        { closeUnanswered: closed })) {
        const body = rows[unit.startIdx]!.bodyGroupId;
        const whole = units.at(-1);
        if (whole && body !== undefined && rows[lastEnd]!.bodyGroupId === body) {
          whole.endSeq = unit.endSeq;
          whole.tokens += unit.tokens;
        } else {
          units.push({ endSeq: unit.endSeq, tokens: unit.tokens });
        }
        lastEnd = unit.endIdx;
      }
      if (units.length < 2) return false;
      // The longest suffix the ordinary admission takes: its cap less what an assembled request holds beside the
      // window's rows. Before this process assembled one, only the system pack is known: the admission of the
      // moved window then refuses a suffix that is too long, and the episode comes back here with that measure.
      const beside = this.v1RequestBeside ??
        this.nativeRequestEstimator({ system: this.coordinator.pack(), messages: [] });
      const keep = this.v1AdmissionCap(pressure.limit) - Math.max(this.v1FixedTokens ?? 0, beside - extra);
      let first = units.length - 1;
      let kept = units[first]!.tokens;
      // Not even the newest unit passes: nothing is recorded or moved.
      if (kept > keep) return false;
      while (first > 0 && kept + units[first - 1]!.tokens <= keep) kept += units[--first]!.tokens;
      // Everything through B is handled already (credit, or the gap recorded below), and B may be where no
      // window can start (it falls inside a unit): the kept suffix then begins at the first whole unit
      // after B, never before it. At least the newest unit is kept.
      const handledThrough = pressure.boundary;
      if (handledThrough !== null) {
        while (first < units.length && (first === 0 || units[first - 1]!.endSeq < handledThrough)) first++;
      }
      if (first === 0 || first >= units.length) return false;
      through = units[first - 1]!.endSeq;
    } catch {
      return false;
    }
    const boundary = pressure.boundary;
    if (boundary !== null && through < boundary) return false;
    const priorBoundary = this.v1WindowBoundary;
    const priorMove = this.v1MoveThrough;
    const priorRelaxed = this.v1MoveRelaxed;
    const priorBlocker = this.v1RollBlocker;
    this.v1WindowBoundary = through;
    this.v1MoveThrough = through;
    if (closed) this.v1MoveRelaxed = through;
    const restore = () => {
      this.v1WindowBoundary = priorBoundary;
      this.v1MoveThrough = priorMove;
      this.v1MoveRelaxed = priorRelaxed;
      this.v1RollBlocker = priorBlocker;
    };
    if (!this.v1WindowRollsOnNextSelect()) {
      restore();
      return false;
    }
    // What neither credit nor an earlier gap record covers yet (a gap through B the episode already saved is not recorded twice).
    if (!this.v1HeldTurnUnsent(pressure)) {
      restore();
      return false;
    }
    const handled = (this.state.v1Gaps ?? []).reduce((max, gap) => Math.max(max, gap.throughSequence), this.state.reviewedThroughSequence);
    const open = rows.filter((m) => m.sequence > handled && m.sequence <= through);
    const at = new Date(this.now()).toISOString();
    let records: V1UnreviewedGap[] = [];
    const failed = unsavedGap && boundary !== null ? open.filter((m) => m.sequence <= boundary) : [];
    if (unsavedGap && failed.length > 0) {
      records.push({ fromSequence: failed[0]!.sequence, throughSequence: boundary!, reason: unsavedGap.reason,
        cause: GAP_CAUSE_RE.test(unsavedGap.cause) ? unsavedGap.cause : 'unknown', at, attempts: pressure.attempts });
    }
    const skipped = open.slice(failed.length);
    if (skipped.length === 0) {
      restore();
      return false;
    }
    records.push({ fromSequence: skipped[0]!.sequence, throughSequence: through, reason: 'review-not-started',
      cause: V1_SKIPPED_INPUT_CAUSE, at, attempts: pressure.attempts });
    records = records.flatMap((record) => this.v1GapsAroundPlan(record, rows));
    const prev = this.state;
    this.state = {
      ...this.state,
      v1Gaps: [...(this.state.v1Gaps ?? []), ...records],
      ...this.v1TimelineOwing(records),
      ...this.v1GapAccounts(records),
      v1Pressure: {
        boundary: through, attempts: pressure.attempts, actualTokens: pressure.actual, capTokens: pressure.cap,
        limitTokens: pressure.limit, startedAt: pressure.startedAt, moveThrough: through,
        ...(pressure.confirmedEffects ? { confirmedEffects: { ...pressure.confirmedEffects } } : {}),
        ...(pressure.wakeRows?.length ? { wakeRows: [...pressure.wakeRows] } : {}),
      },
    };
    try {
      this.persistState();
      this.store.sync();
    } catch {
      this.storageFault = true;
      this.state = prev;
      restore();
      return false;
    }
    this.flushV1Timeline();
    // Everything through `through` is handled now: credit, or a recorded gap.
    pressure.boundary = through;
    pressure.settled = 'gap';
    pressure.recompile = true;
    this.nativeDeclineRetryAt = null;
    this.clearNativeAlert(`Held input through sequence ${through} is too large for any context window: recorded as an ` +
      'unreviewed gap and kept in history; the window starts at the newest input that fits');
    for (const record of records) this.announceV1Gap(record);
    return true;
  }

  /**
   * v1AutoStart: a window that starts right after skipped held input
   * (v1SkipHeldInput) opens with one fixed note, placed before its first row
   * and so right after the unchanged system pack. It is not stored, names no
   * source row and is the same on every select of that window (ordinary and
   * Review alike), so the request prefix does not change inside the window.
   * The history tool is named only for an agent that has it. The note ends
   * with the window: the next window start has another row before it.
   */
  private v1WithSkipNote(store: MessageStoreView, entries: ContextEntry[]): ContextEntry[] {
    if (!this.v1Auto || entries.length === 0) return entries;
    // v1CarryTurnsFraction: a failed Review's gap right before the window is noted the same way.
    const failed = this.config.nativeReview.v1CarryTurnsFraction !== undefined;
    const gaps = this.state.v1Gaps?.filter((gap) =>
      (failed || gap.cause === V1_SKIPPED_INPUT_CAUSE) && gap.throughSequence < this.state.anchor);
    if (!gaps || gaps.length === 0) return entries;
    const rows = this.v1Rows(store.getAll());
    const first = rows.findIndex((m) => m.sequence >= this.state.anchor);
    if (first <= 0 || entries[0]!.sourceMessageId !== rows[first]!.id) return entries;
    const before = rows[first - 1]!.sequence;
    if (!gaps.some((gap) => gap.throughSequence === before)) return entries;
    const text = this.v1SkipNoteText();
    return [
      { index: 0, participant: 'user', content: [{ type: 'text', text }] },
      ...entries.map((entry) => ({ ...entry, index: entry.index + 1 })),
    ];
  }

  /** The note that opens a window started after skipped held input (v1WithSkipNote; prompts.skipNote). */
  private v1SkipNoteText(): string {
    return this.coordinator.reviewPrompts.text('skipNote', { history: this.v1HistoryHint() });
  }

  /** The sentence on how to find older messages, only for an agent that has the history search (prompts.historySearch). */
  private v1HistoryHint(): string {
    return this.coordinator.historySearchAvailable ? this.coordinator.reviewPrompts.text('historySearch') : '';
  }

  /**
   * The note that opens a window with the latest timeline record: the timeline page (nativeReview.v1LatestTimelineEntry)
   * or the handoff of the Review that closed the window before it (v1WithHandoff), under one note
   * (prompts.latestTimelineEntry). `asOfBoundary` (v1Snapshot): the record was written while ordinary turns went on,
   * so the rows after the note were stored after the point Memory Review read to, and win over it
   * (prompts.latestTimelineNewer). `kept`: the window begins with turns the record covers (v1CarriedThrough), so only
   * what follows them is newer (prompts.latestTimelineKept).
   */
  private v1HandoffNoteText(handoff: string, rows?: 'newer' | 'kept'): string {
    const p = this.coordinator.reviewPrompts;
    return p.text('latestTimelineEntry', { history: this.v1HistoryHint() }) +
      (rows ? ` ${p.text(rows === 'kept' ? 'latestTimelineKept' : 'latestTimelineNewer')}` : '') + ']\n\n' + handoff;
  }

  /**
   * The owed move a credited v1 window pass saves, with what opens the window it moves to: the pass's
   * timeline page (nativeReview.v1LatestTimelineEntry, when the pass wrote one), else its handoff
   * (nativeReview.v1Handoff), else nothing. `snapshot`: ordinary turns could run beside the pass, so what it
   * leaves may be older than rows after B (v1Snapshot).
   */
  private v1MoveAtCredit(outcome: { reviewedThroughSequence: Sequence; handoff?: string; timelineEntry?: string },
                         snapshot: boolean): PersistedV1WindowMove {
    const cfg = this.config.nativeReview;
    const entry = cfg.v1LatestTimelineEntry && outcome.timelineEntry !== undefined;
    const text = entry ? outcome.timelineEntry : cfg.v1Handoff ? outcome.handoff : undefined;
    // `/newtopic`: the next window keeps nothing of the topic that ended here.
    const start = this.state.v1NewTopic === outcome.reviewedThroughSequence ? null : this.v1CarryStart(outcome.reviewedThroughSequence);
    return {
      throughSequence: outcome.reviewedThroughSequence,
      ...(start !== null ? { startSequence: start } : {}),
      ...(text !== undefined ? { handoff: text } : {}),
      ...(text !== undefined && snapshot ? { asOfBoundary: true as const } : {}),
      ...(entry ? { entry: true as const } : {}),
    };
  }

  /**
   * nativeReview.v1Handoff: the credited pass's Timeline record, whole, for the Review of the window after it
   * (timeline-context.ts), in the credit's own state write. A Review that gave no usable record text is said here.
   */
  private v1RecordsAtCredit(
    prev: PersistedBundleStrategyState, outcome: Parameters<typeof timelineRecordAtCredit>[0], shown: string | undefined,
  ): Pick<PersistedBundleStrategyState, 'v1TimelineRecords'> {
    if (!this.config.nativeReview.v1Handoff) return {};
    const record = timelineRecordAtCredit(outcome, shown);
    if (record.summaryOnly) {
      console.warn(`[bundle-memory] Memory Review through sequence ${record.throughSequence} gave no usable Timeline record` +
        `${record.text.trim() !== '' ? '; its summary does not stand in for one' : ' and no summary'}: the window after it is not reviewed until the Host has recovered it`);
    }
    return { v1TimelineRecords: keepTimelineRecords(prev.v1TimelineRecords ?? undefined, this.v1OpensAt(prev), record, this.v1OpenGapStarts()) };
  }

  /**
   * Where the stretch of the window that stands begins: its anchor, or, where it opened with turns its Timeline
   * record covers (v1CarriedThrough), the first sequence after them.
   */
  private v1OpensAt(state = this.state): Sequence {
    return Math.max(state.anchor, (state.v1CarriedThrough ?? -1) + 1);
  }

  /** nativeReview.v1Handoff: what precedes the window that stands now (precedingTimeline). */
  private v1Preceding(ctx: StrategyContext): ReturnType<typeof precedingTimeline> {
    return precedingTimeline(this.v1BeforeRow(ctx, this.v1OpensAt()));
  }

  /** What is kept about the rows before `before`, the start of the window that stands or a later row. */
  private v1BeforeRow(ctx: StrategyContext, before: Sequence): Parameters<typeof oldestOutstanding>[0] {
    const opening = this.state.v1Handoff;
    const start = this.accountStart();
    return {
      rowsBefore: this.v1Rows(ctx.messageStore.getAll()).filter((m) => m.sequence < before && m.sequence > (start ?? -1)).map((m) => m.sequence),
      ...(start !== null ? { startsAfter: start } : {}),
      records: this.state.v1TimelineRecords ?? [],
      ...(opening && opening.anchor === this.state.anchor && before === this.v1OpensAt() ? { opening } : {}),
      gaps: this.state.v1Gaps ?? [],
      entries: () => (this.config.nativeReview.v1Timeline && !this.v1TimelineOff ? this.v1LateEntries() : []),
      reviewedThroughSequence: this.state.reviewedThroughSequence,
    };
  }

  /** nativeReview.v1Handoff: whether a window is reviewed only with the record before it, and missing records are recovered. */
  private get v1Continuous(): boolean {
    const cfg = this.config.nativeReview;
    return cfg.enabled && this.v1Auto && cfg.v1Handoff === true && !cfg.pilotItinerary;
  }

  /** The start of the window that stands, or of the one an owed move starts. */
  private v1WindowStart(): Sequence {
    return Math.max(this.v1OpensAt(), (this.state.v1WindowMove?.throughSequence ?? -1) + 1);
  }

  /**
   * nativeReview.v1Handoff: the oldest stretch without a complete record in the chain of the window that stands, or of
   * the one an owed move starts (OutstandingStretch). Read again only when something it rests on changed. Null: there is none.
   */
  private v1Outstanding(ctx: StrategyContext): OutstandingStretch | null {
    if (!this.v1Continuous) return null;
    const s = this.state;
    const before = this.v1WindowStart();
    const key = [before, s.anchor, s.reviewedThroughSequence, s.v1Gaps, s.v1TimelineRecords, s.v1Handoff, s.v1Timeline?.next];
    const cached = this.v1OutstandingCache;
    if (cached && cached.key.every((value, i) => value === key[i])) return cached.stretch;
    const stretch = oldestOutstanding(this.v1BeforeRow(ctx, before));
    this.v1OutstandingCache = { key, stretch };
    return stretch;
  }

  /** The tries of `stretch` spent in this window. */
  private v1RecoveryAttempt(stretch: OutstandingStretch): { attempts: number; notBefore: number } {
    const saved = this.state.v1Recovery?.tries?.find((one) => one.throughSequence === stretch.throughSequence);
    if (!saved) return { attempts: 0, notBefore: 0 };
    return { attempts: saved.beforeWindow === stretch.beforeWindow ? saved.attempts : 0,
      notBefore: this.v1Waits(saved.notBefore, V1_RECOVERY_PAUSE_MAX_MS) ? saved.notBefore : 0 };
  }

  private v1RecoveryStanding(stretch: OutstandingStretch): V1RecoveryStanding {
    if (stretch.blocked) return stretch.blocked;
    if (stretch.need === 'review' && this.state.v1Recovery?.wrote?.includes(stretch.throughSequence)) return 'write-sent';
    // The pass in flight has its own account at `started`; that does not hold it.
    const gap = stretch.need === 'review' && stretch.throughSequence !== this.v1LateGapThrough
      ? this.v1GapRetryOf(stretch.throughSequence) : undefined;
    if (stretch.need === 'review' && stretch.throughSequence !== this.v1LateGapThrough) {
      if (!gap || gap.held) return 'history-unproven';
      const refused = gap.refused();
      if (refused) return refused === 'history-ahead' ? 'history-ahead' : 'history-unproven';
    }
    // A long retry goes by the gap's own account, not by the tries of a window.
    if (gap?.long) return gap.dueAt > this.now() ? 'waiting' : 'due';
    const { attempts, notBefore } = this.v1RecoveryAttempt(stretch);
    if (attempts >= V1_RECOVERY_ATTEMPTS) return 'attempts-used';
    return this.now() < notBefore ? 'waiting' : 'due';
  }

  /**
   * Whether what comes after `stretch` still waits for it: only while it has a short try left. Once that is spent it
   * goes on, told which range has no record; a gap then waits for its long retry alone.
   */
  private v1RecoveryHolds(stretch: OutstandingStretch): boolean {
    const standing = this.v1RecoveryStanding(stretch);
    if (standing !== 'due' && standing !== 'waiting') return false;
    if (stretch.need === 'record') return true;
    if (stretch.throughSequence === this.v1LateGapThrough) return !this.v1LateGapLong;
    return this.v1GapRetryOf(stretch.throughSequence)?.long !== true;
  }

  /**
   * Whether the window that starts at `before` waits: for the oldest stretch of its chain, for a later gap of it with
   * a short try left (behind a reviewed window it would not be taken without v1GapReview), and over rows nothing
   * accounts for.
   */
  private v1WindowWaits(ctx: StrategyContext, chain: readonly OutstandingStretch[]): boolean {
    return chain.some((stretch, i) => stretch.blocked === 'unaccounted' ||
      ((i === 0 || (!this.v1TimelineOff && stretch.need === 'review')) && this.v1RecoveryHolds(this.v1InWindow(ctx, stretch))));
  }

  /** What precedes `before` where the record is missing and nothing waits for it any more; null while something does. */
  private v1Unreviewed(ctx: StrategyContext, before: Sequence): PrecedingContext | null {
    const rows = this.v1BeforeRow(ctx, before);
    const chain = outstandingChain(rows);
    if (chain.length === 0 || this.v1WindowWaits(ctx, chain)) return null;
    return { ...chain[0]!.preceding, unreviewed: missingRanges(chain, rows.rowsBefore.at(-1)!) };
  }

  /** The tries of any stretch are counted in the window that stands: the next window gives new ones. */
  private v1InWindow(ctx: StrategyContext, stretch: OutstandingStretch): OutstandingStretch {
    return { ...stretch, beforeWindow: this.v1BeforeRow(ctx, this.v1WindowStart()).rowsBefore.at(-1) ?? stretch.beforeWindow };
  }

  /** nativeReview.v1Handoff: the recovery of missing Timeline records, for an operator and for tests. Numbers and fixed words only. */
  getV1RecoveryStatus(): V1RecoveryStatus | null {
    const ctx = this.lastStrategyCtx;
    if (!ctx || this.detached || !this.store) return null;
    const stretch = this.v1Outstanding(ctx);
    if (!stretch) return null;
    return {
      need: stretch.need, fromSequence: stretch.fromSequence, throughSequence: stretch.throughSequence,
      outstanding: stretch.outstanding, attempts: this.v1RecoveryAttempt(stretch).attempts, standing: this.v1RecoveryStanding(stretch),
      ...this.v1RecoveryDelay(stretch),
    };
  }

  /** When the long retry of a gap stretch is due, where that is what it waits for. */
  private v1RecoveryDelay(stretch: OutstandingStretch): { dueAt?: number } {
    const gap = stretch.need === 'review' ? this.v1GapRetryOf(stretch.throughSequence) : undefined;
    if (!gap || gap.held || !gap.long || gap.refused()) return {};
    return { dueAt: gap.dueAt };
  }

  /** Saves the account of the recovery alone. False: it could not be saved, and the state is as before. */
  private v1SaveRecovery(next: PersistedV1Recovery): boolean {
    const prev = this.state;
    this.state = { ...prev, v1Recovery: next };
    try {
      this.persistState();
      this.store!.sync();
      return true;
    } catch {
      this.state = prev;
      return false;
    }
  }

  /** Saves the tries of `stretch`; those of every other stretch stay as they are. */
  private v1SaveTries(stretch: OutstandingStretch, attempts: number, notBefore: number): boolean {
    const { fromSequence, throughSequence, beforeWindow } = stretch;
    const others = (this.state.v1Recovery?.tries ?? []).filter((one) => one.throughSequence !== throughSequence);
    return this.v1SaveRecovery({ ...this.state.v1Recovery, tries: [...others, { fromSequence, throughSequence, beforeWindow, attempts, notBefore }] });
  }

  /** One try of `stretch` is spent, with its pause, before anything of it is sent. */
  private v1RecoveryBegin(stretch: OutstandingStretch): boolean {
    const attempts = this.v1RecoveryAttempt(stretch).attempts + 1;
    const pause = Math.min(V1_RECOVERY_PAUSE_MAX_MS, V1_RECOVERY_PAUSE_MS * 2 ** (attempts - 1));
    return this.v1SaveTries(stretch, attempts, this.now() + pause);
  }

  /**
   * A try ended without the record. `spent: 'none'`: the resident's activity ended it, and it does not count.
   * `'all'`: another try of the same rows would end the same way. An operator is told when none is left.
   */
  private v1RecoveryFailed(stretch: OutstandingStretch, code: string, spent: 'one' | 'none' | 'all'): void {
    const { attempts, notBefore } = this.v1RecoveryAttempt(stretch);
    if (spent === 'none') this.v1SaveTries(stretch, Math.max(0, attempts - 1), this.now());
    else if (spent === 'all') this.v1SaveTries(stretch, V1_RECOVERY_ATTEMPTS, notBefore);
    const standing = this.v1RecoveryStanding(stretch);
    if (standing !== 'due' && standing !== 'waiting') this.v1RecoveryStopped(stretch, standing, code);
  }

  /** The state fields that save the recovered record of `target` (or, `text` null, that its gap was closed without one). */
  private v1Recovered(
    target: V1LateTarget, text: string | null, summary: string, page: Pick<PersistedTimelineRecord, 'page' | 'pageWithoutRecord'>,
  ): Pick<PersistedBundleStrategyState, 'v1TimelineRecords' | 'v1Recovery' | 'v1WindowMove'> {
    if (!this.v1Continuous) return {};
    // A window that is not open yet opens with the record its Review did not give. One that is open stays as it is.
    const owed = this.state.v1WindowMove;
    const opens = text !== null && owed != null && owed.throughSequence === target.throughSequence;
    const { tries, wrote, gaps } = this.state.v1Recovery ?? {};
    const others = (tries ?? []).filter((one) => one.throughSequence !== target.throughSequence);
    const left = (wrote ?? []).filter((through) => through !== target.throughSequence);
    return {
      v1TimelineRecords: recoverTimelineRecords(this.state.v1TimelineRecords ?? undefined, this.v1OpensAt(), {
        throughSequence: target.throughSequence, text: text ?? summary.trim(),
        ...(text === null ? { summaryOnly: true as const } : {}), ...page,
      }, this.v1OpenGapStarts(target.throughSequence)),
      ...(opens ? { v1WindowMove: { throughSequence: owed.throughSequence, handoff: text,
        ...(owed.startSequence !== undefined ? { startSequence: owed.startSequence } : {}),
        ...(this.config.nativeReview.v1Snapshot ? { asOfBoundary: true as const } : {}) } } : {}),
      // A gap closed without a record is taken once more, for the record alone: that has tries of its own.
      v1Recovery: { ...(others.length > 0 ? { tries: others } : {}), ...(left.length > 0 ? { wrote: left } : {}), ...(gaps ? { gaps } : {}) },
    };
  }

  /** After a pass: a window that was withheld is looked at again once nothing holds it, with no new message needed. */
  private v1RecoveryDone(ctx: StrategyContext): void {
    if (!this.v1Continuous) return;
    const stretch = this.v1Outstanding(ctx);
    if (stretch && this.v1WindowWaits(ctx, outstandingChain(this.v1BeforeRow(ctx, this.v1WindowStart())))) return;
    if (this.lastNativeAssessment?.reason === 'timeline-context-missing') {
      this.lastNativeAttemptedKey = null;
      this.lastNativeAssessedKey = null;
    }
    if (!stretch && (this.nativeAlertCode === 'timeline-context-missing' || this.nativeAlertCode === 'timeline-recovery-stopped')) {
      this.clearNativeAlert('The Timeline record before this window is there; Memory Review goes on');
    }
  }

  private v1RecoveryStopped(stretch: OutstandingStretch, standing: V1RecoveryStanding, code: string): void {
    const goesOn = standing === 'unaccounted' ? 'The window is not reviewed'
      : stretch.need === 'record' ? 'It is reviewed, record missing: it is not reviewed again, and the window and later stretches go on'
        : 'It stays without a record; the window and later stretches go on, with this range named to them as unreviewed';
    this.nativeAlert(
      'timeline-recovery-stopped',
      `The missing Timeline record of sequences ${stretch.fromSequence}-${stretch.throughSequence} is not recovered (${code}): ` +
        `${V1_RECOVERY_SAID[standing]}. ${goesOn}. Ordinary turns go on`,
      { fromSequence: stretch.fromSequence, throughSequence: stretch.throughSequence, outstanding: stretch.outstanding,
        recovery: standing, cause: code },
    );
  }

  /** What one of these notes adds to an assembled request, by the estimator the ordinary admission uses. */
  private v1NoteTokens(text: string): number {
    return this.nativeRequestEstimator({ messages: [{ participant: 'user', content: [{ type: 'text', text }] }] });
  }

  /**
   * nativeReview.v1Handoff: whether the window starting at `start` opens with
   * the handoff of the owed move. Only the window that follows the credited
   * stretch directly takes it (a start further on, past skipped input, has
   * rows the handoff knows nothing of), never while a write awaits
   * reconciliation, and only when the window's rows are still admitted with
   * the note beside them: a handoff never takes the room of new input.
   * Otherwise the handoff is dropped with the owed move.
   */
  private v1HandoffOpens(store: MessageStoreView, activeMessages: readonly StoredMessage[], start: Sequence): boolean {
    const owed = this.state.v1WindowMove;
    if (!this.config.nativeReview.v1Handoff || owed?.handoff === undefined) return false;
    if (this.coordinator.hasUnreconciledWrite()) return false;
    if (activeMessages.some((m) => m.sequence > owed.throughSequence && m.sequence < start)) return false;
    try {
      const limit = this.coordinator.getConfiguredContextLimitTokens();
      if (limit === null) return true;
      const kept = activeMessages.filter((m) => m.sequence >= start).reduce((sum, m) => sum + store.estimateTokens(m), 0);
      const beside = this.v1RequestBeside ??
        this.nativeRequestEstimator({ system: this.coordinator.pack(), messages: [] });
      const rows = start <= owed.throughSequence ? 'kept' : owed.asOfBoundary === true ? 'newer' : undefined;
      return beside + kept + this.v1NoteTokens(this.v1HandoffNoteText(owed.handoff, rows)) <=
        this.v1AdmissionCap(limit);
    } catch {
      return false;
    }
  }

  /**
   * nativeReview.v1Handoff: a handoff never holds a turn. The window shows
   * one, holds nothing to review or move past, and its request was refused
   * by the admission: the handoff is given up (in the stored state too) and
   * the turn is assembled once more without it; the admission of that
   * request decides as usual. The stored episode ends with the same write,
   * so a restart finds a window without the note and no turn held for it.
   */
  private v1DropHandoffForHeldInput(pressure: V1PressureEpisode): boolean {
    const handoff = this.state.v1Handoff;
    if (!this.v1Auto || !this.config.nativeReview.v1Handoff || !handoff || handoff.anchor !== this.state.anchor ||
        !this.store || this.storageFault || this.detached || pressure.recompile) return false;
    const prev = this.state;
    const { v1Handoff: _given, ...rest } = this.state;
    this.state = { ...rest, v1Pressure: null };
    try {
      this.persistState();
    } catch {
      this.state = prev;
      return false;
    }
    pressure.recompile = true;
    this.nativeDeclineRetryAt = null;
    return true;
  }

  /**
   * nativeReview.v1Handoff: the window opens with the handoff of the Review
   * that closed the window before it, as one note before the window's rows
   * (and before a skip note). The same text for every request of the
   * window; never stored as a row, so no Review credits it.
   */
  private v1WithHandoff(entries: ContextEntry[]): ContextEntry[] {
    const handoff = this.state.v1Handoff;
    if (!this.v1Auto || !this.config.nativeReview.v1Handoff || !handoff || handoff.anchor !== this.state.anchor ||
        entries.length === 0) return entries;
    const text = this.v1HandoffNoteText(handoff.text,
      this.state.v1CarriedThrough !== undefined ? 'kept' : handoff.asOfBoundary === true ? 'newer' : undefined);
    return [
      { index: 0, participant: 'user', content: [{ type: 'text', text }] },
      ...entries.map((entry) => ({ ...entry, index: entry.index + 1 })),
    ];
  }

  /**
   * nativeReview.v1CarryTurnsFraction: where the gap of a failed pressure
   * Review ends when the last whole turns before the held input are kept:
   * the row before the oldest kept turn. Null: nothing is kept and the gap
   * ends at B, as without the option.
   *
   * A turn starts at an incoming unit that follows a final reply, and ends
   * with the resident's next final reply (a row of its own without a tool
   * call or result). A stored context injection (AF's own row: a continue
   * or budget note) is neither: it starts no turn and ends none, and stays
   * inside the turn it stands in. Turns are taken newest first, whole: up
   * to five, the newest whenever the ordinary admission still takes it with
   * the held input, the note that opens the moved window and what a request
   * holds beside the rows, older ones only within the soft target. Nothing
   * is kept when the unit that ends at B is not a final reply (no reply, or
   * one followed by the resident's own tool call, or by injections alone:
   * the turn before the held input is not known to be complete), when a
   * unit of the newest turn is incomplete or uncertain, when no ordinary
   * request of this process was measured, or when no row would be left to
   * move past.
   */
  private v1CarryThrough(pressure: V1PressureEpisode, boundary: Sequence): Sequence | null {
    const fraction = this.config.nativeReview.v1CarryTurnsFraction;
    const ctx = this.lastStrategyCtx;
    if (fraction === undefined || !ctx) return null;
    try {
      const store = ctx.messageStore;
      const turns = this.v1TurnUnits(store);
      const { rows, units, kind, beyond } = turns;
      const last = units.findIndex((unit) => unit.endSeq === boundary);
      if (last < 0 || kind(last) !== 'reply') return null;
      // The reply must be final: what follows it is incoming input, never the resident's own next step.
      // Injections alone after it do not tell which.
      const after = beyond(last, 1);
      if (after < 0 ? last + 1 < units.length : kind(after) !== 'input') return null;
      // The admission of the moved window is checked here, before the gap is recorded: the request the
      // episode was refused on gives what a request holds beside its rows, and the moved window opens with
      // the note about the gap; the released start then adds AF's own note of the hold. Without that
      // measure nothing is kept.
      const beside = this.v1RequestBeside;
      if (beside === null) return null;
      const held = rows.filter((m) => m.sequence > boundary).reduce((sum, m) => sum + store.estimateTokens(m), 0);
      const hard = this.v1AdmissionCap(pressure.limit) - beside - held - this.v1NoteTokens(this.v1SkipNoteText()) -
        V1_CARRY_RELEASE_RESERVE_TOKENS;
      const soft = Math.floor(pressure.limit * fraction);
      const first = this.v1WholeTurns(turns, last, hard, soft);
      return first === null ? null : units[first - 1]!.endSeq;
    } catch {
      return null;
    }
  }

  /**
   * v1CarryTurnsPercent: the first row the window after a credited Review keeps, or null: the last whole turns
   * the Review read, through its boundary. Counted as v1CarryThrough counts them, with one difference: input at
   * the end that no reply follows is kept with them. The newest is kept up to V1_CARRY_TURNS_MAX_FRACTION of the
   * limit, older ones only within the target. Whether the next window has room for them is asked when it opens
   * (v1CarriedStart).
   */
  private v1CarryStart(through: Sequence): Sequence | null {
    const fraction = this.config.nativeReview.v1CarryTurnsFraction;
    const limit = this.coordinator.getConfiguredContextLimitTokens();
    const ctx = this.lastStrategyCtx;
    if (fraction === undefined || limit === null || !ctx) return null;
    try {
      const turns = this.v1TurnUnits(ctx.messageStore);
      const last = turns.units.findIndex((unit) => unit.endSeq === through);
      const first = last < 0 ? null
        : this.v1WholeTurns(turns, last, Math.floor(limit * V1_CARRY_TURNS_MAX_FRACTION), Math.floor(limit * fraction));
      return first === null ? null : turns.units[first]!.startSeq;
    } catch {
      return null;
    }
  }

  /** The window's units as a turn's parts (v1CarryThrough). `beyond`: the nearest unit that is no aside; -1 when there is none. */
  private v1TurnUnits(store: MessageStoreView, { own = this.coordinator.getAgentName(), closed = false } = {}) {
    const rows = this.v1Rows(store.getAll().filter((m) => m.sequence >= this.state.anchor));
    const units = buildAtomicUnits(rows, (m) => store.estimateTokens(m), this.effectiveUncertainSequences(store, rows), { closeUnanswered: closed });
    // AF's own rows for the resident: a stored context injection, a delivery receipt.
    const aside = (m: StoredMessage) => {
      const meta = m.metadata as Record<string, unknown> | undefined;
      return meta?.contextInjection !== undefined || (meta?.ownRowOf === own && m.participant !== own);
    };
    const kind = (i: number): 'action' | 'reply' | 'input' | 'aside' => {
      const unit = units[i]!;
      const slice = rows.slice(unit.startIdx, unit.endIdx + 1);
      if (slice.some((m) => getToolUseIds(m).length > 0 || getToolResultIds(m).length > 0)) return 'action';
      // An aside is not a reply, whoever it names (v1HeldBoundary), and not incoming
      // input either: the resident's own next step may follow it.
      if (slice.every(aside)) return 'aside';
      return slice.some((m) => m.participant === own && !aside(m)) ? 'reply' : 'input';
    };
    const beyond = (i: number, step: 1 | -1): number => {
      for (let j = i + step; j >= 0 && j < units.length; j += step) if (kind(j) !== 'aside') return j;
      return -1;
    };
    return { rows, units, kind, beyond };
  }

  /**
   * The first unit of the last whole turns that end at unit `last`, newest first, up to V1_CARRY_MAX_TURNS: the
   * newest within `hard` tokens, older ones within `soft` too. Null: none, or no unit would be left before them.
   */
  private v1WholeTurns({ units, kind, beyond }: ReturnType<BundleMemoryStrategy['v1TurnUnits']>, last: number, hard: number, soft: number): number | null {
    let first: number | null = null;
    let kept = 0;
    let turn = 0;
    let turns = 0;
    for (let i = last; i > 0 && turns < V1_CARRY_MAX_TURNS; i--) {
      const unit = units[i]!;
      if (unit.hasIncompleteToolExchange || unit.hasUncertainEffect) break;
      turn += unit.tokens;
      const before = beyond(i, -1);
      if (kind(i) !== 'input' || before < 0 || kind(before) !== 'reply') continue;
      // A whole turn, units[i] through the reply that ends it.
      if (kept + turn > hard || (turns > 0 && kept + turn > soft)) break;
      kept += turn;
      turn = 0;
      turns++;
      first = i;
    }
    return first;
  }

  /**
   * The episode is done with Review: everything through B is handled, by
   * Review credit or by a recorded gap. The gap is saved (durably, with the
   * pending move) before the window may move; then one ordinary recompile is
   * allowed, and its select starts the window right after B. Nothing is
   * deleted, and the held input stays in the window. Where B is not a
   * coherent cut now, nothing is recorded or moved and the turn stays held.
   */
  private settleV1Pressure(
    pressure: V1PressureEpisode,
    gap?: { reason: V1GapReason; cause: string },
    announce = true,
  ): void {
    if (this.admissionPressure !== pressure || pressure.stop || pressure.recompile) return;
    const boundary = pressure.boundary;
    if (boundary === null) return this.stopV1Pressure(pressure, 'held-input-exceeds-cap');
    const priorBoundary = this.v1WindowBoundary;
    const priorMove = this.v1MoveThrough;
    const open = (): StoredMessage | undefined => {
      try {
        return this.v1Rows(this.lastStrategyCtx?.messageStore.getAll() ?? []).find((m) =>
          m.sequence >= this.state.anchor && m.sequence > this.state.reviewedThroughSequence);
      } catch {
        return undefined;
      }
    };
    // v1CarryTurnsFraction: a failed Review keeps the last whole turns. The move boundary is chosen here,
    // before the gap is recorded, so the gap covers only rows the window really moves past; it is taken
    // only where it leaves a row to record and the window can start there. Otherwise B, as without it.
    let through = boundary;
    const carried = gap ? this.v1CarryThrough(pressure, boundary) : null;
    if (carried !== null && carried < boundary && (open()?.sequence ?? Infinity) <= carried) {
      this.v1WindowBoundary = carried;
      this.v1MoveThrough = carried;
      if (this.v1WindowRollsOnNextSelect()) through = carried;
    }
    this.v1WindowBoundary = through;
    this.v1MoveThrough = through;
    if (!this.v1MoveStarts(pressure)) {
      this.v1WindowBoundary = priorBoundary;
      this.v1MoveThrough = priorMove;
      return this.stopV1Pressure(pressure, this.v1NoMoveStop(through), gap);
    }
    const ctx = this.lastStrategyCtx!;
    const rows = this.v1Rows(ctx.messageStore.getAll());
    const firstOpen = rows.find((m) =>
      m.sequence >= this.state.anchor && m.sequence > this.state.reviewedThroughSequence);
    const record: V1UnreviewedGap | null = gap && firstOpen && firstOpen.sequence <= through ? {
      fromSequence: firstOpen.sequence,
      throughSequence: through,
      reason: gap.reason,
      cause: GAP_CAUSE_RE.test(gap.cause) ? gap.cause : 'unknown',
      at: new Date(this.now()).toISOString(),
      attempts: pressure.attempts,
    } : null;
    const records = record ? this.v1GapsAroundPlan(record, rows) : [];
    const prev = this.state;
    const note = this.state.v1Handoff;
    this.state = {
      ...this.state,
      // v1CarryTurnsPercent: the window moves past the turns it kept. The record that covers them opens the next one too.
      ...(note != null && note.anchor === this.state.anchor && through === this.state.v1CarriedThrough ? { v1WindowMove: {
        throughSequence: through, handoff: note.text,
        ...(note.asOfBoundary === true ? { asOfBoundary: true as const } : {}), ...(note.entry === true ? { entry: true as const } : {}),
      } } : {}),
      ...(record ? { v1Gaps: [...(this.state.v1Gaps ?? []), ...records], ...this.v1TimelineOwing(records), ...this.v1GapAccounts(records) } : {}),
      v1Pressure: {
        boundary: through, attempts: pressure.attempts, actualTokens: pressure.actual, capTokens: pressure.cap,
        limitTokens: pressure.limit, startedAt: pressure.startedAt, moveThrough: through,
        ...(pressure.confirmedEffects ? { confirmedEffects: { ...pressure.confirmedEffects } } : {}),
        ...(pressure.wakeRows?.length ? { wakeRows: [...pressure.wakeRows] } : {}),
      },
    };
    try {
      this.persistState();
      this.store!.sync();
    } catch {
      this.storageFault = true;
      this.state = prev;
      this.v1WindowBoundary = priorBoundary;
      this.v1MoveThrough = priorMove;
      return this.stopV1Pressure(pressure, 'recovery-fault');
    }
    this.flushV1Timeline();
    // Everything through `through` is handled now; kept turns after it stay open for the next Review.
    pressure.boundary = through;
    pressure.settled = record ? 'gap' : 'credited';
    pressure.recompile = true;
    this.nativeDeclineRetryAt = null;
    this.clearNativeAlert(record
      ? `Memory Review gap recorded through sequence ${through}; the window moves past it without credit`
      : `Memory Review covered the window through sequence ${through}; the window moves past it`);
    if (record) this.announceV1Gap(record);
    else if (announce) {
      const effects = pressure.confirmedEffects;
      const confirmedWrites: ReviewConfirmedWrites | undefined = effects && effects.creditedPasses > 0
        ? {
            notesCreated: effects.notesCreated,
            notesUpdated: effects.notesUpdated,
            coreCreated: effects.coreCreated,
            coreUpdated: effects.coreUpdated,
          }
        : undefined;
      this.announceV1Finished({
        throughSequence: through,
        attempts: pressure.attempts,
        reviewedThroughSequence: this.state.reviewedThroughSequence,
        ...(confirmedWrites ? { confirmedWrites } : {}),
      });
    }
  }

  /**
   * Whether the window may be moved for the turn that waits: AF records its
   * hold as an initial ordinary start refused at the admission, and that
   * hold still stands; or no turn waits and this process parked none (a
   * stopped episode restored after a restart). Empty own rows alone are no
   * such account: AF reports them for a continuation it could not read too.
   */
  private v1HeldTurnUnsent(pressure: V1PressureEpisode): boolean {
    const held = this.coordinator.heldTurn();
    if (held.kind === 'initial') return held.same();
    return held.kind === 'none' && !pressure.parkedHere;
  }

  /**
   * A stop was decided over the rows stored then. A row stored since (a
   * new, short question after one input that was too large by itself, or
   * after a turn that was ended at the stop) changes what can be moved past
   * or skipped, so recovery looks again; it stops again, unreported, where
   * nothing changed. A storage fault stands.
   */
  private v1LiftStop(ctx: StrategyContext, pressure: V1PressureEpisode): void {
    if (pressure.stop === undefined || pressure.stop === 'recovery-fault') return;
    if (pressure.stopTail === undefined || this.storageFault || this.detached) return;
    // A turn was ended at this stop and another waits here now, or the turn that waits could not be
    // ended yet: looked at again whatever was stored.
    const waitsAgain = (pressure.turnEnded === true || pressure.turnNotEnded === true) && pressure.parkedHere === true;
    if (!waitsAgain) {
      try {
        const tail = this.v1Rows(ctx.messageStore.getAll()).at(-1)?.sequence;
        if (tail === undefined || tail <= pressure.stopTail) return;
      } catch {
        return;
      }
    }
    pressure.stop = undefined;
    pressure.stopTail = undefined;
  }

  /**
   * gitPublication: a stop of Review writes is met while a turn waits. The look that settles it (releasePublications: OKFy says
   * what became of a plan, the Review client is opened again) is waited for before the window moves past the stretch as a gap, or
   * the turn would open a window without the record of a Review whose pages are in main. Not where such a look has just left the
   * stop standing, and its pause runs: the turn does not wait for the next one. That pause does not count for a Git lock, which
   * may be gone by now: a look asks no model and waits five seconds for it. Every request of a look has its own end. `over`:
   * the episode is no longer there to go on with.
   */
  private async v1LookBeforeGap(pressure: V1PressureEpisode): Promise<'looked' | 'over' | false> {
    if (!this.coordinator.publications) return false;
    if (!this.releasingPublications && !this.v1GitLocked() && this.v1Waits(this.publicationRetry.at, MAX_PUBLICATION_RETRY_MS)) return false;
    await this.releasePublications();
    return this.admissionPressure !== pressure || pressure.settled !== undefined || this.detached || this.coordinator.isStopped() ? 'over' : 'looked';
  }

  /** gitPublication: the stop of Review writes is a lock file of Git's own, which a git at work takes away by itself. */
  private v1GitLocked(): boolean {
    return this.v1PressureWriteStop()?.cause === 'git-locked';
  }

  /**
   * A Git lock stands in the way of the held turn's Review: a failed attempt, and the next one after its pause. A lock that
   * stays longer than the attempts last is a gap, so it can't hold the turn for ever.
   */
  private v1LockedAttempt(pressure: V1PressureEpisode): void {
    pressure.lastFailure = { reason: 'review-not-started', cause: 'git-locked' };
    if (pressure.attempts >= this.v1PressureMaxAttempts) return this.settleV1Pressure(pressure, pressure.lastFailure);
    this.nativeDeclineRetryAt = this.now() + this.v1RetryPause(pressure.attempts);
  }

  /** Maintenance, never the ordinary inference error policy, owns this budget. */
  private async recoverV1Pressure(ctx: StrategyContext, pressure: V1PressureEpisode): Promise<void> {
    this.v1LiftStop(ctx, pressure);
    if (pressure.stop || pressure.recompile || this.nativeAssessmentOwner ||
        this.coordinator.isHostQuiesced() || this.coordinator.isTurnActiveOrParked()) return;
    if (this.storageFault) return this.stopV1Pressure(pressure, 'recovery-fault');
    if (pressure.settled) {
      // Settled (credit or gap recorded), and its recompile was refused before the move.
      if (this.v1MoveThrough === null) this.v1RollBlocker = 'no-settled-move';
      if (this.v1MoveThrough !== null && this.v1MoveStarts(pressure)) {
        pressure.recompile = true;
        // A stop that was lifted (a later row, a turn ended at it) leaves no standing alert behind.
        this.clearNativeAlert(`The context window can move past sequence ${this.v1MoveThrough} now; the next ordinary start runs in it`);
        return;
      }
      return this.stopV1Pressure(pressure, pressure.boundary !== null ? this.v1NoMoveStop(pressure.boundary) : 'no-coherent-cut');
    }
    this.v1NoteHeldWakes(pressure);
    const boundary = pressure.boundary;
    if (boundary === null || boundary < this.state.anchor) return this.stopV1Pressure(pressure, 'held-input-exceeds-cap');
    // A Review credited in the background whose window is not open yet: the held turn opens it, and the
    // admission of that window says whether more is to be reviewed. Its credit is announced already.
    const opens = (): boolean => {
      const credited = this.v1WindowBoundary;
      if (credited === null || this.v1MoveThrough !== null || !this.v1WindowRollsOnNextSelect()) return false;
      pressure.boundary = credited;
      this.settleV1Pressure(pressure, undefined, false);
      return true;
    };
    if (opens()) return;
    // An uncertain or incomplete write is never retried without reconciliation. What the Host settles itself is asked first: the
    // plan of this very window may be published already.
    if (this.v1PressureWriteStop()) {
      if (this.v1GitLocked() && this.nativeDeclineRetryAt !== null && this.v1Waits(this.nativeDeclineRetryAt, NATIVE_DECLINE_RETRY_MAX_MS)) return;
      const looked = await this.v1LookBeforeGap(pressure);
      if (looked === 'over' || (looked && opens())) return;
      if (this.v1GitLocked()) {
        pressure.attempts++;
        this.saveV1Pressure();
        return this.v1LockedAttempt(pressure);
      }
    }
    const priorWriteStop = this.v1PressureWriteStop();
    if (priorWriteStop) return this.settleV1Pressure(pressure, priorWriteStop);
    // Historical credit already covers B: nothing to review, only the move. Where B is among turns the window
    // kept (v1CarriedThrough), that credit is announced already.
    if (this.state.reviewedThroughSequence >= boundary)
      return this.settleV1Pressure(pressure, undefined, boundary > (this.state.v1CarriedThrough ?? -1));
    if (this.nativeDeclineRetryAt !== null && this.v1Waits(this.nativeDeclineRetryAt, NATIVE_DECLINE_RETRY_MAX_MS)) return;

    const maxAttempts = this.v1PressureMaxAttempts;
    if (pressure.attempts >= maxAttempts) {
      return this.settleV1Pressure(pressure, pressure.lastFailure ?? { reason: 'review-not-started', cause: 'attempt-limit' });
    }
    // A previous attempt (even from before admission) may have used this
    // same key. Allow another only from this bounded episode, never from
    // a key change or a generic signal that a private call landed.
    this.lastNativeAttemptedKey = null;
    this.lastNativeAssessedKey = null;
    pressure.attempts++;
    this.saveV1Pressure();
    this.lastNativeAssessment = null;
    const roundsBefore = this.v1PressureRoundsSent;
    const native: Awaited<ReturnType<BundleMemoryStrategy['startNativeReview']>> =
      this.nativeGate(ctx).ok ? await this.startNativeReview(ctx, false, true) : { started: null };
    if (native.busy) {
      pressure.attempts--; // Another assessment owns the slot: not an attempt.
      this.saveV1Pressure();
      return;
    }
    const outcome = native.started ? await native.started : null;
    if (this.admissionPressure !== pressure || this.detached || this.coordinator.isStopped()) return;
    // As before the attempt: what the look proves published is credited where main has its page; anything else is a failed attempt.
    if (this.v1PressureWriteStop()) {
      const looked = await this.v1LookBeforeGap(pressure);
      if (looked === 'over' || (looked && opens())) return;
      if (looked && !this.v1PressureWriteStop() && !this.storageFault) {
        if (this.state.reviewedThroughSequence >= boundary) return this.settleV1Pressure(pressure);
        pressure.lastFailure = { reason: 'review-failed', cause: 'write-not-credited' };
        if (pressure.attempts >= maxAttempts) return this.settleV1Pressure(pressure, pressure.lastFailure);
        this.nativeDeclineRetryAt = this.now() + this.v1RetryPause(pressure.attempts);
        return;
      }
      if (this.v1GitLocked()) return this.v1LockedAttempt(pressure);
    }
    const writeStop = this.v1PressureWriteStop() ??
      (outcome && !outcome.ok && outcome.writeOutcome
        ? { reason: 'write-unconfirmed' as const, cause: outcome.writeOutcome === 'partial' ? 'incomplete-write-plan' : 'uncertain-write' }
        : undefined);
    if (writeStop) return this.settleV1Pressure(pressure, writeStop);
    if (this.storageFault) return this.stopV1Pressure(pressure, 'recovery-fault');
    const assessment = this.getLastNativeAssessment();
    if (outcome?.ok) {
      if (this.state.reviewedThroughSequence >= boundary) return this.settleV1Pressure(pressure);
      // Credited only a leading part (the rest did not fit the Review ceiling).
      // While attempts remain, the next attempt follows up the rest (its own
      // bounded source after the new frontier, through B); no back-off, as
      // this one made progress. Out of attempts: the rest is the gap.
      pressure.lastFailure = { reason: 'review-not-started', cause: 'start-exceeds-ceiling' };
      if (pressure.attempts >= maxAttempts) return this.settleV1Pressure(pressure, pressure.lastFailure);
      console.warn(`[bundle-memory] v1 pressure attempt ${pressure.attempts}/${maxAttempts} credited a leading part ` +
        `(reviewedThrough=${this.state.reviewedThroughSequence}, boundary=${boundary}); the rest is followed up`);
      return;
    }
    const sent = this.v1PressureRoundsSent > roundsBefore;
    // The most specific fixed code: the refusing revalidation's own code
    // (e.g. revalidation-prefix-content-changed), then the pass's category.
    const exposureStop = outcome && !outcome.ok ? outcome.nativeCreditWithheld?.exposure.stop?.code : undefined;
    const cause = !outcome
      ? assessment && !assessment.due ? assessment.reason : 'not-eligible'
      : outcome.revalidationCode ? `revalidation-${outcome.revalidationCode}`
        : outcome.withdrawn ? 'withdrawn'
          : outcome.nativeBudgetStop ? 'round-exceeds-ceiling'
            : outcome.nativeCreditWithheld ? `credit-unproven${exposureStop ? `-${exposureStop}` : ''}`
              : outcome.nativeFailureCode ? withStageDetail(outcome.nativeFailureCode, outcome.nativeFailureDetail)
                : 'pass-failed';
    pressure.lastFailure = { reason: sent ? 'review-failed' : 'review-not-started', cause };
    const failedRound = outcome && !outcome.ok && outcome.nativeFailureRound ? `, round=${outcome.nativeFailureRound}` : '';
    const corrected = outcome && !outcome.ok && correctionLabels(outcome.nativeCorrection)
      ? `, correction=${outcome.nativeCorrection}` : '';
    console.warn(`[bundle-memory] v1 pressure attempt ${pressure.attempts}/${maxAttempts} ` +
      `${sent ? 'failed after a model round' : 'sent no model round'}: ${cause} ` +
      `(boundary=${boundary}, reviewedThrough=${this.state.reviewedThroughSequence}${failedRound}${corrected})`);
    if (!sent && V1_PRESSURE_TERMINAL_NO_START.has(cause)) return this.settleV1Pressure(pressure, pressure.lastFailure);
    if (pressure.attempts >= maxAttempts) return this.settleV1Pressure(pressure, pressure.lastFailure);
    this.nativeDeclineRetryAt = this.now() + this.v1RetryPause(pressure.attempts);
  }

  private nativeAlert(code: string, message: string, data: Record<string, unknown>): void {
    if (this.nativeAlertCode === code) return;
    this.nativeAlertCode = code;
    this.coordinator.notice(NATIVE_REVIEW_BUDGET_ALERT_KIND, message, { code, ...data });
  }

  private clearNativeAlert(detail: string): void {
    if (this.nativeAlertCode === null) return;
    this.nativeAlertCode = null;
    this.coordinator.notice(`${NATIVE_REVIEW_BUDGET_ALERT_KIND}-clear`, detail);
  }

  /**
   * Open the resident's shared private main round (AF companion
   * openPrivateMainRound: the ordinary request, assembled once) and
   * measure it. Due once the request plus the suffix, lookup and output
   * reserves and the start margin reach the Review ceiling, so the pass
   * begins before the configured budget is reached; or, below that
   * threshold, once the configured idle delay has passed.
   *
   * When the whole window cannot be the request (ordinary turns are blocked:
   * over budget with no safe cut; or its first round would exceed the Review
   * ceiling), the request is assembled over the leading complete unreviewed
   * units that fit the ceiling instead, measured on the assembled request
   * itself in at most NATIVE_SOURCE_MAX_OPENINGS local assemblies. A pass
   * over such a source reviews and can be credited for those units only. If
   * not even the first unit fits, the start is reported, not sent.
   *
   * Assessment only (observational): a due result's `pass` describes the
   * pass that would run; it is not to be run. Passes start through the
   * reserved assessment (startNativeReview), never through this result. A
   * held v1 opening's hold is released before this returns, so AF fences
   * that result's sends; an unheld opening (non-v1, or a bounded recovery
   * view) has no hold, and nothing here disables its `sendRound`.
   */
  async assessNativeReview(ctx: StrategyContext, forced = false): Promise<
    | { due: false }
    | { due: true; backlogKey: string; pass: NativeReviewPassOptions; source?: NativeReviewSource }
  > {
    if (this.admissionPressure) return { due: false }; // The hold already owns assessment.
    const owner = this.reserveNativeAssessment();
    if (!owner) return { due: false };
    try {
      const assessed = await this.assessReservedNativeReview(ctx, forced);
      // Assessment only: a pass this call does not run holds nothing.
      if (assessed.due) assessed.pass.hold?.release();
      return assessed;
    } finally {
      this.releaseNativeAssessment(owner);
    }
  }

  /** Null when another assessment holds the slot. Taken synchronously, before any await. */
  private reserveNativeAssessment(): object | null {
    if (this.nativeAssessmentOwner !== null) return null;
    const owner = {};
    this.nativeAssessmentOwner = owner;
    return owner;
  }

  /** Releases the slot only for its owner: an unwinding assessment never clears another's. */
  private releaseNativeAssessment(owner: object): void {
    if (this.nativeAssessmentOwner === owner) this.nativeAssessmentOwner = null;
  }

  /**
   * Assess and, when due, begin the native pass as one reserved operation:
   * the slot is held until the pass is in flight (activeReviewPromise), so no
   * second assessment assembles a request in between. `started` is null when
   * nothing was begun; `busy` when a competing assessment holds the slot.
   */
  private async startNativeReview(ctx: StrategyContext, forced: boolean, pressureRecovery = false,
                                  forcedTrigger: 'manual' | 'context-full' = 'manual',
                                  topic?: ReviewedTopic & { begun: () => void }): Promise<
    { started: Promise<MemoryReviewOutcome | MemoryReviewFailure> | null; busy?: true }
  > {
    const owner = this.reserveNativeAssessment();
    if (!owner) return { started: null, busy: true };
    try {
      const native = await this.assessReservedNativeReview(ctx, forced);
      if (!native.due) return { started: null };
      const reason = native.autoStart;
      // One cache TTL start per confirmed ordinary turn: a pass that fails is
      // not started again until another turn has ended naturally.
      if ((reason === 'idle-cache-ttl' || reason === 'idle-window-fill') && this.v1LastOrdinaryCall) {
        this.v1LastOrdinaryCall.ttlStartUsed = true;
      }
      // At most one quiet start per quietMinIntervalMs, whether or not the pass is credited.
      if (reason === 'idle-quiet') this.v1LastQuietStartAt = this.now();
      // Why this pass starts, for the record of its writes: the recovery of a held turn and the context
      // start are the full context; the two idle starts; an explicit request (the caller's word for it);
      // anything else is not named.
      const trigger: ReviewWriteTrigger = pressureRecovery || reason === 'context-limit' ? 'context-full'
        : reason === 'idle-window-fill' ? 'early'
        : reason === 'idle-cache-ttl' ? 'cache-ttl'
        : reason === 'idle-quiet' ? 'quiet'
        : forced ? forcedTrigger : 'unknown';
      // The idle starts, and no other. With v1IdleReview.fold such a Review is two passes: this one records the stretch, and
      // startV1Tidy tidies the notes after it, with the recipe's guidance and limits. Without it one pass does both.
      const idle = trigger === 'early' || trigger === 'cache-ttl' || trigger === 'quiet';
      const idleReview = idle ? this.config.nativeReview.v1IdleReview : undefined;
      // Step 2 works from the record of step 1, so that one is asked for whether or not v1Handoff opens a window with it.
      const instructions = this.config.nativeReview.v1TimelineHandoffInstructions;
      const pass: NativeReviewPassOptions = topic ? this.v1EndsTopic(native.pass, topic) : !idleReview ? native.pass : !this.v1Tidies ? { ...native.pass, idleReview }
        : { ...native.pass, recordOnly: true, handoff: true, handoffRecord: true, ...(instructions !== undefined ? { handoffInstructions: instructions } : {}) };
      const started = this.executeReviewPass('native', ctx, native.backlogKey, pass, native.source,
        reason ? () => this.announceAutoStart(reason) : topic?.begun, pressureRecovery, trigger);
      // Every automatically started pass that is credited (its credit
      // committed) is announced as finished, as its start was. A pressure
      // recovery pass is announced when its episode settles instead.
      if (reason && !pressureRecovery) {
        void started.then((outcome) => {
          if (outcome.ok) {
            this.announceV1Finished({
              throughSequence: outcome.reviewedThroughSequence,
              attempts: 1,
              reviewedThroughSequence: this.state.reviewedThroughSequence,
              ...(outcome.confirmedWrites ? { confirmedWrites: outcome.confirmedWrites } : {}),
            }, reason);
          } else if (reason === 'context-limit') {
            const { anchor } = this.state;
            const count = (this.v1PressureFailed?.anchor === anchor ? this.v1PressureFailed.count : 0) + 1;
            this.v1PressureFailed = { anchor, count, notBefore: this.now() + this.v1RetryPause(count) };
          }
        }, () => {});
      }
      return { started };
    } finally {
      this.releaseNativeAssessment(owner);
    }
  }

  private async assessReservedNativeReview(ctx: StrategyContext, forced: boolean): Promise<
    | { due: false }
    | {
        due: true; backlogKey: string; pass: NativeReviewPassOptions; source?: NativeReviewSource;
        /** v1AutoStart: the fixed reason to announce once the pass has actually begun. */
        autoStart?: ReviewStartReason;
      }
  > {
    let gate = this.nativeGate(ctx, false, forced);
    if (!gate.ok || (!forced && !this.nativeAssessmentDue(gate.assessmentKey))) return { due: false };
    if (this.coordinator.publications) {
      // A look before each Review: what already stands against its writes stops it here, before it is paid for.
      await this.releasePublications();
      gate = this.nativeGate(ctx, false, forced);
      if (!gate.ok) return { due: false };
    }
    const cfg = this.config.nativeReview;
    // Normally a parked wake starts first. Under a standing admission
    // refusal it cannot start, so this bounded episode owns reassessment.
    if (cfg.v1Window === true && this.v1YieldToOrdinary && !forced && !this.admissionPressureStands()) return { due: false };
    // Lose the slot on a decline, error, withdrawn opening or failed fit.
    // Reserve before the first await, also excluding overlapping ticks.
    if (cfg.pilotItinerary) this.pilotReviewSpent = true;
    const record = (assessment: NativeReviewAssessment) => {
      this.lastNativeAssessedKey = gate.assessmentKey;
      this.lastNativeAssessment = assessment;
      if (assessment.reason === 'shared-round-declined') {
        this.nativeDeclineStreak++;
        const delay = Math.min(
          NATIVE_DECLINE_RETRY_MAX_MS,
          NATIVE_DECLINE_RETRY_BASE_MS * 2 ** Math.min(this.nativeDeclineStreak - 1, 16),
        );
        this.nativeDeclineRetryAt = this.now() + delay;
      } else {
        this.nativeDeclineStreak = 0;
        this.nativeDeclineRetryAt = null;
      }
    };

    // nativeReview.v1Handoff: a window that continues an earlier stretch is reviewed only with the complete Timeline
    // record of that stretch. A summary, a Timeline page without a record in it, or a gap does not stand in for one.
    // Once nothing waits for the missing record any more, the window is reviewed with the last complete record before it
    // and the range after that named as unreviewed (v1Unreviewed).
    let preceding: ReturnType<typeof precedingTimeline> | PrecedingContext | null = this.v1Continuous ? this.v1Preceding(ctx) : null;
    if (preceding?.kind === 'missing') preceding = this.v1Unreviewed(ctx, this.v1OpensAt()) ?? preceding;
    if (preceding?.kind === 'missing') {
      record({ due: false, reason: 'timeline-context-missing' });
      this.lastNativeAttemptedKey = gate.backlogKey;
      const stretch = this.v1Outstanding(ctx);
      const standing = stretch ? this.v1RecoveryStanding(stretch) : undefined;
      this.nativeAlert(
        'timeline-context-missing',
        `Native Memory Review not started: this window continues a stretch that ends at sequence ${preceding.beforeSequence}, ` +
          `and there is no complete Timeline record of it (${preceding.left === 'summary-only' ? 'its Review left only a summary'
            : preceding.left === 'gap' ? 'it is a recorded unreviewed gap' : 'nothing is kept'}). The window is not reviewed on its own; ` +
          'nothing sent, written or credited. Ordinary turns go on, and when the window is full it is recorded as an unreviewed gap' +
          (stretch && standing ? `. ${stretch.outstanding} stretches have no record; the oldest is recovered first (sequences ` +
            `${stretch.fromSequence}-${stretch.throughSequence}): ${V1_RECOVERY_SAID[standing]}` : ''),
        { reviewedThroughSequence: this.state.reviewedThroughSequence, left: preceding.left,
          ...(stretch && standing ? { outstanding: stretch.outstanding, recovery: standing } : {}) },
      );
      return { due: false };
    }

    const configuredLimitTokens = this.coordinator.getConfiguredContextLimitTokens();
    if (configuredLimitTokens === null) {
      const refused = resolveNativeCeiling(cfg, null);
      if (!refused.ok) return this.refuseNativeCeiling(gate.backlogKey, record, refused);
    }
    // The shared private main-round opener (AF companion seam). Without it,
    // or when AF declines, the pass is not started: no preview stand-in.
    const open = this.coordinator.privateMainRoundOpener;
    if (!open) {
      record({ due: false, reason: 'shared-round-unavailable' });
      this.nativeAlert(
        'shared-round-unavailable',
        'Native Memory Review not started: this agent framework has no shared private main-round opener ' +
          '(openPrivateMainRound); nothing sent, written or credited',
        { reviewedThroughSequence: this.state.reviewedThroughSequence },
      );
      return { due: false };
    }

    // A blocked window has no ordinary request to assemble: start from the
    // leading complete units the ceiling could hold with every reserve.
    let view: NativeSourceView | null = null;
    // v1AutoStart: Review is sent the whole window or nothing (wholeOnly).
    // Never a part of it chosen to fit the ceiling: not the leading units
    // that fit, and not the unreviewed rows with the reviewed ones left out.
    // One that is too long is read in parts by the same pass (roomUnder).
    const wholeOnly = this.v1Auto;
    // A blocked window outside a pressure episode is left to the admission:
    // the ordinary start it refuses opens the episode, whose Review takes
    // the window through B whole.
    if (gate.blocked && wholeOnly && this.v1CreditLimit() === undefined) return { due: false };
    if (gate.blocked) {
      const planned = this.nativeCeiling(configuredLimitTokens);
      if (!planned.ok) return this.refuseNativeCeiling(gate.backlogKey, record, planned);
      view = this.planNativeSourceView(
        ctx,
        gate,
        planned.ceilingTokens - cfg.suffixReserveTokens - cfg.lookupReserveTokens - (cfg.outputReserveTokens ?? 4096),
      );
      if (!view) return { due: false };
    }
    // v1AutoStart pressure: the assembled ordinary context from the anchor
    // through boundary B only (the held input after B is neither sent nor
    // reviewed), through the same opener and under the same v1 hold.
    const pressureThrough = this.v1CreditLimit();
    const pressureView = pressureThrough !== undefined;
    if (pressureView) {
      view = this.planV1PressureView(ctx, gate, pressureThrough);
      if (!view) {
        if (this.endingTopic) record({ due: false, reason: 'not-eligible' });
        return { due: false };
      }
    }

    // v1 window: pin the version of the span the ordinary request is about to
    // offer (anchor through the frozen boundary) before the async opener
    // runs. The opener's compile reads the store when it runs, so an in-place
    // edit made meanwhile would be offered (or not) with no trace in an id,
    // sequence or count; checked again when the opener returns, and the pass
    // reviews and credits only this version (openedSpan). Only the whole
    // ordinary request is a v1 window: a reduced view is the bounded
    // recovery lane, below, which keeps its own proof.
    const spanVersion = (): { throughSequence: Sequence; sourceDigest: string } => {
      const rows = this.v1Rows(ctx.messageStore.getAll().filter((m) => m.sequence >= this.state.anchor));
      const pinned = computeReviewPrefixDigest(
        rows,
        this.state.anchor,
        this.state.reviewedThroughSequence,
        (m) => ctx.messageStore.estimateTokens(m),
        this.effectiveUncertainSequences(ctx.messageStore, rows),
        pressureView && view ? view.endSequence : gate.maxSafeSequence,
        true,
      );
      return { throughSequence: pinned.maxSafeSequence, sourceDigest: pinned.sourceDigest };
    };
    let openedSpan: { throughSequence: Sequence; sourceDigest: string } | null = null;

    for (let openings = 1; ; openings++) {
      let opening: Awaited<ReturnType<typeof open>>;
      // What the opening's own compile read before thinking binding.
      let compileReadOut: { read?: CompileRead; leadTokens?: number } = {};
      // A v1 window pass is the whole ordinary request, or (pressure) the
      // ordinary context through B; never a bounded recovery view.
      const v1Opening = cfg.v1Window === true && (!view || pressureView);
      // v1EarlyStartFraction: an automatic whole-window pass outside a pressure
      // episode takes no hold. An ordinary turn starts beside it, on the
      // unchanged window, and the pass is withdrawn (startReviewPass). Under
      // pressure a turn already waits for the pass, so it keeps the hold; a
      // manual pass keeps it too.
      const yields = v1Opening && !pressureView && !forced && this.v1Auto && cfg.v1EarlyIdleMs !== undefined;
      // v1Snapshot: such a pass is not ended by ordinary turns beside it.
      const snapshot = yields && cfg.v1Snapshot === true;
      // Read just before AF takes the hold (synchronously, in the opener's
      // first step): what a wake parked under it will have stored after.
      let tailAtOpen: Sequence | undefined;
      let selectsAtOpen = 0;
      // Set once the baseline above was read and the opener was called: only
      // then can AF have taken (and ended) a hold that parked a wake.
      let attempted = false;
      // The yield decision for an opening that hands no hold out (AF declined
      // or threw, having ended any hold it took): made once, on return. A
      // failure before the opener was called (the span or tail read) took no
      // hold and parked nothing, so it decides nothing.
      const openEnded = () => { if (v1Opening && !yields && attempted) this.v1HoldEnded(ctx, tailAtOpen, selectsAtOpen); };
      // v1SnapshotBeside: a pass without the hold only (`snapshot` is one), so never both options.
      const besideOption = snapshot && cfg.v1SnapshotBeside === true ? { besideOrdinaryTurn: true } : undefined;
      try {
        openedSpan = v1Opening ? spanVersion() : null;
        if (wholeOnly && openedSpan) {
          // Sent whole, credited whole: the pass runs through the window's
          // last row (through B under pressure), and its credit can go only
          // through the last unit that is complete, certain and can be
          // projected. Where those differ (a row before the end that Review
          // cannot project, an open exchange at the tail), sending the whole
          // request would credit a part of it. Nothing is sent.
          const passThrough = pressureView && view ? view.endSequence : gate.activeMessages.at(-1)!.sequence;
          if (openedSpan.throughSequence !== passThrough) {
            if (gate.assessmentKey !== this.lastNativeAssessedKey) {
              console.warn(`[bundle-memory] native Review not started: the window can be credited through sequence ` +
                `${openedSpan.throughSequence} only and the pass would run through ${passThrough}; ` +
                'it is sent and credited whole or not at all');
            }
            record({ due: false, reason: 'not-eligible',
              creditableThroughSequence: openedSpan.throughSequence, passThroughSequence: passThrough });
            return { due: false };
          }
        }
        if (v1Opening) {
          tailAtOpen = ctx.messageStore.getAll().at(-1)?.sequence;
          selectsAtOpen = this.committingSelects;
        }
        attempted = true;
        // v1: AF holds the resident's ordinary starts from this opening (its
        // wakes wait, stored, before primary admission) until the pass
        // settles. Any other opening asks for nothing, as before.
        compileReadOut = {};
        opening = await this.openNativeRound(open, view,
          v1Opening && !yields ? { holdOrdinaryStarts: { timeoutMs: cfg.v1HoldTimeoutMs ?? DEFAULT_V1_HOLD_TIMEOUT_MS } } : besideOption,
          compileReadOut);
      } catch (err) {
        openEnded();
        record({ due: false, reason: 'assembly-failed' });
        this.lastNativeAttemptedKey = gate.backlogKey;
        this.nativeAlert('assembly-failed', `Native Memory Review not started: the ordinary request could not be assembled (${String(err).slice(0, 300)})`, {
          reviewedThroughSequence: this.state.reviewedThroughSequence,
        });
        return { due: false };
      }
      if (!opening.ok) {
        openEnded();
        record({ due: false, reason: 'shared-round-declined' });
        this.nativeAlert(
          'shared-round-declined',
          `Native Memory Review not started: the shared main round declined (${opening.declined.slice(0, 200)}); nothing sent, written or credited`,
          { reviewedThroughSequence: this.state.reviewedThroughSequence },
        );
        return { due: false };
      }
      // From here every exit but the hand-out below releases this opening's
      // hold (an unused, refused or replaced opening holds nothing).
      const held = opening.hold;
      // v1SnapshotBeside: only a framework that says so (`beside`) admits this pass's rounds beside a turn.
      // One that does not is told nothing new by the option, and the pass waits for the turn's end, as
      // with v1Snapshot alone.
      const besideRounds = snapshot && cfg.v1SnapshotBeside === true && opening.beside === true;
      if (snapshot && cfg.v1SnapshotBeside === true && !besideRounds && !this.v1BesideUnsupportedSaid) {
        this.v1BesideUnsupportedSaid = true;
        console.warn('[bundle-memory] v1SnapshotBeside: the agent framework does not admit a round beside a turn; ' +
          "the pass waits for the turn's end");
      }
      const besideWait: V1BesideWait = { waitedMs: 0, reason: null };
      // Decided when the hold ends, on any path (this opening's unused
      // release, the pass's settle, its timeout, a stop): AF aborts the
      // signal synchronously as it ends the hold, before the scheduler can
      // start a parked wake, so the wake's own select comes after it.
      if (v1Opening && held) {
        const ended = () => this.v1HoldEnded(ctx, tailAtOpen, selectsAtOpen);
        if (held.signal.aborted) ended();
        else held.signal.addEventListener('abort', ended, { once: true });
      }
      let handedOut = false;
      try {
        if (v1Opening && !held && !yields) {
          record({ due: false, reason: 'shared-round-declined' });
          this.nativeAlert(
            'shared-round-declined',
            'Native Memory Review not started: the v1 window needs the agent framework to hold ordinary starts for the ' +
              'pass (openPrivateMainRound holdOrdinaryStarts), and this one did not; nothing sent, written or credited',
            { reviewedThroughSequence: this.state.reviewedThroughSequence },
          );
          return { due: false };
        }
        if (!isPrivateAttemptViewSupported(opening.transport)) {
          record({ due: false, reason: 'private-view-unsupported' });
          this.nativeAlert(
            'private-view-unsupported',
            'Native Memory Review not started: the resident Membrane is not a Host view that keeps private attempts ' +
              'out of its provider log and proves a finished response; nothing sent, written or credited',
            { reviewedThroughSequence: this.state.reviewedThroughSequence },
          );
          return { due: false };
        }
        // The resident may have woken while the request was assembled.
        // Under pressure, input stored after B (the held wake, late ingress)
        // changes the key but not the span through B, which is checked below.
        const after = this.nativeGate(ctx, cfg.pilotItinerary, forced);
        if (!after.ok || (!pressureView && after.assessmentKey !== gate.assessmentKey)) return { due: false };
        // v1 window: the span must still be the pinned version (not recorded:
        // the edited version is assessed afresh on a later tick).
        if (openedSpan) {
          let now: { throughSequence: Sequence; sourceDigest: string } | null;
          try {
            now = spanVersion();
          } catch {
            now = null;
          }
          if (!now || now.throughSequence !== openedSpan.throughSequence || now.sourceDigest !== openedSpan.sourceDigest) {
            return { due: false };
          }
        }
        // Over a blocked window ordinary turns cannot run, and rows stored
        // after the source are not part of this request: the fence covers the
        // source rows only. Otherwise it covers the whole stored history.
        const source: NativeReviewSource | undefined = view
          ? { startSequence: view.startSequence, endSequence: view.endSequence, blocked: gate.blocked }
          : undefined;
        let branchId: string | undefined;
        let fence: string;
        let fenceThrough: Sequence | undefined;
        try {
          branchId = this.store!.currentBranch().id;
          // v1 window: the fence covers the frozen boundary only; rows stored
          // after it (input admitted while ordinary turns are paused) are
          // retained for the next window and never credited by this pass.
          // A yielding pass (no hold) is fenced by the whole stored history,
          // as any unheld pass: an ordinary turn that stored anything ends it.
          // v1Snapshot: a yielding pass is fenced by its frozen boundary too:
          // what ordinary turns store beside it lies after the boundary.
          fenceThrough = source && (source.blocked || pressureView) ? source.endSequence
            : v1Opening && (!yields || snapshot) ? gate.maxSafeSequence : undefined;
          fence = this.nativeFence(ctx, fenceThrough);
        } catch {
          return { due: false };
        }

        // Sent as assembled: nothing removed (a trailing [Continue] may be AF's
        // request-only cue or a stored literal; its text cannot tell them apart,
        // only the compile's provenance can, see proveNativeExposure).
        const prefix = opening.base;
        // nativeReview.compaction: this pass can fold its private tail only where the installed packages and
        // this opening (its `complete`) allow it.
        const fold = this.nativeFoldFor(cfg, opening, prefix, configuredLimitTokens);
        const { lookupReserveTokens } = cfg;
        // The content the proof binds to, before any round is sent.
        const openedFingerprint = nativeOpeningFingerprint(prefix.messages, opening.compiled);
        // Review ceiling: the configured limit, or the recipe's explicit
        // Review-only maximum (a local operator bound; no route evidence).
        const hard = this.nativeCeiling(configuredLimitTokens, true);
        if (!hard.ok) return this.refuseNativeCeiling(gate.backlogKey, record, hard);
        // Fixed here for the whole pass: an ordinary turn beside it leaves another reading, not of this base.
        const measureRequest = this.v1Measure(ctx.messageStore);
        const measuredPrefix = measureRequest(prefix);
        const prefixTokens = measuredPrefix.tokens;
        // What the starts are measured by: the window, without what the agent's context holds before it (ContextBesideMemory).
        const leadTokens = compileReadOut.leadTokens ?? 0;
        const windowTokens = Math.max(0, prefixTokens - leadTokens);
        // Reserve at least the response allowance the request actually carries
        // (sent unchanged); a configured reserve can only add headroom. This is
        // planning headroom, not a guaranteed cap (see native-review.ts).
        const requestAllowance = prefix.config?.maxTokens;
        const responseAllowanceTokens =
          typeof requestAllowance === 'number' && Number.isSafeInteger(requestAllowance) && requestAllowance > 0
            ? requestAllowance
            : undefined;
        const outputReserveTokens = effectiveNativeOutputReserveTokens(cfg.outputReserveTokens, responseAllowanceTokens);
        // The Timeline record goes into the Review's own opening message where the request does not already hold it
        // whole, and is measured on top of the suffix reserve. It holds it only where the window opened with this very
        // record: the same words said in the conversation are not the record.
        const recordText = preceding?.kind === 'preceded' ? preceding.record.text : undefined;
        const opened = this.state.v1Handoff;
        const recordInWindow = recordText !== undefined && opened?.anchor === this.state.anchor && opened.text === recordText && prefix.messages.some((message) =>
          message.content.some((block) => block.type === 'text' && block.text.includes(recordText)));
        const timelineContext = preceding ? timelineContextText(preceding, recordInWindow, this.coordinator.reviewPrompts) : undefined;
        const timelineContextTokens = timelineContext !== undefined && recordText !== undefined && !recordInWindow
          ? this.v1NoteTokens(timelineContext) : 0;
        // What the first round needs (it is refused above the ceiling), and
        // that plus room for the lookup rounds.
        const startTokens = prefixTokens + timelineContextTokens + cfg.suffixReserveTokens + outputReserveTokens;
        const fullTokens = startTokens + lookupReserveTokens;
        let ceiling = hard;
        const figures = {
          prefixTokens,
          ...(leadTokens > 0 ? { windowTokens } : {}),
          ...(timelineContextTokens > 0 ? { timelineContextTokens } : {}),
          ...(responseAllowanceTokens !== undefined ? { responseAllowanceTokens } : {}),
          suffixReserveTokens: cfg.suffixReserveTokens,
          lookupReserveTokens,
          outputReserveTokens,
          ...(fold ? { compaction: true } : {}),
          startHeadroomTokens: cfg.startHeadroomTokens,
          ceilingTokens: ceiling.ceilingTokens,
          configuredLimitTokens: ceiling.configuredLimitTokens,
          ...(view
            ? { sourceUnits: view.count, sourceFromSequence: view.startSequence, sourceThroughSequence: view.endSequence }
            : {}),
          ...(gate.blocked ? { blocked: true } : {}),
          ...(openings > 1 ? { openings } : {}),
        };
        const refuseStart = (): { due: false } => {
          record({ due: false, reason: 'start-exceeds-ceiling', ...figures });
          this.lastNativeAttemptedKey = gate.backlogKey;
          this.nativeAlert(
            'start-exceeds-ceiling',
            `Native Memory Review not started: assembled ${view
              ? pressureView
                ? `ordinary context through the boundary (sequence ${view.startSequence} through ${view.endSequence}, sent whole or not at all)`
                : `request over the first ${view.count} complete unreviewed unit(s) (sequence ${view.startSequence} through ${view.endSequence})`
              : wholeOnly ? 'ordinary request (sent whole or not at all)' : 'ordinary request'} ~${prefixTokens} tokens + ` +
              (timelineContextTokens > 0 ? `the whole Timeline record of the stretch before it ~${timelineContextTokens} + ` : '') + `suffix reserve ` +
              `${cfg.suffixReserveTokens} + output reserve ${outputReserveTokens} exceeds the Review ceiling ` +
              `${ceiling.ceilingTokens}; nothing sent, written or credited; raw history and reviewed frontier ` +
              `${this.state.reviewedThroughSequence} preserved (${gate.blocked
                ? 'ordinary turns stay paused: no safe cut and no smaller complete unit to review'
                : 'overflow handling unchanged'})`,
            { ...figures, reviewedThroughSequence: this.state.reviewedThroughSequence },
          );
          return { due: false };
        };
        // nativeReview.compaction: how a window whose first round is over the ceiling is made to fit (window-compaction.ts);
        // null where nothing makes it fit, or it is not needed. One that cannot be made to fit is refused before anything is sent.
        let room: WindowRoom | null = null;
        const shortens = cfg.compaction?.mode === 'model' && wholeOnly && v1Opening && !cfg.pilotItinerary;
        const roomUnder = (ceilingTokens: number): WindowRoom | null => {
          if (!shortens) return null;
          const units = (view ?? this.planV1PressureView(ctx, gate, gate.activeMessages.at(-1)!.sequence))?.units;
          if (!units) return null;
          const noteTokens = cfg.compaction!.summaryMaxTokens;
          const ask = windowCompactionAsk({ fromSequence: units[0]!.startSeq, throughSequence: units.at(-1)!.endSeq, later: true, noteTokens,
            ...(timelineContext !== undefined ? { context: timelineContext } : {}) }, this.coordinator.reviewPrompts);
          return windowRoomFor({
            units, ceilingTokens, startTokens, spareTokens: lookupReserveTokens, noteTokens, replyTokens: responseAllowanceTokens ?? outputReserveTokens,
            besideTokens: prefixTokens - units.reduce((sum, unit) => sum + unit.tokens, 0) + this.v1NoteTokens(ask) + outputReserveTokens,
          });
        };
        // agent.mayPassHardLimit: a window that no notes bring under the hard limit is reviewed past it all the same.
        if (startTokens > hard.ceilingTokens && hard.pastTokens !== undefined && !roomUnder(hard.ceilingTokens)) {
          ceiling = ceilingFor(hard, fullTokens);
          figures.ceilingTokens = ceiling.ceilingTokens;
        }
        let trigger: NonNullable<NativeReviewAssessment['trigger']> = forced ? 'manual' : 'pressure';
        let autoStart: ReviewStartReason | undefined;
        if (!view) {
          // v1AutoStart (a whole v1 window only): the agreed split. The
          // assembled ordinary request alone (system, tools, messages; no
          // margin, suffix or output reserve) against the hold
          // (v1OrdinaryAdmissionCap); a Review-only ceiling, tighter or larger, does not
          // move it (Review fit is checked below, as before). The legacy
          // reserve and idle-only starts do not apply; the idle + cache TTL
          // start begins only on the operator's estimate (v1TtlStart).
          const auto = v1Opening && cfg.v1AutoStart === true;
          if (auto) {
            const contextStartTokens = this.v1AdmissionCap(ceiling.configuredLimitTokens);
            Object.assign(figures, { contextStartTokens });
            // Measured as admission measures (v1Measure).
            if (measuredPrefix.basis === 'provider') Object.assign(figures, { measuredTokens: prefixTokens });
            // An ordinary start the admission refused over the cap is the
            // approaching context limit itself, whatever this assembly measures.
            // Below it, with v1Snapshot, the same Review starts beside ordinary turns (v1PressureStartDue).
            if (!cfg.pilotItinerary && !forced && windowTokens < contextStartTokens && !this.admissionPressureStands()) {
              // Below the context start: the background Pressure Review, the early start (v1EarlyStartFraction),
              // else the other reason, idle + approaching cache TTL, on the
              // operator's estimate only.
              if (this.v1PressureStartDue(windowTokens)) {
                autoStart = 'context-limit';
              } else if (this.v1EarlyStartDue(windowTokens)) {
                trigger = 'idle';
                autoStart = 'idle-window-fill';
              } else {
                const ttlStart = this.v1TtlStart();
                if (ttlStart === 'cache-ttl-due') {
                  trigger = 'idle';
                  autoStart = 'idle-cache-ttl';
                } else if (this.v1QuietStartDue()) {
                  // The third idle start: a window nobody has used for quietAfterMs (v1IdleReview).
                  trigger = 'idle';
                  autoStart = 'idle-quiet';
                } else {
                  record({ due: false, reason: 'below-start-threshold', ...figures, idleStart: ttlStart });
                  return { due: false };
                }
              }
            } else if (!forced) {
              const call = this.v1LastOrdinaryCall;
              if (snapshot && !this.admissionPressureStands() && call?.anchor === this.state.anchor &&
                  call.branch === (this.branch ?? '') && this.v1InputWaiting(call, 'context')) {
                // Input no turn has read: left to the start that reads it, which the admission holds for a pass that ends before it.
                record({ due: false, reason: 'input-waiting', ...figures });
                return { due: false };
              }
              autoStart = 'context-limit';
            }
          } else {
            // Start timing is always measured against the configured limit (or a
            // tighter Review ceiling): a larger Review-only maximum only gives the
            // pass's later rounds more room, never a reason to begin later.
            const startLimit = Math.min(ceiling.ceilingTokens, ceiling.configuredLimitTokens);
            if (!cfg.pilotItinerary && !forced && fullTokens + cfg.startHeadroomTokens < startLimit) {
              if (!this.nativeIdleElapsed()) {
                record({ due: false, reason: 'below-start-threshold', ...figures });
                return { due: false };
              }
              trigger = 'idle';
            }
          }
          if (startTokens > ceiling.ceilingTokens) room = roomUnder(ceiling.ceilingTokens);
          if (startTokens > ceiling.ceilingTokens && !room) {
            // The whole window no longer fits a first round: review the leading
            // complete units that do, rather than nothing.
            const smaller = wholeOnly || cfg.pilotItinerary || openings >= NATIVE_SOURCE_MAX_OPENINGS
              ? null
              : this.planNativeSourceView(ctx, gate, gate.totalTokens - (fullTokens - ceiling.ceilingTokens));
            if (!smaller || smaller.whole) return refuseStart();
            view = smaller;
            continue;
          }
          if ((autoStart === 'idle-window-fill' || autoStart === 'idle-cache-ttl' || autoStart === 'idle-quiet')) {
            // An idle start is optional: it begins only with room for a lookup (defaultLookupReserveTokens),
            // so that the pass is not stopped by its ceiling before it could read anything.
            // It never goes past the hard limit: that is for what cannot wait.
            if (room ? room.spareTokens < lookupReserveTokens : fullTokens > hard.ceilingTokens) {
              // No alert: the context start still reviews this window when it
              // fills. The same assessment key is not assessed again.
              record({ due: false, reason: 'idle-lookup-room', ...figures });
              return { due: false };
            }
          }
        } else {
          if (!forced) trigger = pressureView ? 'pressure' : 'recovery';
          if (pressureView) {
            Object.assign(figures, { contextStartTokens: this.v1AdmissionCap(ceiling.configuredLimitTokens) });
            if (!forced) autoStart = 'context-limit';
            // The window through B as the last ordinary request held it
            // (its reviewed leading units stay as context), or nothing: a
            // first round over the ceiling is refused, never cut down to
            // fit, unless notes of its oldest parts make it fit. Later rounds
            // are measured one by one against the same ceiling
            // (round-exceeds-ceiling), as in any pass.
            if (startTokens > ceiling.ceilingTokens && !(room = roomUnder(ceiling.ceilingTokens))) return refuseStart();
          } else {
            const last = view.count <= 1 || openings >= NATIVE_SOURCE_MAX_OPENINGS;
            if (fullTokens > ceiling.ceilingTokens && !(last && startTokens <= ceiling.ceilingTokens)) {
              if (last) return refuseStart();
              // Drop trailing units worth at least the measured excess (one or more).
              const target = view.tokens - (fullTokens - ceiling.ceilingTokens);
              let count = 0;
              let tokens = 0;
              for (const unit of view.units.slice(0, view.count - 1)) {
                if (count >= 1 && tokens + unit.tokens > target) break;
                tokens += unit.tokens;
                count++;
              }
              view = this.nativeSourceViewOf(gate.activeMessages, view.units, count);
              continue;
            }
          }
        }
        const pilotSend = this.pilotReviewSend;
        record({ due: true, reason: 'due', trigger, ...figures, ...(room ? { windowCompaction: true } : {}) });
        const turnsBeside = snapshot
          ? {
              snapshot: true as const,
              ...(besideRounds
                ? { deferredRound: (reason: PrivateRoundDeferralReason) => this.v1BesideDeferred(besideWait, reason) }
                : { beforeRound: () => this.v1SnapshotQuiet() }),
            }
          : {};
        // What the provider counted beyond the estimate of this window is not known to leave with a part of it.
        const beyondEstimate = shortens ? Math.max(0, prefixTokens - estimateNativeRequestTokens(prefix, ctx.messageStore)) : 0;
        handedOut = true;
        return {
          due: true,
          backlogKey: gate.backlogKey,
          ...(source ? { source } : {}),
          ...(autoStart ? { autoStart } : {}),
          pass: {
            prefix,
            ...(fold ? { compaction: fold } : {}),
            sendRound: cfg.pilotItinerary && pilotSend
              ? (messages, consume) => pilotSend(() => opening.send(messages, consume))
              : pressureView
                // Counted: a model round was handed to transport (not "no model start").
                ? (messages, consume) => { this.v1PressureRoundsSent++; return opening.send(messages, consume); }
                : opening.send,
            ...(cfg.pilotItinerary ? { pilotItinerary: true } : {}),
            // An idle Review can wait: it never goes past the hard limit.
            ceiling: trigger === 'idle' ? { ...ceiling, pastTokens: undefined } : ceiling,
            outputReserveTokens,
            estimateRequestTokens: (request) => measureRequest(request).tokens,
            ...(opening.compiled ? { compiled: opening.compiled } : {}),
            branch: { name: this.branch!, ...(typeof branchId === 'string' ? { id: branchId } : {}) },
            fence,
            ...(fenceThrough !== undefined ? { fenceThrough } : {}),
            ...turnsBeside,
            ...(shortens
              ? {
                  shorten: this.windowShortening({
                    needed: room !== null, roomUnder, ceiling, prefixTokens, open, openOption: besideOption, turnsBeside, outputReserveTokens, timelineContext,
                    measure: (request) => measureRequest(request).tokens + beyondEstimate,
                    branch: { name: this.branch!, ...(typeof branchId === 'string' ? { id: branchId } : {}) },
                    counted: pressureView, ...(held ? { hold: held.signal } : {}),
                  }),
                }
              : {}),
            ...(openedFingerprint !== undefined ? { openedFingerprint } : {}),
            ...(timelineContext !== undefined ? { timelineContext } : {}),
            ...(cfg.v1Handoff && v1Opening
              ? {
                  handoff: true,
                  ...(cfg.v1HandoffWake === 'hint' ? { needWake: true } : {}),
                  ...(cfg.v1Timeline && !this.v1TimelineOff
                    ? {
                        handoffRecord: true,
                        ...(cfg.v1TimelineHandoffInstructions !== undefined
                          ? { handoffInstructions: cfg.v1TimelineHandoffInstructions }
                          : {}),
                      }
                    : {}),
                }
              : {}),
            // A reduced view (blocked window, or a first round over the
            // ceiling) is not the ordinary request: it runs as the bounded
            // recovery lane with the prototype proof, never as a v1 window
            // pass (no pause, offered-boundary credit or next window). A
            // pressure view is the ordinary context through B: a v1 pass.
            ...(v1Opening && openedSpan ? { offeredBoundary: true as const, openedSpan } : {}),
            ...(v1Opening && compileReadOut.read ? { compileRead: compileReadOut.read } : {}),
            ...(held ? { hold: held } : {}),
          },
        };
      } finally {
        if (!handedOut) held?.release();
      }
    }
  }

  /**
   * The Review ceiling under a configured limit (resolveNativeCeiling). `past`: with how far the person let a request go past the hard
   * one, for a Review that cannot wait.
   */
  private nativeCeiling(configuredLimitTokens: number | null, past = false): NativeCeiling {
    const reviewCeilingTokens = configuredLimitTokens === null ? undefined : this.v1HoldReserves(configuredLimitTokens).reviewCeilingTokens;
    return resolveNativeCeiling({ ...this.config.nativeReview, ...(reviewCeilingTokens !== undefined ? { reviewCeilingTokens } : {}) }, configuredLimitTokens,
      past && configuredLimitTokens !== null ? pastHardLimit(this.coordinator.contextLimits, configuredLimitTokens) : null);
  }

  /**
   * nativeReview.compaction for one opened pass: AF compactPrivateTail on the pass's own `complete`, with
   * context-manager's chain (or, in ledger mode, the Host's pass journal alone). Undefined when the option
   * is off, the installed packages cannot fold, or this opening has no `complete`.
   */
  private nativeFoldFor(
    cfg: BundleMemoryCoordinator['config']['nativeReview'],
    opening: Extract<Awaited<ReturnType<NonNullable<BundleMemoryCoordinator['privateMainRoundOpener']>>>, { ok: true }>,
    prefix: NormalizedRequest,
    configuredLimitTokens: number | null = null,
  ): NativeReviewCompaction | undefined {
    const settings = cfg.compaction;
    const compactor = this.coordinator.privateTailCompactor;
    const complete = opening.complete;
    if (!settings || cfg.pilotItinerary || !compactor || typeof complete !== 'function') return undefined;
    const pass: CompactablePrivatePass = { base: prefix,
      complete: (request, options) => complete.call(opening, summaryRequestOverPack(request, this.coordinator.pack()), options) };
    // The summary is written by the pass's own model (its prompt cache stays warm), up to the window the
    // provider declares for it, else up to the Review ceiling.
    const ceiling = this.nativeCeiling(configuredLimitTokens);
    const hard = ceiling.ok ? ceiling.ceilingTokens : undefined;
    const declared = compactionWindowTokens(
      typeof prefix.config?.model === 'string' ? prefix.config.model : undefined,
      compactor.knownContextTokens,
      hard,
    );
    // A recipe with a hard limit holds the summary's own request to it too.
    const windowTokens = this.coordinator.contextLimits && declared !== undefined && hard !== undefined ? Math.min(declared, hard) : declared;
    return privateTailFold({
      settings,
      compactor,
      pass,
      ...(prefix.assistantParticipant ? { roundParticipant: prefix.assistantParticipant } : {}),
      noteParticipant: NATIVE_REVIEW_HOST_PARTICIPANT,
      ...(windowTokens !== undefined ? { windowTokens } : {}),
      prompts: this.coordinator.reviewPrompts,
    });
  }

  /**
   * nativeReview.compaction over the window itself (window-compaction.ts), as the pass runs it before its first round.
   * Every request is the resident's own request over a bounded source, assembled like the first one and measured before
   * it is sent: a part with the words that ask for its note, then the Review over the notes and the rest. So a part is
   * read as it is stored, and the same proof that credits a Review (proveOfferedBoundary) shows that all of it was
   * offered. The hold of the first opening stands for them all; nothing goes out once it has ended. The pass goes on under
   * the ceiling the parts were planned for.
   */
  private windowShortening(input: {
    needed: boolean;
    /** The room of the window under a ceiling, or null where no parts make it fit. */
    roomUnder: (ceilingTokens: number) => WindowRoom | null;
    ceiling: NativeReviewPassOptions['ceiling'];
    prefixTokens: number;
    open: NonNullable<BundleMemoryCoordinator['privateMainRoundOpener']>;
    openOption: PrivateMainRoundOptions | undefined;
    turnsBeside: Pick<NativeReviewPassOptions, 'snapshot' | 'beforeRound' | 'deferredRound'>;
    outputReserveTokens: number;
    timelineContext: string | undefined;
    measure: RequestTokenEstimator;
    branch: { name: string; id?: string };
    /** A pressure episode counts the rounds handed to transport. */
    counted: boolean;
    hold?: AbortSignal;
  }): NonNullable<NativeReviewPassOptions['shorten']> {
    const { measure, hold, turnsBeside: { snapshot, beforeRound, deferredRound } } = input;
    const p = this.coordinator.reviewPrompts;
    type Refused = { ok: false; failure: MemoryReviewFailure };
    const failed = (detail: string, more: Partial<MemoryReviewFailure> = {}): Refused => ({ ok: false, failure: {
      ok: false, reason: `The window is too long for one Memory Review request and could not be shortened (${detail}); nothing written or credited`,
      nativeFailureCode: 'window-compaction-failed', nativeFailureDetail: detail, ...more,
    } });
    const run: NonNullable<NativeReviewPassOptions['shorten']>['run'] = async (reviewable, opening, check, refusedTokens) => {
      // A provider that refused the request as too long did not say what fits: the window it declares for the model, where
      // that is less, else the first step context-manager's own chain takes after such a refusal.
      const known = knownModelWindowTokens(this.model) ?? Infinity;
      const ceilingTokens = refusedTokens === undefined ? input.ceiling.ceilingTokens
        : known < refusedTokens ? known : Math.floor(refusedTokens * REFUSED_WINDOW_SHARE);
      const planned = input.roomUnder(ceilingTokens);
      if (!planned) return null;
      const { units } = planned;
      // The start was planned with a reserve for the Review's opening message; here it stands.
      const startTokens = input.prefixTokens + this.nativeRequestEstimator({ messages: [opening] }) + input.outputReserveTokens;
      const room = startTokens > planned.startTokens ? windowRoomFor({ ...planned, startTokens }) ?? planned : planned;
      const stopped = (): Refused | null => {
        const gate = check();
        return gate.ok ? null : { ok: false, failure: {
          ok: false, reason: gate.reason ?? 'Memory Review became stale while its window was shortened', nativeFailureCode: 'revalidation-refused',
          ...(gate.code ? { nativeFailureDetail: gate.code, revalidationCode: gate.code } : {}), ...(gate.withdrawn ? { withdrawn: true } : {}),
        } };
      };
      const assembled = async (parts: readonly CompactedPart[], from: number, to: number) => {
        // The framework assembles no request while an ordinary turn is alive.
        if (snapshot) await this.v1SnapshotQuiet();
        const stop = stopped();
        if (stop) return stop;
        const readOut: { read?: CompileRead } = {};
        const opened = await this.openNativeRound(input.open, {
          startSequence: units[from]!.startSeq, endSequence: units[to - 1]!.endSeq, notes: parts.map((part) => part.note),
        }, input.openOption, readOut);
        if (!opened.ok) return failed('shared-round-declined', { withdrawn: true });
        const openedFingerprint = nativeOpeningFingerprint(opened.base.messages, opened.compiled);
        const sendRound: NativeReviewPassOptions['sendRound'] = (tail, consume) => {
          if (hold?.aborted) return Promise.reject(new Error('the hold on ordinary starts has ended'));
          if (input.counted) this.v1PressureRoundsSent++;
          return opened.send(tail, (stream) => untilAborted(consume(stream), hold, 'the hold on ordinary starts has ended'));
        };
        return { ok: true as const, notes: parts.map((part) => part.note), native: {
          prefix: opened.base, sendRound, estimateRequestTokens: measure,
          ...(opened.compiled ? { compiled: opened.compiled } : {}),
          ...(openedFingerprint !== undefined ? { openedFingerprint } : {}),
          ...(readOut.read ? { compileRead: readOut.read } : {}),
        } };
      };
      type Assembled = Extract<Awaited<ReturnType<typeof assembled>>, { ok: true }>;
      // As a round of the pass: under the recipe's retry, and not where a round that reached its transport is not sent again.
      const retry = deferredRound ? null : privateRoundRetrySettings(this.coordinator.reviewRetry);
      let resends = 0;
      const answered = async (sendRound: NativeReviewPassOptions['sendRound'], message: NormalizedMessage) => {
        for (let failures = 0, resent: unknown; ;) {
          await beforeRound?.();
          const stop = stopped();
          if (stop) return stop;
          let handedOver = false;
          try {
            return { ok: true as const, result: await sendRound([message], (stream) => {
              handedOver = true;
              return consumePrivateRound(stream, 'native-review window compaction');
            }) };
          } catch (caught) {
            const deferral = deferredRound ? privateRoundDeferral(caught) : null;
            if (deferral && await deferredRound!(deferral)) continue;
            // A resend that the framework did not let through ends as the failure it answers.
            const err = !handedOver && resent !== undefined ? resent : caught;
            if (err instanceof CompressionWithdrawn) return failed('withdrawn', { withdrawn: true, withdrawnError: err });
            const delayMs = retry && handedOver && resends < PRIVATE_ROUND_MAX_RESENDS ? privateRoundRetryDelay(err, ++failures, retry) : null;
            if (delayMs !== null) {
              resends++;
              resent = err;
              console.warn(`[bundle-memory] the request for a summary of a part failed (${privateRoundFailureStage(err)}); sent again in ${Math.round(delayMs)}ms`);
              await waitForResend(delayMs, () => this.coordinator.isStopped() || hold?.aborted === true);
              continue;
            }
            const cause = privateRoundFailureCause(err);
            return failed(privateRoundFailureStage(err), cause !== undefined ? { nativeFailureCause: cause } : {});
          }
        }
      };
      const done = await compactWindow<Assembled, MemoryReviewFailure>(room, {
        compact: async (parts, from, to) => {
          const fromSequence = units[from]!.startSeq;
          const throughSequence = units[to - 1]!.endSeq;
          const request = await assembled(parts, from, to);
          if (!request.ok) return request;
          const { prefix, sendRound, ...compile } = request.native;
          const message: NormalizedMessage = { participant: NATIVE_REVIEW_HOST_PARTICIPANT, content: [{ type: 'text', text: windowCompactionAsk({
            fromSequence, throughSequence, later: parts.length > 0, noteTokens: room.noteTokens,
            ...(input.timelineContext !== undefined ? { context: input.timelineContext } : {}),
          }, p) }] };
          const tokens = measure({ ...prefix, messages: [...prefix.messages, message] });
          if (tokens + input.outputReserveTokens > room.ceilingTokens) return failed(WINDOW_OVER_CEILING);
          const answer = await answered(sendRound, message);
          if (!answer.ok) return answer;
          if (answer.result.kind !== 'response') return failed('tool-call');
          const own = this.coordinator.getAgentName();
          const eligible = reviewable.filter((row) => row.sequence >= fromSequence && row.sequence <= throughSequence);
          const proof = proveCompactedBoundary({
            base: prefix.messages, fidelity: admitErrorMarks(answer.result.fidelity, [...prefix.messages, message]), eligible, branch: input.branch,
            compiled: compile.compiled,
            ...(compile.openedFingerprint !== undefined ? { openedFingerprint: compile.openedFingerprint } : {}),
            ...(compile.compileRead !== undefined ? { compileRead: compile.compileRead } : {}),
            ...(own.length > 0 && prefix.assistantParticipant === own ? { ownParticipant: own } : {}),
          }, request.notes);
          if (proof.stop || proof.provedCount !== eligible.length) return failed(proof.stop?.code ?? 'not-carried');
          const summary = answer.result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n').trim();
          if (summary === '') return failed('no-text');
          const note = windowCompactionNote(fromSequence, throughSequence, summary, p);
          const noteTokens = this.v1NoteTokens(note);
          console.log(`[bundle-memory] the window is over the Review ceiling (${room.ceilingTokens} tokens): sequences ` +
            `${fromSequence}-${throughSequence} were read whole (~${tokens} tokens with the request) and stand in the Review as a summary (~${noteTokens})`);
          return { ok: true, part: { fromSequence, throughSequence, note }, tokens: noteTokens };
        },
        assemble: async (parts, from) => {
          const request = await assembled(parts, from, units.length);
          return request.ok
            ? { ok: true, review: request, startTokens: input.outputReserveTokens +
              measure({ ...request.native.prefix, messages: [...request.native.prefix.messages, opening] }) }
            : request;
        },
        tooLong: () => failed(WINDOW_OVER_CEILING).failure,
      });
      return done.ok
        ? { ok: true, native: { ...done.review.native, ceiling: { ...input.ceiling, ceilingTokens }, compacted: { notes: done.review.notes, throughSequence: done.parts.at(-1)!.throughSequence } } }
        : done;
    };
    return { needed: input.needed, run };
  }

  /**
   * One local assembly of the native request, as its own operation
   * (coordinator.withReviewAssembly): the pack gathered inside it is the
   * active generation's and leaves an ordinary turn's gather alone; over a
   * bounded source, the dry-run select made inside it is served that source
   * (select). Nothing outside this call chain sees either: a preview, wake or
   * ordinary compile running meanwhile selects and gathers as it always does,
   * and a committing select is never served the source.
   *
   * An assembly over a bounded source that returned a request without its
   * select having been served the source is refused: that request is not
   * the one this assessment sized.
   */
  private async openNativeRound(
    open: NonNullable<BundleMemoryCoordinator['privateMainRoundOpener']>,
    view: ReviewAssemblySource | null,
    options?: PrivateMainRoundOptions,
    readOut?: { read?: CompileRead; leadTokens?: number },
  ): ReturnType<NonNullable<BundleMemoryCoordinator['privateMainRoundOpener']>> {
    const source = view
      ? { startSequence: view.startSequence, endSequence: view.endSequence, ...(view.notes ? { notes: view.notes } : {}) } : null;
    return this.coordinator.withReviewAssembly(source, async (scope) => {
      const opening = await (options ? open(options) : open());
      if (source && opening.ok && scope.selects === 0) {
        opening.hold?.release();
        throw new Error('the bounded Review source was not served to this assembly');
      }
      // The opening's compile is the assembly's one dry-run select; with
      // none or several, no read is attributed to it.
      if (readOut && opening.ok && scope.reads.length === 1) readOut.read = scope.reads[0];
      if (readOut) readOut.leadTokens = scope.leadTokens;
      return opening;
    });
  }

  /**
   * The stored history a native pass's base was assembled against: its row
   * count and last row. Ordinary work that stores anything (a message, a
   * reply, a tool exchange) changes it, so a pass whose base may be stale is
   * withdrawn rather than credited. With `throughSequence` (a pass over a
   * blocked window, where no ordinary turn can run), the rows through the
   * end of its source only.
   */
  private nativeFence(ctx: StrategyContext, throughSequence?: Sequence): string {
    const stored = ctx.messageStore.getAll();
    const all = throughSequence === undefined ? stored : stored.filter((m) => m.sequence <= throughSequence);
    const last = all.at(-1);
    return `${this.store!.currentBranch().name}:${all.length}:${last?.id ?? ''}:${last?.sequence ?? ''}`;
  }

  /**
   * v1AutoStart: one ops notice per pass that actually began, with its fixed
   * reason (notices/review-start-notice.ts). Best effort: not awaited, and
   * no delivery fault reaches the pass or its result.
   */
  private announceAutoStart(reason: ReviewStartReason): void {
    try {
      this.coordinator.notice(REVIEW_STARTED_KIND, reviewStartText({ reason }), { reason, routine: true });
    } catch {
      // Best effort.
    }
  }

  /** One log line for the end of every Review: which one, its trigger, and how it ended. Fixed words, codes and numbers only. */
  private sayReviewEnded(trigger: ReviewWriteTrigger, end: ReviewEnd, more = ''): void {
    const line = `[bundle-memory] ${reviewEndText(trigger, end)}${more}`;
    if (end.end === 'reviewed') console.log(line);
    else console.warn(line);
  }

  /** A pressure episode that ends in a gap: the operator's notice and the log line. */
  private announceV1Gap(record: V1UnreviewedGap): void {
    const { fromSequence, throughSequence, reason, cause, attempts } = record;
    this.announceV1Failed({ outcome: 'gap', cause: reason, detail: cause, attempts, fromSequence, throughSequence });
    this.sayReviewEnded('context-full', { end: 'gap', fromSequence, throughSequence },
      ` The window moves past them: ${reason} (${cause}) after ${attempts} attempt(s).`);
  }

  /**
   * v1AutoStart: a pressure episode settled by Review credit through B, or an
   * automatically started pass credited. Best effort, fixed text and integers only.
   */
  private announceV1Finished(
    figures: {
      throughSequence: number;
      attempts: number;
      reviewedThroughSequence: number;
      confirmedWrites?: ReviewConfirmedWrites;
    },
    reason: ReviewStartReason = 'context-limit',
  ): void {
    try {
      const { confirmedWrites, ...counts } = figures;
      const data = {
        reason,
        ...counts,
        ...(confirmedWrites ? { ...confirmedWrites } : {}),
        // A pass that began and one that was credited are nothing to act on.
        routine: true,
      };
      this.coordinator.notice(
        REVIEW_FINISHED_KIND,
        reviewFinishedText({ reason, ...counts, ...(confirmedWrites ? { confirmedWrites } : {}) }),
        data,
      );
    } catch {
      // Best effort.
    }
  }

  /**
   * v1AutoStart pressure episode ended without credit: a recorded gap and a
   * move (`gap`), a turn still held for a stated reason (`held`), a
   * waiting turn that was ended for that reason (`ended`), or a waiting turn
   * whose ending the Host could not confirm (`blocked`).
   */
  private announceV1Failed(figures: {
    outcome: 'gap' | 'held' | 'ended' | 'blocked' | 'stalled'; cause: ReviewFailedCause | ReviewStallCause; detail?: string;
    attempts: number; fromSequence?: number; throughSequence?: number; actualTokens?: number; capTokens?: number;
    heldInputTokens?: number; ordinaryRoomTokens?: number; waitedMinutes?: number; fixedTokens?: number;
  }): void {
    try {
      const data = { reason: 'context-limit' as const, ...figures };
      this.coordinator.notice(REVIEW_FAILED_KIND, reviewFailedText(data), data);
    } catch {
      // Best effort.
    }
  }

  private refuseNativeCeiling(
    backlogKey: string,
    record: (assessment: NativeReviewAssessment) => void,
    ceiling: Extract<ReturnType<typeof resolveNativeCeiling>, { ok: false }>,
  ): { due: false } {
    record({ due: false, reason: ceiling.code });
    this.lastNativeAttemptedKey = backlogKey;
    this.nativeAlert(ceiling.code, `Native Memory Review not started: ${ceiling.reason}; nothing sent, written or credited`, {
      configuredLimitTokens: ceiling.configuredLimitTokens,
      reviewedThroughSequence: this.state.reviewedThroughSequence,
    });
    return { due: false };
  }

  /**
   * No wait is silent. An episode with no stop that stands unchanged for V1_PRESSURE_STALL_MS while a turn
   * waits is reported once: the notice `bundle-native-review-failed` with the outcome `stalled` and a fixed
   * label of what keeps recovery from moving at this look, one log line, and the status text. A stop reports
   * itself (ended, blocked or held), so this is for the waits nothing else reports: recovery that cannot run
   * (AF reports a turn alive, the host is quiesced, another assessment owns the slot), a Review that does
   * not end, a settled move that no start takes, and any wait this code does not know.
   *
   * It only says so. No turn is ended, nothing is retried and nothing restarts: where the Host has no
   * account that lets it act, an operator decides. "Unchanged" is asked of values that only move forward
   * (attempts, the settlement, the window's start, the reviewed frontier, the boundary), so a loop that
   * flips a flag and comes back is a stall too. The time counts only while the process keeps looking: after
   * a pause between two looks longer than V1_PRESSURE_STALL_LOOK_MS the count starts again. Called from
   * checkReadiness and from tick, which AF asks whether or not recovery can run. Never throws.
   */
  private v1StallCheck(): void {
    const pressure = this.admissionPressure;
    if (!pressure || this.detached) return;
    try {
      if (this.coordinator.isStopped()) return;
      const now = this.now();
      const key = [pressure.attempts, pressure.settled ?? '', pressure.stop ?? '', pressure.boundary ?? '',
        this.state.anchor, this.state.reviewedThroughSequence].join('|');
      const paused = pressure.quietLookAt !== undefined && this.v1Since(pressure.quietLookAt) > V1_PRESSURE_STALL_LOOK_MS;
      pressure.quietLookAt = now;
      if (pressure.quietKey !== key || pressure.quietSince === undefined || paused) {
        pressure.quietKey = key;
        pressure.quietSince = now;
        pressure.stall = undefined;
        return;
      }
      if (pressure.stall || pressure.stop || now - pressure.quietSince < V1_PRESSURE_STALL_MS) return;
      const held = this.coordinator.heldTurn();
      const alive = this.coordinator.isTurnActiveOrParked();
      // Only where a turn waits: an episode read back after a restart has none until a message comes.
      if (!alive && held.kind !== 'initial' && held.kind !== 'other' &&
          !(held.kind === 'unknown' && pressure.parkedHere === true)) return;
      const cause: V1StallCause = this.activeReviewPromise ? 'review-in-flight'
        : pressure.recompile ? 'move-not-taken'
        : this.nativeAssessmentOwner ? 'assessment-busy'
        : this.coordinator.isHostQuiesced() ? 'host-quiesced'
        : alive ? 'turn-alive'
        : this.nativeDeclineRetryAt !== null && this.v1Waits(this.nativeDeclineRetryAt, NATIVE_DECLINE_RETRY_MAX_MS) ? 'retry-wait'
        : 'no-progress';
      pressure.stall = cause;
      const waitedMinutes = Math.floor((now - pressure.quietSince) / 60_000);
      console.warn(`[bundle-memory] v1 pressure stalled (${cause}): a turn waits, nothing changed for ${waitedMinutes} min, ` +
        `boundary ${pressure.boundary ?? 'none'}, attempts ${pressure.attempts}; nothing is ended, retried or restarted`);
      this.announceV1Failed({ outcome: 'stalled', cause, attempts: pressure.attempts, waitedMinutes,
        actualTokens: pressure.actual, capTokens: pressure.cap });
    } catch {
      // A readiness check never fails because of its report.
    }
  }

  /** A turn held for a Review can go: its episode is settled, and the next compile moves the window. */
  get heldTurnMayGo(): boolean { return this.admissionPressure?.recompile === true && !this.activeReviewPromise; }

  checkReadiness(): ReadinessState {
    this.v1StallCheck();
    if (this.activeReviewPromise) {
      return {
        ready: false,
        pendingWork: this.activeReviewPromise.then(() => undefined),
        description: 'Memory Review in progress',
      };
    }
    if (this.v1LostTurn && !this.coordinator.isStopped()) return { ready: false, description: 'A message that waited for a Memory Review is due its turn' };
    const pressure = this.admissionPressure;
    if (pressure) {
      // Settled: one recompile, whose select moves the window (anchor only
      // while a write awaits reconciliation) and whose admission decides.
      if (pressure.recompile) return { ready: true };
      // The episode's own account, no call into AF: a turn ended at the stop with none parked since.
      const ended = pressure.stop !== undefined && pressure.turnEnded === true && pressure.parkedHere !== true;
      const blocked = pressure.stop !== undefined && pressure.turnBlocked === true;
      return {
        ready: false,
        description: `Ordinary turn ${ended ? 'ended' : blocked ? 'blocked' : pressure.stall ? 'stalled' : 'held'}: ` +
          `v1 pressure recovery ${pressure.stop ?? 'pending'}` +
          `${pressure.stop && pressure.blocker ? `/${pressure.blocker}` : !pressure.stop && pressure.stall ? `/${pressure.stall}` : ''} ` +
          `(${pressure.attempts}/${this.v1PressureMaxAttempts} attempts)`,
      };
    }
    if (this.config.nativeReview.enabled && this.lastStrategyCtx) {
      const pending = this.nativeAssessmentPending(this.lastStrategyCtx);
      if (pending) {
        return { ready: false, description: 'Native Memory Review assessment due' };
      }
    }
    if (this.lastStrategyCtx && this.v1TidyDue(this.lastStrategyCtx)) {
      return { ready: false, description: 'Step 2 of an Idle Review due' };
    }
    // v1HandoffWake: a wake the Host is to ask for now is work (AF ticks only a strategy that reports some).
    if (this.lastStrategyCtx && this.v1HandoffWakeDue()) {
      return { ready: false, description: 'Wake after a Memory Review handoff due' };
    }
    // gitPublication: so is the next look at what holds Review writes. Not while an ordinary turn is alive: AF
    // holds a turn whose compile was refused for as long as the strategy reports work, and no turn waits for this.
    if (this.publicationLookDue() && !this.coordinator.isTurnActiveOrParked()) {
      return { ready: false, description: 'Check of held Memory Review writes due' };
    }
    // AF ticks only a strategy that reports work: a gap whose late Review can start now is work.
    if (this.lastStrategyCtx?.membrane && this.v1LateDue(this.lastStrategyCtx)) {
      return { ready: false, description: 'Late Memory Review of a timeline gap, or a missing Timeline record, due' };
    }
    return { ready: true };
  }

  /**
   * Pinned AF uses a generic manager-call completion as hold-release evidence
   * when it has no strategy progress snapshot. A private Review call (even a
   * failed one) is not room. Supply a stable value; only readiness requests a
   * recompile. AF settings changes and operator actions are independent.
   */
  getProgressSnapshot(): { chunksCompressed: number } | undefined {
    return this.config.nativeReview.v1AutoStart ? { chunksCompressed: 0 } : undefined;
  }

  /**
   * AF's per-call real input (fresh + cache write + cache read) of an
   * ordinary provider call, reported once its usage arrives. v1AutoStart
   * only: kept as the reading of the request the guard saw last. A call that
   * reported no input leaves none. Calls while a Review pass is in flight
   * are not taken (a private round, or an ordinary call beside it, is not a
   * reading of the ordinary window).
   */
  reportRealInputTokens(realTotal: number): void {
    const sent = this.v1SentRequest;
    this.v1SentRequest = null;
    if (!sent || this.detached || !this.store ||
        ((this.activeReviewPromise || this.coordinator.isReviewInFlight()) && !this.activeReviewYields)) return;
    if (!Number.isSafeInteger(realTotal) || realTotal <= 0) return;
    this.v1Reading = { ...sent, tokens: realTotal };
  }

  /**
   * How requests are measured from here on, for a start, for admission and
   * for a pass's rounds: a request that opens with the last ordinary one,
   * whole and unchanged (messagesAfter), is that one's provider reading plus
   * context-manager's price of the messages after it; any other is
   * context-manager's price of the whole. The reading is the one held now,
   * of this window (same anchor and branch); a later one does not change
   * what this function gives.
   */
  private v1Measure(store: MessageStoreView): (request: Readonly<Partial<NormalizedRequest>>) => V1Measured {
    const { provider } = this.coordinator;
    const held = this.v1Reading;
    const reading = held && held.anchor === this.state.anchor && held.branch === (this.branch ?? '') ? held : null;
    return (request) => {
      const after = reading && messagesAfter(reading.sent, provider, request);
      return after
        ? { tokens: reading.tokens + estimateNativeRequestTokens({ messages: after }, store), basis: 'provider' }
        : { tokens: estimateNativeRequestTokens(request, store), basis: 'estimate' };
    };
  }

  /** What a request holds beside its messages, by the last one; before the first, the memory's core alone is known. */
  private v1FixedNow(): number {
    try {
      return this.nativeRequestEstimator({ ...(this.v1Fixed ?? { system: this.coordinator.pack() }), messages: [] });
    } catch {
      return 0;
    }
  }

  private ownBudgetFault(budgetTokens: number, replyTokens: number): string | undefined {
    if (!this.v1Auto) return undefined;
    return contextBudgetFault({ budgetTokens, replyTokens, fixedTokens: this.v1FixedNow(), config: this.coordinator.recipeConfig,
      limits: this.coordinator.contextLimits, reserves: this.v1HoldReserves(budgetTokens) });
  }

  /**
   * Read by agent-framework: what a running turn's next request may come to, its reply included, before the stream goes through
   * a compile. A long chain of tool calls so meets the hard limit as a new message does. Undefined in a recipe that names no hard
   * limit: there it goes on to the model's window, as before.
   */
  get streamWindowTokens(): number | undefined {
    const limits = this.coordinator.contextLimits;
    const live = limits && this.v1Auto ? this.coordinator.getConfiguredContextLimitTokens() : null;
    return live === null ? undefined : (this.v1PastState() === 'going' ? pastHardLimit(limits, live) : null) ?? live;
  }

  /** Read by agent-framework: the hard limit that the person set is the most that `context_budget_tokens` may be. */
  get contextBudgetMostTokens(): number | undefined {
    return this.v1Auto ? this.coordinator.contextLimits?.hard : undefined;
  }

  /**
   * agent-framework's live settings, for `context_budget_tokens` of agent_settings. A smaller budget needs nothing
   * prepared here: from the next turn on its limit is the hold's, and a window over it waits for its Pressure Review. So it
   * is in force at the next compile, and again after a restart. There is no tail to set, and no pace.
   */
  getHotContextSettings(): HotContextSettingsStatus {
    return { tailTokens: undefined as unknown as number, prepared: this.preparedWindowTokens !== undefined,
      ...(this.preparedWindowTokens !== undefined ? { preparedWindowTokens: this.preparedWindowTokens } : {}) };
  }

  updateHotContextSettings(update: HotContextSettingsUpdate): HotContextSettingsStatus {
    if (update.tailTokens !== undefined) {
      throw new Error('tail_tokens does nothing here: Bundle Memory keeps your whole window word for word until a Memory Review moves it');
    }
    const prepared = update.preparedWindowTokens;
    if (typeof prepared === 'number') {
      const live = this.coordinator.getConfiguredContextLimitTokens(), usable = this.coordinator.getUsableBudgetTokens();
      const reply = live !== null && usable !== null ? live - usable : this.coordinator.recipeReplyTokens;
      const fault = reply === undefined ? undefined : this.ownBudgetFault(prepared + reply, reply);
      if (fault !== undefined) throw new Error(fault);
    }
    if (prepared !== undefined) this.preparedWindowTokens = prepared ?? undefined;
    return this.getHotContextSettings();
  }

  /**
   * Whether the agent can work with a budget, as agent-framework asks before it lowers one at once and when it restores
   * one at a start. A budget that is not below the one in force is never worse than now.
   */
  previewContext(store: MessageStoreView, _log: ContextLogView, budget: TokenBudget) {
    const live = this.coordinator.getConfiguredContextLimitTokens();
    const fault = live !== null && budget.maxTokens >= live ? undefined : this.ownBudgetFault(budget.maxTokens, budget.reserveForResponse);
    const window = store.getAll().reduce((sum, m) => (m.sequence >= this.state.anchor ? sum + store.estimateTokens(m) : sum), 0);
    return { finalTokens: window + (fault === undefined ? 0 : this.v1FixedNow()), budgetTokens: budget.maxTokens - budget.reserveForResponse,
      fits: fault === undefined, exhausted: fault !== undefined, headTokens: 0, tailTokens: window, middleTokens: 0, middleChunkCount: 0,
      deepestLevel: 0, resolutions: {}, moves: 0, producedCount: 0 };
  }

  /** A budget that the agent set before its person set a lower hard limit: the recipe's takes its place. True when it did. */
  private v1GiveUpBudgetOverHard(): boolean {
    const own = this.coordinator.getOwnContextBudgetTokens(), hard = this.coordinator.contextLimits?.hard;
    return own !== null && hard !== undefined && own > hard && this.coordinator.giveUpOwnContextBudget(budgetOverHardNote(own, hard));
  }

  /**
   * A smaller budget that the agent set and that has no room for the messages waiting for it: the recipe's takes its place,
   * before the turn is held or ended for want of room (own-budget.ts). True when it did.
   */
  private v1GiveUpSmallBudget(store: MessageStoreView): boolean {
    const own = this.coordinator.getOwnContextBudgetTokens();
    const recipe = this.coordinator.recipeContextTokens;
    if (!this.v1Auto || own === null || recipe === undefined || own >= recipe) return false;
    let waiting = 0;
    for (const m of store.getAll().filter((row) => row.sequence >= this.state.anchor).reverse()) {
      if (m.participant === this.coordinator.getAgentName()) break;
      waiting += store.estimateTokens(m);
    }
    return this.v1FixedNow() + waiting > this.v1AdmissionCap(own) && this.coordinator.giveUpOwnContextBudget(budgetTooSmallNote(own, recipe));
  }

  /**
   * AF's assembled-request admission (AF `admitAssembledRequest`: asked once
   * per ordinary turn start, after its request is assembled and before its
   * stream opens; never for private Review rounds, auxiliary calls, previews
   * or later rounds of a tool loop). Under nativeReview.v1AutoStart only:
   * a request measured (v1Measure: the provider reading of the last ordinary
   * request it opens with plus what follows, else the assembled estimate) over the cap
   * of the configured ordinary limit is refused, so AF parks the turn before
   * transport with its wake kept, and the pressure episode stands until its
   * settled recompile is admitted. Equal to the cap fits. Without
   * v1AutoStart, or without a configured limit and no prior refusal, every
   * request is admitted as before.
   */
  admitAssembledRequest(
    request: Readonly<Pick<NormalizedRequest, 'system' | 'tools' | 'messages'> & Partial<NormalizedRequest>>,
    _context?: { agentName: string },
  ): OrdinaryAdmissionVerdict {
    const cfg = this.config.nativeReview;
    if (!cfg.enabled || cfg.v1Window !== true || cfg.v1AutoStart !== true) return { admitted: true };
    let limit = this.coordinator.getConfiguredContextLimitTokens();
    const estimate = this.nativeRequestEstimator(request);
    this.v1Fixed = { system: request.system, tools: request.tools };
    const measured = this.v1Measure(this.lastStrategyCtx!.messageStore)(request);
    this.v1OrdinaryHead = requestHead(this.coordinator.provider, request);
    const actual = measured.tokens;
    if (limit !== null && actual > this.v1AdmissionCap(limit) && this.v1GiveUpSmallBudget(this.lastStrategyCtx!.messageStore)) {
      limit = this.coordinator.getConfiguredContextLimitTokens();
    }
    this.v1NoteRequestBeside(estimate, request, limit);
    const basis = measured.basis === 'provider' ? { basis: 'provider' as const, estimateTokens: estimate } : {};
    if (limit === null && !this.admissionPressure) {
      this.lastOrdinaryAdmission = { admitted: true, actualTokens: actual, ...basis };
      return { admitted: true };
    }
    // A held episode cannot be cleared by losing its configured limit.
    const effectiveLimit = limit ?? this.admissionPressure!.limit;
    const ordinaryCap = this.v1AdmissionCap(effectiveLimit);
    const pastCap = actual > ordinaryCap && this.v1PastState() === 'going' ? this.v1PastCap(effectiveLimit) : null;
    const cap = pastCap ?? ordinaryCap;
    if (actual <= cap) {
      this.lastOrdinaryAdmission = { admitted: true, actualTokens: actual, capTokens: cap, configuredLimitTokens: effectiveLimit, ...basis };
      if (this.admissionPressure !== null) {
        this.admissionPressure = null;
        this.nativeDeclineRetryAt = null;
        this.saveV1Pressure();
        if (this.nativeAlertCode === ADMISSION_HELD_CODE || this.nativeAlertCode === ADMISSION_NO_ROOM_CODE || this.nativeAlertCode === ADMISSION_PASSED_CODE) {
          this.clearNativeAlert(`Ordinary turn admitted: request ~${actual} tokens within ${cap} (` +
            `${pastCap === null ? `the configured context limit ${effectiveLimit}` : 'past the hard limit, under the limit of the model'} less the longest reply and a margin)`);
        }
      }
      return { admitted: true };
    }
    this.lastOrdinaryAdmission = { admitted: false, actualTokens: actual, capTokens: cap, configuredLimitTokens: effectiveLimit, ...basis };
    this.beginV1Pressure(actual, cap, effectiveLimit);
    return {
      admitted: false,
      reason: `ordinary request ~${actual} tokens (${measured.basis === 'provider' ? 'provider reading plus later rows' : 'assembled estimate'}) ` +
        `is over ${cap} (the configured context limit ${effectiveLimit} less the longest reply and a margin); held for Memory Review`,
      budget: cap,
      actual,
    };
  }

  /**
   * v1AutoStart: what the assembled ordinary request holds beside the
   * window's rows (system pack, tools, a skip note, framing), as the
   * request's estimate less the rows' own estimates. v1SkipHeldInput takes it
   * from the cap to size the suffix it keeps.
   */
  private v1NoteRequestBeside(
    estimate: number, request: Pick<NormalizedRequest, 'system' | 'tools' | 'messages'>, limit: number | null,
  ): void {
    this.v1FixedTokens = undefined;
    this.v1RowExtra = new WeakMap();
    try {
      const store = this.lastStrategyCtx?.messageStore;
      if (!store) return;
      const rows = store.getAll().filter((m) => m.sequence >= this.state.anchor);
      const stored = rows.reduce((sum, m) => sum + store.estimateTokens(m), 0);
      this.v1RequestBeside = Math.max(0, estimate - stored);
      if (limit === null || estimate <= this.v1AdmissionCap(limit)) return;
      this.v1FixedTokens = this.nativeRequestEstimator({ system: request.system, tools: request.tools, messages: [] });
      // The store gives nothing for content it does not know; admission prices
      // that too (estimateNativeRequestTokens). Attribute only the difference,
      // for one-to-one, unchanged copies. Tools, system and any unrecognized
      // request material stay beside the rows.
      const copies = new Map(request.messages.map(m => [m.content[0], m]));
      const extras = new WeakMap<StoredMessage, number>();
      // One walk of the history for all the rows, not one per row; dropped with this call.
      const reasoning = storedReasoning(request.messages, store);
      for (const row of rows) {
        const first = row.content[0];
        if (!first) continue;
        const copy = copies.get(first);
        if (!copy || copy.participant !== row.participant || copy.content.length !== row.content.length ||
            !row.content.every((block, i) => copy.content[i] === block)) continue;
        copies.delete(first);
        const delta = estimateNativeRequestTokens({ messages: [copy] }, store, reasoning) - store.estimateTokens(row);
        if (delta > 0) extras.set(row, delta);
      }
      this.v1RowExtra = extras;
    } catch {
      // Keep the earlier measure.
    }
  }

  private beginV1Pressure(actual: number, cap: number, limit: number, basis?: 'ordinary-room'): void {
    if (this.v1PastState() === 'going') this.v1Past!.state = 'refused';
    const episode = this.admissionPressure;
    const wakeRows = [...new Set([...(episode?.wakeRows ?? []), ...this.v1UnreadInput()])];
    if (episode) {
      Object.assign(episode, { actual, cap, limit, reheld: true, parkedHere: true, wakeRows });
      if (basis) episode.basis = basis; else delete episode.basis;
      if (episode.recompile) {
        episode.recompile = false;
        if (episode.boundary !== null && this.v1MoveThrough === null) {
          // The window already moved past B and the start is still over the
          // cap: what is held now is the input after B. Look again, once;
          // normally nothing of the resident's precedes it any more. Turns the
          // window kept though a Review credited them (v1CarriedThrough) go
          // first: past them the window moves without another Review.
          episode.settled = undefined;
          episode.boundary = this.v1PastKept(this.v1HeldBoundary(limit, new Set(wakeRows)));
          if (episode.boundary !== null && episode.boundary <= this.state.reviewedThroughSequence &&
              this.state.v1CarriedThrough === undefined) episode.boundary = null;
        }
        // Otherwise the settled move has not been made yet: recovery checks
        // the cut again, and never reviews or records the gap twice.
      }
      this.saveV1Pressure();
      return;
    }
    this.admissionPressure = {
      actual, cap, limit, attempts: 0, boundary: this.v1PastKept(this.v1HeldBoundary(limit, new Set(wakeRows))), startedAt: new Date(this.now()).toISOString(),
      recompile: false, reheld: false, recovering: false, parkedHere: true, wakeRows, ...(basis ? { basis } : {}),
      confirmedEffects: { creditedPasses: 0, notesCreated: 0, notesUpdated: 0, coreCreated: 0, coreUpdated: 0 },
    };
    this.nativeDeclineRetryAt = null;
    this.saveV1Pressure();
    this.nativeAlert(
      ADMISSION_HELD_CODE,
      `Ordinary turn held before sending: context ~${actual} tokens exceeds ${cap}` +
        `${basis === 'ordinary-room' ? ` (the ordinary room: configured context limit ${limit} less the reply reserve)` : ''}. ` +
        'Nothing of it was sent; its input is kept. Beginning bounded Memory Review recovery.',
      { actualTokens: actual, capTokens: cap, configuredLimitTokens: limit, ...(basis ? { basis } : {}),
        ...(this.admissionPressure.boundary !== null ? { boundarySequence: this.admissionPressure.boundary } : {}),
        reviewedThroughSequence: this.state.reviewedThroughSequence },
    );
  }

  /** v1AutoStart diagnostics: the last ordinary start admission decision, or null. */
  getLastOrdinaryAdmission(): OrdinaryAdmissionRecord | null {
    return this.lastOrdinaryAdmission;
  }

  /** Whether the refusal stands (no authorized ordinary recompile). */
  private admissionPressureStands(): boolean {
    return this.admissionPressure !== null && !this.admissionPressure.recompile && !this.detached;
  }

  /** v1AutoStart diagnostics: the standing pressure episode, or null. */
  getV1PressureRecovery(): {
    attempts: number; boundary: Sequence | null; settled?: 'credited' | 'gap'; stop?: V1PressureStop; turnEnded?: true;
  } | null {
    const pressure = this.admissionPressure;
    return pressure ? {
      attempts: pressure.attempts, boundary: pressure.boundary,
      ...(pressure.settled && { settled: pressure.settled }), ...(pressure.stop && { stop: pressure.stop }),
      ...(pressure.turnEnded && { turnEnded: true as const }),
    } : null;
  }

  /**
   * nativeReview.v1Timeline: the timeline as the store holds it, oldest first. For an operator's read of the
   * store and for tests; nothing in the Host reads it.
   */
  getV1Timeline(): V1TimelineEntry[] {
    if (!this.store || !this.config.nativeReview.v1Timeline || this.v1TimelineOff) return [];
    const stored: unknown = this.store.getStateJson(this.timelineId);
    return Array.isArray(stored) ? (stored as V1TimelineEntry[]).map((entry) => ({ ...entry })) : [];
  }

  /**
   * nativeReview.v1TimelineFiles: the session a timeline page's ID is keyed to (TimelineSource.session). The state's
   * first generation was activated once, when this store's state was made, and is kept with it across restarts.
   */
  private v1TimelineSession(): string {
    const first = this.state.generations[0] ?? this.state.activeGeneration;
    return `${first.tag}@${first.activatedAt}`;
  }

  /** The stored rows of a stretch (inclusive), for a timeline entry: how many, and when the first and last were stored. */
  private v1TimelineSpan(fromSequence: Sequence, throughSequence: Sequence): {
    first: Sequence | null; fromAt: string | null; throughAt: string | null; rows: number;
  } {
    let first: StoredMessage | undefined;
    let last: StoredMessage | undefined;
    let rows = 0;
    for (const m of this.lastStrategyCtx?.messageStore.getAll() ?? []) {
      if (m.sequence < fromSequence || m.sequence > throughSequence) continue;
      rows++;
      if (!first || m.sequence < first.sequence) first = m;
      if (!last || m.sequence > last.sequence) last = m;
    }
    const iso = (m: StoredMessage | undefined): string | null => {
      const at: unknown = m?.timestamp;
      const date = at instanceof Date ? at : typeof at === 'string' || typeof at === 'number' ? new Date(at) : null;
      return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
    };
    return { first: first?.sequence ?? null, fromAt: iso(first), throughAt: iso(last), rows };
  }

  /**
   * nativeReview.v1Timeline: the entry of a credit, for the same state write. The stretch is every stored row
   * after what a credit or a gap already handled in `prev`, through the credited boundary; no such row, no entry.
   */
  private v1TimelineCredit(
    prev: PersistedBundleStrategyState,
    outcome: { reviewedThroughSequence: Sequence; summary?: string; handoff?: string;
      confirmedPaths?: Array<{ path: string; mode: 'create' | 'update' | 'delete' | 'move' | 'fold'; from?: string; commit: string }> },
  ): Array<Omit<V1TimelineCredited, 'version' | 'ordinal'>> {
    if (!this.config.nativeReview.v1Timeline || this.v1TimelineOff) return [];
    const handled = (prev.v1Gaps ?? []).reduce((max, gap) => Math.max(max, gap.throughSequence), prev.reviewedThroughSequence);
    const span = this.v1TimelineSpan(handled + 1, outcome.reviewedThroughSequence);
    if (span.first === null) return [];
    return [{
      kind: 'credited',
      fromSequence: span.first,
      throughSequence: outcome.reviewedThroughSequence,
      fromAt: span.fromAt,
      throughAt: span.throughAt,
      rows: span.rows,
      recordedAt: new Date(this.now()).toISOString(),
      summary: outcome.summary ?? '',
      // As the window's own handoff: only one that was asked for (v1Handoff).
      handoff: this.config.nativeReview.v1Handoff && outcome.handoff !== undefined ? outcome.handoff : null,
      writes: (outcome.confirmedPaths ?? []).map((write) => ({ path: write.path, mode: write.mode,
        ...(write.from !== undefined ? { from: write.from } : {}), commit: write.commit })),
    }];
  }

  /** nativeReview.v1Timeline: the entry of a recorded gap, for the same state write. */
  private v1TimelineGap(gap: V1UnreviewedGap): Omit<V1TimelineGap, 'version' | 'ordinal'> {
    const span = this.v1TimelineSpan(gap.fromSequence, gap.throughSequence);
    return {
      kind: 'gap',
      fromSequence: gap.fromSequence,
      throughSequence: gap.throughSequence,
      fromAt: span.fromAt,
      throughAt: span.throughAt,
      rows: span.rows,
      recordedAt: gap.at,
      reason: gap.reason,
      cause: gap.cause,
      attempts: gap.attempts,
    };
  }

  /**
   * nativeReview.v1Timeline: `state` with `entries` owed to the timeline, numbered after the last one.
   *
   * - Entries this process found or put in the timeline leave the owed list here, so the list stays short
   *   without a state write of its own.
   * - The list is bounded (V1_TIMELINE_MAX_OWED_ENTRIES, V1_TIMELINE_MAX_OWED_BYTES). An entry that does not
   *   fit is not owed: it is counted in the marker (`skipped`), which takes the next number once and then
   *   only grows. Nothing owed is dropped for it. While the marker is open every new entry goes into it, so
   *   the timeline's order stays the order of events.
   * - The marker is changed only while entries are owed before it, and it is never written from where it
   *   is: with nothing owed before it, it is closed here, becoming the first owed entry, and the new
   *   entries follow it. So a marker that may be in the timeline is never changed afterwards.
   * - A walk that stopped is tried again first, on the saved state, so that a timeline which can be written
   *   again takes the owed entries, and the marker closes, before the new entry and not one entry later.
   */
  private withV1Timeline(
    state: PersistedBundleStrategyState,
    entries: Array<Omit<V1TimelineCredited, 'version' | 'ordinal'> | Omit<V1TimelineGap, 'version' | 'ordinal'>>,
  ): PersistedBundleStrategyState {
    if (!this.config.nativeReview.v1Timeline || this.v1TimelineOff || entries.length === 0) return state;
    if (this.v1TimelineFault) this.flushV1Timeline();
    const prior = state.v1Timeline ?? { next: 0, owed: [] };
    const verified = this.v1TimelineVerified;
    const owed = verified === null ? [...prior.owed] : prior.owed.filter((entry) => entry.ordinal >= verified);
    let skipped = prior.skipped ?? null;
    let next = prior.next;
    if (skipped && owed.length === 0) {
      owed.push(skipped);
      skipped = null;
    }
    const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
    let bytes = bytesOf(owed);
    for (const draft of entries) {
      if (!skipped) {
        const entry = { ...draft, version: 1 as const, ordinal: next } as V1TimelineEntry;
        const size = bytesOf(entry) + 1;
        if (owed.length < V1_TIMELINE_MAX_OWED_ENTRIES && bytes + size <= V1_TIMELINE_MAX_OWED_BYTES) {
          owed.push(entry);
          bytes += size;
          next++;
          continue;
        }
        const stretch = { fromSequence: draft.fromSequence, throughSequence: draft.throughSequence };
        skipped = {
          version: 1, ordinal: next, kind: 'skipped', ...stretch, fromAt: draft.fromAt, throughAt: draft.throughAt,
          rows: draft.rows, recordedAt: draft.recordedAt, count: 1, first: stretch, last: stretch,
          firstRecordedAt: draft.recordedAt,
        };
        next++;
        continue;
      }
      skipped = {
        ...skipped, throughSequence: draft.throughSequence, throughAt: draft.throughAt, rows: skipped.rows + draft.rows,
        recordedAt: draft.recordedAt, count: skipped.count + 1,
        last: { fromSequence: draft.fromSequence, throughSequence: draft.throughSequence },
      };
    }
    const fault = this.v1TimelineFault;
    return { ...state, v1Timeline: { next, owed, ...(skipped ? { skipped } : {}), ...(fault ? { fault: { ...fault } } : {}) } };
  }

  /** nativeReview.v1Timeline or v1Handoff: the accounts of new gaps (gap-retry.ts), for the state write that records them. */
  private v1GapAccounts(records: V1UnreviewedGap[]): Pick<PersistedBundleStrategyState, 'v1Recovery'> {
    if (this.config.nativeReview.v1Timeline !== true && this.config.nativeReview.v1Handoff !== true) return {};
    const ends = new Set(records.map((one) => one.throughSequence));
    const others = (this.state.v1Recovery?.gaps ?? []).filter((one) => !ends.has(one.throughSequence));
    const unsettled = this.v1UnsettledStretches();
    const account = (one: V1UnreviewedGap): PersistedV1GapRetry => ({ ...newGapAccount(one, this.now()),
      ...(unsettled.length > 0 ? { reason: unsettled.some((rows) => overlaps(one, rows)) ? 'write-unknown' as const : 'not-tried' as const } : {}) });
    return { v1Recovery: { ...this.state.v1Recovery, gaps: [...others, ...records.map(account)] } };
  }

  /**
   * gitPublication: the rows whose Review has a write nobody has settled yet. A gap recorded meanwhile that
   * holds any of them is never taken by the Host itself, whatever reason it is recorded for; the rows around them are a
   * gap like any other, though the same stop is their reason (v1GapsAroundPlan). Without the plan, or its bounds, the
   * attempt still says after which row it can have written about none; so does one of another plan than the recorded one.
   */
  private v1UnsettledStretches(): GapRows[] {
    const publications = this.coordinator.publications;
    if (!publications || !this.store) return [];
    const plan = this.state.reviewWriteJournal;
    const { fromSequence, throughSequence } = plan?.origin ?? {};
    if (fromSequence !== undefined && throughSequence !== undefined) return [{ fromSequence, throughSequence }, ...this.v1UnplannedStretch()];
    const open = publications.outstanding().map((one) => one.attempt);
    return open.length > 0 ? [{ fromSequence: 0, throughSequence: this.openedBefore(open) }]
      : plan ? [{ fromSequence: 0, throughSequence: this.store.currentSequence() }] : [];
  }

  /**
   * gitPublication: the rows that the unsettled attempts of no recorded plan can be about; none without such an attempt.
   * A store cut back to an earlier point keeps the attempts, but has no plan on record, or an earlier Review's.
   */
  private v1UnplannedStretch(): GapRows[] {
    const publications = this.coordinator.publications;
    if (!publications || !this.store) return [];
    const plan = readReviewWriteJournal(this.state.reviewWriteJournal, this.state, this.store.currentSequence());
    const planned = new Set(plan.ok ? attemptsOfPlan(publications, plan.journal).map((one) => one.attempt) : []);
    const open = publications.outstanding().map((one) => one.attempt).filter((one) => !planned.has(one));
    return open.length > 0 ? [{ fromSequence: 0, throughSequence: this.openedBefore(open) }] : [];
  }

  /** gitPublication: the recorded gaps that a write over `unsettled` may have been about are not taken again either. */
  private v1HoldUnclearGaps(gaps: readonly V1UnreviewedGap[], unsettled = this.v1UnsettledStretches()): Pick<PersistedBundleStrategyState, 'v1Recovery'> {
    if (this.config.nativeReview.v1Timeline !== true && this.config.nativeReview.v1Handoff !== true) return {};
    const held = gaps.filter((gap) => unsettled.some((rows) => overlaps(gap, rows))).flatMap((gap): PersistedV1GapRetry[] => {
      const account = this.v1GapAccount(gap.throughSequence) ?? newGapAccount(gap, this.now());
      return account.reason === 'closed' || gapHeld(this.v1GapAccount(gap.throughSequence)) !== null ? [] : [{ ...account, reason: 'write-unknown' }];
    });
    const ends = new Set(held.map((one) => one.throughSequence));
    return held.length === 0 ? {} : { v1Recovery: { ...this.state.v1Recovery,
      gaps: [...(this.state.v1Recovery?.gaps ?? []).filter((one) => !ends.has(one.throughSequence)), ...held] } };
  }

  private v1GapAccount(throughSequence: Sequence): PersistedV1GapRetry | undefined {
    return this.state.v1Recovery?.gaps?.find((one) => one.throughSequence === throughSequence);
  }

  private v1SaveGapAccount(account: PersistedV1GapRetry): boolean {
    const others = (this.state.v1Recovery?.gaps ?? []).filter((one) => one.throughSequence !== account.throughSequence);
    return this.v1SaveRecovery({ ...this.state.v1Recovery, gaps: [...others, account] });
  }

  /**
   * Why the Host does not take a gap by itself: its account, the note writes its late entries recorded, or the
   * reason of the gap itself where no account says more.
   */
  private v1GapHeldBy(account: PersistedV1GapRetry | undefined, late: readonly V1TimelineCredited[], reason?: V1GapReason): V1GapHeld | null {
    const wrote = late.some((entry) => entry.writes.some((write) => timelinePageOf([{ path: write.path, mode: 'create' }]) === undefined));
    const sent = account !== undefined && this.state.v1Recovery?.wrote?.includes(account.throughSequence);
    return gapHeld(account, sent) ?? (wrote ? 'notes-written' : !account && reason === 'write-unconfirmed' ? 'write-unknown' : null);
  }

  /**
   * What the bundle's history says of the gap (BundleStore.gapHistory), kept for this process: what forbids once
   * forbids later. `fresh`: read again, right before a pass. No repository, one that cannot be read, and `ahead`
   * (it goes once the Chronicle has grown past those rows) are not kept.
   */
  private v1GapHistory(gap: V1OpenGap, fresh = false): GapHistory | 'unreadable' {
    const key = `${gap.fromSequence}-${gap.throughSequence}`;
    const kept = this.v1GapProofs.get(key);
    if (kept === 'wrote' || kept === 'unproven' || (kept !== undefined && !fresh)) return kept;
    try {
      const read = this.coordinator.store.gapHistory(gap.ordinal, gap.fromSequence, gap.throughSequence, Date.parse(gap.recordedAt),
        this.store!.currentSequence());
      if (read === 'ahead') this.v1GapProofs.delete(key);
      else if (read !== 'no-repository') this.v1GapProofs.set(key, read);
      return read;
    } catch {
      return 'unreadable';
    }
  }

  /**
   * What the history forbids the pass with, or null. A long retry, and any pass over a gap with no account, needs it
   * to show that no note was changed; a first pass and its short retries are denied by a commit of the gap, and by
   * GapHistory `ahead`.
   */
  private v1GapRefusal(gap: V1OpenGap, long: boolean, fresh = false): V1GapHeld | null {
    const history = this.v1GapHistory(gap, fresh);
    if (history === 'ahead') return 'history-ahead';
    const known = this.v1GapAccount(gap.throughSequence) !== undefined;
    return history === 'clean' || (history === 'labelled' && known) ||
      ((history === 'unanchored' || history === 'no-repository') && !long && known)
      ? null : 'history-unproven';
  }

  /** Every recorded gap no Review closed: those of the timeline, and the recorded ranges it has no gap entry for. */
  private v1OpenGaps(): V1OpenGap[] {
    const entries = this.v1LateEntries();
    const open: V1OpenGap[] = [];
    for (const gap of entries) {
      if (gap.kind !== 'gap') continue;
      const late = entries.filter((entry): entry is V1TimelineCredited => entry.kind === 'credited' && entry.late?.gap === gap.ordinal);
      if (late.some((entry) => !leftOpen(entry))) continue;
      open.push({ ordinal: gap.ordinal, fromSequence: gap.fromSequence, throughSequence: gap.throughSequence,
        recordedAt: gap.recordedAt, reason: gap.reason, late });
    }
    for (const range of this.state.v1Gaps ?? []) {
      // A record kept at its end is what the Review that closed it left.
      if ((this.state.v1TimelineRecords ?? []).some((record) => record.throughSequence === range.throughSequence) ||
          entries.some((entry) => entry.kind === 'gap' && entry.fromSequence === range.fromSequence && entry.throughSequence === range.throughSequence)) continue;
      open.push({ fromSequence: range.fromSequence, throughSequence: range.throughSequence, recordedAt: range.at, reason: range.reason, late: [] });
    }
    return open.filter((gap) => this.v1GapAccount(gap.throughSequence)?.reason !== 'closed');
  }

  /**
   * The first rows of the gaps a Review may still be taken of, whose predecessor records are kept. `closing`: the one
   * this state write gives its record.
   */
  private v1OpenGapStarts(closing?: Sequence): Sequence[] {
    return this.v1OpenGaps().filter((gap) => {
      const reason = this.v1GapAccount(gap.throughSequence)?.reason;
      return gap.throughSequence !== closing && reason !== 'notes-written' && reason !== 'write-unknown';
    }).map((gap) => gap.fromSequence);
  }

  /**
   * Where the retry of an open gap stands: why its account holds it, whether it is a long retry, when it is due, and
   * whether the history allows it (read only when asked).
   */
  private v1GapRetry(gap: V1OpenGap): V1GapRetryStand {
    const account = this.v1GapAccount(gap.throughSequence);
    // The short retries of a first attempt (request failed, note moved) go on in the process that made it.
    const short = account?.attempts === 0 && !this.v1LateTried.has(gap.throughSequence) &&
      (this.v1LateRequestFailures.has(gap.throughSequence) || this.v1LateConflicts.has(gap.throughSequence));
    const standing = account ?? this.v1LegacyAccount(gap, gap.late);
    const long = gapFailed(standing) && !short;
    return { held: this.v1GapHeldBy(account, gap.late, gap.reason), long, dueAt: gapDueAt(short ? { ...standing, reason: 'not-tried' } : standing, this.now()),
      refused: () => this.v1GapRefusal(gap, long) };
  }

  private v1GapRetryOf(throughSequence: Sequence): V1GapRetryStand | undefined {
    const gap = this.v1OpenGaps().find((one) => one.throughSequence === throughSequence);
    return gap && this.v1GapRetry(gap);
  }

  /** How a gap is named in a log line: by its timeline entry, else by its rows. */
  private v1GapName(gap: { ordinal?: number; fromSequence: Sequence; throughSequence: Sequence }): string {
    return gap.ordinal !== undefined ? `timeline entry ${gap.ordinal}` : `sequences ${gap.fromSequence}-${gap.throughSequence}`;
  }

  /** What a gap with no account stands as once its history is proven: failed when it was recorded or last reviewed. */
  private v1LegacyAccount(gap: V1OpenGap, late: readonly V1TimelineCredited[]): PersistedV1GapRetry {
    return { throughSequence: gap.throughSequence, attempts: 0, reason: 'no-effect',
      at: Math.max(...[gap, ...late].map((one) => Date.parse(one.recordedAt))) };
  }

  /** One log line for each held gap and reason in this process. Numbers and fixed words only. */
  private v1SayGapHeld(name: string, reason: V1GapHeld): void {
    const key = `${name}/${reason}`;
    if (this.v1GapHeldSaid.has(key)) return;
    this.v1GapHeldSaid.add(key);
    console.warn(`[bundle-memory] ${reviewLabel('gap')} of ${name} held: ${reason}; the gap stays open and is not taken again by itself`);
  }

  /** nativeReview.v1GapReview: every recorded gap that is still open, and where its retry stands. Numbers and fixed words only. */
  getV1GapRetryStatus(): Array<{ gap: number | null; throughSequence?: Sequence; attempts: number; reason: V1GapRetryReason | V1GapHeld; held: boolean; dueAt?: number }> {
    if (!this.store || this.detached) return [];
    return this.v1OpenGaps().map((gap) => {
      const account = this.v1GapAccount(gap.throughSequence);
      const stand = this.v1GapRetry(gap);
      const { dueAt } = stand;
      const held = stand.held ?? stand.refused();
      return { gap: gap.ordinal ?? null, ...(gap.ordinal === undefined ? { throughSequence: gap.throughSequence } : {}),
        attempts: account?.attempts ?? 0, reason: held ?? account?.reason ?? 'no-effect', held: held !== null,
        ...(held === null ? { dueAt } : {}) };
    });
  }

  /** nativeReview.v1Timeline: the state field that owes the timeline the entries of `gaps`, for the state write that records them. */
  private v1TimelineOwing(gaps: V1UnreviewedGap[]): { v1Timeline?: PersistedBundleStrategyState['v1Timeline'] } {
    const next = this.withV1Timeline(this.state, gaps.map((gap) => this.v1TimelineGap(gap)));
    return next === this.state ? {} : { v1Timeline: next.v1Timeline };
  }

  /**
   * nativeReview.v1Timeline: write what the saved state owes the timeline, in order, each entry at its own
   * number and nowhere else.
   *
   * - Numbered below the timeline's length: the item at that number must be this very entry. Then it is
   *   recorded (a restart between the state write and the append, or an append whose result was not seen).
   *   Another item there: nothing is written, the entry stays owed (`entry-mismatch`).
   * - Numbered at the length: appended.
   * - Numbered above it: nothing is written, the entry stays owed (`journal-short`).
   *
   * The first entry that cannot be written stops the write: later ones wait behind it. A stop changes
   * nothing else; its reason is kept as codes and numbers. Called only after the state that owes the
   * entries was saved. The marker of left-out entries is not written from here (withV1Timeline).
   */
  private flushV1Timeline(): void {
    const owed = this.state.v1Timeline?.owed;
    if (!this.store || !this.config.nativeReview.v1Timeline || this.v1TimelineOff || !owed || owed.length === 0) return;
    const store = this.store;
    let length: number | null = null;
    const stop = (code: V1TimelineFaultCode, ordinal: number): void => {
      // Nothing from this entry on counts as recorded, whatever an earlier walk found.
      this.v1TimelineVerified = ordinal;
      this.v1TimelineFault = { code, ordinal, length, at: new Date(this.now()).toISOString() };
      console.warn(`[bundle-memory] v1 timeline entry ${ordinal} not written: ${code} ` +
        `(timeline length ${length ?? 'unread'}); it stays owed`);
    };
    try {
      length = store.getStateLen(this.timelineId) ?? 0;
    } catch {
      return stop('journal-unreadable', owed[0]!.ordinal);
    }
    for (const entry of owed) {
      if (entry.ordinal < length) {
        let stored: unknown;
        try {
          stored = store.getStateItemJson(this.timelineId, entry.ordinal);
        } catch {
          return stop('journal-unreadable', entry.ordinal);
        }
        // Compared as stored: through JSON, whatever the order of keys.
        if (!isDeepStrictEqual(stored, JSON.parse(JSON.stringify(entry)))) return stop('entry-mismatch', entry.ordinal);
      } else if (entry.ordinal > length) {
        return stop('journal-short', entry.ordinal);
      } else {
        try {
          store.appendToStateJson(this.timelineId, entry);
        } catch {
          return stop('append-failed', entry.ordinal);
        }
        length++;
      }
      this.v1TimelineVerified = entry.ordinal + 1;
    }
    this.v1TimelineFault = null;
  }

  /**
   * nativeReview.v1TimelineTool: this strategy's own timeline as the resident's tool reads it, or null when
   * there is none to read. `paused` says that the newest entries are not in it: a write that stopped (its
   * code), or entries counted in a marker that is not written yet.
   */
  private v1TimelineSource(): V1TimelineReadSource | null {
    if (!this.store || this.detached || !this.config.nativeReview.v1Timeline || this.v1TimelineOff) return null;
    const paused = this.v1TimelineFault?.code ?? (this.state.v1Timeline?.skipped ? 'entries-left-out' as const : null);
    return { entries: this.getV1Timeline(), paused };
  }

  /**
   * nativeReview.v1Timeline: where the timeline stands, for an operator and for tests. Counts, numbers and
   * fixed codes only.
   */
  getV1TimelineStatus(): {
    next: number; owed: number; skipped: number; verified: number | null; fault: V1TimelineFault | null;
    timelinePageMissing?: TimelinePageMissingReason;
  } {
    const saved = this.state.v1Timeline;
    return {
      next: saved?.next ?? 0,
      owed: saved?.owed.length ?? 0,
      skipped: saved?.skipped?.count ?? 0,
      verified: this.v1TimelineVerified,
      fault: this.v1TimelineFault ? { ...this.v1TimelineFault } : null,
      ...(this.v1TimelinePageMissing ? { timelinePageMissing: this.v1TimelinePageMissing } : {}),
    };
  }

  /** v1AutoStart: the recorded unreviewed gaps, oldest first (a copy). */
  getV1Gaps(): V1UnreviewedGap[] {
    return (this.state.v1Gaps ?? []).map((gap) => ({ ...gap }));
  }

  getState(): Readonly<PersistedBundleStrategyState> {
    return this.state;
  }

  getAnchor(): Sequence {
    return this.state.anchor;
  }

  getReviewedThroughSequence(): Sequence {
    return this.state.reviewedThroughSequence;
  }

  getActiveGeneration(): BundleGenerationRecord {
    return this.state.activeGeneration;
  }

  /**
   * This running strategy's stored state for `acceptInitialBaseline`
   * (initial-baseline.ts). Dormant: nothing in the Host calls it. A write stop
   * can stand in this process with no durable record, so what only this
   * process knows is asked as well as the store.
   */
  initialBaselineState(): InitialBaselineState {
    return {
      expect: 'existing',
      read: () => {
        this.assertStore();
        return readStoredMemoryState(this.store!, this.stateId);
      },
      unsettled: (stored) => {
        if (this.activeReviewPromise !== null || this.coordinator.isReviewInFlight()) return 'a Memory Review pass is running';
        if (this.reconcilingWriteHold) return 'a write hold is being reconciled';
        if (this.coordinator.hasUnreconciledWrite()) return 'a Review write is not reconciled in this Host process';
        const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null));
        const same = (a: unknown, b: unknown) => isDeepStrictEqual(plain(a), plain(b));
        return same(this.state, stored) &&
          same(this.coordinator.getActiveGeneration(), this.state.activeGeneration) &&
          same(this.coordinator.getPendingGeneration(), this.state.pendingGeneration)
          ? null : 'the running memory state is not the stored one';
      },
    };
  }

  /** True if a review, pending generation, or unreconciled write is unresolved on this strategy/coordinator. */
  hasPendingWork(): boolean {
    return (
      this.activeReviewPromise !== null ||
      this.coordinator.isReviewInFlight() ||
      this.state.pendingGeneration !== null ||
      this.coordinator.getPendingGeneration() !== null ||
      this.coordinator.hasUnreconciledWrite()
    );
  }

  markUncertainSequence(sequence: Sequence): void {
    this.uncertainSequences.add(sequence);
  }

  clearUncertainSequence(sequence: Sequence): void {
    this.uncertainSequences.delete(sequence);
  }

  takeSelectionCause(): string | undefined {
    const cause = this.lastSelectionCause;
    this.lastSelectionCause = undefined;
    return cause;
  }

  /**
   * The durable record of a native write plan that is in flight, uncertain or
   * incomplete (identifiers, digests and statuses only), or null.
   */
  getReviewWriteHold(): Readonly<ReviewWriteJournal> | null {
    return this.state.reviewWriteJournal ?? null;
  }

  /** Durable journal save: the record (or its removal) is synced to the store before this returns. */
  private saveReviewWriteJournal(journal: ReviewWriteJournal | null): void {
    this.assertStore();
    const prev = this.state;
    this.state = withWriteJournal(prev, journal ? structuredClone(journal) : null);
    // From the state write before its first write on, this gap is taken again only once nothing of that write is known to stand.
    const gap = this.v1LateGapThrough;
    if (journal && gap !== null && !prev.v1Recovery?.wrote?.includes(gap)) {
      this.state = { ...this.state, v1Recovery: { ...prev.v1Recovery, wrote: [...(prev.v1Recovery?.wrote ?? []), gap] } };
    }
    try {
      this.persistState();
      this.store!.sync();
    } catch (err) {
      this.storageFault = true;
      this.state = prev;
      throw err;
    }
  }

  /**
   * Keep (or make) the current plan's journal a durable stop after its
   * writes were confirmed but the credit could not be finalized. Best
   * effort: returns whether a durable record backs the stop.
   */
  private blockReviewWriteJournal(reason: ReviewWriteHoldReason): boolean {
    const journal = this.state.reviewWriteJournal;
    if (!journal) return false;
    try {
      this.saveReviewWriteJournal({ ...journal, state: 'blocked', blockedReason: reason });
      return true;
    } catch {
      // The journal saved before dispatch is still the stored record.
      return true;
    }
  }

  /**
   * Explicit operator reconciliation of a durable write stop. Never dispatches
   * a write and makes no new Review; at most it credits the stretch the plan's own
   * Review had read, as main proves it (`creditProvenRows`). The Host calls it itself only under
   * gitPublication, for the hold of an interrupted publication or of a published plan that found another live core
   * (`releasePublications`); its attempts are settled first, by OKFy and from
   * the stored intents.
   *
   * Binding: the caller names the runtime agent, the bundle (its pinned DNA
   * manifest digest) and the hold's one open operation, exactly.
   *
   * Evidence is committed evidence only, read at one bundle HEAD that must
   * not move while it is read. Per recorded operation:
   *  - landed: the operation's own commit proves the receipt and the concept
   *    transition (BundleStore.committedDirectWrite), and the concept is
   *    still at that version both at HEAD and in the working tree;
   *  - uncommitted: working-tree bytes (a receipt row, a changed concept or a
   *    ledger differing from HEAD) with no such commit. Never settled.
   *    With gitPublication OKFy says what the ledger holds beyond HEAD, after
   *    the attempts are settled: pending proposals do not stand in the way, and
   *    a cut end or a fragment at its end is settled by OKFy, when nothing else does;
   *  - not-landed: no commit, no receipt row, concept at its base at HEAD and
   *    in the working tree, AND no writer of it can still commit: it was
   *    never dispatched, OKFy stated a refusal, or its writer process is one
   *    this Host process launched and has confirmed exited;
   *  - unclear (gitPublication): `publication.recover` found contradictory
   *    evidence while it excluded every earlier writer, also where the
   *    operation's commit is there: a gap, and never credit or staged core;
   *  - writer-unsettled: as not-landed, except that the writer's exit is not
   *    proven (for example it belonged to an earlier Host process). Never
   *    settled: a snapshot of absence does not bind a writer still running;
   *  - diverged: anything else.
   * Only when every operation is landed or not-landed, every core file
   * equals its committed blob, the on-disk core with the landed core writes
   * undone (to the blobs at their commits' parents) has the confirmed
   * generation's snapshot digest, and the journal's recorded core file list
   * is exactly that reconstructed core, are landed core effects staged as a
   * pending generation and the stop cleared. The span is then credited if
   * main has the Review's timeline page (`creditProvenRows`), and else reviewed
   * again by a later pass, unless it is a recorded gap.
   *
   * Every result carries a code of a closed set and that code's fixed
   * sentence; exception text is never part of a result.
   */
  async reconcileReviewWriteHold(binding: ReviewWriteReconcileBinding): Promise<ReviewWriteReconciliation> {
    const result = await this.reconcileWriteHold(binding);
    if (this.coordinator.publications && (result.resolved || !this.coordinator.reviewMemory)) {
      // What stands now, or a client that is not open again, is the Host's to say and to look at again.
      void Promise.resolve(this.releasingPublications).then(() => this.releasePublications());
    }
    return result;
  }

  /** `reconcileReviewWriteHold`, by an operator or by `releasePublications`. */
  private async reconcileWriteHold(binding: ReviewWriteReconcileBinding): Promise<ReviewWriteReconciliation> {
    if (this.reconcilingWriteHold) {
      return { resolved: false, code: 'already-running', reason: REVIEW_WRITE_RECONCILE_TEXT['already-running'], ops: [] };
    }
    this.reconcilingWriteHold = true;
    try {
      const result = await this.reconcileBoundWriteHold(binding);
      if (this.coordinator.reviewMemory || this.coordinator.isStopped() || !this.coordinator.reviewOpener) return result;
      // A drained client is gone. Open a fresh one so Review can run again,
      // but never beside a writer whose exit is still unconfirmed.
      try {
        await this.coordinator.closeReviewWriter();
        if (!(await this.coordinator.reopenReviewWriter())) {
          return { ...result, reviewClientClosed: 'The Review client is closed and was not reopened' };
        }
      } catch (err) {
        this.coordinator.recordReconcileDiagnostic('review-client-reopen', err);
        return { ...result, reviewClientClosed: 'The Review client is closed and could not be reopened' };
      }
      return result;
    } finally {
      this.reconcilingWriteHold = false;
    }
  }

  /**
   * The current durable hold as an operator may see it (identifiers, digests
   * and statuses only), or null when none is recorded. Read-only: nothing is
   * verified against the bundle and nothing changes.
   */
  describeReviewWriteHold(): ReviewWriteHoldView | null {
    const stored: unknown = this.state.reviewWriteJournal;
    if (stored === undefined || stored === null || !this.store) return null;
    const base = {
      agentName: this.coordinator.getAgentName(),
      bundleDnaSha256: this.state.dnaSha256,
      activeGeneration: this.state.activeGeneration.tag,
      pendingGeneration: this.state.pendingGeneration?.tag ?? null,
      reviewedThroughSequence: this.state.reviewedThroughSequence,
    };
    const read = readReviewWriteJournal(stored, this.state, this.store.currentSequence());
    if (!read.ok) return { ...base, readable: false, ops: [] };
    const journal = read.journal;
    return {
      ...base,
      readable: true,
      openOperationId: openReviewWriteOperation(journal).operationId,
      planId: journal.planId,
      state: journal.state,
      ...(journal.blockedReason ? { blockedReason: journal.blockedReason } : {}),
      writerOfThisHost: this.coordinator.isOwnReviewWriter(journal.writer),
      ...this.heldPublication(attemptsOfPlan(this.coordinator.publications, journal)),
      ops: journal.ops.map(op => ({ conceptId: op.conceptId, operationId: op.operationId, mode: op.mode, status: op.status })),
    };
  }

  /** What stands against the settlement of an attempt, for the operator's view of the hold. Nothing where it is settled. */
  private heldPublication(attempts: readonly PublicationAttempt[]): Pick<ReviewWriteHoldView, 'publication'> {
    const open = attempts.find(a => this.coordinator.publications?.held().some(held => held.attempt === a.attempt));
    if (!open) return {};
    const evidence = this.publicationEvidence.get(open.attempt);
    return { publication: { attempt: open.attempt, phase: open.intent?.phase ?? 'opened', evidence: evidence?.state ?? 'not-asked',
      ...(evidence?.contradiction ? { contradiction: evidence.contradiction } : {}), locks: evidence?.locks ?? [] } };
  }

  private async reconcileBoundWriteHold(
    binding: ReviewWriteReconcileBinding,
  ): Promise<ReviewWriteReconciliation> {
    const blocked = (
      code: Exclude<ReviewWriteReconcileCode, 'reconciled'>,
      extra: Partial<ReviewWriteReconciliation> = {},
    ): ReviewWriteReconciliation =>
      ({ resolved: false, code, reason: REVIEW_WRITE_RECONCILE_TEXT[code], ops: [], ...extra });
    /** As `blocked`, with what the exception said kept on the Host's own stderr only. */
    const failed = (
      code: Exclude<ReviewWriteReconcileCode, 'reconciled'>,
      err: unknown,
      extra: Partial<ReviewWriteReconciliation> = {},
    ): ReviewWriteReconciliation => {
      this.coordinator.recordReconcileDiagnostic(code, err);
      return blocked(code, extra);
    };
    if (!binding || typeof binding !== 'object' || typeof binding.agentName !== 'string' ||
        typeof binding.bundleDnaSha256 !== 'string' || typeof binding.operationId !== 'string') {
      return blocked('binding-required');
    }
    const reviewRunning = () => this.activeReviewPromise !== null || this.coordinator.isReviewInFlight();
    if (reviewRunning()) return blocked('review-running');
    try {
      this.assertStore();
    } catch (err) {
      return failed('store-unavailable', err);
    }
    if (binding.agentName !== this.coordinator.getAgentName() ||
        binding.bundleDnaSha256 !== this.state.dnaSha256 ||
        (this.coordinator.store.dnaSha256 !== undefined && binding.bundleDnaSha256 !== this.coordinator.store.dnaSha256)) {
      return blocked('binding-mismatch');
    }
    const stored: unknown = this.state.reviewWriteJournal;
    if (stored === undefined || stored === null) {
      return blocked(this.coordinator.hasUnreconciledWrite() ? 'no-durable-record' : 'no-hold');
    }
    const read = readReviewWriteJournal(stored, this.state, this.store!.currentSequence());
    if (!read.ok) {
      // The strict reader's reasons are themselves a fixed set of sentences.
      return blocked('journal-unreadable',
        { reason: `The stored write journal is unreadable or unbound (${read.reason}); the hold stays` });
    }
    const journal = read.journal;
    if (binding.operationId !== openReviewWriteOperation(journal).operationId) {
      return blocked('operation-mismatch');
    }
    const dna = this.coordinator.refreshAndVerifyDna();
    if (!dna.ok) return blocked('dna-unavailable', { planId: journal.planId });

    const publications = this.coordinator.publications;
    let contradicted: ReadonlyMap<string, PublicationContradiction> = new Map();
    if (publications) {
      try {
        // An earlier writer of this Host first: its exit is the framework's verdict. Any other is excluded by OKFy's lock.
        if (this.coordinator.isOwnReviewWriter(journal.writer) && !this.coordinator.isReviewWriterReaped(journal.writer)) {
          await this.coordinator.closeReviewWriter();
        }
        contradicted = await this.settleStoredPublications(publications);
      } catch (err) {
        return failed('publication-unsettled', err, { planId: journal.planId });
      }
      if (reviewRunning() || this.state.reviewWriteJournal !== stored || !this.store) {
        return blocked('state-changed', { planId: journal.planId });
      }
      if (publications.fault !== null || publications.outstanding().some(a => !contradicted.has(a.attempt))) {
        return blocked('publication-unsettled', { planId: journal.planId });
      }
    }
    /** What the recorded attempts prove of an operation beyond the commits. */
    const whole = isWholePublication(publications, journal);
    const attempted = (operationId: string): 'never' | 'unclear' | null => {
      const attempts = publications?.of(whole ? journal.planId : operationId) ?? [];
      if (attempts.some(a => a.unclear !== undefined || contradicted.has(a.attempt))) return 'unclear';
      return (whole || attempts.length > 0) && attempts.every(a => a.withdrawn || a.intent?.outcome === 'not-published') ? 'never' : null;
    };

    const store = this.coordinator.store;
    type Evidence = {
      head: string;
      ops: ReviewWriteReconciliation['ops'];
      landedCore: Map<string, string>;
      lastCoreCommit: string | null;
      core: CoreSnapshot;
      /**
       * The core before the plan, rebuilt without the journal's file list:
       * the on-disk core with every landed core write undone to the blob at
       * its own commit's parent.
       */
      coreBefore: CoreSnapshot;
      coreCommitted: boolean;
      /** What of the ledger stands against a settlement, or null. */
      ledger: ReturnType<typeof ledgerFault> | 'uncommitted';
    };
    /** gitPublication: OKFy's answer about the ledger that the evidence was read with. */
    let answered: PublicationLedger | null = null;
    /** One read of the bundle at one HEAD. `writerExited`: the plan's writer process is proven exited. */
    const capture = (writerExited: boolean): Evidence => {
      const head = store.gitHead();
      // With publications only OKFy says what an uncommitted row is, and none that it accepts carries a receipt.
      const ledger = publications ? ledgerFault(answered && ledgerIsOf(answered, head, store) ? answered : null)
        : store.worktreeFileDigest(MEMORY_LEDGER) === store.committedFileDigest(head, MEMORY_LEDGER) ? null : 'uncommitted';
      const dirtyRows = publications ? [] : store.readDirectReceipts(new Set(journal.ops.map(op => op.operationId)));
      const ops: Evidence['ops'] = [];
      const landedCore = new Map<string, string>();
      /** Each landed core file's text before its write (null: the file did not exist). */
      const beforeImages = new Map<string, string | null>();
      let lastCoreCommit: string | null = null;
      // One commit has the whole plan or none of it. It must be the one the attempt announced, with exactly the steps that
      // the Host had staged: the intent's request digest covers each of them, and so a step without a row is a no-op.
      const plan = whole ? store.committedPlan(head, journal.planId, journal.ops.map(op => ({
        conceptId: op.conceptId, baseSha256: op.baseSha256, pages: Object.keys(op.bases ?? { [op.conceptId]: op.baseSha256 }),
        mayBeNoOp: op.mode === 'update' || op.mode === 'fold' }))) : null;
      const announced = plan?.kind === 'committed' && publications!.of(journal.planId).some(a => a.intent?.new === plan.commit &&
        a.intent.old === plan.parent && a.intent.request === planRequestSha256(plan.bases, plan.requests));
      const planStands = plan?.kind === 'committed' && [...plan.versions].every(([id, version]) =>
        store.committedFileDigest(head, `${id}.md`) === version && store.conceptFileDigest(id) === version);
      for (const [i, op] of journal.ops.entries()) {
        const relativePath = `${op.conceptId}.md`;
        if (plan) {
          const never = attempted(op.operationId) === 'never';
          let outcome: Evidence['ops'][number]['outcome'];
          if (plan.kind === 'none') outcome = never ? 'not-landed' : 'diverged';
          else if (plan.kind === 'invalid' || !announced || !planStands || (this.releasingPublications && never)) outcome = 'diverged';
          else outcome = 'landed';
          if (attempted(op.operationId) === 'unclear' && (outcome === 'landed' ||
              store.conceptFileDigest(op.conceptId) === store.committedFileDigest(head, relativePath))) outcome = 'unclear';
          if (outcome === 'landed' && plan.kind === 'committed') {
            const version = plan.steps[i]!;
            if (version !== null && op.conceptId.startsWith('core/')) {
              landedCore.set(relativePath, version);
              beforeImages.set(relativePath, store.committedFileText(plan.parent, relativePath));
              lastCoreCommit = plan.commit;
            }
          }
          ops.push({ conceptId: op.conceptId, operationId: op.operationId, recorded: op.status, outcome });
          continue;
        }
        // A delete's commit also rewrote the links of the other pages it named a base for.
        const committed = store.committedDirectWrite(head, op.operationId, op.conceptId,
          op.mode === 'delete' || op.mode === 'move' ? Object.keys(op.bases ?? {}).filter(id => id !== op.conceptId).sort() : []);
        const atHead = store.committedFileDigest(head, relativePath);
        const onDisk = store.conceptFileDigest(op.conceptId);
        const dispatched = op.status === 'in-flight' || op.status === 'uncertain' || op.status === 'confirmed';
        let outcome: Evidence['ops'][number]['outcome'];
        if (committed.kind === 'invalid') {
          outcome = 'diverged';
        } else if (committed.kind === 'committed') {
          // A commit of an attempt that proved to have none contradicts it: only an operator may take it as landed.
          outcome = dispatched && !(this.releasingPublications && attempted(op.operationId) === 'never') &&
            committed.baseSha256 === op.baseSha256 &&
            atHead === committed.sha256 && onDisk === committed.sha256 &&
            (op.status !== 'confirmed' || (op.versionSha256 === committed.sha256 && op.commit === committed.commit))
            ? 'landed' : 'diverged';
          // Contradicted evidence gives no credit for the commit that is there, and stages no core of it.
          if (outcome === 'landed' && attempted(op.operationId) === 'unclear') outcome = 'unclear';
          if (outcome === 'landed' && op.conceptId.startsWith('core/')) {
            landedCore.set(relativePath, committed.sha256);
            beforeImages.set(relativePath, store.committedFileText(committed.parent, relativePath));
            lastCoreCommit = committed.commit;
          }
        } else if (onDisk !== atHead || dirtyRows.some(row => row.operationId === op.operationId) ||
            (ledger !== null && !isLedgerMendable(ledger) && dispatched)) {
          // Working-tree bytes are not a commit, whichever way they point.
          outcome = 'uncommitted';
        } else if (attempted(op.operationId) === 'never') {
          // Proven, whatever the page has become since.
          outcome = 'not-landed';
        } else if (op.status === 'confirmed') {
          outcome = 'diverged';
        } else if (op.status === 'planned' || op.status === 'refused') {
          // Never dispatched, or OKFy answered that it wrote nothing: no writer holds it.
          outcome = 'not-landed';
        } else if (atHead !== op.baseSha256) {
          outcome = 'diverged';
        } else {
          outcome = writerExited ? 'not-landed' : 'writer-unsettled';
        }
        // Not where the page has bytes nobody committed.
        if ((outcome === 'diverged' || outcome === 'writer-unsettled' || outcome === 'not-landed') && onDisk === atHead &&
            attempted(op.operationId) === 'unclear') outcome = 'unclear';
        ops.push({ conceptId: op.conceptId, operationId: op.operationId, recorded: op.status, outcome });
      }
      const core = this.coordinator.loadDiskCore(dna.text);
      const coreCommitted = core.files.every(f => store.committedFileDigest(head, f.relativePath) === sha256Text(f.content));
      const dnaText = store.copiesLeftOut(dna.text);
      const beforeFiles = core.files.filter(f => !beforeImages.has(f.relativePath));
      for (const [relativePath, content] of beforeImages) {
        // As the disk reader does: a file that did not exist, or a copy of the DNA, is not part of the core.
        if (content !== null && !(dnaText && content.includes(dnaText))) beforeFiles.push({ relativePath, content });
      }
      const coreBefore = snapshot(orderCoreFiles(beforeFiles));
      if (store.gitHead() !== head) throw new Error('the bundle HEAD moved while evidence was read');
      return { head, ops, landedCore, lastCoreCommit, core, coreBefore, coreCommitted, ledger };
    };

    /** `capture`, for gitPublication over a fresh answer of OKFy. */
    const observe = async (): Promise<Evidence> => {
      if (publications) answered = await this.observeLedger();
      return capture(this.coordinator.isReviewWriterReaped(journal.writer));
    };
    const changed = () => reviewRunning() || this.state.reviewWriteJournal !== stored || !this.store;

    let evidence: Evidence;
    try {
      evidence = await observe();
    } catch (err) {
      return failed('evidence-unreadable', err, { planId: journal.planId });
    }
    if (changed()) return blocked('state-changed', { planId: journal.planId });
    if (evidence.ops.some(op => op.outcome === 'writer-unsettled') && (evidence.ledger === null || isLedgerMendable(evidence.ledger)) &&
        evidence.ops.every(op => op.outcome !== 'diverged' && op.outcome !== 'uncommitted')) {
      // Absence alone settles nothing while the writer may still commit. The
      // only writer this Host can fence is one it launched itself: close its
      // client, which resolves on the framework's verdict that the process
      // exited, and read everything again afterwards.
      if (!this.coordinator.isOwnReviewWriter(journal.writer)) {
        return blocked('writer-foreign', { planId: journal.planId, ops: evidence.ops, bundleHead: evidence.head });
      }
      try {
        await this.coordinator.closeReviewWriter();
      } catch (err) {
        return failed('writer-exit-unconfirmed', err,
          { planId: journal.planId, ops: evidence.ops, bundleHead: evidence.head });
      }
      if (changed()) return blocked('state-changed', { planId: journal.planId });
      try {
        if (publications && !this.coordinator.reviewMemory) await this.coordinator.reopenReviewWriter();
        evidence = await observe();
      } catch (err) {
        return failed('evidence-unreadable', err, { planId: journal.planId });
      }
      if (changed()) return blocked('state-changed', { planId: journal.planId });
    }
    const reportOf = ({ ops, head }: Evidence) => ({ planId: journal.planId, ops, bundleHead: head });
    /** What stands against the settlement, an end of the ledger that OKFy can settle last. */
    const refusal = ({ ops, ledger, coreCommitted, coreBefore }: Evidence): Exclude<ReviewWriteReconcileCode, 'reconciled'> | null => {
      if (ops.some(op => op.outcome === 'diverged')) return 'diverged';
      if (ledger !== null && !isLedgerMendable(ledger)) return ledger;
      if (ops.some(op => op.outcome === 'uncommitted')) return 'uncommitted';
      if (ops.some(op => op.outcome === 'writer-unsettled')) return 'writer-unsettled';
      if (!coreCommitted) return 'core-uncommitted';

      // Bind the journal's recorded core to evidence the journal does not
      // supply, before that list is used for anything. The trusted value is
      // the confirmed generation's snapshot digest in the state (pending, else
      // active); the journal's own digest field was only compared with it. The
      // core before the plan is rebuilt from the bundle (committed on-disk
      // files, landed core writes undone to their commits' parent blobs): its
      // snapshot digest must be that trusted digest, and the journal's list
      // must be exactly its files. Otherwise the hold stays.
      const confirmedSha = (this.state.pendingGeneration ?? this.state.activeGeneration).coreSha256;
      if (coreBefore.sha256 !== confirmedSha) return 'core-not-confirmed';
      const recorded = new Map(journal.coreBefore.map(f => [f.relativePath, f.sha256]));
      if (recorded.size !== coreBefore.files.length ||
          coreBefore.files.some(f => recorded.get(f.relativePath) !== sha256Text(f.content))) {
        return 'recorded-core-unbound';
      }
      return ledger;
    };
    let refused = refusal(evidence);
    // Beside contradictory evidence the ledger gets nothing from a HEAD that is itself in question.
    if (refused === 'ledger-fragment' || (refused === 'ledger-short' && contradicted.size === 0)) {
      // All else is settled. OKFy settles exactly the ledger it described, once; then everything is read again.
      try {
        if (!answered || await this.reconcileLedger(answered) !== 'confirmed') return blocked(refused, reportOf(evidence));
        if (changed()) return blocked('state-changed', { planId: journal.planId });
        evidence = await observe();
      } catch (err) {
        return failed('evidence-unreadable', err, { planId: journal.planId });
      }
      if (changed()) return blocked('state-changed', { planId: journal.planId });
      refused = refusal(evidence);
    }
    const { ops, landedCore, core } = evidence;
    const report = reportOf(evidence);
    if (refused !== null) return blocked(refused, report);

    let pendingGeneration: PendingGeneration | null = this.state.pendingGeneration;
    if (landedCore.size > 0) {
      // The on-disk core is, by the reconstruction above, the confirmed core
      // plus exactly the landed core writes.
      const active = this.state.activeGeneration;
      pendingGeneration = {
        sharedNote: this.state.pendingGeneration?.sharedNote ?? active.sharedNote,
        gen: active.gen + 1,
        tag: `gen.${active.gen + 1}`,
        gitCommit: evidence.lastCoreCommit ?? this.state.pendingGeneration?.gitCommit ?? null,
        coreSha256: core.sha256,
        // Not credit: the frontier this state already holds.
        reviewedThroughSequence: this.state.reviewedThroughSequence,
        createdAt: Date.now(),
        provenance: [...(this.state.pendingGeneration?.provenance ?? [])],
        ...(this.state.pendingGeneration?.dna ? { dna: this.state.pendingGeneration.dna } : {}),
      };
    }

    try {
      if (store.gitHead() !== evidence.head) return blocked('head-moved', report);
    } catch (err) {
      return failed('evidence-unreadable', err, { planId: journal.planId });
    }
    const prev = this.state;
    let next: PersistedBundleStrategyState = { ...withWriteJournal(prev, null), pendingGeneration };
    const unclear = ops.some(op => op.outcome === 'unclear');
    if (unclear || contradicted.size > 0) {
      // Nobody knows what became of the write, so what main holds now is checked afresh before anything may follow it.
      const attempts = [...contradicted.keys(), ...attemptsOfPlan(publications, journal)
        .filter(a => a.unclear !== undefined).map(a => a.attempt)];
      const refused = this.mainFault(evidence.head, attempts, next, answered);
      if (refused !== null) return failed('main-not-validated', refused, report);
      const planned = new Set([journal.planId, ...journal.ops.map(op => op.operationId)]);
      next = this.withUnclearGap(next, Math.max(unclear ? journal.proposedThroughSequence : 0,
        this.openedBefore([...contradicted.keys()].filter(a => !planned.has(publications!.get(a)!.operationId)))));
    }
    else if (ops.every(op => op.outcome === 'not-landed')) next = { ...next, ...this.v1PlanUndone(journal) };
    try {
      for (const [attempt, reason] of contradicted) publications!.unclear(attempt, reason);
      this.state = next;
      this.persistState();
      this.store!.sync();
    } catch (err) {
      this.state = prev;
      return failed('save-failed', err, report);
    }
    this.flushV1Timeline();
    this.coordinator.setPendingGeneration(pendingGeneration);
    // The plan is off the record; what of its rows is reviewed, main says. A crash in between leaves that to the next look.
    const credited = unclear || contradicted.size > 0 ? [] : this.creditProvenRows();
    this.lastNativeAttemptedKey = null;
    // The held backlog was assessed once already, under the same key, by the
    // pass that stopped. Over a blocked window no ordinary turn can store the
    // row that would change that key, so without this the recovery would not
    // be assessed again in this process and ordinary turns would stay paused.
    this.lastNativeAssessedKey = null;
    this.nativeBlockedRetry = null;
    const pressureStillHeld = this.admissionPressureStands();
    this.coordinator.clearUnreconciledWrite(
      `Review write stop reconciled ${this.releasingPublications ? 'from the recorded publications' : 'explicitly'} ` +
      `(${ops.filter(op => op.outcome === 'landed').length} of ${ops.length} recorded writes landed` +
      `${unclear ? ', one closed as unclear and recorded as a gap' : ''}); ` +
      (credited.length > 0 ? `main has the page of its Review, credited for sequences ${credited.map(rows => `${rows.fromSequence}-${rows.throughSequence}`).join(', ')}; ` : '') +
      `reviewed through ${this.state.reviewedThroughSequence}.` +
      (pressureStillHeld ? ' The ordinary turn remains held by v1 pressure recovery.' : ''),
      pressureStillHeld,
      {
        ...(this.releasingPublications ? { byHost: true as const } : {}),
        ...(credited.length > 0 ? { stretch: 'credited' as const }
          : (this.state.v1Gaps ?? []).some(gap => gap.throughSequence >= (journal.origin?.fromSequence ?? journal.reviewedThroughSequence + 1) &&
              gap.fromSequence <= journal.proposedThroughSequence) ? { stretch: 'gap' as const } : {}),
      },
    );
    if (!this.releasingPublications) this.publicationRepeats = { count: 0, at: 0, last: null };
    // The plan is settled. Whether OKFy takes another write is a question of its own.
    this.stopForPublications();
    return {
      resolved: true,
      code: 'reconciled',
      ...report,
      ...(landedCore.size > 0 && pendingGeneration ? { pendingGeneration: pendingGeneration.tag } : {}),
      reviewedThroughSequence: this.state.reviewedThroughSequence,
    };
  }

  /** What the timeline pages of the bundle at `head` say of the stored rows (timelineStretches). */
  private mainStretches(head: string, rows: readonly StoredMessage[]): TimelineStretch[] {
    return timelineStretches(this.coordinator.store.committedTimelinePages(head), rows.flatMap((m) => timelineSourceRow(m) ?? []),
      this.v1TimelineSession(), this.store!.listBranches().map((branch) => branch.name));
  }

  /**
   * gitPublication with v1TimelineFiles: credit what main proves reviewed and the state does not say. A Review's commit
   * holds its pages and its timeline page together, and that page's name is bound to the first and last message it read,
   * the session and the branch (timelineSourceKey). So the reviewed boundary is in the commit, and the state repeats it:
   * where the state is behind (a crash between the two, a fork or a copy from before the credit) it is brought up here,
   * with the page's record, and nothing is reviewed twice. Credited is what a page of main covers and nothing beyond
   * it. A Gap Review's own page says whether that Review closed the gap (`gap_closed`): where it did not, the entry says
   * so, and the gap goes on as after any such Review.
   * The stretches credited now.
   */
  private creditProvenRows(): GapRows[] {
    const cfg = this.config.nativeReview;
    const ctx = this.lastStrategyCtx;
    if (!this.coordinator.publications || !this.v1Auto || !cfg.v1TimelineFiles || this.v1TimelineOff || !this.store || !ctx ||
        this.detached || this.storageFault || this.state.reviewWriteJournal || this.config.ownerAdoption) return [];
    const prev = this.state;
    const credited: GapRows[] = [];
    let settled = 0;
    let boundary: Sequence | null = null;
    try {
      const rows = this.v1Rows(ctx.messageStore.getAll());
      const firstOpen = (): Sequence | undefined => {
        const handled = (this.state.v1Gaps ?? []).reduce((max, gap) => Math.max(max, gap.throughSequence), this.state.reviewedThroughSequence);
        return rows.find((m) => m.sequence > handled)?.sequence;
      };
      // The marker of missing entries hides whether a gap was answered.
      const gaps = this.state.v1Timeline?.skipped ? [] : this.v1OpenGaps().filter((gap) => gap.ordinal !== undefined);
      if (gaps.length === 0 && firstOpen() === undefined) return [];
      const { store } = this.coordinator;
      const head = store.gitHead();
      const proven = this.mainStretches(head, rows).filter((one) => one.kind !== 'gap');
      const pages = new Set(store.committedTimelinePages(head));
      const read = (page: string) => {
        const { commit, pages } = store.pagePublication(head, page);
        return { ...timelineLead(store.committedFileText(head, `${page}.md`) ?? ''), writes: pages.map((one) => ({ ...one, commit })) };
      };
      for (const gap of gaps) {
        // The page of a Gap Review of these rows that has no entry yet, or the page the Review of the time wrote.
        const own = this.v1GapReviewPage(gap, rows, pages);
        const one = own ?? (gap.late.length > 0 ? undefined
          : proven.find(({ first, last }) => first.sequence <= gap.fromSequence && last.sequence >= gap.throughSequence)?.page);
        if (!one) continue;
        const { text, record, writes } = read(one);
        const closed = own === undefined || timelineClosesGap(store.committedFileText(head, `${own}.md`) ?? '');
        const { fromAt, throughAt, rows: count } = this.v1TimelineSpan(gap.fromSequence, gap.throughSequence);
        this.state = this.withV1Timeline(this.state, [{
          kind: 'credited', fromSequence: gap.fromSequence, throughSequence: gap.throughSequence, fromAt, throughAt, rows: count,
          recordedAt: new Date(this.now()).toISOString(),
          summary: `The ${own ? 'Gap ' : ''}Review of [h${gap.ordinal}] was interrupted while its writes were published; all of them are proven published.` +
            (closed ? '' : ' It did not read all of the stretch: the gap stays open.'),
          // A Gap Review's own page: the model that read the stretch is not on it.
          handoff: cfg.v1Handoff && record ? text : null, writes,
          late: { gap: gap.ordinal!, ...(own ? {} : { settled: true as const }), ...(closed ? {} : { incomplete: true as const }) },
        }]);
        if (own) this.state = this.v1GapSettled(this.state, gap, closed, writes);
        settled++;
        if (closed) credited.push({ fromSequence: gap.fromSequence, throughSequence: gap.throughSequence });
      }
      // Not while the window is about to move past a boundary that is settled already.
      for (let from = firstOpen(); from !== undefined && this.v1MoveThrough === null; from = firstOpen()) {
        const one = proven.find(({ first, last }) => first.sequence <= from! && last.sequence >= from!);
        if (!one) break;
        const { text, record, writes } = read(one.page);
        const through = one.last.sequence;
        const base = this.state;
        const outcome = { reviewedThroughSequence: through, ...(cfg.v1Handoff && record ? { handoff: text } : { summary: text }),
          timelineEntry: `${one.first.at.toISOString()} to ${one.last.at.toISOString()}\n\n${text}`, confirmedPaths: writes };
        // What this Review wrote is not in the episode's count.
        const { confirmedEffects: _unknown, ...pressure } = base.v1Pressure ?? {};
        const move = through >= base.anchor ? this.v1MoveAtCredit(outcome, true) : null;
        this.state = this.withV1Timeline({
          ...base, reviewedThroughSequence: through,
          ...(base.v1Pressure ? { v1Pressure: pressure as PersistedV1Pressure } : {}),
          ...(move ? { v1WindowMove: move } : {}),
          ...(base.v1HandoffWake != null ? { v1HandoffWake: null } : {}),
          ...this.v1RecordsAtCredit(base, outcome, move?.handoff),
          v1NewTopic: undefined,
        }, this.v1TimelineCredit(base, outcome));
        credited.push({ fromSequence: from, throughSequence: through });
        if (move) boundary = through;
      }
      if (credited.length === 0 && settled === 0) return [];
      this.persistState();
      this.store.sync();
    } catch (err) {
      // Unreadable now, or not saved: the next look finds the same in main.
      this.state = prev;
      this.v1LateEntriesCache = null;
      this.coordinator.recordReconcileDiagnostic('save-failed', err);
      return [];
    }
    this.v1TimelinePageMissing = undefined;
    this.v1Tidy = undefined;
    this.lastNativeAttemptedKey = null;
    this.lastNativeAssessedKey = null;
    this.nativeBlockedRetry = null;
    if (this.admissionPressure) this.admissionPressure.confirmedEffects = undefined;
    if (boundary !== null) {
      this.v1WindowBoundary = boundary;
      this.v1MoveTurnAlive = this.coordinator.isTurnActiveOrParked();
    }
    this.flushV1Timeline();
    if (credited.length > 0) console.log(`[bundle-memory] main has the pages of Reviews this conversation had no credit for: sequences ` +
      `${credited.map((one) => `${one.fromSequence}–${one.throughSequence}`).join(', ')} are reviewed.`);
    return credited;
  }

  /** The page in main of the next Gap Review of `gap`, whose own entry is not there: the session part of its name counts the recorded ones (startV1LateReview). */
  private v1GapReviewPage(gap: V1OpenGap, rows: readonly StoredMessage[], pages: ReadonlySet<string>): string | undefined {
    const end = (sequence: Sequence) => {
      const row = rows.find((m) => m.sequence === sequence);
      return row && timelineSourceRow(row);
    };
    const first = end(gap.fromSequence);
    const last = end(gap.throughSequence);
    if (!first || !last) return undefined;
    const session = this.v1TimelineSession() + (gap.late.length > 0 ? `#${gap.late.length}` : '');
    return this.store!.listBranches().flatMap(({ name: branch }) => timelineSourceIds({ session, branch, first, last }))
      .find((id) => pages.has(id) && id.includes('-gap-'));
  }

  /** The gap's account after a Gap Review that main proves, as that Review itself would have left it (startV1LateReview). */
  private v1GapSettled(state: PersistedBundleStrategyState, gap: V1OpenGap, closed: boolean, writes: V1TimelineCredited['writes']): PersistedBundleStrategyState {
    const account = this.v1GapAccount(gap.throughSequence);
    if (!account) return state;
    const onlyTimeline = writes.every((write) => timelinePageOf([write]) !== undefined);
    const { wrote, gaps } = state.v1Recovery!;
    return { ...state, v1Recovery: { ...state.v1Recovery,
      gaps: gaps!.map((one) => (one.throughSequence !== gap.throughSequence ? one
        : { ...one, reason: closed ? 'closed' as const : onlyTimeline ? 'no-effect' as const : 'notes-written' as const,
          ...(!closed && one.attempts === 0 ? { at: this.now() } : {}) })),
      ...(wrote && (closed || onlyTimeline) ? { wrote: wrote.filter((through) => through !== gap.throughSequence) } : {}) } };
  }

  /**
   * The opposite of creditProvenRows: main lost Reviews the state credited (a memory folder put back from an older copy, a
   * rewritten history). What they wrote is gone, and the conversation is not: each such stretch is an open gap again,
   * for a Gap Review from the pages as they are now. A Review is lost when main has neither its timeline page nor its
   * commit; of one without a page (none was possible, or files were off) nothing says so. The frontier stays: no window
   * opens for it.
   */
  private reopenLostRows(): void {
    const publications = this.coordinator.publications;
    const last = publications?.published();
    if (!last || !this.store || this.detached || this.storageFault || this.state.reviewWriteJournal || this.config.ownerAdoption ||
        !this.config.nativeReview.v1TimelineFiles || this.v1TimelineOff) return;
    const { store } = this.coordinator;
    const prev = this.state;
    let lost: V1UnreviewedGap[];
    try {
      const head = store.gitHead();
      if (store.gitAnswer(['merge-base', '--is-ancestor', last, head]).status === 0) return;
      const entries = this.v1LateEntries();
      const pageOf = (entry: V1TimelineEntry) => entry.kind === 'credited' ? entry.writes.find((write) => write.path.startsWith(TIMELINE_NAMESPACE) && write.mode === 'create') : undefined;
      const gone = store.commitsNotIn(head, entries.flatMap((entry) => pageOf(entry)?.commit ?? []));
      const pages = new Set(store.committedTimelinePages(head));
      // The last Review that main has. An older copy, or a history cut short, lacks everything after some Review: a page that
      // is missing before one that is there was taken out by somebody, and is not asked for again.
      const kept = entries.reduce((last, entry) => (pages.has(pageOf(entry)?.path ?? '') ? entry.ordinal : last), -1);
      lost = entries.filter((entry, at) => {
        const page = pageOf(entry);
        return page !== undefined && entry.ordinal > kept && gone.has(page.commit) && !pages.has(page.path) &&
          // Open again already, or since: a later entry of these rows says so. One gap for several passes over the same rows.
          !entries.some((later, i) => i > at && (later.kind === 'gap' ? overlaps(later, entry)
            : later.fromSequence === entry.fromSequence && later.throughSequence === entry.throughSequence && pageOf(later) !== undefined));
      }).map(({ fromSequence, throughSequence }) => ({ fromSequence, throughSequence, reason: 'review-not-started', cause: 'memory-restored',
          at: new Date(this.now()).toISOString(), attempts: 0 }));
      if (lost.length === 0) return;
      const ends = new Set(lost.map((gap) => gap.throughSequence));
      this.state = { ...prev,
        v1Gaps: [...(prev.v1Gaps ?? []).filter((gap) => !ends.has(gap.throughSequence)), ...lost],
        ...this.v1TimelineOwing(lost), ...this.v1GapAccounts(lost) };
      // No write of an earlier pass over these rows stands any more.
      const recovery = this.state.v1Recovery;
      if (recovery?.wrote) this.state = { ...this.state, v1Recovery: { ...recovery, wrote: recovery.wrote.filter((through) => !ends.has(through)) } };
      this.persistState();
      this.store.sync();
    } catch (err) {
      this.state = prev;
      this.v1LateEntriesCache = null;
      this.coordinator.recordReconcileDiagnostic('save-failed', err);
      return;
    }
    this.v1GapProofs.clear();
    this.flushV1Timeline();
    this.coordinator.notice('bundle-memory-reviews-lost',
      `The memory folder no longer has ${lost.length} Review(s) of this conversation (an older copy, or a rewritten history). ` +
      `Their stretches are open gaps again and are reviewed anew: sequences ${lost.map((gap) => `${gap.fromSequence}–${gap.throughSequence}`).join(', ')}`);
  }

  /**
   * gitPublication: `settlePublications` over the open Review client, opened again when it was drained. It settles every
   * attempt, also one of no recorded plan. The accounts of the recorded gaps do not know of such a write, and nothing says
   * which gap it was for: those it can be about are held on disk first, so that no crash in between lets one be taken
   * again. Ordinary Review goes on. Throws, with nothing settled, when that cannot be saved.
   */
  private async settleStoredPublications(journal: PublicationJournal): Promise<Map<string, PublicationContradiction>> {
    if (!this.coordinator.reviewMemory) await this.coordinator.reopenReviewWriter();
    const client = this.coordinator.reviewMemory?.publications;
    const holds = this.v1HoldUnclearGaps(this.state.v1Gaps ?? [], this.v1UnplannedStretch()).v1Recovery;
    if (holds && !this.v1SaveRecovery(holds)) throw new Error('the gaps an unsettled publication may be about could not be held');
    return client ? settlePublications(journal, client, this.publicationEvidence) : new Map();
  }

  /**
   * gitPublication, after the attempts are settled: OKFy's answer about the ledger, for HEAD and the file as they are
   * now. Null when it gives none that fits; a proposal filed meanwhile is asked about again at once. `wait`: ask until
   * then (`performance.now()`), not three times. It only reads, however often it asks.
   */
  private async observeLedger(wait?: LedgerWait): Promise<PublicationLedger | null> {
    try {
      for (let i = 0; wait ? i === 0 || (performance.now() < wait.until && !wait.gone()) : i < 3; i++) {
        // Another session may be filing a proposal: it has the lock, or the file, for a moment only.
        if (i > 0) await new Promise(resolve => setTimeout(resolve, Math.min(100 * i, 250)));
        const ledger = await this.coordinator.reviewMemory?.publications?.ledger();
        if (!ledger) break;
        if (ledgerIsOf(ledger, this.coordinator.store.gitHead(), this.coordinator.store)) return ledger;
      }
    } catch (err) {
      this.coordinator.recordReconcileDiagnostic('ledger-unknown', err);
    }
    return null;
  }

  /**
   * gitPublication: the ledger answer a reconciliation was asked for with, while it is not known what that did. In this
   * process only. A row that OKFy had cut already is not told any more when the Host ends too, or when the ledger or HEAD
   * changed before the next look (another client filed a proposal): OKFy then refuses this answer. Its bytes are in log.md.
   */
  private unconfirmedLedger: PublicationLedger | null = null;
  /** Git's lock files in the bundle that OKFy named at the last look. */
  private gitLocks: readonly string[] = [];
  /** The missing proposals as last told, so that a look before each Review does not say the same again. */
  private missingProposalsTold: string | null = null;

  /**
   * gitPublication, after the attempts are settled (or their evidence contradicts itself for good): one request to OKFy
   * for the ledger as just observed. `moved`: OKFy refused and changed nothing, or the bundle is another again by now; observe anew.
   * `unconfirmed`: nobody knows what it did, so nothing is asked before the next look has observed the ledger again.
   * What OKFy names as not recorded is told here. Nothing is credited, sent again or restored for it.
   */
  private async reconcileLedger(ledger: PublicationLedger): Promise<'confirmed' | 'moved' | 'unconfirmed'> {
    const client = this.coordinator.reviewMemory?.publications;
    if (!client) return 'unconfirmed';
    // The ledger is whole after a request whose answer was lost: the same request again changes no byte that it changed
    // already, and lets OKFy say whether it was that request, and what was not recorded.
    const prior = this.unconfirmedLedger;
    const expected = prior && ledgerFault(ledger) === null && prior.head === ledger.head ? prior : ledger;
    this.unconfirmedLedger = null;
    let result: LedgerReconciliation | 'refused';
    try {
      result = await client.reconcile(expected);
    } catch (err) {
      this.unconfirmedLedger = expected;
      this.coordinator.recordReconcileDiagnostic(ledgerFault(expected) ?? 'ledger-unknown', err);
      return 'unconfirmed';
    }
    if (result === 'refused') return 'moved';
    this.gitLocks = result.locks;
    if (result.effect === 'salvaged') {
      this.coordinator.notice('bundle-ledger-row-incomplete',
        'The memory ledger ended in an incomplete row: a command was interrupted, and what it was to record is not recorded and does not ' +
        'count as done. OKFy moved the row to log.md. Nothing was credited or done again for it');
    }
    const missing = missingProposalsText(result.missingProposals);
    if (missing !== this.missingProposalsTold) {
      this.missingProposalsTold = missing;
      if (missing === null) this.coordinator.notice('bundle-proposal-missing-clear', 'No proposal file of HEAD is missing without a recorded decision');
      else this.coordinator.notice('bundle-proposal-missing', missing);
    }
    const journal = this.coordinator.publications;
    if (result.effect === 'completed' && journal) {
      try {
        await reviewDivergedPublication(journal, client);
      } catch (err) {
        // It stays recorded as diverged.
        this.coordinator.recordReconcileDiagnostic('publication-unsettled', err);
      }
    }
    const store = this.coordinator.store;
    return ledgerIsOf(result.ledger, store.gitHead(), store) ? 'confirmed' : 'moved';
  }

  /**
   * gitPublication, with nothing outstanding: a core or a DNA that somebody else committed (a person, another Host), or that
   * an older copy of the bundle has, comes with the next generation, and waits for the next window as a Review's does. The
   * last commit says what they are; a draft beside it is not taken. No credit, and no byte of the bundle changes.
   * `opening`: the pack of the window that opens now is about to be gathered (BundleMemoryCoordinator.gatherPack).
   */
  private adoptCommitted(opening = false): void {
    const { pendingGeneration: pending, activeGeneration: active, activeDna } = this.state;
    if (this.state.reviewWriteJournal || !activeDna) return;
    // Not while a window is about to open with what is pending now: a turn may have its pack already. A held turn whose Review is
    // still to run waits for nothing here: without this core that Review could not start, and its window would move past as a gap.
    if (!opening && (this.state.v1Pressure?.moveThrough !== undefined || this.state.v1WindowMove)) return;
    const store = this.coordinator.store;
    let head: string;
    let trees: { core: string; dna: string };
    try {
      head = store.gitHead();
      trees = store.committedTrees(head);
    } catch {
      return; // unreadable now: the next look
    }
    const dna = this.committedDna(head, trees.dna, pending?.dna ?? activeDna, opening);
    const confirmed = (pending ?? active).coreSha256;
    if (this.coreSeen?.tree !== trees.core) {
      let sha256: string | null = null;
      try {
        sha256 = store.coreSnapshotOfFiles(store.committedCoreFiles(head)).sha256;
      } catch (err) { // the core stays, and the look before a Review says so
        if (err instanceof BundleGitError) return;
      }
      this.coreSeen = { tree: trees.core, sha256 };
    }
    const atHead = this.coreSeen.sha256;
    // An owner's adoption in the recipe says which core it is.
    const core = atHead !== null && atHead !== confirmed && !this.config.ownerAdoption ? atHead : null;
    if (dna === null && core === null) return;
    const prev = this.state;
    const coreSha256 = core ?? confirmed;
    // A DNA that was taken back before its window opened leaves nothing to come into use.
    const nextDna = dna === null ? pending?.dna : dna.sha256 === activeDna.sha256 ? undefined : dna;
    const next: PendingGeneration = {
      ...((pending ?? active).sharedNote ? { sharedNote: (pending ?? active).sharedNote } : {}),
      gen: active.gen + 1, tag: `gen.${active.gen + 1}`,
      gitCommit: atHead === coreSha256 ? head : (pending ?? active).gitCommit ?? head, coreSha256,
      reviewedThroughSequence: prev.reviewedThroughSequence, createdAt: this.now(),
      provenance: [...(pending?.provenance ?? []), ...(core !== null ? [{ sourceType: 'external' as const, id: `core-commit:${head}` }] : []),
        ...(dna !== null ? [{ sourceType: 'external' as const, id: `dna-commit:${head}` }] : [])],
      ...(nextDna ? { dna: nextDna } : {}),
    };
    try {
      this.state = { ...prev, dnaSha256: (nextDna ?? activeDna).sha256, pendingGeneration: next };
      this.persistState();
      this.store!.sync();
    } catch (err) {
      this.state = prev;
      this.coordinator.recordReconcileDiagnostic('save-failed', err);
      return;
    }
    this.coordinator.setPendingGeneration(next);
    if (core === null) return;
    const operation = store.coreOperation(head);
    this.coordinator.notice('bundle-core-commit-adopted',
      `The core committed at ${head} ${operation !== null && this.coordinator.publications?.announcedAt(operation) != null
        ? 'by a Review whose credit this conversation does not have yet' : 'by somebody else'} is taken as ${next.tag}; it is in use from ${opening ? 'this' : 'the next'} window on`);
  }

  /**
   * gitPublication, as the Host stops: a commit made since the last look, or while a window is about to move, is in the state's
   * `dnaSha256`, which an earlier Host that is started next on this store compares with the files (going-back.ts). What this Host
   * has in use, and what waits, stay as they are, and its next start goes by those.
   */
  private noteCommittedDna(): void {
    if (this.storageFault || !this.store || !this.onBranch()) return;
    const { activeDna, pendingGeneration: pending, reviewWriteJournal } = this.state;
    if (!activeDna || reviewWriteJournal) return;
    try {
      const { dna } = committedDna(this.coordinator.store, this.coordinator.store.gitHead(), this.dnaRoom(), pending?.dna ?? activeDna);
      if (dna === null || dna.sha256 === this.state.dnaSha256) return;
      this.state = { ...this.state, dnaSha256: dna.sha256 };
      this.persistState();
      this.store.sync();
    } catch { /* a stop waits for nothing: the earlier Host then says what it found */ }
  }

  /** What was last told of a DNA that is not taken, and of one that is not committed, so that no look says the same again. */
  private dnaFaultTold: string | null = null;
  private dnaDraftTold: string | null = null;

  /** The agent's context limit, which says how large a DNA may be. */
  private dnaRoom(): number | null {
    return this.coordinator.getConfiguredContextLimitTokens() ?? this.coordinator.recipeContextTokens ?? null;
  }

  /** What the last look read of a commit's core and DNA, by their trees: a look mostly finds the same ones. */
  private coreSeen: { tree: string; sha256: string | null } | null = null;
  private dnaSeen: { tree: string; known: string; room: number | null; found: CommittedDna } | null = null;

  /** The DNA committed at `head` where it is another one than `known` and can be used. Where it can't, the last good one stays and its person is told. */
  private committedDna(head: string, tree: string, known: DnaInUse, opening: boolean): DnaInUse | null {
    const store = this.coordinator.store;
    const room = this.dnaRoom();
    if (this.dnaSeen?.tree !== tree || this.dnaSeen.known !== known.sha256 || this.dnaSeen.room !== room) {
      try {
        this.dnaSeen = { tree, known: known.sha256, room, found: committedDna(store, head, room, known) };
      } catch {
        return null; // unreadable now: the next look
      }
    }
    const { found } = this.dnaSeen;
    if (!opening) this.tellDnaDraft(found);
    const faults = found.faults.length > 0 ? found.faults.slice(0, 5).join('; ') : null;
    if (faults !== this.dnaFaultTold) {
      this.dnaFaultTold = faults;
      if (faults === null) this.coordinator.notice(`${DNA_UNUSABLE_KIND}-clear`, 'The committed DNA can be used again');
      else this.coordinator.tell(DNA_UNUSABLE_KIND, `The DNA committed at ${head.slice(0, 12)} is not taken: ${faults}. The agent goes on with the DNA ` +
        'that it has. Correct the file and commit it, and the next window takes it', { commit: head, faults: found.faults.slice(0, 5) });
    }
    return found.dna !== null && found.dna.sha256 !== known.sha256 ? found.dna : null;
  }

  /** Says once that dna/ has changes nobody committed: they are in no window. */
  private tellDnaDraft(found: CommittedDna): void {
    let draft: string | null;
    try {
      draft = dnaDraft(this.coordinator.store, found);
    } catch {
      draft = null; // a link, in the commit (told as its fault) or beside it
    }
    if (draft === this.dnaDraftTold) return;
    this.dnaDraftTold = draft;
    if (draft === null) this.coordinator.notice(`${DNA_UNCOMMITTED_KIND}-clear`, 'The DNA on disk is the committed one');
    else this.coordinator.notice(DNA_UNCOMMITTED_KIND, `The DNA on disk is not the committed one (${draft}). The agent does not read it until it is committed; ` +
      'then the next window takes it', { file: draft });
  }

  /**
   * gitPublication: the DNA that the window of the stored state runs with. A first start, and a state that an earlier Host
   * wrote, have none on record: then it is the committed one, or that on disk where that is the one the state is bound to.
   */
  private windowDna(stored: PersistedBundleStrategyState | null | undefined): DnaInUse {
    const own = stored?.activeDna;
    if (own !== undefined && validDnaInUse(own) && own.generation === stored?.activeGeneration?.tag) {
      const { generation: _generation, ...dna } = own;
      return dna;
    }
    const bound = typeof stored?.dnaSha256 === 'string' ? stored.dnaSha256 : null;
    if (bound === NO_DNA.sha256) return NO_DNA;
    const store = this.coordinator.store;
    let found: CommittedDna | null = null;
    let head = '';
    try {
      head = store.gitHead();
      const whole = bound === null ? null : committedDna(store, head, null, null).dna;
      if (whole?.sha256 === bound) return whole;
      found = committedDna(store, head, this.dnaRoom(), null);
    } catch { /* as if nothing were committed */ }
    const disk = bound === null && found !== null ? null : diskDna(store);
    if (disk !== null && (bound === null || disk.sha256 === bound)) return disk;
    const dna = found?.dna ?? found?.usable ?? NO_DNA;
    if (found === null) {
      this.coordinator.tell(DNA_UNUSABLE_KIND, 'The DNA can\'t be read from the last commit of the memory. The agent goes on without it, and the next window takes it');
    } else if (found.dna === null) {
      this.dnaFaultTold = found.faults.slice(0, 5).join('; ');
      this.coordinator.tell(DNA_UNUSABLE_KIND, `Of the DNA committed at ${head.slice(0, 12)} the agent has only what can be used: ${this.dnaFaultTold}. ` +
        'Correct the file and commit it, and the next window takes it', { commit: head, faults: found.faults.slice(0, 5) });
    } else if (bound !== null) {
      this.coordinator.tell(DNA_TAKEN_KIND, `The DNA committed at ${head.slice(0, 12)} is in use; the one that this conversation ran with before is not in the memory any more`);
    }
    return dna;
  }

  /**
   * gitPublication, the last step of a look, with no attempt outstanding and no other stop: whether the ledger stands
   * against a new write, with what OKFy can settle of it settled. Raises the stop for what does, before any request
   * that changes the ledger, and lifts it, with any other stop of the publications, once nothing does.
   */
  private async ledgerHold(gone: () => boolean): Promise<PublicationHoldCode | null> {
    // While somebody looks at an old commit (no branch is checked out) main has lost nothing, and nothing can be published.
    if (this.onBranch()) {
      this.reopenLostRows();
      this.adoptCommitted();
      this.creditProvenRows();
    }
    this.gitLocks = [];
    if (!this.coordinator.reviewMemory?.publications) return this.liftLedgerStop();
    let left = await this.settleLedger(gone, fault => { this.stopForPublications(fault); });
    if (gone()) return null;
    if (left === null && this.beforeFirstPublication()) {
      left = await this.confirmFirstMain(gone);
      if (gone()) return null;
    }
    // A Review now would be paid for, and its plan could not be published.
    if (left === null && this.gitLocks.length > 0) left = 'git-locked';
    if (left === null) return this.liftLedgerStop();
    this.stopForPublications(left);
    return left;
  }

  /** No publication of this session was ever announced. */
  private beforeFirstPublication(): boolean {
    return this.coordinator.publications?.announced() === false;
  }

  /**
   * gitPublication, ahead of the first publication, with no hold and a settled ledger: the bundle as this session finds it is
   * validated whole (initial-baseline.ts) and noted as its first confirmed version (`confirmedMain`), anew where the owner
   * rewrote that one (firstMainStands). Nothing else of the state and no byte of the bundle changes. A Host that ends before the note is stored does the same at its next start.
   * Null: it is confirmed. Otherwise nothing is noted, and Review writes stay stopped until a later look finds it valid.
   */
  private async confirmFirstMain(gone: () => boolean): Promise<PublicationHoldCode | null> {
    const store = this.coordinator.store;
    let first: NonNullable<PersistedBundleStrategyState['confirmedMain']>;
    try {
      const fault = this.firstMainFault();
      if (fault !== null) throw new Error(fault);
      if (this.firstMainStands()) return null;
      const ledger = await this.observeLedger();
      if (gone()) return null;
      if (!ledger) return 'ledger-unknown';
      // The look has waited for OKFy: a core that somebody committed meanwhile is taken now, or the version is refused over it.
      this.adoptCommitted();
      const result = this.validateMain(this.checkedOutBranch(), store.gitHead(), this.state, ledger, true, this.state.confirmedMain !== undefined);
      if (result.status !== 'accepted') throw new Error(`${result.status}:${result.code}`);
      const { branch, commit, tree } = result.baseline;
      first = { branch, commit, tree };
    } catch (err) {
      this.coordinator.recordReconcileDiagnostic('main-not-validated', err);
      return 'main-not-validated';
    }
    const prev = this.state;
    try {
      this.state = { ...prev, confirmedMain: first };
      this.persistState();
      this.store!.sync();
      return null;
    } catch (err) {
      this.state = prev;
      this.coordinator.recordReconcileDiagnostic('save-failed', err);
      return 'save-failed';
    }
  }

  private onBranch(): boolean {
    try {
      return this.checkedOutBranch() !== '';
    } catch {
      return false;
    }
  }

  /** The branch the bundle's symbolic HEAD names; throws where it names none. */
  private checkedOutBranch(): string {
    const { status, stdout } = this.coordinator.store.gitAnswer(['symbolic-ref', '-q', 'HEAD']);
    const ref = stdout.toString('utf8').replace(/\n$/, '');
    if (status !== 0 || !ref.startsWith('refs/heads/')) throw new Error('refused:not-on-branch');
    return ref.slice('refs/heads/'.length);
  }

  /**
   * What contradicts a first confirmed version before this session published anything, or null: a publication in the bundle
   * where no page shows that this session made one.
   * Later commits on top of it are no contradiction: OKFy checks each write against what is there.
   */
  private firstMainFault(): string | null {
    const store = this.coordinator.store;
    const read = (...args: string[]): string => {
      const { status, stdout, stderr } = store.gitAnswer(args);
      if (status !== 0 || stderr !== '') throw new Error('unavailable:git-unavailable');
      return stdout.toString('utf8').trim();
    };
    // A page of this conversation's own rows: it published, and its store is a copy from before that.
    if (read('for-each-ref', '--format=%(objectname)', 'refs/okfy/epoch') !== '' &&
        this.mainStretches(store.gitHead(), this.lastStrategyCtx?.messageStore.getAll() ?? []).length === 0) return 'refused:published-by-another';
    return null;
  }

  /**
   * Whether the noted first version still is where writes go: its branch is checked out and has its commit. Where not,
   * the owner rewrote the branch or took another one. Nothing of this session was published yet, so nothing is lost: the
   * version as it is now is confirmed and noted anew.
   */
  private firstMainStands(): boolean {
    const noted = this.state.confirmedMain;
    if (noted === undefined || this.checkedOutBranch() !== noted.branch) return false;
    const { status, stdout, stderr } = this.coordinator.store.gitAnswer(['rev-list', '--first-parent', 'HEAD']);
    if (status !== 0 || stderr !== '') throw new Error('unavailable:git-unavailable');
    return stdout.toString('ascii').split('\n').includes(noted.commit);
  }

  /** What of the ledger is left against a write, after OKFy settled what it can: at most two requests, a second only where the first changed nothing. */
  private async settleLedger(gone: () => boolean, found: (fault: PublicationHoldCode) => void, wait?: LedgerWait): Promise<PublicationHoldCode | null> {
    for (let again = false; ; again = true) {
      const ledger = await this.observeLedger(wait);
      if (gone()) return null;
      const fault = ledgerFault(ledger);
      // A whole proposal without its LF: a filed one. OKFy keeps it, ends its line with the next append, and has nothing to settle.
      if (ledger?.state === 'torn' && fault === null) return null;
      if (fault !== null) found(fault);
      if (!ledger || (fault !== null && !isLedgerMendable(fault))) return fault;
      const result = await this.reconcileLedger(ledger);
      if (gone() || result === 'confirmed') return null;
      if (again || result === 'unconfirmed') return fault ?? 'ledger-unknown';
    }
  }

  /**
   * gitPublication, ahead of every publication, also within a running Review: another OKFy client may have been killed in the
   * middle of a row since the last look, and a plan that meets such a ledger is refused. A client that is only busy
   * with the ledger is waited for, up to LEDGER_BUSY_WAIT_MS. Null: the plan may go, if the pass
   * still may (its gate is asked again after this, when OKFy is ready). Otherwise nothing is sent, and the look after
   * the pass holds it and goes on.
   */
  private async ledgerBeforeWrite(): Promise<PublicationHoldCode | null> {
    const journal = this.coordinator.publications;
    if (!journal || !this.store) return 'ledger-unknown';
    // `recover` comes first, and that is not for the middle of a pass.
    if (journal.fault !== null || journal.outstanding().length > 0) return 'publication-unsettled';
    const gone = () => this.coordinator.publications !== journal || !this.store;
    const wait = { until: performance.now() + LEDGER_BUSY_WAIT_MS, gone: () => gone() || this.coordinator.isStopped() };
    const ledger = await this.observeLedger(wait);
    if (gone()) return 'ledger-unknown';
    const fault = ledgerFault(ledger);
    if (fault !== null && !isLedgerMendable(fault)) return fault;
    if (fault !== null) {
      const left = await this.settleLedger(gone, () => {}, wait);
      if (gone()) return 'ledger-unknown';
      if (left !== null) return left;
    }
    // The look before the Review confirms it; no plan is the first publication without that.
    try {
      return this.beforeFirstPublication() && !this.firstMainStands() ? 'main-not-validated' : null;
    } catch {
      return 'main-not-validated';
    }
  }

  /** The end of a look: the ledger was the last thing to stand against writes, unless main was rewritten while it was read. */
  private liftLedgerStop(): PublicationHoldCode | null {
    const left = this.publicationFault();
    if (left !== null) {
      this.stopForPublications(left);
      return left;
    }
    if (this.coordinator.getUnreconciledWrite()?.publication) {
      this.coordinator.clearUnreconciledWrite('Recorded publications are settled', this.admissionPressureStands());
    }
    return null;
  }

  /**
   * Why main at `head`, with the ledger OKFy answered for, is not the memory `state` confirms (initial-baseline.ts),
   * or null. The branch is the one the intents of these `attempts` name, not whichever is checked out by now: that one
   * must be the same.
   */
  private mainFault(head: string, attempts: readonly string[], state: PersistedBundleStrategyState,
    ledger: PublicationLedger | null): string | null {
    const [ref, ...others] = new Set(attempts.map(a => this.coordinator.publications?.get(a)?.intent?.ref));
    if (!ref?.startsWith('refs/heads/') || others.length > 0) return 'refused:branch-unproven';
    const result = this.validateMain(ref.slice('refs/heads/'.length), head, state, ledger);
    return result.status === 'accepted' ? null : `${result.status}:${result.code}`;
  }

  /** The stray files under core/ as last told, so that no look says the same again. */
  private strayCoreTold = '';

  /** `branch` at `head`, with the ledger OKFy answered for, against the DNA pin, the working tree and `state` (initial-baseline.ts). Read-only. */
  private validateMain(branch: string, head: string, state: PersistedBundleStrategyState,
    ledger: PublicationLedger | null, locksAllowed = false, rewritten = false): InitialBaselineResult {
    const store = this.coordinator.store;
    const tree = store.gitAnswer(['rev-parse', '--verify', `${head}^{tree}`]).stdout.toString('ascii').trim();
    const result = acceptInitialBaseline({
      // OKFy's earlier writers are excluded and this Host's is idle. A person at the repository is not, and need not
      // be: the check reads everything twice, and OKFy checks each later write against its own bases under its lock.
      prior: { branch, commit: head, tree, writersExcluded: true },
      bundle: store,
      state: { expect: 'existing', read: () => ({ registered: true, value: state, currentSequence: this.store!.currentSequence() }) },
      ledgerAnswered: commit => ledger !== null && ledgerIsOf(ledger, commit, store),
      locksAllowed,
      rewritten,
    });
    const stray = result.status === 'accepted' ? result.baseline.stray.map(path => JSON.stringify(path)).join(', ') : '';
    if (stray !== '' && stray !== this.strayCoreTold) {
      console.warn(`[bundle-memory] not committed and no part of the memory, left as it is: ${stray}`);
    }
    if (result.status === 'accepted') this.strayCoreTold = stray;
    return result;
  }

  /**
   * The accounts of the recorded gaps that were held for this plan alone, once it is proven that nothing of it was
   * written: each is a gap whose Review failed, and gets its long retries.
   */
  private v1PlanUndone(journal: ReviewWriteJournal): Pick<PersistedBundleStrategyState, 'v1Recovery'> {
    const saved = this.state.v1Recovery;
    const { fromSequence, throughSequence } = journal.origin ?? {};
    if (!saved?.gaps || fromSequence === undefined || throughSequence === undefined) return {};
    const others = this.v1UnplannedStretch();
    const freed = new Set(this.v1OpenGaps().filter((gap) => overlaps(gap, { fromSequence, throughSequence }) &&
      !others.some((rows) => overlaps(gap, rows))).map((gap) => gap.throughSequence));
    return { v1Recovery: { ...saved,
      gaps: saved.gaps.map((one) => (freed.has(one.throughSequence) && (one.reason === 'write-unknown' || one.reason === 'started')
        ? { ...one, reason: 'no-effect' as const, at: this.now() } : one)),
      ...(saved.wrote ? { wrote: saved.wrote.filter((through) => !freed.has(through)) } : {}) } };
  }

  /** The state with the stretch of an unclear plan as a gap, as far as no credit or gap covers it already. */
  private withUnclearGap(state: PersistedBundleStrategyState, through: Sequence): PersistedBundleStrategyState {
    const handled = (state.v1Gaps ?? []).reduce((max, gap) => Math.max(max, gap.throughSequence), state.reviewedThroughSequence);
    const held = { ...state, ...this.v1HoldUnclearGaps(state.v1Gaps ?? []) };
    if (handled >= through) return held;
    const from = this.v1Rows(this.lastStrategyCtx?.messageStore.getAll() ?? []).find(m => m.sequence > handled)?.sequence ?? handled + 1;
    if (from > through) return held;
    const gap: V1UnreviewedGap = {
      fromSequence: from, throughSequence: through, reason: 'write-unconfirmed', cause: 'publication-unclear',
      at: new Date(this.now()).toISOString(), attempts: 1,
    };
    const v1Gaps = [...(state.v1Gaps ?? []), gap];
    return { ...state, v1Gaps, ...this.v1TimelineOwing([gap]), ...this.v1HoldUnclearGaps(v1Gaps) };
  }

  /** The last stored position a plan of these attempts can have covered, where the plan itself is not known. */
  private openedBefore(attempts: readonly string[]): Sequence {
    const journal = this.coordinator.publications!;
    return Math.min(this.store!.currentSequence(), Math.max(0, ...attempts.map(a => journal.openedAt(a) ?? 0)));
  }

  private releasingPublications: Promise<void> | null = null;
  private publicationRetry = { at: 0, delayMs: PUBLICATION_RETRY_MS };
  private publicationsHeldCode: string | null = null;
  /** What OKFy last said of each attempt that is not settled. In this process only; it is asked again at each look. */
  private readonly publicationEvidence = new Map<string, PublicationEvidence>();
  private publicationEvidenceTold = '';
  /** Stops lifted in a row; when the next may be; the latest attempt at the last one. */
  private publicationRepeats: { count: number; at: number; last: string | null } = { count: 0, at: 0, last: null };
  /** When a lost Review client may be replaced again. */
  private publicationReopen = { at: 0, delayMs: PUBLICATION_RETRY_MS };

  /** What of the publications themselves stands against any write now, plan or no plan. Read from Chronicle and Git, so it outlives a restart. */
  private publicationFault(): PublicationHoldCode | null {
    const journal = this.coordinator.publications;
    if (!journal) return null;
    return journal.fault !== null || journal.outstanding().length > 0 ? 'publication-unsettled'
      : this.memoryBranchHeld ? 'memory-branch' : epochFault(this.coordinator.store);
  }

  /** gitPublication: the memory folder's Git branches, one for each branch of the conversation that needs its own. */
  private memoryBranches: MemoryBranches | null = null;
  /** Why the memory could not follow the conversation to this branch yet. */
  private memoryBranchHeld: Extract<MemoryBranchResult, { status: 'held' }> | null = null;
  /** A command that asked first (branchMoveRefusal) moves the conversation: its answer tells what became of the memory. Any other move is told in a notice. */
  private memoryBranchAsked = false;
  private memoryBranchTold: string[] = [];

  /** Bring the memory to the conversation's branch (memory-branches.ts). `ready`: no publication is under way. */
  private settleMemoryBranch(journal: PublicationJournal, ready: boolean): void {
    if (!this.memoryBranches) return;
    let result: MemoryBranchResult;
    try {
      // A Review that is still at work may publish, and to the memory it read.
      result = this.memoryBranches.settle(ready && this.activeReviewPromise === null && !this.coordinator.isReviewInFlight(),
        operation => journal.announcedAt(operation));
    } catch (err) {
      this.coordinator.recordReconcileDiagnostic('publication-unsettled', err);
      // Where the memory is the one of this branch, whoever needs its Git next says what is wrong with it.
      result = this.memoryBranches.elsewhere() ? { status: 'held', why: 'git' } : { status: 'here' };
    }
    this.memoryBranchHeld = result.status === 'held' ? result : null;
    if (result.status === 'here') return;
    const text = result.status === 'held'
      ? `The memory could not follow yet: ${obstacleText(result)}. It is tried again by itself; until then no memory is written.`
      : leftBehindText(result.left) ?? `The memory is the one of this branch again, in Git as ${result.ref.slice('refs/heads/'.length)}.`;
    if (this.memoryBranchAsked) this.memoryBranchTold.push(text);
    // What holds it is told as every stop of the publications is (releasePublications).
    if (result.status === 'held') return;
    console.log(`[bundle-memory] ${text}`);
    if (!this.memoryBranchAsked) this.coordinator.notice('bundle-memory-branch', text);
  }

  /** Why no command should take the conversation to another branch (`to`, where it is one that is there) now, said before anything moves, or null. */
  private async branchMoveRefusal(to?: string): Promise<string | null> {
    this.memoryBranchTold = [];
    this.memoryBranchAsked = true;
    const refusal = await this.branchMoveObstacle(to);
    if (refusal !== null) this.memoryBranchAsked = false;
    return refusal;
  }

  /** What an asked move did with the memory; the next move is asked about anew. */
  private branchMoveTold(): string[] {
    this.memoryBranchAsked = false;
    return this.memoryBranchTold.splice(0);
  }

  private async branchMoveObstacle(to?: string): Promise<string | null> {
    // Its memory is in place already: nothing of Git moves, whatever stands against that.
    if (!this.memoryBranches || (to !== undefined && this.memoryBranches.isOf(to))) return null;
    if (this.activeReviewPromise || this.coordinator.isReviewInFlight()) return 'a Memory Review is at work, and what it writes belongs to this branch. Try again once it has ended.';
    // OKFy repairs first what an interruption left: a publication, the end of the ledger, a dead git's lock.
    await this.releasePublications();
    const journal = this.coordinator.publications;
    if (!journal || !this.memoryBranches) return null;
    if (journal.fault !== null || journal.outstanding().length > 0) return 'a write to the memory is not settled yet. Try again in a minute.';
    try {
      const obstacle = this.memoryBranches.obstacle();
      return obstacle && `${obstacleText(obstacle)}. ${obstacle.why === 'uncommitted' ? 'Commit them or undo them, then try again'
        : obstacle.why === 'proposals' ? 'Accept or reject them in OKFy, then try again'
          : obstacle.why === 'detached' ? 'Check out its branch, then try again' : 'Try again once it is gone'}.`;
    } catch (err) {
      this.coordinator.recordReconcileDiagnostic('publication-unsettled', err);
      return "the memory folder's Git gave no answer.";
    }
  }

  /**
   * `publicationFault`, with nothing outstanding: a main that lost the last published commit was rewritten, or is an older
   * copy, and is no publication that was cut off, since that one is settled here. OKFy is told so, and writes go on from
   * main as it is; what it lost is reviewed again (reopenLostRows). An attempt the state does not know is ours too where
   * the state is an older copy of this conversation: it published before, or main has a page of its rows. An OKFy without
   * that call, and an epoch of another conversation, stay stopped.
   */
  private async settledFault(): Promise<PublicationHoldCode | null> {
    const journal = this.coordinator.publications;
    const fault = this.publicationFault();
    if (fault !== 'epoch-stale' || !journal) return fault;
    try {
      const { epoch, attempt } = lastEpoch(this.coordinator.store)!;
      if (!journal.get(attempt)?.intent && journal.published() === undefined &&
          this.mainStretches(this.coordinator.store.gitHead(), this.lastStrategyCtx?.messageStore.getAll() ?? []).length === 0) return fault;
      await this.coordinator.reviewMemory?.publications?.rebase?.(epoch, this.coordinator.store.gitHead());
    } catch (err) {
      this.coordinator.recordReconcileDiagnostic('publication-unsettled', err);
    }
    return this.publicationFault();
  }

  /** gitPublication: stop Review and rollover for `code`. A stop of any other origin is left as it is. Ordinary turns go on. */
  private stopForPublications(code: PublicationHoldCode | null = this.publicationFault()): void {
    const standing = this.coordinator.getUnreconciledWrite();
    if (code === null || (standing && !standing.publication)) return;
    this.coordinator.recordUnreconciledWrite({
      conceptId: 'unknown', operationId: this.coordinator.publications?.outstanding()[0]?.operationId,
      reviewedThroughSequence: this.state.reviewedThroughSequence, anchor: this.state.anchor, durable: true, publication: code,
    });
  }

  private publicationEvidenceShown(): string {
    return [...this.publicationEvidence].map(([attempt, found]) => `Attempt ${attempt}: ${publicationEvidenceText(found)}. `).join('') +
      (this.memoryBranchHeld ? `Why: ${obstacleText(this.memoryBranchHeld)}. ` : '') +
      (this.gitLocks.length > 0 ? `Lock files: ${this.gitLocks.map(name => `.git/${name}`).join(', ')}. ` : '');
  }

  /** Why Review is stopped, for a refused start. */
  private reviewStopText(stop: UnreconciledReviewWrite): string {
    return stop.publication
      ? `${stop.publication}: ${publicationHoldText(stop.publication)}. ${this.publicationEvidenceShown()}`.trimEnd()
      : `ambiguous OKFy write outcome for ${stop.conceptId}${stop.operationId ? ` (op=${stop.operationId})` : ''}; ` +
        'reconcile bundle before restart';
  }

  /** The refusal of a Review start while `stop` stands. No write is unknown under one of the publications' own. */
  private reviewStopped(stop: UnreconciledReviewWrite): MemoryReviewFailure {
    return {
      ok: false,
      reason: `Memory Review stopped: ${this.reviewStopText(stop)}`,
      ...(stop.publication ? {} : {
        writeOutcome: 'unknown' as const,
        conceptId: stop.conceptId,
        ...(stop.operationId ? { operationId: stop.operationId } : {}),
      }),
    };
  }

  /**
   * gitPublication: settle what an interruption left, and lift the stop that
   * belongs to it, without an operator. Runs at start, before and after
   * each Review, and from the tick while something is held. Lifted are only the stop this Host raised
   * for its publications, and the hold of a plan whose publication is on record
   * (settlesPlanHold); any other stays for the operator. What cannot be settled stays
   * stopped, is said once, and is looked at again with a growing pause.
   */
  releasePublications(): Promise<void> {
    if (this.releasingPublications) return this.releasingPublications;
    const run = this.releaseSettledPublications().catch((err): PublicationHoldCode => {
      this.coordinator.recordReconcileDiagnostic('publication-unsettled', err);
      return 'publication-unsettled';
    }).then(code => {
      if (code === null) {
        this.publicationRetry = { at: 0, delayMs: PUBLICATION_RETRY_MS };
        if (this.publicationsHeldCode !== null && !this.coordinator.hasUnreconciledWrite()) {
          this.coordinator.notice('bundle-publication-held-clear', 'Memory Review writes may go on; nothing was sent again');
        }
        // Everything is settled: a clone that a killed child or Host left holds the memory and is needed by nobody. Not
        // waited for here; the next plan of this client waits for it.
        if (!this.coordinator.hasUnreconciledWrite() && !this.activeReviewPromise && !this.coordinator.isStopped()) {
          void this.coordinator.reviewMemory?.publications?.removeLeftClones?.();
        }
      } else {
        const { delayMs } = this.publicationRetry;
        this.publicationRetry = { at: this.now() + delayMs, delayMs: Math.min(delayMs * 2, MAX_PUBLICATION_RETRY_MS) };
        // An operator's reconciliation is at work, and says itself how it ends.
        if (code === 'already-running') return;
        const evidence = this.publicationEvidenceShown();
        if (code !== this.publicationsHeldCode || evidence !== this.publicationEvidenceTold) {
          this.coordinator.notice('bundle-publication-held',
            `Memory Review writes stay stopped (${code}): ${publicationHoldText(code)}. ${evidence}Ordinary turns continue`);
        }
        this.publicationEvidenceTold = evidence;
      }
      this.publicationsHeldCode = code;
    }).finally(() => { this.releasingPublications = null; });
    this.releasingPublications = run;
    return run;
  }

  /** gitPublication: whether `releasePublications` is to run now: its pause is over, or the Review client was lost. Not beside one that runs. */
  private publicationLookDue(): boolean {
    if (!this.coordinator.publications || this.releasingPublications || this.reconcilingWriteHold ||
        this.activeReviewPromise || this.coordinator.isStopped()) return false;
    return this.publicationRetry.at > 0 ? !this.v1Waits(this.publicationRetry.at, MAX_PUBLICATION_RETRY_MS)
      : this.coordinator.reviewMemory?.publications?.lost() === true;
  }

  /** Close the Review client whose child ended or did not answer, once it is proven exited, and open another; with a growing pause. */
  private async replaceReviewClient(): Promise<boolean> {
    const now = this.now();
    const { at, delayMs } = this.publicationReopen;
    if (this.v1Waits(at, MAX_PUBLICATION_RETRY_MS)) return false;
    const next = now - at > MAX_PUBLICATION_RETRY_MS ? PUBLICATION_RETRY_MS : Math.min(delayMs * 2, MAX_PUBLICATION_RETRY_MS);
    this.publicationReopen = { at: now + next, delayMs: next };
    try {
      await this.coordinator.closeReviewWriter();
      return await this.coordinator.reopenReviewWriter();
    } catch (err) {
      this.coordinator.recordReconcileDiagnostic('review-client-reopen', err);
      return false;
    }
  }

  /**
   * Whether the Host settles the hold of this plan itself: every write of it that went out was an attempt that is on
   * record. `reconcileWriteHold` then proves from the commits what became of it, whatever stopped it here. A record that
   * cannot be read, and one from before gitPublication, are the operator's.
   */
  private settlesPlanHold(journal: PublicationJournal): boolean {
    const read = readReviewWriteJournal(this.state.reviewWriteJournal, this.state, this.store!.currentSequence());
    return read.ok && (isWholePublication(journal, read.journal) || read.journal.ops.every((op) =>
      op.status === 'planned' || op.status === 'refused' || journal.of(op.operationId).length > 0));
  }

  /**
   * The stop of an interrupted plan is lifted at once the first time. Lifting
   * it lets the next (paid) Review start, so interruptions that repeat with no
   * write going through wait longer each time, and in the end a day.
   */
  private publicationRepeatsNow(): boolean {
    const repeats = this.publicationRepeats;
    if (repeats.count === 0) return false;
    const pause = repeats.count > MAX_PUBLICATION_REPEATS ? PUBLICATION_REPEATED_MS : PUBLICATION_RETRY_MS * 2 ** (repeats.count - 1);
    if (repeats.at === 0) repeats.at = this.now() + pause;
    return this.v1Waits(repeats.at, pause);
  }

  /** Null: nothing of a publication is held any more (or nothing can be done yet). Otherwise the code of what stands. */
  private async releaseSettledPublications(): Promise<PublicationHoldCode | null> {
    const journal = this.coordinator.publications;
    if (!journal || !this.store || this.activeReviewPromise || this.coordinator.isStopped()) return null;
    if (this.reconcilingWriteHold) return 'already-running';
    const gone = () => this.coordinator.publications !== journal || !this.store || this.activeReviewPromise !== null || this.coordinator.isStopped();
    // Before any await, so that no Review starts beside what is not settled.
    this.stopForPublications();
    if (this.coordinator.reviewOpener && (!this.coordinator.reviewMemory || this.coordinator.reviewMemory.publications?.lost())) {
      this.stopForPublications('review-client-lost');
      const replaced = await this.replaceReviewClient();
      if (gone()) return null;
      if (!replaced) return 'review-client-lost';
    }
    const client = this.coordinator.reviewMemory?.publications;
    let refused: PublicationHoldCode | null = null;
    try {
      if (client && !await client.supported()) refused = 'adapter-unsupported';
    } catch {
      refused = 'adapter-unknown';
    }
    if (gone()) return null;
    if (refused) {
      this.stopForPublications(refused);
      return refused;
    }
    if (this.memoryBranchHeld || this.memoryBranches?.unbound) {
      // Ahead of everything that compares the state with main: until it followed, main is the memory of another branch.
      const contradicted = journal.outstanding().length > 0 ? await this.settleStoredPublications(journal) : new Map<string, unknown>();
      if (gone()) return null;
      // An end of the ledger that a killed client left, and a dead git's lock, are OKFy's to repair. What it can't is told below.
      if (this.memoryBranchHeld && this.coordinator.reviewMemory?.publications) await this.settleLedger(gone, () => {});
      if (gone()) return null;
      this.settleMemoryBranch(journal, journal.fault === null && journal.outstanding().every(a => contradicted.has(a.attempt)));
      if (this.memoryBranchHeld) {
        this.stopForPublications('memory-branch');
        return 'memory-branch';
      }
      this.stopForPublications();
    }
    const stop = this.coordinator.getUnreconciledWrite();
    if (!stop) {
      const last = journal.last();
      if (last && last.attempt !== this.publicationRepeats.last && last.intent?.phase === 'settled') {
        this.publicationRepeats = { count: 0, at: 0, last: null };
      }
      return await this.ledgerHold(gone);
    }

    const hold = this.describeReviewWriteHold();
    if (hold) {
      if (!this.settlesPlanHold(journal)) return null;
      if (this.publicationRepeatsNow()) {
        // The files of what was published need not wait for it.
        await this.settleStoredPublications(journal);
        return 'publication-repeated';
      }
      const result = await this.reconcileWriteHold({
        agentName: hold.agentName, bundleDnaSha256: hold.bundleDnaSha256, operationId: hold.openOperationId!,
      });
      if (!result.resolved) return result.code;
      this.publicationRepeats = { count: this.publicationRepeats.count + 1, at: 0, last: journal.last()?.attempt ?? null };
      // The plan's own stop is gone. No write before the ledger was looked at as well.
      this.stopForPublications(this.publicationFault() ?? 'ledger-unknown');
      return await this.settledFault() ?? await this.ledgerHold(gone);
    }
    // No plan is on record beside the attempts (a store cut back to an earlier point keeps them alone).
    const contradicted = await this.settleStoredPublications(journal);
    if (gone()) return null;
    if (journal.fault !== null || journal.outstanding().some(a => !contradicted.has(a.attempt))) {
      this.stopForPublications('publication-unsettled');
      return 'publication-unsettled';
    }
    // The attempts are settled; a stop that is not theirs is the operator's.
    if (!this.coordinator.getUnreconciledWrite()?.publication) return null;
    if (contradicted.size > 0) {
      const held = async (): Promise<PublicationHoldCode | null> => {
        for (let salvaged = false; ; salvaged = true) {
          const ledger = await this.observeLedger();
          if (gone()) return null;
          const fault = ledgerFault(ledger);
          // Not `ledger-short`: nothing is completed from a HEAD that is itself in question.
          if (fault !== null && fault !== 'ledger-fragment') return fault;
          if (this.mainFault(this.coordinator.store.gitHead(), [...contradicted.keys()], this.state, ledger) !== null) return 'main-not-validated';
          if (fault === null || salvaged || await this.reconcileLedger(ledger!) !== 'confirmed') return fault;
        }
      };
      const fault = await held();
      if (gone()) return null;
      if (fault !== null) {
        this.stopForPublications(fault);
        return fault;
      }
      const prev = this.state;
      try {
        // The gap first: with the attempts still open, a crash in between comes here again.
        this.state = this.withUnclearGap(prev, this.openedBefore([...contradicted.keys()]));
        this.persistState();
        this.store!.sync();
      } catch (err) {
        this.state = prev;
        throw err;
      }
      for (const [attempt, reason] of contradicted) journal.unclear(attempt, reason);
      this.flushV1Timeline();
    }
    const left = await this.settledFault();
    if (gone()) return null;
    if (left !== null) {
      this.stopForPublications(left);
      return left;
    }
    return await this.ledgerHold(gone);
  }

  /**
   * Explicitly run Memory Review (using the same model via `StrategyContext.membrane`).
   * Allowed to run while ordinary turns are paused. `trigger` is why, for the record of its writes: an
   * explicit request unless the caller says otherwise (the Host's own start for a rollover with no safe cut
   * says `context-full`).
   */
  async triggerMemoryReview(trigger: 'manual' | 'context-full' = 'manual'): Promise<MemoryReviewOutcome | MemoryReviewFailure> {
    // gitPublication: a look before each Review, as for one that maintenance starts.
    if (this.coordinator.publications) await this.releasePublications();
    if (this.config.nativeReview.pilotItinerary) {
      return { ok: false, reason: 'Pilot Memory Review admits only the scheduled one-round pass' };
    }
    if (this.activeReviewPromise) {
      return this.activeReviewPromise;
    }
    const halted = this.coordinator.getUnreconciledWrite();
    if (halted) {
      return this.reviewStopped(halted);
    }
    if (this.admissionPressure) {
      return { ok: false, reason: 'Memory Review is owned by bounded ordinary pressure recovery; no manual replay' };
    }
    this.assertStore();
    const ctx = this.lastStrategyCtx;
    if (!ctx?.membrane) {
      return { ok: false, reason: 'no Membrane instance available for Memory Review' };
    }
    // With the native pass configured, an explicit request runs the native
    // pass (the whole window, or a bounded source when it cannot be). It is
    // never replaced by the non-native Review: if the native pass cannot
    // start, that is the answer.
    if (this.config.nativeReview.enabled) {
      const native = await this.startNativeReview(ctx, true, false, trigger);
      if (!native.started) {
        const why = native.busy
          ? 'another native assessment is in progress'
          : this.nativeGate(ctx, false, true).ok
            ? this.lastNativeAssessment?.reason ?? 'not assessed'
            : 'not eligible: a hold applies, no unreviewed complete unit exists, or a safe rollover is available';
        return { ok: false, reason: `Native Memory Review not started (${why}); the non-native Review is not substituted` };
      }
      return native.started;
    }
    return this.executeReviewPass('overflow', ctx, undefined, undefined, undefined, undefined, false, trigger);
  }

  /**
   * `/newtopic` (new-topic.ts): review the old topic at once and let the next window open after it, with none of its turns. Called with
   * the agent idle. The topic ends at the row that is last now: what is stored from here on, the command's words first, is of the new
   * one, also where a turn answers it in the old window before the Review begins. A Review that runs already is waited for; if it took
   * everything, no second one is paid for. Never throws.
   * `besideSummaries`: the agent's context is context-manager's, so that is reset first (EndedTopic.reset), whether or not a Review can run.
   */
  async endTopic(topic: EndedTopic, besideSummaries = false): Promise<TopicEnd> {
    let words = topic.words?.trim() || undefined;
    let stored = false;
    const stays = (failed: string, unsettled = false): TopicEnd =>
      ({ failed: failed.slice(0, 400).replace(/[.\s]+$/, '') + '.', lines: besideSummaries ? [] : topicStaysLines(words === undefined ? null : stored, unsettled) });
    if (this.endingTopic) {
      const end = stays('another /newtopic is still at work');
      return besideSummaries ? { ...end, lines: [`The topic was not reset${words !== undefined ? ', and your words were not stored' : ''}.`] } : end;
    }
    const refusal = this.topicRefusal();
    if (refusal !== null && !besideSummaries) return stays(refusal);
    try {
      const { branch } = this;
      const { anchor } = this.state;
      const last = this.v1TopicEnd(besideSummaries);
      const { through } = last;
      this.endingTopic = { through };
      if (besideSummaries) {
        if (!await topic.reset?.()) return { lines: [] };
        if (refusal !== null) return stays(refusal);
      } else {
        if (words !== undefined && topic.store) {
          topic.store();
          stored = true;
          // On the disk before the Review, which can take minutes.
          this.store!.sync();
        }
        words ??= last.words;
        stored = words !== undefined;
      }
      const ended = (what: Parameters<typeof topicEndedLines>[0], record: boolean, writes?: string): TopicEnd => {
        const lines = topicEndedLines(what, { record, words: stored }, writes);
        return { lines: besideSummaries ? lines.slice(0, 1) : lines };
      };
      const pause = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, TOPIC_START_POLL_MS));
      let waited: number | undefined;
      for (let starts = 0, declined = 0, looked = false; ;) {
        while (this.activeReviewPromise) await this.activeReviewPromise;
        if (this.detached) return stays('the host is stopping');
        if (this.branch !== branch) {
          return { ...stays('the conversation moved to another branch meanwhile'),
            lines: besideSummaries ? [] : topicMovedLines(words !== undefined) };
        }
        const ctx = this.lastStrategyCtx;
        const refused = this.topicRefusal();
        if (refused !== null || !ctx) return stays(refused ?? notStartedText(undefined));
        // A message that came before the Review holds the turns is answered in the old window, or its turn waits for a full one's Review.
        if (this.coordinator.isTurnActiveOrParked() || this.admissionPressure) {
          waited ??= performance.now();
          if (performance.now() - waited > TOPIC_TURN_WAIT_MS) return stays('the agent has been at work the whole time since. Run the command once it has ended');
          await pause();
          continue;
        }
        waited = undefined;
        // What already stands against a write stops it here, before a Review is paid for. After that the Host looks in its own time.
        if (this.coordinator.publications && (!looked || this.publicationLookDue())) {
          if (looked) await pause();
          looked = true;
          await this.releasePublications();
          continue;
        }
        const settled = this.v1LetKeptTurnsGo(ctx, through);
        if (settled?.what === 'moved-on' && (this.state.v1Gaps ?? []).some((gap) => gap.throughSequence >= anchor && gap.fromSequence <= through)) {
          return { failed: 'the window was full first, and the Memory Review that makes room did not succeed.', lines: besideSummaries ? [] : topicGapLines() };
        }
        if (settled) return ended(settled.what, settled.record);
        const halted = this.coordinator.getUnreconciledWrite();
        if (halted) return stays(this.coordinator.publications ? TOPIC_WRITES_UNSETTLED : `writes to the memory are stopped: ${this.reviewStopText(halted)}`);
        const assessed = this.lastNativeAssessment;
        let begun = false;
        const native = await this.startNativeReview(ctx, true, false, 'manual', { ...(words !== undefined ? { words } : {}), begun: () => { begun = true; } });
        if (!native.started) {
          // An assessment of the Host's own holds the slot for a moment, and may start a Review; or a message came just now.
          const passing = native.busy || this.activeReviewPromise !== null || this.coordinator.isTurnActiveOrParked();
          const code = this.lastNativeAssessment === assessed ? undefined : this.lastNativeAssessment?.reason;
          if (passing ? ++starts <= TOPIC_START_TRIES : (code === undefined || code === 'shared-round-declined') && ++declined < TOPIC_DECLINED_TRIES) {
            await pause();
            continue;
          }
          return stays(notStartedText(native.busy ? undefined : code));
        }
        const outcome = await native.started;
        if (!outcome.ok && outcome.writeOutcome === 'unknown') return this.coordinator.publications ? stays(TOPIC_WRITES_UNSETTLED, true) : stays(outcome.reason);
        if (!outcome.ok) {
          // One that a stop ended was not refused: where nobody writes before the next Review, that one still ends the topic (select).
          if (outcome.withdrawn !== true) this.v1TopicGoesOn();
          return stays(begun ? outcome.reason : `a Memory Review cannot start now: ${outcome.reason}`);
        }
        // The Review's own page is the record, not a note.
        const pages = (outcome.confirmedPaths ?? []).filter((one) => one.mode === 'create' && one.path.startsWith(TIMELINE_NAMESPACE)).length;
        const writes = Object.entries(outcome.confirmedWrites ?? {}).flatMap(([what, all]) => {
          const count = what === 'notesCreated' ? all - pages : all;
          return TOPIC_WRITES[what] && count > 0 ? [`${TOPIC_WRITES[what]}: ${count}`] : [];
        }).join(', ');
        return ended('reviewed', this.config.nativeReview.v1Handoff === true && (outcome.handoff ?? outcome.timelineEntry) !== undefined, writes);
      }
    } catch (err) {
      return stays(String(err));
    } finally {
      this.endingTopic = null;
    }
  }

  /** Why no `/newtopic` can end a topic now, whatever was said, or null. */
  private topicRefusal(): string | null {
    if (!this.v1Auto || this.config.nativeReview.pilotItinerary) return 'this needs nativeReview.v1Window and v1AutoStart in the recipe';
    if (this.detached || this.coordinator.isStopped()) return 'the host is stopping';
    if (this.storageFault || !this.store || !this.lastStrategyCtx?.membrane) return notStartedText(undefined);
    if (this.admissionPressure?.stop !== undefined || (this.admissionPressure && !this.endingTopic)) {
      return 'the window is full, and the Memory Review that makes room comes first. Write a message, and it starts';
    }
    return null;
  }

  /**
   * Where a topic that `/newtopic` ends now ends: at the last row. The words of an earlier `/newtopic` that nobody answered yet (its
   * Review failed, or the command is given again) are of the new topic as the ones given now are, so it then ends before them.
   */
  private v1TopicEnd(summaries: boolean): { through: Sequence; words?: string } {
    const rows = this.v1Rows([...this.lastStrategyCtx?.messageStore.getAll() ?? []]);
    let first = rows.length;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (isTopicWords(rows[i]!)) first = i;
      else if (!this.v1HostNote(rows[i]!)) break;
    }
    const words = summaries ? [] : rows.slice(first).filter(isTopicWords).map(topicWordsOf);
    return { through: rows[first - 1]?.sequence ?? 0, ...(words.length > 0 ? { words: words.join('\n\n') } : {}) };
  }

  /** A note of the Host or the framework, or a clock row: nobody said anything with it. */
  private v1HostNote(row: StoredMessage): boolean {
    const meta = row.metadata as { system?: unknown; kind?: unknown; hostNote?: unknown } | undefined;
    return row.participant !== this.coordinator.getAgentName() &&
      (meta?.system === true || meta?.kind === CLOCK_ROW_KIND || meta?.hostNote !== undefined);
  }

  /** The pass that ends a topic: told so, and asked for no wake. Where it ends is saved first (PersistedBundleStrategyState.v1NewTopic). */
  private v1EndsTopic(pass: NativeReviewPassOptions, { words }: ReviewedTopic): NativeReviewPassOptions {
    const through = pass.openedSpan?.throughSequence;
    if (through !== undefined) {
      try {
        this.v1SaveTopic({ v1NewTopic: through });
      } catch (err) {
        pass.hold?.release();
        throw err;
      }
    }
    // A Review of this same window went before, and its record still waits to open the next one: this one's opens it instead.
    const { v1WindowMove: owed, anchor } = this.state;
    const earlier = owed && owed.throughSequence >= anchor ? owed.handoff : undefined;
    return { ...pass, needWake: false, newTopic: { ...(words !== undefined ? { words } : {}), ...(earlier !== undefined ? { earlier } : {}) } };
  }

  /** The Review of the topic failed and wrote nothing that can still arrive: a later one that ends at the same row keeps turns as ever. */
  private v1TopicGoesOn(): void {
    if (this.state.v1NewTopic === undefined || this.detached) return;
    try {
      this.v1SaveTopic({ v1NewTopic: undefined });
    } catch (err) {
      console.warn('[bundle-memory] that /newtopic ended no topic could not be stored:', err);
    }
  }

  private v1SaveTopic(change: Partial<PersistedBundleStrategyState>): void {
    const prev = this.state;
    this.state = { ...prev, ...change };
    try {
      this.persistState();
      this.store!.sync();
    } catch (err) {
      this.state = prev;
      throw err;
    }
  }

  /**
   * `/newtopic` where no row through `through`, the old topic's last, waits for a Review, the Host's own rows aside: its turns that the
   * next window was to keep, or that this one opened with, are let go, and the record that covers them opens the next one. Rows after
   * it stay, also where a Review has read them meanwhile. Null: there is something to review.
   */
  private v1LetKeptTurnsGo(ctx: StrategyContext, through: Sequence): { what: 'kept-turns' | 'nothing-new' | 'moved-on'; record: boolean } | null {
    const { rows, units, kind } = this.v1TurnUnits(ctx.messageStore);
    const prev = this.state;
    if (units.some((unit, i) => unit.endSeq > prev.reviewedThroughSequence && unit.startSeq <= through && kind(i) !== 'aside' &&
        !rows.slice(unit.startIdx, unit.endIdx + 1).every((row) => this.v1HostNote(row)))) return null;
    const { v1WindowMove: owed, v1Handoff: opening, v1CarriedThrough: kept } = prev;
    const opened = opening != null && opening.anchor === prev.anchor ? opening : undefined;
    // The window has moved past the topic meanwhile.
    if (prev.anchor > through) return { what: through > 0 ? 'moved-on' : 'nothing-new', record: opened !== undefined };
    let move: PersistedV1WindowMove;
    if (owed && owed.throughSequence >= prev.anchor) {
      move = owed;
    } else if (kept !== undefined) {
      move = { throughSequence: kept, ...(opened ? { handoff: opened.text,
        ...(opened.asOfBoundary === true ? { asOfBoundary: true as const } : {}), ...(opened.entry === true ? { entry: true as const } : {}) } : {}) };
    } else return { what: 'nothing-new', record: false };
    const { startSequence, ...rest } = move;
    const start = startSequence !== undefined && startSequence > through ? startSequence
      : move.throughSequence > through ? units.find((unit) => unit.startSeq > through)?.startSeq : undefined;
    this.v1SaveTopic({ v1WindowMove: { ...rest, ...(start !== undefined ? { startSequence: start } : {}) }, v1HandoffWake: null });
    this.v1WindowBoundary = move.throughSequence;
    return { what: 'kept-turns', record: move.handoff !== undefined };
  }

  getLastNativeAssessment(): NativeReviewAssessment | null {
    return this.lastNativeAssessment;
  }

  /**
   * A withdrawn native pass (ordinary priority, a would-park send, a stale
   * fence) is neither credited nor attempted, but its assessment key was
   * recorded: with an unchanged backlog the same key would never be due
   * again. Make it due once more at the next eligible tick after a bounded,
   * backing-off delay (the decline deadline); not a timer and not a retry of
   * an unproven answer, which is marked attempted instead.
   */
  private scheduleNativeReassessment(): void {
    this.nativeWithdrawStreak++;
    this.nativeDeclineRetryAt =
      this.now() +
      Math.min(NATIVE_DECLINE_RETRY_MAX_MS, NATIVE_DECLINE_RETRY_BASE_MS * 2 ** Math.min(this.nativeWithdrawStreak - 1, 16));
  }

  private markAttempted(mode: ReviewMode, backlogKey: string | undefined): void {
    if (!backlogKey) return;
    if (mode === 'native') this.lastNativeAttemptedKey = backlogKey;
  }

  /**
   * A pass that failed without being withdrawn: marked attempted, so the same
   * backlog is not reviewed again. Over a blocked window (ordinary turns
   * cannot run until it is reviewed) a `retryable` failure (no write in
   * doubt, not a local ceiling or proof refusal) is instead reassessed after
   * the decline backoff, at most NATIVE_BLOCKED_RETRY_LIMIT times per backlog.
   */
  private nativePassFailed(mode: ReviewMode, backlogKey: string | undefined, retryable: boolean): void {
    if (mode === 'native' && this.admissionPressureStands()) return; // episode owns all retries
    if (mode === 'native' && retryable && backlogKey?.startsWith(NATIVE_BLOCKED_KEY_PREFIX)) {
      const used = this.nativeBlockedRetry?.key === backlogKey ? this.nativeBlockedRetry.count : 0;
      if (used < NATIVE_BLOCKED_RETRY_LIMIT) {
        this.nativeBlockedRetry = { key: backlogKey, count: used + 1 };
        this.nativeDeclineRetryAt =
          this.now() + Math.min(NATIVE_DECLINE_RETRY_MAX_MS, NATIVE_DECLINE_RETRY_BASE_MS * 2 ** used);
        return;
      }
    }
    this.markAttempted(mode, backlogKey);
  }

  private executeReviewPass(
    mode: ReviewMode,
    ctx: StrategyContext,
    backlogKey?: string,
    native?: NativeReviewPassOptions,
    source?: NativeReviewSource,
    onStarted?: () => void,
    pressureRecovery = false,
    trigger: ReviewWriteTrigger = 'unknown',
  ): Promise<MemoryReviewOutcome | MemoryReviewFailure> {
    // A v1 pass's AF hold on ordinary starts: kept through its rounds, reads,
    // plan writes and the publication of its credit, released when the pass
    // settles; released at once on any exit that starts no pass. Whether a
    // wake it parked goes first is decided as the hold ends (v1HoldEnded,
    // on its signal), not here.
    const hold = native?.hold;
    let started = false;
    try {
      const run = this.startReviewPass(mode, ctx, backlogKey, native, source, pressureRecovery, trigger);
      started = run.started;
      // Told only once the pass has begun; a fault telling it changes nothing.
      if (started && onStarted) {
        try {
          onStarted();
        } catch {
          // Best effort.
        }
      }
      return started && hold ? run.promise.finally(() => hold.release()) : run.promise;
    } finally {
      if (!started) hold?.release();
    }
  }

  private startReviewPass(
    mode: ReviewMode,
    ctx: StrategyContext,
    backlogKey?: string,
    native?: NativeReviewPassOptions,
    source?: NativeReviewSource,
    pressureRecovery = false,
    trigger: ReviewWriteTrigger = 'unknown',
  ): { started: boolean; promise: Promise<MemoryReviewOutcome | MemoryReviewFailure> } {
    const notStarted = (promise: Promise<MemoryReviewOutcome | MemoryReviewFailure>) => ({ started: false, promise });
    if (this.activeReviewPromise) {
      return notStarted(this.activeReviewPromise);
    }
    const halted = this.coordinator.getUnreconciledWrite();
    if (halted) {
      return notStarted(Promise.resolve(this.reviewStopped(halted)));
    }
    if (this.coordinator.isStopped() || this.detached) {
      return notStarted(Promise.resolve({ ok: false, reason: 'Memory Review stopped during shutdown/detach', withdrawn: true }));
    }
    if (mode !== 'overflow' && this.coordinator.isHostQuiesced()) {
      return notStarted(Promise.resolve({ ok: false, reason: 'Memory Review skipped while host is quiesced', withdrawn: true }));
    }
    if (mode === 'native' && !native) {
      return notStarted(Promise.resolve({ ok: false, reason: 'Native Memory Review requires an assembled ordinary request' }));
    }
    this.assertStore();
    if (!ctx.membrane) {
      return notStarted(Promise.resolve({ ok: false, reason: 'no Membrane instance available for Memory Review' }));
    }

    const snap = {
      branch: this.branch!,
      anchor: this.state.anchor,
      reviewedThroughSequence: this.state.reviewedThroughSequence,
      activeGen: this.state.activeGeneration.gen,
      activeCoreSha256: this.state.activeGeneration.coreSha256,
      pendingGen: this.state.pendingGeneration?.gen ?? null,
      pendingCoreSha256: this.state.pendingGeneration?.coreSha256 ?? null,
      pendingSharedNoteId: this.state.pendingGeneration?.sharedNote?.id ?? null,
      pendingSharedNoteSha256: this.state.pendingGeneration?.sharedNote?.sha256 ?? null,
    };

    const estimateTokens = (m: StoredMessage) => ctx.messageStore.estimateTokens(m);
    // v1 window: an ordinary turn does not withdraw the pass (ordinary
    // selects are refused while it runs) and signed reasoning is eligible.
    // One opened without the hold (v1EarlyStartFraction) is the exception:
    // ordinary turns run beside it and withdraw it, as for any unheld pass.
    const v1 = mode === 'native' && native?.offeredBoundary === true;
    const yields = v1 && !native?.hold;
    // A native pass over a bounded source reviews exactly the rows its
    // request was assembled over: the frontier, its digest and its credit
    // stop at the source's end, and reviewed rows before it are not part of
    // the request. The window itself (anchor, stored rows) is untouched.
    const sourceStart = source?.startSequence ?? snap.anchor;
    const activeMessages = this.v1Rows(ctx.messageStore.getAll().filter(
      (m) => m.sequence >= sourceStart && (source === undefined || m.sequence <= source.endSequence),
    ));
    const initialUncertain = this.effectiveUncertainSequences(ctx.messageStore, activeMessages);

    // What the request exposes and what must stay valid are different spans.
    // The rows before a bounded source (already reviewed, still in the active
    // window) are not sent, named or credited by this pass, but its credit
    // extends a frontier that stands on them: every active row from the
    // anchor through the source's end must remain what it was, complete,
    // contiguous and neither held nor uncertain, exactly as a pass over the
    // whole window requires. Read from the store, never from the request.
    const activeAncestry = (): { maxSafeSequence: Sequence; sourceDigest: string } => {
      const rows = this.v1Rows(ctx.messageStore.getAll().filter((m) => m.sequence >= snap.anchor));
      return computeReviewPrefixDigest(
        rows,
        snap.anchor,
        snap.reviewedThroughSequence,
        estimateTokens,
        this.effectiveUncertainSequences(ctx.messageStore, rows),
        source!.endSequence,
        v1,
      );
    };
    let ancestryBase: { maxSafeSequence: Sequence; sourceDigest: string } | null = null;
    if (source) {
      ancestryBase = activeAncestry();
      if (ancestryBase.maxSafeSequence <= snap.reviewedThroughSequence) {
        // Held, uncertain or incomplete before the source already: nothing
        // this pass could be credited for, so nothing is sent.
        this.nativePassFailed(mode, backlogKey, true);
        return notStarted(Promise.resolve({
          ok: false,
          reason: 'Reviewed history before the Review source is held, uncertain or incomplete; pass not started',
        }));
      }
    }

    const revalidateStateIntegrity = (
      expectedMaxSafeSeq: Sequence,
      expectedSourceDigest: string,
      opts: { requireReviewClientOpen: boolean },
    ): ReviewPreWriteRevalidation => {
      if (this.detached || this.storageFault || !this.store) {
        return { ok: false, reason: 'Memory store detached or faulted during Review', withdrawn: true, code: 'store-detached' };
      }
      if (this.coordinator.isStopped()) {
        return { ok: false, reason: 'Bundle memory module stopped during Review', withdrawn: true, code: 'module-stopped' };
      }
      if (opts.requireReviewClientOpen && !this.coordinator.reviewMemory) {
        return { ok: false, reason: 'Bundle memory review client closed during Review', withdrawn: true, code: 'review-client-closed' };
      }
      if (this.coordinator.hasUnreconciledWrite()) {
        return { ok: false, reason: 'Unreconciled OKFy write latched during Review', code: 'write-latched' };
      }
      try {
        const branch = this.store.currentBranch();
        if (branch.name !== snap.branch || (native?.branch.id !== undefined && branch.id !== native.branch.id)) {
          return { ok: false, reason: 'Chronicle branch changed during Review', code: 'branch-changed' };
        }
      } catch (err) {
        return { ok: false, reason: `Chronicle store unreadable during Review: ${err}`, code: 'store-unreadable' };
      }
      if (!this.coordinator.refreshAndVerifyDna().ok) {
        return { ok: false, reason: 'Verified DNA unavailable during Review', code: 'dna-unavailable' };
      }
      if (
        this.state.anchor !== snap.anchor ||
        this.state.reviewedThroughSequence !== snap.reviewedThroughSequence ||
        this.state.activeGeneration.gen !== snap.activeGen ||
        this.state.activeGeneration.coreSha256 !== snap.activeCoreSha256 ||
        (this.state.pendingGeneration?.gen ?? null) !== snap.pendingGen ||
        (this.state.pendingGeneration?.coreSha256 ?? null) !== snap.pendingCoreSha256 ||
        (this.state.pendingGeneration?.sharedNote?.id ?? null) !== snap.pendingSharedNoteId ||
        (this.state.pendingGeneration?.sharedNote?.sha256 ?? null) !== snap.pendingSharedNoteSha256 ||
        this.coordinator.getActiveGeneration().gen !== snap.activeGen ||
        this.coordinator.getActiveGeneration().coreSha256 !== snap.activeCoreSha256 ||
        (this.coordinator.getPendingGeneration()?.gen ?? null) !== snap.pendingGen ||
        (this.coordinator.getPendingGeneration()?.coreSha256 ?? null) !== snap.pendingCoreSha256 ||
        (this.coordinator.getPendingGeneration()?.sharedNote?.id ?? null) !== snap.pendingSharedNoteId ||
        (this.coordinator.getPendingGeneration()?.sharedNote?.sha256 ?? null) !== snap.pendingSharedNoteSha256
      ) {
        return { ok: false, reason: 'Memory frontier or generation changed during Review (stale pass)', code: 'frontier-changed' };
      }
      let liveMessages: StoredMessage[];
      let liveUncertain: ReadonlySet<Sequence>;
      try {
        liveMessages = this.v1Rows(ctx.messageStore.getAll().filter((m) => m.sequence >= sourceStart));
        liveUncertain = this.effectiveUncertainSequences(ctx.messageStore, liveMessages);
      } catch (err) {
        return { ok: false, reason: `Chronicle store unreadable during Review: ${err}`, code: 'store-unreadable' };
      }
      const livePrefix = computeReviewPrefixDigest(
        liveMessages,
        snap.anchor,
        snap.reviewedThroughSequence,
        estimateTokens,
        liveUncertain,
        expectedMaxSafeSeq,
        v1,
      );
      if (
        livePrefix.maxSafeSequence !== expectedMaxSafeSeq ||
        livePrefix.sourceDigest !== expectedSourceDigest
      ) {
        return {
          ok: false,
          reason: 'Review source prefix changed, became held/uncertain, or lost contiguity during pass',
          code: livePrefix.maxSafeSequence !== expectedMaxSafeSeq ? 'prefix-frontier-moved' : 'prefix-content-changed',
        };
      }
      if (ancestryBase) {
        let ancestry: { maxSafeSequence: Sequence; sourceDigest: string };
        try {
          ancestry = activeAncestry();
        } catch (err) {
          return { ok: false, reason: `Chronicle store unreadable during Review: ${err}`, code: 'store-unreadable' };
        }
        if (
          ancestry.maxSafeSequence < expectedMaxSafeSeq ||
          ancestry.maxSafeSequence !== ancestryBase.maxSafeSequence ||
          ancestry.sourceDigest !== ancestryBase.sourceDigest
        ) {
          return {
            ok: false,
            reason:
              'Reviewed history before the Review source changed, became held/uncertain, or lost contiguity during pass ' +
              '(those rows were not part of this request)',
            code: 'ancestry-changed',
          };
        }
      }
      return { ok: true };
    };

    // New-work gate: enforced before dispatching an OKFy write and before crediting
    // a no-write pass. Includes host quiesce and module-stop holds unchanged.
    const revalidateNewWork = (
      expectedMaxSafeSeq: Sequence,
      expectedSourceDigest: string,
    ): ReviewPreWriteRevalidation => {
      if (this.detached || this.storageFault || !this.store) {
        return { ok: false, reason: 'Memory store detached or faulted during Review', withdrawn: true, code: 'store-detached' };
      }
      if (this.coordinator.isStopped()) {
        return { ok: false, reason: 'Bundle memory module stopped during Review', withdrawn: true, code: 'module-stopped' };
      }
      if (mode !== 'overflow' && this.coordinator.isHostQuiesced()) {
        return { ok: false, reason: `Host quiesced during ${mode} Review`, withdrawn: true, code: 'host-quiesced' };
      }
      return revalidateStateIntegrity(expectedMaxSafeSeq, expectedSourceDigest, { requireReviewClientOpen: false });
    };

    const holdEnded = (): boolean => native?.hold?.signal.aborted === true;
    const HOLD_ENDED: ReviewPreWriteRevalidation = {
      ok: false,
      reason: 'Native Memory Review withdrawn: its hold on ordinary starts ended (timeout or stop)',
      code: 'hold-ended',
      withdrawn: true,
    };

    // v1Snapshot: a turn held for room waits for the pass, but no longer than a pass may hold one (v1HoldTimeoutMs).
    // Asked before each round and read, not before the writes of a plan already decided. The held turn's own
    // recovery then takes the window through B.
    const heldTooLong = (): boolean => native?.snapshot === true && this.admissionPressure !== null &&
      this.v1Since(Date.parse(this.admissionPressure.startedAt)) >= (this.config.nativeReview.v1HoldTimeoutMs ?? DEFAULT_V1_HOLD_TIMEOUT_MS);

    // Ordinary priority for the native pass. Checked before every new effect
    // the pass would start: each further model round, each private read call,
    // dispatching each write of a plan, and crediting a no-write outcome. An ordinary turn
    // that became active (or parked on admission) withdraws the pass; nothing
    // is credited and the backlog is assessed again once the resident is idle.
    // Not checked when finalizing a write already dispatched (below): that is
    // the receipt of an effect in flight, not a new one.
    const revalidateNativeYield = (): ReviewPreWriteRevalidation => {
      if (mode !== 'native') return { ok: true };
      // v1: once AF's hold has ended (its timeout, stop), the parked wake may
      // start: the pass starts nothing more and anything still arriving
      // (a late round, a read already taken) is discarded.
      if (holdEnded()) return HOLD_ENDED;
      // v1Snapshot: an ordinary turn beside the pass does not end it, and a turn held for room waits for its end (tick).
      if ((!v1 || yields) && native?.snapshot !== true && this.coordinator.isTurnActiveOrParked()) {
        return { ok: false, reason: 'Native Memory Review withdrawn: an ordinary turn has priority', withdrawn: true, code: 'ordinary-priority' };
      }
      // Ordinary work that ran and stored something since the base was
      // assembled (e.g. a turn admitted while a round waited): never advance.
      let fenced: boolean;
      try {
        fenced = native?.fence !== undefined &&
          this.nativeFence(ctx, native.fenceThrough) !== native.fence;
      } catch {
        fenced = true;
      }
      return fenced
        ? { ok: false, reason: 'Native Memory Review withdrawn: ordinary work was stored since its request was assembled', withdrawn: true, code: 'fence-moved' }
        : { ok: true };
    };
    const revalidateNewEffect = (
      expectedMaxSafeSeq: Sequence,
      expectedSourceDigest: string,
    ): ReviewPreWriteRevalidation => {
      const yielded = revalidateNativeYield();
      return yielded.ok ? revalidateNewWork(expectedMaxSafeSeq, expectedSourceDigest) : yielded;
    };

    // Finalization gate for an already-dispatched OKFy write that returned a credible
    // native direct receipt: do not reject solely because the host entered quiesce
    // after write dispatch. All store ownership/branch, DNA, generation, prefix/holds,
    // uncertainty, storage/readability, detach/closed, and module-stop checks remain
    // enforced; module-stopped and teardown races are NOT assumed safe to finalize.
    // v1: not after AF's hold ended either. The write already dispatched is
    // not undone or replayed: its journal is kept and Review stops for
    // reconciliation (the caller's credit-not-finalized path).
    const revalidateConfirmedWriteFinalization = (
      expectedMaxSafeSeq: Sequence,
      expectedSourceDigest: string,
    ): ReviewPreWriteRevalidation =>
      holdEnded() ? HOLD_ENDED
        : revalidateStateIntegrity(expectedMaxSafeSeq, expectedSourceDigest, { requireReviewClientOpen: true });

    let preWriteValidated: { maxSafeSequence: Sequence; sourceDigest: string; writtenConceptId?: string } | null = null;

    // The first row of this pass's source, for the record of its writes: the first stored row after what a
    // credit or a gap already handled (the stretch a credit's timeline entry names, v1TimelineCredit).
    const sourceFirst = this.v1TimelineSpan(
      (this.state.v1Gaps ?? []).reduce((max, gap) => Math.max(max, gap.throughSequence), this.state.reviewedThroughSequence) + 1,
      Number.MAX_SAFE_INTEGER,
    ).first;
    let nativePassCode: NativeReviewPassCode = 'internal-failure';
    const passOrdinal = mode === 'native' ? ++this.nativePassOrdinal : 0;
    let nativePassStage: NativeReviewPassStage = { pass: passOrdinal };
    this.activeReviewMode = mode;
    this.activeReviewV1 = v1;
    this.activeReviewHold = native?.hold ?? null;
    this.activeReviewYields = yields;
    this.coordinator.setReviewInFlight(true);
    const startedAt = this.now();
    const run = runMemoryReview(this.coordinator, {
      messages: activeMessages,
      reviewedThroughSequence: snap.reviewedThroughSequence,
      anchor: snap.anchor,
      membrane: ctx.membrane,
      model: this.model,
      estimateTokens,
      uncertainSequences: initialUncertain,
      writeOrigin: { trigger, ...(sourceFirst !== null ? { fromSequence: sourceFirst } : {}) },
      ...(this.config.nativeReview.v1TimelineFiles && !this.v1TimelineOff ? { timelineFile: { session: this.v1TimelineSession(), branch: this.branch ?? '' } } : {}),
      revalidateBeforeRead: (maxSeq, digest) => heldTooLong()
        ? { ok: false, reason: 'Native Memory Review withdrawn: a held turn has waited for it as long as a pass may hold one',
            code: 'hold-ended', withdrawn: true }
        : revalidateNewEffect(maxSeq, digest),
      ...(native ? {
        native,
        writeJournal: { save: (journal: ReviewWriteJournal | null) => this.saveReviewWriteJournal(journal) },
      } : {}),
      revalidateBeforeWrite: (maxSeq, digest, writtenConceptId) => {
        const res = revalidateNewEffect(maxSeq, digest);
        if (res.ok) {
          preWriteValidated = { maxSafeSequence: maxSeq, sourceDigest: digest, writtenConceptId };
        }
        return res;
      },
    }).then((settled): MemoryReviewOutcome | MemoryReviewFailure => {
      // v1: a round cut off because AF's hold ended (its stream cancelled)
      // is a withdrawal, not a failed pass; a write outcome keeps its own report.
      const outcome = !settled.ok && !settled.withdrawn && settled.writeOutcome === undefined && holdEnded()
        ? { ...settled, withdrawn: true as const }
        : settled;
      if (mode === 'native' && (outcome.ok || !outcome.withdrawn)) this.nativeWithdrawStreak = 0;
      if (mode === 'native') {
        nativePassStage = {
          pass: passOrdinal,
          ...(!outcome.ok && outcome.nativeFailureDetail ? { detail: outcome.nativeFailureDetail } : {}),
          ...(!outcome.ok && outcome.nativeFailureRound ? { round: outcome.nativeFailureRound } : {}),
          ...(!outcome.ok && outcome.nativeFailureCause ? { cause: outcome.nativeFailureCause } : {}),
          ...(outcome.nativeCorrection ? { correction: outcome.nativeCorrection } : {}),
          ...(outcome.ok && outcome.incompleteEvidence ? { truncatedReads: outcome.incompleteEvidence.truncatedReads } : {}),
        };
      }
      if (!outcome.ok) {
        if (mode === 'native') {
          nativePassCode = outcome.withdrawn ? 'withdrawn'
            : outcome.nativeBudgetStop ? 'round-exceeds-ceiling'
            : outcome.nativeCreditWithheld ? 'credit-unproven'
            : outcome.writeOutcome === 'unknown' ? 'write-unconfirmed'
            : outcome.writeOutcome === 'partial' ? 'write-incomplete'
            : outcome.nativeFailureCode ?? 'pass-failed';
          // A plan whose write record could not be saved before its first
          // dispatch sent nothing, but left this strategy in a storage fault
          // that refuses every later pass: reported as that, not as a plan
          // refusal that newer history would make eligible again.
          if (nativePassCode === 'plan-write-preflight-failed' && this.storageFault) nativePassCode = 'persistence-failed';
        }
        if (outcome.nativeBudgetStop) this.nativeAlertCode = 'round-exceeds-ceiling';
        if (outcome.nativeCreditWithheld) {
          this.nativeAlert('credit-unproven', NATIVE_CREDIT_UNPROVEN_REASON, {
            ...outcome.nativeCreditWithheld,
            reviewedThroughSequence: this.state.reviewedThroughSequence,
          });
        }
        if (mode !== 'overflow' && !outcome.withdrawn && !this.coordinator.hasUnreconciledWrite()) {
          this.nativePassFailed(
            mode,
            backlogKey,
            outcome.writeOutcome !== 'unknown' && !outcome.nativeBudgetStop && !outcome.nativeCreditWithheld,
          );
        }
        if (mode === 'native' && outcome.withdrawn) this.scheduleNativeReassessment();
        return outcome;
      }

      const hasConfirmedWriteReceipt =
        typeof outcome.gitCommit === 'string' &&
        /^[0-9a-f]{40,64}$/.test(outcome.gitCommit) &&
        outcome.pendingGeneration !== null &&
        outcome.pendingGeneration.gitCommit === outcome.gitCommit &&
        typeof preWriteValidated?.writtenConceptId === 'string';

      const creditCheck =
        preWriteValidated && preWriteValidated.maxSafeSequence === outcome.reviewedThroughSequence
          ? hasConfirmedWriteReceipt
            ? revalidateConfirmedWriteFinalization(outcome.reviewedThroughSequence, preWriteValidated.sourceDigest)
            : outcome.gitCommit === null
              // No write dispatched: crediting is a new effect, so priority applies.
              ? revalidateNewEffect(outcome.reviewedThroughSequence, preWriteValidated.sourceDigest)
              // A dispatched write without a confirmed receipt: finalization of
              // an effect in flight; priority does not withdraw it.
              : revalidateNewWork(outcome.reviewedThroughSequence, preWriteValidated.sourceDigest)
          : { ok: false, reason: 'missing review source digest for credit revalidation', code: 'credit-source-missing' };
      if (!creditCheck.ok) {
        nativePassCode = creditCheck.withdrawn ? 'withdrawn' : 'credit-revalidation-refused';
        if (mode === 'native' && !creditCheck.withdrawn && creditCheck.code) {
          nativePassStage = { ...nativePassStage, detail: creditCheck.code };
        }
        if (outcome.gitCommit !== null) {
          const durable = this.blockReviewWriteJournal('credit-not-finalized');
          const haltedWrite = this.coordinator.recordUnreconciledWrite({
            conceptId: preWriteValidated?.writtenConceptId ?? 'unknown',
            reviewedThroughSequence: snap.reviewedThroughSequence,
            anchor: snap.anchor,
            ...(durable ? { durable, cause: 'credit-not-finalized' as const } : {}),
          });
          return {
            ok: false,
            reason: creditCheck.reason ?? 'stale pass after OKFy write',
            writeOutcome: 'unknown',
            conceptId: haltedWrite.conceptId,
          };
        }
        if (mode !== 'overflow' && !creditCheck.withdrawn) {
          this.nativePassFailed(mode, backlogKey, true);
        }
        if (mode === 'native' && creditCheck.withdrawn) this.scheduleNativeReassessment();
        return {
          ok: false,
          reason: creditCheck.reason ?? 'stale pass before credit',
          revalidationCode: creditCheck.code ?? 'credit-source-missing',
          ...(creditCheck.withdrawn ? { withdrawn: true } : {}),
        };
      }

      this.assertStore();
      const prevState = this.state;
      // If a v1 pressure episode stands, update its confirmedEffects in this
      // same atomic state write so a crash after credit never loses or
      // miscounts confirmed writes. A non-pressure credit (or an outcome with
      // no confirmedWrites) drops confirmedEffects so the episode reports
      // unknown rather than guessing.
      const pressure = this.admissionPressure;
      let nextPressureEffects: PersistedV1ConfirmedEffects | undefined;
      let pressureUpdate: { v1Pressure?: PersistedV1Pressure | null } = {};
      if (pressure) {
        if (pressureRecovery && pressure.confirmedEffects && outcome.confirmedWrites) {
          nextPressureEffects = {
            creditedPasses: pressure.confirmedEffects.creditedPasses + 1,
            notesCreated: pressure.confirmedEffects.notesCreated + outcome.confirmedWrites.notesCreated,
            notesUpdated: pressure.confirmedEffects.notesUpdated + outcome.confirmedWrites.notesUpdated,
            coreCreated: pressure.confirmedEffects.coreCreated + outcome.confirmedWrites.coreCreated,
            coreUpdated: pressure.confirmedEffects.coreUpdated + outcome.confirmedWrites.coreUpdated,
          };
          if (prevState.v1Pressure) {
            pressureUpdate = {
              v1Pressure: { ...prevState.v1Pressure, confirmedEffects: { ...nextPressureEffects } },
            };
          }
        } else if (prevState.v1Pressure?.confirmedEffects !== undefined) {
          const { confirmedEffects: _dropped, ...rest } = prevState.v1Pressure;
          pressureUpdate = { v1Pressure: rest };
        }
      }
      // One state write credits the plan and removes its journal together.
      // A v1 window pass's owed move is saved in the same write (v1AutoStart),
      // so a restart before the next ordinary select does not lose it.
      // nativeReview.v1Timeline: the credited stretch's entry is owed by this same write.
      const move = this.v1MoveAtCredit(outcome, native?.snapshot === true);
      this.state = this.withV1Timeline({
        ...withWriteJournal(prevState, null),
        ...pressureUpdate,
        reviewedThroughSequence: outcome.reviewedThroughSequence,
        pendingGeneration: outcome.pendingGeneration,
        // nativeReview.v1Handoff: the pass's handoff rides with the move, for the window that move opens.
        ...(v1 && this.v1Auto ? { v1WindowMove: move, ...this.v1RecordsAtCredit(prevState, outcome, move.handoff) } : {}),
        // nativeReview.v1HandoffWake: the wake of that move is owed by the same write.
        ...this.v1HandoffWakeAtCredit(v1 === true && this.v1Auto && !native?.newTopic, outcome.handoff, outcome.reviewedThroughSequence, outcome.needWake === true,
          yields),
        v1NewTopic: undefined,
      }, this.v1TimelineCredit(prevState, outcome));
      try {
        this.persistState();
      } catch (err) {
        nativePassCode = 'persistence-failed';
        if (mode === 'native') this.state = prevState;
        if (outcome.gitCommit !== null) {
          const durable = prevState.reviewWriteJournal != null;
          const haltedWrite = this.coordinator.recordUnreconciledWrite({
            conceptId: preWriteValidated?.writtenConceptId ?? 'unknown',
            reviewedThroughSequence: prevState.reviewedThroughSequence,
            anchor: prevState.anchor,
            ...(durable ? { durable, cause: 'credit-not-finalized' as const } : {}),
          });
          return {
            ok: false as const,
            reason: String(err),
            writeOutcome: 'unknown' as const,
            conceptId: haltedWrite.conceptId,
          };
        }
        throw err;
      }
      this.v1TimelinePageMissing = outcome.timelinePageMissing;
      this.flushV1Timeline();
      // v1HandoffWake "hint": what the Review said of this handoff, as a fixed label (nothing of its text).
      if (this.config.nativeReview.v1HandoffWake === 'hint' && v1 === true && this.v1Auto && outcome.handoff !== undefined) {
        console.error(`[bundle-memory] v1 handoff wake hint (through=${outcome.reviewedThroughSequence}): ${outcome.needWake === true ? 'yes' : 'no'}`);
      }
      if (pressure) {
        pressure.confirmedEffects = nextPressureEffects;
      }
      this.coordinator.setPendingGeneration(outcome.pendingGeneration);
      this.lastNativeAttemptedKey = null;
      this.nativeBlockedRetry = null;
      if (v1) this.v1WindowBoundary = outcome.reviewedThroughSequence;
      if (native?.recordOnly) this.v1Tidy = { trigger, tries: 0, failed: 0, notBefore: 0 };
      // v1Snapshot: a turn alive now began on the window as it is, and ends on it.
      if (v1) this.v1MoveTurnAlive = native?.snapshot === true && this.coordinator.isTurnActiveOrParked();
      if (mode === 'native') {
        nativePassCode = 'credited';
        this.clearNativeAlert(`Native Memory Review completed through sequence ${outcome.reviewedThroughSequence}`);
      }
      return outcome;
    }).catch((err): MemoryReviewFailure => {
      if (err instanceof CompressionWithdrawn) {
        if (nativePassCode === 'internal-failure') nativePassCode = 'withdrawn';
        return { ok: false, reason: err.message, withdrawn: true, withdrawnError: err };
      }
      if (mode !== 'overflow' && !this.coordinator.hasUnreconciledWrite()) {
        this.markAttempted(mode, backlogKey);
      }
      return { ok: false, reason: String(err) };
    }).then((outcome) => {
      this.sayReviewEnded(trigger, outcome.ok ? { end: 'reviewed', throughSequence: outcome.reviewedThroughSequence }
        : { end: 'waiting', reviewedThroughSequence: this.state.reviewedThroughSequence,
            code: mode === 'native' ? nativePassCode : outcome.withdrawn ? 'withdrawn' : 'pass-failed' }, reviewFiguresText(outcome.figures, this.now() - startedAt));
      return outcome;
    }).finally(() => {
      this.coordinator.setReviewInFlight(false);
      this.activeReviewPromise = null;
      this.activeReviewMode = null;
      this.activeReviewV1 = false;
      this.activeReviewHold = null;
      this.activeReviewYields = false;
      // A yielding pass that ended beside a pressure episode without
      // credit leaves no reassessment delay behind: the
      // episode's recovery starts at the next tick, on its own bounded attempts.
      if (yields && this.admissionPressure) this.nativeDeclineRetryAt = null;
      if (mode === 'native') this.coordinator.recordNativeReviewPass(nativePassCode, pressureRecovery, nativePassStage, trigger);
      void this.releasePublications();
    });

    this.activeReviewPromise = run;
    return { started: true, promise: run };
  }

  /**
   * nativeReview.v1Snapshot: a round of the pass is sent only while no ordinary turn is alive (the
   * framework withdraws one sent beside a turn, before its transport). Returns once none is alive,
   * looking again every V1_SNAPSHOT_TURN_POLL_MS, or at once when the pass is to stop anyway (a stop, a
   * detach, a storage fault, a quiesced Host): the round's own checks, made right
   * after, say so. After V1_SNAPSHOT_TURN_WAIT_MAX_MS it returns too, and the round is tried as it is.
   * It ends no turn and asks the framework for nothing.
   */
  private async v1SnapshotQuiet(ended?: AbortSignal): Promise<void> {
    const since = this.now();
    while (this.coordinator.isTurnActiveOrParked()) {
      if (ended?.aborted || this.detached || this.storageFault || this.coordinator.isStopped() || this.coordinator.isHostQuiesced()) return;
      if (this.v1Since(since) >= V1_SNAPSHOT_TURN_WAIT_MAX_MS) return;
      await new Promise<void>((resolve) => setTimeout(resolve, V1_SNAPSHOT_TURN_POLL_MS));
    }
  }

  /**
   * nativeReview.v1SnapshotBeside: the framework refused a round of the pass at admission, before its
   * transport, for `reason`. Waits V1_BESIDE_DEFER_WAIT_MS and returns true: the same round may then be
   * tried again, after the round's own checks (they end the pass on a stop, a detach, a storage fault,
   * a quiesced Host or a changed cut). Returns false, without waiting, when the
   * pass has already waited V1_SNAPSHOT_TURN_WAIT_MAX_MS over such refusals: the refusal then ends the
   * pass withdrawn. It ends no turn and asks the framework for nothing. The log line is the fixed
   * reason, once per change of it.
   */
  private async v1BesideDeferred(wait: V1BesideWait, reason: PrivateRoundDeferralReason): Promise<boolean> {
    if (wait.waitedMs >= V1_SNAPSHOT_TURN_WAIT_MAX_MS) return false;
    if (wait.reason !== reason) {
      wait.reason = reason;
      console.error(`[bundle-memory] v1 Review round deferred before transport: ${reason}`);
    }
    const from = this.now();
    await new Promise<void>((resolve) => setTimeout(resolve, V1_BESIDE_DEFER_WAIT_MS));
    wait.waitedMs += Math.max(0, this.now() - from);
    return true;
  }

  /** A held turn or a detach has priority: end the model round in flight of a late Review, or of step 2 of an Idle Review (never a write). */
  private v1LateYield(): void {
    if (this.v1LateAbort && !this.v1LateWriting) this.v1LateAbort.abort();
  }

  /** nativeReview.v1GapReview: how the last late Review of this process ended, and the gaps it will not try again. Codes and numbers only. */
  getV1LateReviewStatus(): V1LateReviewStatus {
    const tried = [...this.v1LateTried.values()].filter((ordinal): ordinal is number => ordinal !== undefined);
    return { last: this.v1LateLast ? { ...this.v1LateLast } : null, tried: tried.sort((a, b) => a - b) };
  }

  /**
   * nativeReview.v1GapReview: the timeline as the late Review reads it: what is stored, and what the state
   * still owes it. Entries are never changed and each takes the next number, so the list is read again only
   * when that number moved.
   */
  private v1LateEntries(): V1TimelineEntry[] {
    const next = this.state.v1Timeline?.next ?? 0;
    if (this.v1LateEntriesCache?.next === next) return this.v1LateEntriesCache.entries;
    const stored = this.getV1Timeline();
    const entries = [...stored, ...(this.state.v1Timeline?.owed ?? []).filter((entry) => entry.ordinal >= stored.length)];
    this.v1LateEntriesCache = { next, entries };
    return entries;
  }

  /**
   * The stretch a late pass would take now, or null. First, with v1Handoff, the oldest stretch without a complete
   * Timeline record before the window (v1Outstanding), whatever v1GapReview says: while it has a short try left nothing
   * else is taken. Then a gap (v1LateGapDue). Only when no Review runs, no pressure episode stands and no write awaits
   * reconciliation. The Host waits for no idle time and for no ordinary turn; when the tick that asks comes is the
   * framework's (none while the resident's provider request is in flight). One answer for readiness (AF ticks only a
   * strategy with work) and for the start.
   */
  private v1LateDue(ctx: StrategyContext): V1LateTarget | null {
    if (this.endingTopic) return null;
    const cfg = this.config.nativeReview;
    const background = cfg.v1GapReview === true && cfg.v1Timeline === true;
    if ((!background && !this.v1Continuous) ) return null;
    if (this.activeReviewPromise || this.detached || this.storageFault || !this.store) return null;
    if (this.coordinator.isStopped() || this.coordinator.isHostQuiesced() || this.coordinator.hasUnreconciledWrite()) return null;
    if (this.admissionPressure || !this.coordinator.config.readBeforeWrite.enabled) return null;
    if (this.v1Waits(this.v1LateNotBefore, V1_LATE_REQUEST_PAUSE_MS)) return null;
    try {
      const stretch = this.v1Outstanding(ctx);
      if (stretch && this.v1RecoveryHolds(stretch)) {
        return this.v1RecoveryStanding(stretch) === 'due' ? this.v1RecoveryTarget(stretch) : null;
      }
      return this.v1LateGapDue(ctx, stretch);
    } catch {
      return null;
    }
  }

  private v1RecoveryTarget(stretch: OutstandingStretch): V1LateTarget {
    const { need, fromSequence, throughSequence, preceding, entry } = stretch;
    return { need, fromSequence, throughSequence, preceding, recovery: stretch,
      ...(entry !== undefined ? { ordinal: entry } : {}), inTimeline: entry !== undefined };
  }

  /**
   * The gap to review, earliest due first: any open gap with v1GapReview; with v1Handoff alone the stretch the recovery
   * stands at, what follows it, and gaps already tried (their long retries). `outstanding`: that stretch. While it has a
   * short try left, nothing from it on is taken. Else what follows is taken with the last complete record before it and
   * the range after that named as unreviewed. Where the record before a gap is missing and can still be written, that
   * comes first.
   */
  private v1LateGapDue(ctx: StrategyContext, outstanding: OutstandingStretch | null): V1LateTarget | null {
    // A timeline that cannot be written now is no reason to wait: the account closes the gap, and the entry is owed.
    if (this.v1TimelineOff) return null;
    const cfg = this.config.nativeReview;
    const background = cfg.v1GapReview === true && cfg.v1Timeline === true;
    const now = this.now();
    const holds = outstanding !== null && this.v1RecoveryHolds(outstanding);
    // With v1Handoff alone: what the recovery stands at, what follows it once it no longer waits, and tried gaps.
    const tried = (gap: V1OpenGap): boolean => {
      const account = this.v1GapAccount(gap.throughSequence);
      return account !== undefined && gapFailed(account);
    };
    const recovers = (gap: V1OpenGap): boolean => tried(gap) ||
      (outstanding !== null && (gap.throughSequence === outstanding.throughSequence || (!holds && gap.fromSequence > outstanding.fromSequence)));
    const open: Array<{ gap: V1OpenGap; dueAt: number; long: boolean }> = [];
    for (const gap of this.v1OpenGaps()) {
      if (!background && !recovers(gap)) continue;
      const { held, long, dueAt, refused } = this.v1GapRetry(gap);
      if (held !== null) this.v1SayGapHeld(this.v1GapName(gap), held);
      else if (dueAt > now) continue;
      else {
        const forbidden = refused();
        if (forbidden) this.v1SayGapHeld(this.v1GapName(gap), forbidden);
        else open.push({ gap, dueAt, long });
      }
    }
    open.sort((a, b) => a.dueAt - b.dueAt || a.gap.fromSequence - b.gap.fromSequence);
    let waiting = false;
    for (const { gap, long } of open) {
      const target: V1LateTarget = { need: 'review', ...(gap.ordinal !== undefined ? { ordinal: gap.ordinal } : {}),
        inTimeline: gap.ordinal !== undefined, fromSequence: gap.fromSequence, throughSequence: gap.throughSequence,
        ...(long ? { long: true as const } : {}) };
      if (!this.v1Continuous) return target;
      if (holds && gap.fromSequence >= outstanding.fromSequence) continue;
      const before = this.v1BeforeRow(ctx, gap.fromSequence);
      const preceding = precedingTimeline(before);
      if (preceding.kind !== 'missing') return { ...target, preceding };
      const chain = outstandingChain(before);
      const oldest = chain[0];
      if (!oldest) continue;
      const first = this.v1InWindow(ctx, oldest);
      if (!this.v1RecoveryHolds(first)) {
        return { ...target, preceding: { ...oldest.preceding, unreviewed: missingRanges(chain, preceding.beforeSequence) } };
      }
      // A record that can still be written comes before its gap; only the first such one is started.
      if (first.need !== 'record' || waiting) continue;
      if (this.v1RecoveryStanding(first) === 'due') return this.v1RecoveryTarget(first);
      waiting = true;
    }
    return null;
  }

  /** v1IdleReview.fold with a timeline that takes pages: an Idle Review is two passes, one that records and one that tidies. */
  private get v1Tidies(): boolean {
    return this.config.nativeReview.v1IdleReview?.fold === true && this.config.nativeReview.v1TimelineFiles === true && !this.v1TimelineOff;
  }

  /** The page of the last credited Review, where that was an Idle Review and its record is still open. */
  private v1OpenIdleRecord(): string | undefined {
    try {
      const last = this.v1LateEntries().filter((entry): entry is V1TimelineCredited =>
        entry.kind === 'credited' && !entry.late && !entry.recovered).at(-1);
      const page = timelinePageOf(last?.writes);
      if (page === undefined || !isIdleTimelinePage(page)) return undefined;
      return timelineFoldState(this.coordinator.store.conceptFrontmatter(page) ?? '') === 'unfolded' ? page : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Whether step 2 of an Idle Review can start now: step 1 was credited and step 2 is not done. A process that has not
   * looked yet finds it owed where the record of the last Idle Review is still open (v1OpenIdleRecord) and no step 2 of
   * it ran to its end (v1Tidied). Not while an ordinary turn is alive or held; whether there is work, startV1Tidy asks the bundle.
   */
  private v1TidyDue(ctx: StrategyContext): boolean {
    if (this.endingTopic) return false;
    if (!this.v1Tidies || this.v1Tidy === null) return false;
    if (this.activeReviewPromise || this.nativeAssessmentOwner || this.detached || this.storageFault || !this.store || !ctx.membrane) return false;
    if (this.coordinator.isStopped() || this.coordinator.isHostQuiesced() || this.coordinator.hasUnreconciledWrite() ||
        this.coordinator.isTurnActiveOrParked() || !this.coordinator.isDnaVerified()) return false;
    // A held turn first, and a wake that a Review's hold parked.
    if (this.admissionPressure || this.v1YieldToOrdinary) return false;
    if (this.v1Tidy === undefined) {
      const open = this.v1OpenIdleRecord();
      this.v1Tidy = open !== undefined && open !== this.state.v1Tidied ? { trigger: 'quiet', tries: 0, failed: 0, notBefore: 0 } : null;
    }
    return this.v1Tidy !== null && !this.v1Waits(this.v1Tidy.notBefore, NATIVE_DECLINE_RETRY_MAX_MS);
  }

  /** Step 2 over the open record has used up its tries: kept, so that neither a restart nor another credit pays for them again. */
  private endV1Tidy(): void {
    const prev = this.state;
    const v1Tidied = this.v1OpenIdleRecord();
    if (v1Tidied === undefined || v1Tidied === prev.v1Tidied) return;
    this.state = { ...prev, v1Tidied };
    try {
      this.persistState();
    } catch (err) {
      this.state = prev;
      console.warn('[bundle-memory] that step 2 of an Idle Review has ended could not be stored:', err);
    }
  }

  /**
   * v1IdleReview.fold, step 2 of an Idle Review: one pass that tidies the notes by the Host's task list, on the state, the
   * core and the notes as step 1 left them. It opens the resident's request anew, which is the one step 1 was sent with
   * unless a turn came between. False: nothing to tidy, and no request was made.
   *
   * - It reviews no message: the frontier, the window, the timeline and what step 1 stored stay as they are whatever
   *   becomes of it. Its own plan is written and recorded by itself.
   * - Ordinary turns run beside it on the unchanged window, which moves after it. Only a held turn (the window is over its
   *   room) ends it, before its first write; the window then moves, and step 2 is tried again in the new one.
   * - One that failed is tried again after a growing pause, as often as a Pressure Review. After that its work waits for the
   *   next Idle Review, whose task list holds it.
   */
  private async startV1Tidy(ctx: StrategyContext): Promise<boolean> {
    if (this.coordinator.publications) await this.releasePublications();
    const owner = this.v1TidyDue(ctx) ? this.reserveNativeAssessment() : null;
    const owed = this.v1Tidy;
    if (!owner || !owed) return false;
    const label = `${reviewLabel(owed.trigger)}, step 2`;
    const startedAt = this.now();
    const again = (code: string, failed: boolean, figures?: ReviewFigures): void => {
      owed.tries++;
      if (failed) owed.failed++;
      owed.notBefore = this.now() + this.v1RetryPause(owed.tries);
      const spent = owed.failed >= this.v1PressureMaxAttempts;
      if (spent) {
        this.v1Tidy = null;
        this.endV1Tidy();
      }
      console.warn(`[bundle-memory] ${label} ended: notes not tidied (${code}); ` +
        (spent ? 'the next Idle Review goes on with them' : 'tried again later') + reviewFiguresText(figures, this.now() - startedAt));
    };
    const abort = new AbortController();
    let run: Promise<MemoryReviewOutcome | MemoryReviewFailure>;
    try {
      const tasks = await idleFoldTaskPlan(this.coordinator, this.idleScanSink());
      if (tasks && !hasIdleWork(tasks, this.coordinator.reviewMemory?.publications !== undefined)) {
        this.v1Tidy = null;
        return false;
      }
      // From before the request is assembled: one that a turn came beside is not used with another core.
      const gate = this.besideGate('step 2 of an Idle Review', abort.signal);
      const pass = tasks ? await this.openV1Tidy(ctx, tasks, abort.signal) : 'task-list-unavailable';
      if (typeof pass === 'string') {
        again(pass, false);
        return true;
      }
      this.v1LateAbort = abort;
      this.v1LateWriting = false;
      this.activeReviewMode = 'native';
      this.activeReviewV1 = false;
      this.activeReviewHold = null;
      this.activeReviewYields = true;
      this.coordinator.setReviewInFlight(true);
      run = this.runV1Tidy(ctx, pass, gate, owed.trigger).then((outcome) => {
        if (!outcome.ok) {
          const withdrawn = outcome.withdrawn === true || abort.signal.aborted;
          // Which page, and how: the code alone does not say what to look at.
          if (outcome.nativeFailureDetail === 'patch-refused' || outcome.nativeFailureDetail === 'note-too-large') console.warn(`[bundle-memory] ${label}: ${outcome.reason}`);
          again(outcome.revalidationCode ?? (withdrawn ? 'withdrawn' : outcome.nativeBudgetStop ? 'round-exceeds-ceiling'
            : outcome.nativeFailureCode ? withStageDetail(outcome.nativeFailureCode, outcome.nativeFailureDetail) : 'pass-failed'), !withdrawn, outcome.figures);
          return outcome;
        }
        this.v1Tidy = null;
        const writes = Object.entries(outcome.confirmedWrites ?? {}).filter(([, count]) => count > 0).map(([what, count]) => `${what} ${count}`);
        console.log(`[bundle-memory] ${label} ended: ${writes.length > 0 ? writes.join(', ') : 'nothing needed a change'}.${reviewFiguresText(outcome.figures, this.now() - startedAt)}`);
        return outcome;
      }).catch((err): MemoryReviewFailure => {
        again('internal-failure', true);
        return { ok: false, reason: String(err) };
      }).finally(() => {
        this.coordinator.setReviewInFlight(false);
        this.activeReviewPromise = null;
        this.activeReviewMode = null;
        this.activeReviewYields = false;
        this.v1LateAbort = null;
        this.v1LateWriting = false;
        // A turn alive now began on the window as it is, and ends on it (as at a credit, v1Snapshot).
        if (this.v1WindowBoundary !== null && this.coordinator.isTurnActiveOrParked()) this.v1MoveTurnAlive = true;
        void this.releasePublications();
      });
      this.activeReviewPromise = run;
    } catch {
      again('assembly-failed', false);
      return true;
    } finally {
      this.releaseNativeAssessment(owner);
    }
    await run;
    return true;
  }

  /** The pass of step 2: the resident's own request, assembled once and without a hold, or the fixed code of why there is none now. */
  private async openV1Tidy(ctx: StrategyContext, tasks: IdleFoldTaskPlan, ended: AbortSignal): Promise<NativeReviewPassOptions | string> {
    const cfg = this.config.nativeReview;
    const open = this.coordinator.privateMainRoundOpener;
    if (!open) return 'shared-round-unavailable';
    const configuredLimitTokens = this.coordinator.getConfiguredContextLimitTokens();
    const ceiling = this.nativeCeiling(configuredLimitTokens);
    if (!ceiling.ok) return ceiling.code;
    const opening = await this.openNativeRound(open, null, cfg.v1SnapshotBeside === true ? { besideOrdinaryTurn: true } : undefined);
    if (!opening.ok) return 'shared-round-declined';
    if (!isPrivateAttemptViewSupported(opening.transport)) return 'private-view-unsupported';
    const prefix = opening.base;
    const measure = this.v1Measure(ctx.messageStore);
    const outputReserveTokens = effectiveNativeOutputReserveTokens(cfg.outputReserveTokens, prefix.config?.maxTokens);
    if (measure(prefix).tokens + cfg.suffixReserveTokens + cfg.lookupReserveTokens + outputReserveTokens > ceiling.ceilingTokens) {
      return 'start-exceeds-ceiling';
    }
    // A held turn ends the round in flight: the framework cancels the stream of a consumer that has ended.
    const { complete } = opening;
    const compaction = this.nativeFoldFor(cfg, !complete ? opening
      : { ...opening, complete: (request, options) => complete.call(opening, request, { ...options, signal: ended }) }, prefix, configuredLimitTokens);
    const wait: V1BesideWait = { waitedMs: 0, reason: null };
    const branchId: unknown = this.store!.currentBranch().id;
    const record = this.v1OpenIdleRecord();
    return {
      prefix,
      sendRound: (tail, consume) => opening.send(tail, (stream) => untilAborted(consume(stream), ended, 'Memory Review withdrawn: a held turn has priority')),
      ...(compaction ? { compaction } : {}),
      ceiling,
      outputReserveTokens,
      estimateRequestTokens: (request) => measure(request).tokens,
      branch: { name: this.branch!, ...(typeof branchId === 'string' ? { id: branchId } : {}) },
      snapshot: true,
      ...(opening.beside === true ? { deferredRound: (reason: PrivateRoundDeferralReason) => this.v1BesideDeferred(wait, reason) }
        : { beforeRound: () => this.v1SnapshotQuiet(ended) }),
      idleReview: cfg.v1IdleReview!,
      tidy: { tasks, ...(record !== undefined ? { record } : {}) },
    };
  }

  /** Step 2 itself: its rounds, its writes, and one state write that ends its journal and keeps the generation the writes made. */
  private async runV1Tidy(
    ctx: StrategyContext, native: NativeReviewPassOptions, gate: (priority: boolean) => ReviewPreWriteRevalidation, trigger: ReviewWriteTrigger,
  ): Promise<MemoryReviewOutcome | MemoryReviewFailure> {
    let written: string | undefined;
    // From its first write on the plan is finished: a turn no longer withdraws it.
    const begins = (conceptId: string | undefined): ReviewPreWriteRevalidation => {
      const res = gate(!this.v1LateWriting);
      if (res.ok && conceptId !== undefined) {
        this.v1LateWriting = true;
        written = conceptId;
      }
      return res;
    };
    const outcome = await runMemoryReview(this.coordinator, {
      messages: [],
      reviewedThroughSequence: this.state.reviewedThroughSequence,
      anchor: this.state.anchor,
      membrane: ctx.membrane!,
      model: this.model,
      estimateTokens: (row) => ctx.messageStore.estimateTokens(row),
      native,
      revalidateBeforeRead: () => gate(true),
      // Over Git publication the first write is sent only at the dispatch of the whole plan.
      revalidateBeforeWrite: (_maxSeq, _digest, conceptId) => begins(this.coordinator.reviewMemory?.publications ? undefined : conceptId),
      revalidateAtDispatch: (_maxSeq, _digest, conceptId) => begins(conceptId),
      writeJournal: { save: (journal) => this.saveReviewWriteJournal(journal) },
      // It is about no row, but its commits must say so: one without rows would make the history prove nothing of any gap
      // around it (BundleStore.gapHistory), and its plan in doubt would hold every gap. The last credited row is in none.
      writeOrigin: { trigger, fromSequence: this.state.reviewedThroughSequence, throughSequence: this.state.reviewedThroughSequence },
    });
    if (!outcome.ok) return outcome;
    const prev = this.state;
    // Written but not recorded: as for any Review, the journal is kept and Review stops for reconciliation.
    const held = (reason: string, durable: boolean): MemoryReviewFailure => {
      const halted = this.coordinator.recordUnreconciledWrite({
        conceptId: written ?? 'unknown',
        reviewedThroughSequence: prev.reviewedThroughSequence,
        anchor: prev.anchor,
        ...(durable ? { durable, cause: 'credit-not-finalized' as const } : {}),
      });
      return { ok: false, reason, writeOutcome: 'unknown', conceptId: halted.conceptId };
    };
    const check = gate(false);
    if (!check.ok) {
      if (outcome.gitCommit !== null) return held(check.reason ?? 'stale pass after OKFy write', this.blockReviewWriteJournal('credit-not-finalized'));
      return { ok: false, reason: check.reason ?? 'stale pass', withdrawn: true };
    }
    const record = native.tidy?.record;
    this.state = { ...withWriteJournal(prev, null), pendingGeneration: outcome.pendingGeneration, ...(record !== undefined ? { v1Tidied: record } : {}) };
    try {
      this.persistState();
    } catch (err) {
      this.state = prev;
      if (outcome.gitCommit !== null) return held(String(err), prev.reviewWriteJournal != null);
      return { ok: false, reason: String(err) };
    }
    this.coordinator.setPendingGeneration(outcome.pendingGeneration);
    return outcome;
  }

  /**
   * The check before each effect of a pass that runs beside ordinary turns and credits nothing (`what`: a late Review, or
   * step 2 of an Idle Review), on the state as it is now. `priority`: the resident's activity withdraws the pass (not
   * once a write was dispatched).
   */
  private besideGate(what: string, ended: AbortSignal): (priority: boolean) => ReviewPreWriteRevalidation {
    const snap = {
      branch: this.branch!,
      anchor: this.state.anchor,
      reviewedThroughSequence: this.state.reviewedThroughSequence,
      activeGen: this.state.activeGeneration.gen,
      activeCoreSha256: this.state.activeGeneration.coreSha256,
      pendingGen: this.state.pendingGeneration?.gen ?? null,
      pendingCoreSha256: this.state.pendingGeneration?.coreSha256 ?? null,
    };
    return (priority) => {
      if (this.detached || this.storageFault || !this.store) {
        return { ok: false, reason: `Memory store detached or faulted during ${what}`, withdrawn: true, code: 'store-detached' };
      }
      if (this.coordinator.isStopped()) {
        return { ok: false, reason: `Bundle memory module stopped during ${what}`, withdrawn: true, code: 'module-stopped' };
      }
      if (this.coordinator.hasUnreconciledWrite()) {
        return { ok: false, reason: `Unreconciled OKFy write latched during ${what}`, code: 'write-latched' };
      }
      if (priority) {
        if (ended.aborted || this.admissionPressure) {
          return { ok: false, reason: `Memory Review withdrawn (${what}): a held turn has priority`, withdrawn: true, code: 'ordinary-priority' };
        }
        if (this.coordinator.isHostQuiesced()) {
          return { ok: false, reason: `Host quiesced during ${what}`, withdrawn: true, code: 'host-quiesced' };
        }
      }
      try {
        if (this.store.currentBranch().name !== snap.branch) {
          return { ok: false, reason: `Chronicle branch changed during ${what}`, code: 'branch-changed' };
        }
      } catch {
        return { ok: false, reason: `Chronicle store unreadable during ${what}`, code: 'store-unreadable' };
      }
      if (!this.coordinator.refreshAndVerifyDna().ok) {
        return { ok: false, reason: `Verified DNA unavailable during ${what}`, code: 'dna-unavailable' };
      }
      if (
        this.state.anchor !== snap.anchor ||
        this.state.reviewedThroughSequence !== snap.reviewedThroughSequence ||
        this.state.activeGeneration.gen !== snap.activeGen ||
        this.state.activeGeneration.coreSha256 !== snap.activeCoreSha256 ||
        (this.state.pendingGeneration?.gen ?? null) !== snap.pendingGen ||
        (this.state.pendingGeneration?.coreSha256 ?? null) !== snap.pendingCoreSha256 ||
        this.coordinator.getActiveGeneration().gen !== snap.activeGen ||
        (this.coordinator.getPendingGeneration()?.gen ?? null) !== snap.pendingGen
      ) {
        return { ok: false, reason: `Memory frontier or generation changed during ${what}`, withdrawn: true, code: 'frontier-changed' };
      }
      return { ok: true };
    };
  }

  /**
   * Where a late pass goes and what it may be sent (late-budget.ts): the route configured for it, or the agent's own
   * model where none is configured or that one cannot be used. Null: nothing bounds the agent's own route either.
   */
  private v1LateRoute(own: Membrane): {
    route: Exclude<LateReviewRoute, { kind: 'unavailable' }>; membrane: Membrane; model: string; ceilingTokens: number;
  } | null {
    const { v1GapReviewCeilingTokens: lateCeilingTokens } = this.config.nativeReview;
    // A late Review can wait, and folds what is too long: it stays under the hard limit, by whichever route it goes.
    const live = this.coordinator.getConfiguredContextLimitTokens();
    const reviewCeilingTokens = (live === null ? this.config.nativeReview.reviewCeilingTokens : this.v1HoldReserves(live).reviewCeilingTokens) ??
      (this.coordinator.contextLimits ? live ?? undefined : undefined);
    const over = (route: Exclude<LateReviewRoute, { kind: 'unavailable' }>) => {
      const { membrane, model } = route.kind === 'own' ? route : { membrane: own, model: this.model };
      const ceilingTokens = resolveLateCeiling({
        agentRoute: route.kind === 'agent' || (route.ownAdapter === true && model === this.model),
        ...(lateCeilingTokens !== undefined ? { lateCeilingTokens } : {}),
        ...(reviewCeilingTokens !== undefined ? { reviewCeilingTokens } : {}),
        configuredLimitTokens: live,
        routeWindowTokens: lateRouteWindowTokens(route, model, knownModelWindowTokens),
      });
      return ceilingTokens === null ? null : { route, membrane, model, ceilingTokens };
    };
    const configured = this.coordinator.lateReviewRoute();
    if (configured.kind === 'agent') return over(configured);
    const code = configured.kind === 'unavailable' ? configured.code
      : this.v1Waits(this.v1LateRouteRests, V1_LATE_ROUTE_REST_MS) ? LATE_ROUTE_FAILED : null;
    const by = configured.kind === 'own' && code === null ? over(configured) : null;
    if (by) return by;
    this.coordinator.reportLateReviewByAgentModel(configured.provider, code ?? LATE_BUDGET_UNKNOWN);
    return over({ kind: 'agent' });
  }

  /**
   * How a request of the late route ended. True: the configured route has now failed as often as one gap is tried (a
   * long retry: once), and the agent's own model takes the stretch next.
   */
  private v1LateRouteAnswered(route: LateReviewRoute, answered: boolean, long = false): boolean {
    if (route.kind !== 'own') return false;
    this.v1LateRouteFailures = answered ? 0 : this.v1LateRouteFailures + 1;
    if (answered || (!long && this.v1LateRouteFailures < V1_LATE_REQUEST_ATTEMPTS)) return false;
    this.v1LateRouteRests = this.now() + V1_LATE_ROUTE_REST_MS;
    // Asked again after that, one failure is enough.
    this.v1LateRouteFailures = V1_LATE_REQUEST_ATTEMPTS - 1;
    return true;
  }

  /**
   * nativeReview.v1GapReview, and the recovery of nativeReview.v1Handoff: one late pass over the stretch v1LateDue
   * names. A stretch that lacks only its record gets that alone (startV1RecordRecovery); a gap gets one late Review,
   * with the complete Timeline record before it (v1Handoff).
   *
   * - A recovery's tries and pauses are the saved ones (v1Recovery), not those of this process.
   * - Started from a tick that started nothing else, with no pressure episode, no write awaiting
   *   reconciliation, and a timeline that can be written; the Host waits for no idle time.
   * - The request is the Host's own: the memory pack and the stretch as late-transcript.ts shortens it. No
   *   resident request and no tool definitions; notes are read and written through the Review protocol.
   * - It holds the Review slot as a yielding pass: ordinary turns inside the window's room run beside it on
   *   the unchanged window and neither end it nor wait for it. A start whose window is over its room, and a
   *   pressure episode (a held turn; the tick of AF's budget hold says so), end its model round, and before
   *   its first write every effect is refused while an episode stands; from the first write on the plan is
   *   finished (a plan cut short would stop Memory Review for reconciliation).
   * - Its rounds by the agent's own route still wait at the framework's gate while the resident's provider
   *   request is in flight (AF's auxiliary admission); a round already sent is not touched.
   * - Every request of it, a fold's summary calls included, is measured with its output reserve against the
   *   ceiling of its own route right before it is sent, and one over it is not sent (late-budget.ts).
   * - It goes by the route configured for it, else by the agent's own model; also where that route cannot be used
   *   (not there, its window not known, its requests failing).
   * - Its writes meet the resident's own only in OKFy: each carries the digest the pass read as its base,
   *   and OKFy refuses one whose note has moved. Such a pass records nothing and sends that write never
   *   again; the gap is taken again later (V1_LATE_CONFLICT_ATTEMPTS), by a new pass that reads and decides
   *   anew. Only a pass with no confirmed write is taken again so: when notes of the plan were confirmed
   *   before a later write was refused or not sent, they are kept, no entry is recorded, and this process
   *   leaves the gap (`failed`, a label ending in `-partial`).
   * - It moves nothing: the reviewed frontier, the window and the next window's handoff stay as they are.
   *   One state write removes the write journal, keeps the pending generation the writes made and owes the
   *   timeline one entry with the gap's stretch and the gap entry's number. Nothing is recorded for a pass
   *   that was withdrawn or failed; the gap is then tried again later (withdrawn) or left for the next
   *   process (failed).
   */
  private async startV1LateReview(ctx: StrategyContext): Promise<void> {
    if (!ctx.membrane) return;
    if (this.coordinator.publications && this.v1LateDue(ctx)) await this.releasePublications();
    const target = this.v1LateDue(ctx);
    if (!target) return;
    const { recovery } = target;
    const startedAt = this.now();
    // Nothing bounds the agent's own route: nothing is sent and no attempt is counted, those a recovery saves
    // included; the stretch stays pending and is looked at again after the pause.
    const by = this.v1LateRoute(ctx.membrane);
    if (by === null) {
      this.v1LateLast = { gap: target.ordinal ?? null, outcome: 'route-unavailable', code: LATE_BUDGET_UNKNOWN };
      this.v1LateNotBefore = startedAt + V1_LATE_PAUSE_MS;
      this.coordinator.reportLateReviewBudgetUnknown();
      return;
    }
    const { route, membrane, model, ceilingTokens } = by;
    let entries: V1TimelineEntry[];
    let all: StoredMessage[];
    try {
      entries = this.v1LateEntries();
      all = this.v1Rows(ctx.messageStore.getAll());
    } catch {
      // Not readable now: not asked again before the pause is over.
      this.v1LateNotBefore = startedAt + V1_LATE_PAUSE_MS;
      return;
    }
    // Before every Gap Review the history is read again.
    const account = target.need === 'review' ? this.v1GapAccount(target.throughSequence) : undefined;
    if (target.need === 'review') {
      const open = this.v1OpenGaps().find((one) => one.throughSequence === target.throughSequence);
      if (!open || this.v1GapRefusal(open, target.long === true, true)) {
        this.v1LateNotBefore = startedAt + V1_LATE_PAUSE_MS;
        return;
      }
    }
    if (recovery && !this.v1RecoveryBegin(recovery)) {
      this.v1LateNotBefore = startedAt + V1_LATE_PAUSE_MS;
      return;
    }
    // Saved before anything is sent: a process that ends inside the pass leaves `started`, which is never repeated.
    const before: PersistedV1GapRetry | undefined = target.need !== 'review' ? undefined
      : account ?? { throughSequence: target.throughSequence, attempts: 0, at: startedAt, reason: 'no-effect' };
    if (before && !this.v1SaveGapAccount({ ...before, reason: 'started', ...(target.long ? { attempts: before.attempts + 1, at: startedAt } : {}) })) {
      this.v1LateNotBefore = startedAt + V1_LATE_PAUSE_MS;
      return;
    }
    if (target.need === 'record') {
      return this.startV1RecordRecovery(ctx, target, all, { membrane, model, ceilingTokens, ...(route.kind === 'own' ? { provider: route.provider } : {}),
        answered: (answered) => { this.v1LateRouteAnswered(route, answered); } });
    }
    /** The passes that have recorded this gap and left it open. */
    const parts = this.v1OpenGaps().find((one) => one.throughSequence === target.throughSequence)?.late ?? [];
    // What the pass reads beside the source itself, which is the same for each. Another model may see more in it.
    const paged = parts.filter((one) => one.late?.model === model && timelinePageOf(one.writes) !== undefined)
      .map(({ late }) => ({ cut: JSON.stringify(late!.shortened ?? null), read: late!.read ?? (late!.sourcePages ? undefined : []) }));
    /** Only of passes whose source was cut as this one's: a stretch read uncut for the first time is all new. */
    const nothingNew = (): boolean => {
      const same = paged.filter(({ cut }) => cut === JSON.stringify(lateShortened(sourceStats()) ?? null));
      return same.some(({ read }) => read !== undefined) && sourceReader.readParts().every((part) =>
        same.some(({ read }) => read?.some((one) => one.ref === part.ref && one.from <= part.from && one.through >= part.through)));
    };
    const span = this.v1TimelineSpan(target.fromSequence, target.throughSequence);
    const gap = { ...(target.ordinal !== undefined ? { ordinal: target.ordinal } : {}), fromSequence: target.fromSequence, throughSequence: target.throughSequence,
      fromAt: span.fromAt, throughAt: span.throughAt, rows: span.rows };

    // The refusals this pass's corrective rounds answered (fixed codes), once the pass has ended.
    let corrected: string | undefined;
    let figures: ReviewFigures | undefined;
    /** The pass is recorded, but not all of its stretch was read: the gap stays open. */
    let partly = false;
    // Every write plan of this pass, as its journal last stood: its ops keep their status after the journal is gone.
    const plans = new Set<ReviewWriteJournal>();
    /** A note write of this pass was sent and not refused, whatever the pass's outcome says of it. */
    const sentNote = (): boolean => [...plans].some((plan) => plan.ops.some((op) =>
      (op.status === 'in-flight' || op.status === 'confirmed' || op.status === 'uncertain') && !op.conceptId.startsWith('notes/timeline/')));
    /** The pass's end in the gap's account. `null`: withdrawn with no note changed, which is no failure. */
    const settle = (reason: 'no-effect' | 'notes-written' | 'write-unknown' | null): void => {
      const account = this.v1GapAccount(gap.throughSequence);
      if (!account || !before) return;
      // A long retry keeps its own start time, whatever came of it.
      if ((reason === null || reason === 'no-effect') && sentNote()) reason = 'notes-written';
      if (reason === null && account.attempts === 0) this.v1SaveGapAccount(before);
      else this.v1SaveGapAccount({ ...account, reason: reason ?? 'no-effect',
        ...(account.attempts === 0 && reason === 'no-effect' ? { at: this.now() } : {}) });
    };
    const finish = (outcome: V1LateReviewOutcome, code?: string, again = false, kept = false): void => {
      // An internal failure says nothing of what was sent: the account stays `started`.
      if (outcome !== 'recorded' && code !== 'internal-failure') {
        settle(outcome === 'write-unconfirmed' ? 'write-unknown' : kept ? 'notes-written'
          : outcome === 'withdrawn' && code !== 'write-conflict' ? null : 'no-effect');
      }
      this.v1LateLast = { gap: gap.ordinal ?? null, outcome, ...(code ? { code } : {}), ...(corrected ? { corrected } : {}) };
      if (recovery) {
        if (outcome !== 'recorded') {
          this.v1RecoveryFailed(recovery, code ?? outcome, outcome === 'withdrawn' && code !== 'write-conflict' ? 'none'
            // Over the ceiling before the first request: nothing was sent, and the same rows do not fit the next time either.
            : outcome === 'rows-missing' || outcome === 'source-too-large' || code === 'late-source-over-ceiling' ? 'all' : 'one');
        }
        // No short try follows this end.
        if (!again) {
          this.v1LateRequestFailures.delete(gap.throughSequence);
          this.v1LateConflicts.delete(gap.throughSequence);
        }
      } else if (!again) this.v1LateTried.set(gap.throughSequence, gap.ordinal);
      // Fixed words, codes and numbers only.
      this.sayReviewEnded('gap', { end: outcome === 'recorded' && !partly ? 'reviewed' : 'gap',
        fromSequence: gap.fromSequence, throughSequence: gap.throughSequence },
      ` For ${this.v1GapName(gap)}: ${partly ? 'read in part' : outcome}${code ? ` (${code})` : ''}` +
        (corrected ? `, after ${corrected.includes(',') ? 'two corrections' : 'one correction'} (${corrected})` : '') + reviewFiguresText(figures, this.now() - startedAt));
    };

    const rows = all.filter((row) => row.sequence >= gap.fromSequence && row.sequence <= gap.throughSequence);
    if (rows.length === 0) return finish('rows-missing');
    const estimateTokens = (row: StoredMessage) => ctx.messageStore.estimateTokens(row);
    const input: LateTranscriptInput = {
      ordinal: gap.ordinal,
      fromSequence: gap.fromSequence,
      throughSequence: gap.throughSequence,
      fromAt: gap.fromAt,
      throughAt: gap.throughAt,
      rows,
      before: all.filter((row) => row.sequence < gap.fromSequence).slice(-V1_LATE_CONTEXT_ROWS),
      after: all.filter((row) => row.sequence > gap.throughSequence).slice(0, V1_LATE_CONTEXT_ROWS),
      ...(target.preceding ? { preceding: stretchContextText(target.preceding, this.coordinator.reviewPrompts) } : {}),
      later: entries
        .filter((entry): entry is V1TimelineCredited & { handoff: string } =>
          entry.fromSequence > gap.throughSequence && entry.kind === 'credited' && !entry.late && entry.handoff !== null)
        .map((entry) => ({ ordinal: entry.ordinal, fromAt: entry.fromAt, throughAt: entry.throughAt, handoff: entry.handoff })),
      estimateTokens,
      prompts: this.coordinator.reviewPrompts,
    };
    const { source, allowance } = this.v1LateSource(input, recovery ? ceilingTokens : null);
    // nativeReview.compaction, where the shortened source is too long, or could not be read on to the end of what was said.
    const room = this.v1LateRoom(input, ceilingTokens);
    if (!source.ok && !room) return finish('source-too-large');
    const readable = source.ok && (!room ||
      source.cuts.reduce((sum, cut) => sum + (cut.stretch && cut.kind !== 'result' ? cut.to - cut.from : 0), 0) <= allowance);
    // gap-review-5: what this pass may read on of its own source, and what of it stands unread at the end.
    // It reads on no more than its source left free under the source's own bound.
    let sourceReader = new LateSourceReader(source.ok ? source.cuts : [], { pageChars: allowance, totalChars: allowance });

    const abort = new AbortController();
    const gate = this.besideGate('late Review', abort.signal);

    // nativeReview.compaction: the pass folds its own later rounds by its own route, under the same ceiling and gate.
    const settings = this.config.nativeReview.compaction;
    const compactor = this.coordinator.privateTailCompactor;
    const complete = lateFoldComplete({
      membrane, signal: abort.signal, ceilingTokens, estimateRequestTokens: this.nativeRequestEstimator, proceed: () => gate(true).ok,
    });
    const compaction = settings && compactor ? privateTailFold({
      settings,
      compactor,
      pass: {
        base: { messages: [], assistantParticipant: LATE_REVIEW_ASSISTANT_PARTICIPANT, config: { model, maxTokens: V1_LATE_MAX_TOKENS } },
        complete: (request) => complete(summaryRequestOverPack(request, this.coordinator.pack())),
      },
      roundParticipant: LATE_REVIEW_ASSISTANT_PARTICIPANT,
      noteParticipant: NATIVE_REVIEW_HOST_PARTICIPANT,
      windowTokens: ceilingTokens,
      prompts: this.coordinator.reviewPrompts,
    }) : undefined;

    let written: string | undefined;
    const begins = (conceptId: string | undefined): ReviewPreWriteRevalidation => {
      const res = gate(!this.v1LateWriting);
      if (res.ok && conceptId !== undefined) {
        this.v1LateWriting = true;
        written = conceptId;
      }
      return res;
    };
    let pause = V1_LATE_PAUSE_MS;
    this.v1LateAbort = abort;
    this.v1LateWriting = false;
    this.v1LateGapThrough = gap.throughSequence;
    this.v1LateGapLong = target.long === true;
    this.activeReviewMode = 'late';
    this.activeReviewV1 = false;
    this.activeReviewHold = null;
    this.activeReviewYields = true;
    this.coordinator.setReviewInFlight(true);
    const reviewOver = (transcript: string): Promise<MemoryReviewOutcome | MemoryReviewFailure> => runMemoryReview(this.coordinator, {
      messages: rows,
      reviewedThroughSequence: this.state.reviewedThroughSequence,
      anchor: this.state.anchor,
      membrane,
      model,
      estimateTokens,
      revalidateBeforeRead: () => gate(true),
      // Over Git publication the pass begins to write only when its first write is sent (revalidateAtDispatch), after the
      // wait for the ledger: until then the resident's activity withdraws it.
      revalidateBeforeWrite: (_maxSeq, _digest, conceptId) =>
        begins(this.coordinator.reviewMemory?.publications ? undefined : conceptId),
      revalidateAtDispatch: (_maxSeq, _digest, conceptId) => begins(conceptId),
      writeJournal: { save: (journal: ReviewWriteJournal | null) => {
        if (journal) plans.add(journal);
        this.saveReviewWriteJournal(journal);
      } },
      lateSource: sourceReader,
      late: {
        transcript, maxTokens: V1_LATE_MAX_TOKENS, signal: abort.signal,
        ceilingTokens,
        outputReserveTokens: effectiveNativeOutputReserveTokens(this.config.nativeReview.outputReserveTokens, V1_LATE_MAX_TOKENS),
        estimateRequestTokens: this.nativeRequestEstimator,
        ...(compaction ? { compaction } : {}),
      },
      // A gap with no timeline entry has no number: its writes carry the bounds alone.
      writeOrigin: { ...(gap.ordinal !== undefined ? { trigger: 'gap' as const, gap: gap.ordinal } : { trigger: 'unknown' as const }),
        fromSequence: gap.fromSequence, throughSequence: gap.throughSequence },
      // A pass over a gap that an earlier one recorded in part and left open has a page of its own: the page of the earlier
      // one stands as it is, and what this pass found would be on none.
      ...(this.config.nativeReview.v1TimelineFiles && !this.v1TimelineOff
        ? { timelineFile: { session: this.v1TimelineSession() + (parts.length > 0 ? `#${parts.length}` : ''), branch: this.branch ?? '',
          nothingNew } } : {}),
    });
    /** The counts of a source whose oldest parts stand in it as notes: nothing of the stretch is cut. */
    let lateStats: LateTranscriptStats | undefined;
    const sourceStats = (): LateTranscriptStats => lateStats ?? (source as Extract<LateTranscript, { ok: true }>).stats;
    const review = async (): Promise<MemoryReviewOutcome | MemoryReviewFailure> => {
      let planned = room;
      if (source.ok && readable) {
        const whole = await reviewOver(source.text);
        // Its first request is over the ceiling and nothing was sent, or the provider refused it as too long (as windowShortening).
        if (!whole.ok && whole.lateRefusedTokens !== undefined && !abort.signal.aborted) {
          planned = this.v1LateRoom(input, Math.floor(whole.lateRefusedTokens * REFUSED_WINDOW_SHARE));
        } else if (whole.ok || whole.lateFailureCode !== 'late-source-over-ceiling') return whole;
        if (!planned) return whole;
      }
      const shortened = await this.shortenLateSource(input, planned!, model, complete, abort.signal);
      if (!shortened.ok) return shortened.failure;
      lateStats = renderLateRows(rows, LATE_TRANSCRIPT_UNCUT).stats;
      sourceReader = new LateSourceReader(shortened.source.cuts, { pageChars: LATE_SOURCE_TOTAL_CHARS, totalChars: LATE_SOURCE_TOTAL_CHARS });
      return reviewOver(shortened.source.text);
    };
    const run: Promise<MemoryReviewOutcome | MemoryReviewFailure> = review().then((outcome): MemoryReviewOutcome | MemoryReviewFailure => {
      corrected = outcome.lateCorrection;
      if (outcome.ok) this.v1LateRouteAnswered(route, true);
      figures = outcome.figures;
      if (!outcome.ok) {
        // Every write of this pass is known not to have landed: the gap can be taken again.
        if (outcome.writeOutcome === undefined && !outcome.lateNotesKept) this.v1LateUnwrote(gap.throughSequence);
        if (outcome.writeOutcome !== undefined) finish('write-unconfirmed', outcome.writeOutcome === 'partial' ? 'write-incomplete' : 'write-unknown');
        else if (outcome.lateNotesKept) {
          // Notes of this plan were confirmed and are kept; a later write was refused or not sent, and
          // nothing is unknown. No entry is recorded, so the gap stays open, and this process does not take
          // it again: a pass that changed notes is never repeated by itself.
          finish('failed', outcome.lateFailureCode ?? 'late-write-partial', false, true);
        }
        else if (outcome.withdrawn || abort.signal.aborted) finish('withdrawn', outcome.revalidationCode ?? 'ordinary-priority', true);
        else if (outcome.revalidationCode === 'late-request-failed' && written === undefined) {
          // The route did not answer and this pass dispatched no write: nothing was decided or sent to the
          // bundle. Tried again after a longer pause, a bounded number of times by this process. A write
          // that was sent and not confirmed never comes here (the branch above): that stops Memory Review
          // for reconciliation, and nothing is repeated.
          const instead = this.v1LateRouteAnswered(route, false, target.long);
          const failures = instead ? 0 : (this.v1LateRequestFailures.get(gap.throughSequence) ?? 0) + 1;
          this.v1LateRequestFailures.set(gap.throughSequence, failures);
          if (!recovery) pause = V1_LATE_REQUEST_PAUSE_MS;
          finish('failed', 'request-failed', failures < V1_LATE_REQUEST_ATTEMPTS);
          // The agent's own model takes the same long retry.
          if (instead && target.long && before && !sentNote()) this.v1SaveGapAccount(before);
        }
        else if (outcome.revalidationCode === undefined && outcome.lateFailureCode === V1_LATE_BASE_MOVED) {
          // OKFy refused the first write that would have landed, because the note moved after this pass read
          // it (the resident wrote beside it). Nothing is recorded and that write is not sent again: the gap
          // is taken again after the pause, a bounded number of times by this process, by a pass that reads
          // and decides anew.
          const conflicts = (this.v1LateConflicts.get(gap.throughSequence) ?? 0) + 1;
          this.v1LateConflicts.set(gap.throughSequence, conflicts);
          if (conflicts < V1_LATE_CONFLICT_ATTEMPTS) finish('withdrawn', 'write-conflict', true);
          else finish('failed', 'late-write-conflict');
        }
        else finish('failed', outcome.revalidationCode ?? outcome.lateFailureCode ?? 'pass-failed');
        return outcome;
      }
      const prev = this.state;
      // Written but not recorded: as for any Review, the journal is kept and Review stops for reconciliation.
      const held = (reason: string, durable: boolean): MemoryReviewFailure => {
        const halted = this.coordinator.recordUnreconciledWrite({
          conceptId: written ?? 'unknown',
          reviewedThroughSequence: prev.reviewedThroughSequence,
          anchor: prev.anchor,
          ...(durable ? { durable, cause: 'credit-not-finalized' as const } : {}),
        });
        finish('write-unconfirmed', 'record-not-saved');
        return { ok: false, reason, writeOutcome: 'unknown', conceptId: halted.conceptId };
      };
      const check = gate(false);
      if (!check.ok) {
        if (outcome.gitCommit !== null) return held(check.reason ?? 'stale late pass after OKFy write', this.blockReviewWriteJournal('credit-not-finalized'));
        finish('withdrawn', check.code ?? 'stale', true);
        return { ok: false, reason: check.reason ?? 'stale late pass', withdrawn: true };
      }
      const shortened = lateShortened(sourceStats());
      // gap-review-5, the Host's own fact, whatever the Review said: a cut text of what was said in the
      // stretch (a message text or a call input) that it did not read to its end leaves the gap open.
      const unread = sourceReader.unread();
      const unreadSaid = unread.texts + unread.inputs > 0;
      // The entry's number is filled in below, where the timeline takes an entry at all.
      const late: Omit<V1TimelineLate, 'gap'> = {
        model,
        ...(route.kind === 'own' ? { provider: route.provider } : {}),
        ...(shortened ? { shortened } : {}),
        ...(outcome.incomplete || unreadSaid ? { incomplete: true as const } : {}),
        ...(sourceReader.pages > 0 ? { sourcePages: sourceReader.pages } : {}),
        ...(unread.texts + unread.inputs + unread.results > 0 ? { unread } : {}),
      };
      const closed = !(outcome.incomplete || unreadSaid);
      const confirmed = outcome.confirmedPaths ?? [];
      const latePage = timelinePageOf(confirmed) ?? outcome.timelinePageKept;
      const read = closed || timelinePageOf(confirmed) === undefined ? [] : sourceReader.readParts();
      if (read.length > 0) late.read = read;
      // One state write: the journal goes, the pending generation the writes made stays, the entry is owed; with
      // v1Handoff the stretch's record is kept where the gap is closed. A gap left open keeps nothing in its place,
      // and is not taken again where notes were written (v1Recovery.wrote, saved before the write).
      const base: PersistedBundleStrategyState = {
        ...withWriteJournal(prev, null),
        pendingGeneration: outcome.pendingGeneration,
        ...(closed ? this.v1Recovered(target, outcome.handoff ?? null, outcome.summary ?? '', latePage !== undefined ? { page: latePage } : {}) : {}),
      };
      if (!closed && base.v1Recovery?.wrote && confirmed.every((write) => timelinePageOf([write]) !== undefined)) {
        base.v1Recovery = { ...base.v1Recovery, wrote: base.v1Recovery.wrote.filter((through) => through !== gap.throughSequence) };
      }
      const account = this.v1GapAccount(gap.throughSequence);
      if (account) {
        const onlyTimeline = !sentNote() && confirmed.every((write) => timelinePageOf([write]) !== undefined);
        const next: PersistedV1GapRetry = { ...account, reason: closed ? 'closed' : onlyTimeline ? 'no-effect' : 'notes-written',
          ...(!closed && account.attempts === 0 ? { at: this.now() } : {}) };
        base.v1Recovery = { ...base.v1Recovery, gaps: base.v1Recovery!.gaps!.map((one) => one.throughSequence === next.throughSequence ? next : one) };
      }
      this.state = !target.inTimeline ? base : this.withV1Timeline(base, [{
        kind: 'credited',
        fromSequence: gap.fromSequence,
        throughSequence: gap.throughSequence,
        fromAt: gap.fromAt,
        throughAt: gap.throughAt,
        rows: gap.rows,
        recordedAt: new Date(this.now()).toISOString(),
        summary: lateEntrySummary(gap.ordinal!, outcome.summary ?? '', unreadSaid ? 'unread' : outcome.incomplete === true),
        handoff: outcome.handoff ?? null,
        writes: (outcome.confirmedPaths ?? []).map((write) => ({ path: write.path, mode: write.mode,
        ...(write.from !== undefined ? { from: write.from } : {}), commit: write.commit })),
        late: { gap: gap.ordinal!, ...late },
      }]);
      try {
        this.persistState();
      } catch (err) {
        this.state = prev;
        if (outcome.gitCommit !== null) return held(String(err), prev.reviewWriteJournal != null);
        finish('failed', 'persistence-failed');
        return { ok: false, reason: String(err) };
      }
      this.v1TimelinePageMissing = outcome.timelinePageMissing;
      this.flushV1Timeline();
      this.coordinator.setPendingGeneration(outcome.pendingGeneration);
      partly = !closed;
      finish('recorded');
      // Nothing more can be read on: another pass over the same rows ends the same way.
      if (recovery && !closed) this.v1RecoveryFailed(recovery, 'gap-not-closed', unreadSaid && sourceReader.remainingChars === 0 ? 'all' : 'one');
      this.v1RecoveryDone(ctx);
      return outcome;
    }).catch((err): MemoryReviewFailure => {
      finish('failed', 'internal-failure');
      return { ok: false, reason: String(err) };
    }).finally(() => {
      this.coordinator.setReviewInFlight(false);
      this.activeReviewPromise = null;
      this.activeReviewMode = null;
      this.activeReviewYields = false;
      this.v1LateAbort = null;
      this.v1LateWriting = false;
      this.v1LateGapThrough = null;
      this.v1LateNotBefore = this.now() + pause;
      void this.releasePublications();
      // With the pass over, its gap may no longer hold the window.
      if (!this.detached) this.v1RecoveryDone(ctx);
    });
    this.activeReviewPromise = run;
    await run;
  }

  /**
   * The source of a Gap Review. One that recovers a record (`recoveryCeiling`: what its route may be sent) is given what
   * was said in the stretch uncut wherever the request then fits that ceiling and the configured context limit, with room
   * for the notes it reads, whatever the size a background Gap Review keeps to; else, and for any other, the stretch as late-transcript.ts shortens it. Of that a recovery may
   * read on all the source's own bound leaves (LATE_TRANSCRIPT_MAX_CHARS): what was said must be read to its end, or
   * there is no record.
   */
  private v1LateSource(input: LateTranscriptInput, recoveryCeiling: number | null): { source: LateTranscript; allowance: number } {
    const recovery = recoveryCeiling !== null;
    const configured = this.coordinator.getConfiguredContextLimitTokens();
    if (recovery && configured !== null) {
      const limit = Math.min(configured, recoveryCeiling);
      const beside = this.nativeRequestEstimator({ system: this.coordinator.pack(), messages: [] }) +
        effectiveNativeOutputReserveTokens(this.config.nativeReview.outputReserveTokens, V1_LATE_MAX_TOKENS) + V1_RECOVERY_PROTOCOL_TOKENS;
      const whole = buildLateTranscript({ ...input, whole: true, maxChars: Number.MAX_SAFE_INTEGER });
      if (whole.ok && this.v1NoteTokens(whole.text) + beside <= limit) {
        return { source: whole, allowance: lateSourceAllowance(whole.text.length) };
      }
    }
    const source = buildLateTranscript(input);
    const total = recovery ? LATE_TRANSCRIPT_MAX_CHARS : undefined;
    return { source, allowance: source.ok ? lateSourceAllowance(source.text.length, undefined, total) : 0 };
  }

  /**
   * nativeReview.compaction for a Gap Review: the room of its stretch as window-compaction.ts plans it, or null where no
   * parts make the stretch fit. The Host's own lines of the request are not made yet (V1_RECOVERY_PROTOCOL_TOKENS stands
   * for them); every request is measured whole before it is sent.
   */
  private v1LateRoom(input: LateTranscriptInput, ceilingTokens: number): WindowRoom | null {
    const cfg = this.config.nativeReview;
    if (cfg.compaction?.mode !== 'model') return null;
    const units = buildAtomicUnits(input.rows, (row) => this.v1NoteTokens(renderLateRows([row], LATE_TRANSCRIPT_UNCUT).lines.join('\n')),
      undefined, { closeUnanswered: true });
    const noteTokens = cfg.compaction.summaryMaxTokens;
    return windowRoomFor({
      units, ceilingTokens, noteTokens, replyTokens: V1_LATE_MAX_TOKENS, spareTokens: cfg.lookupReserveTokens,
      startTokens: this.v1LateStartTokens(buildLateTranscript({ ...input, compacted: { notes: [], from: input.fromSequence }, maxChars: Number.MAX_SAFE_INTEGER })),
      besideTokens: this.nativeRequestEstimator({ system: this.coordinator.pack(),
        messages: [this.v1LateAsk(input, [], [], input.fromSequence, input.throughSequence, noteTokens)] }) + this.v1LateOutputReserve(),
    });
  }

  private v1LateOutputReserve(): number {
    return effectiveNativeOutputReserveTokens(this.config.nativeReview.outputReserveTokens, V1_LATE_MAX_TOKENS);
  }

  /** What a Gap Review's first request over `source` takes, the reply included. */
  private v1LateStartTokens(source: LateTranscript): number {
    return this.nativeRequestEstimator({ system: this.coordinator.pack(), messages: [] }) + (source.ok ? this.v1NoteTokens(source.text) : 0) +
      this.v1LateOutputReserve() + V1_RECOVERY_PROTOCOL_TOKENS;
  }

  /** The request for the note of `rows`, as one message: what precedes the stretch, the notes before them, the rows uncut, the ask. */
  private v1LateAsk(
    input: LateTranscriptInput, rows: readonly StoredMessage[], notes: readonly string[], fromSequence: Sequence, throughSequence: Sequence, noteTokens: number,
  ): NormalizedMessage {
    const p = this.coordinator.reviewPrompts;
    const text = [
      ...(input.preceding !== undefined ? [input.preceding] : []),
      p.text('lateTranscript.howToRead'),
      ...notes,
      renderLateRows(rows, LATE_TRANSCRIPT_UNCUT).lines.join('\n'),
      windowCompactionAsk({ fromSequence, throughSequence, later: notes.length > 0, noteTokens }, p),
    ].join('\n\n');
    return { participant: NATIVE_REVIEW_HOST_PARTICIPANT, content: [{ type: 'text', text }] };
  }

  /**
   * The source of a Gap Review whose oldest parts stand in it as notes (window-compaction.ts), by the pass's own route.
   * Each part goes to the model as the Host renders the stretch, uncut; `complete` sends no request over the ceiling.
   */
  private async shortenLateSource(
    input: LateTranscriptInput, room: WindowRoom, model: string,
    complete: (request: NormalizedRequest) => Promise<NormalizedResponse>, signal: AbortSignal,
  ): Promise<{ ok: true; source: Extract<LateTranscript, { ok: true }> } | { ok: false; failure: MemoryReviewFailure }> {
    const p = this.coordinator.reviewPrompts;
    const { units, noteTokens } = room;
    const failed = (detail: string): { ok: false; failure: MemoryReviewFailure } => ({ ok: false, failure: {
      ok: false, reason: `The stretch is too long for one Gap Review request and could not be shortened (${detail}); nothing written or credited`,
      lateFailureCode: `late-window-compaction-${detail}`,
    } });
    const over = (notes: readonly string[], from: number): LateTranscript => buildLateTranscript({
      ...input, compacted: { notes, from: units[from]!.startSeq }, maxChars: Number.MAX_SAFE_INTEGER });
    // Uncut, the whole stretch may fit where its shortened form could not be read to its end.
    const whole = room.startTokens <= room.ceilingTokens ? over([], 0) : null;
    if (whole?.ok) return { ok: true, source: whole };
    const done = await compactWindow<Extract<LateTranscript, { ok: true }>, MemoryReviewFailure>(room, {
      compact: async (parts, from, to) => {
        const fromSequence = units[from]!.startSeq;
        const throughSequence = units[to - 1]!.endSeq;
        const rows = input.rows.filter((row) => row.sequence >= fromSequence && row.sequence <= throughSequence);
        let reply: NormalizedResponse;
        try {
          reply = await complete({
            messages: [this.v1LateAsk(input, rows, parts.map((part) => part.note), fromSequence, throughSequence, noteTokens)],
            system: this.coordinator.pack(), assistantParticipant: LATE_REVIEW_ASSISTANT_PARTICIPANT,
            config: { model, maxTokens: V1_LATE_MAX_TOKENS },
          });
        } catch (err) {
          if (signal.aborted || (err as Error).name === 'AbortError') {
            return { ok: false, failure: { ok: false, reason: 'late Memory Review withdrawn while its source was shortened', withdrawn: true, revalidationCode: 'ordinary-priority' } };
          }
          if ((err as { type?: unknown }).type === 'context_length') return failed(WINDOW_OVER_CEILING);
          return { ok: false, failure: { ok: false, reason: 'the request for a summary of the stretch failed', revalidationCode: 'late-request-failed' } };
        }
        // Only a whole answer stands for the rows.
        if (reply.stopReason !== 'end_turn') return failed(reply.stopReason === 'tool_use' ? 'tool-call' : 'not-finished');
        const summary = reply.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n').trim();
        if (summary === '') return failed('no-text');
        const note = windowCompactionNote(fromSequence, throughSequence, summary, p);
        const tokens = this.v1NoteTokens(note);
        console.log(`[bundle-memory] the stretch is over the ceiling of its Gap Review (${room.ceilingTokens} tokens): sequences ` +
          `${fromSequence}-${throughSequence} were read uncut and stand in it as a summary (~${tokens} tokens)`);
        return { ok: true, part: { fromSequence, throughSequence, note }, tokens };
      },
      assemble: async (parts, from) => {
        const source = over(parts.map((part) => part.note), from);
        return source.ok ? { ok: true, review: source, startTokens: this.v1LateStartTokens(source) } : failed(WINDOW_OVER_CEILING);
      },
      tooLong: () => failed(WINDOW_OVER_CEILING).failure,
    });
    return done.ok ? { ok: true, source: done.review } : done;
  }

  /** The gap that ends at `through` is no longer held as one whose Gap Review sent a write. */
  private v1LateUnwrote(through: Sequence): void {
    const saved = this.state.v1Recovery;
    if (!saved?.wrote?.includes(through) || this.coordinator.hasUnreconciledWrite() || this.state.reviewWriteJournal) return;
    this.v1SaveRecovery({ ...saved, wrote: saved.wrote.filter((one) => one !== through) });
  }

  /**
   * nativeReview.v1Handoff: the Timeline record of a stretch that has everything but that (record-recovery.ts). The
   * pass is given no memory client and no tool, so no note, core page or action of the stretch is made again. It holds
   * the Review slot as a late Review does: ordinary turns run beside it, and a held turn ends it. One state write keeps
   * the record and owes the timeline an entry of its own; the credit, the gaps, the window and every earlier entry stay.
   */
  private async startV1RecordRecovery(
    ctx: StrategyContext, target: V1LateTarget, all: readonly StoredMessage[],
    route: { membrane: Membrane; model: string; ceilingTokens: number; provider?: string; answered: (answered: boolean) => void },
  ): Promise<void> {
    const recovery = target.recovery!;
    const p = this.coordinator.reviewPrompts;
    const rows = all.filter((row) => row.sequence >= target.fromSequence && row.sequence <= target.throughSequence);
    const name = `sequences ${target.fromSequence}-${target.throughSequence}`;
    const failed = (code: string, spent: 'one' | 'none' | 'all'): void => {
      console.warn(`[bundle-memory] v1 Timeline record of ${name} not recovered: ${code}`);
      this.v1RecoveryFailed(recovery, code, spent);
    };
    if (rows.length === 0) return failed('rows-missing', 'all');
    const span = this.v1TimelineSpan(target.fromSequence, target.throughSequence);
    // Every request of the pass, with its whole output, stays within the ceiling of its own route (late-budget.ts), and
    // within the configured context limit and a Review ceiling set below it. Where no limit is known no Review starts either.
    const cfg = this.config.nativeReview;
    const ceiling = resolveNativeCeiling(cfg, this.coordinator.getConfiguredContextLimitTokens());
    if (!ceiling.ok) return failed(ceiling.code, 'all');
    const most = Math.min(route.ceilingTokens, ceiling.ceilingTokens, ceiling.configuredLimitTokens) -
      effectiveNativeOutputReserveTokens(cfg.outputReserveTokens, V1_LATE_MAX_TOKENS);
    const fits = (request: Parameters<RequestTokenEstimator>[0]): boolean => this.nativeRequestEstimator(request) <= most;
    const system = this.coordinator.pack();
    const instructions = cfg.v1Timeline ? cfg.v1TimelineHandoffInstructions : undefined;
    const promptOver = (transcript: string): string => recordOnlyPrompt({ transcript, prompts: p,
      ...(recovery.done ? { done: recovery.done } : {}), ...(instructions !== undefined ? { instructions } : {}) });
    const input: LateTranscriptInput = {
      ordinal: target.ordinal, fromSequence: target.fromSequence, throughSequence: target.throughSequence,
      fromAt: span.fromAt, throughAt: span.throughAt, rows, before: [], after: [], later: [], alone: true,
      preceding: stretchContextText(recovery.preceding, p),
      estimateTokens: (row) => ctx.messageStore.estimateTokens(row), prompts: p,
    };
    // What was said is cut only where the request that holds all of it does not pass the check every request is sent
    // by. What is then cut must all be read on, up to the source's own bound (LATE_TRANSCRIPT_MAX_CHARS).
    const whole = buildLateTranscript({ ...input, whole: true, maxChars: Number.MAX_SAFE_INTEGER });
    const uncut = whole.ok && fits({ system, messages: [recordOnlyOpening(promptOver(whole.text))] });
    const source = uncut ? whole : buildLateTranscript(input);
    if (!source.ok) return failed('source-too-large', 'all');
    const allowance = lateSourceAllowance(source.text.length, undefined, uncut ? undefined : LATE_TRANSCRIPT_MAX_CHARS);
    const reader = new LateSourceReader(source.cuts, { pageChars: allowance, totalChars: allowance });
    const branch = this.branch;
    const abort = new AbortController();
    const gate = (): { code: string; withdrawn: boolean } | null => {
      if (this.detached || this.storageFault || !this.store) return { code: 'store-detached', withdrawn: true };
      if (this.coordinator.isStopped()) return { code: 'module-stopped', withdrawn: true };
      if (abort.signal.aborted || this.admissionPressure) return { code: 'ordinary-priority', withdrawn: true };
      if (this.coordinator.isHostQuiesced()) return { code: 'host-quiesced', withdrawn: true };
      if (this.coordinator.hasUnreconciledWrite()) return { code: 'write-latched', withdrawn: true };
      try {
        if (this.store.currentBranch().name !== branch) return { code: 'branch-changed', withdrawn: true };
      } catch {
        return { code: 'store-unreadable', withdrawn: false };
      }
      return this.coordinator.refreshAndVerifyDna().ok ? null : { code: 'dna-unavailable', withdrawn: false };
    };
    this.v1LateAbort = abort;
    this.v1LateWriting = false;
    this.activeReviewMode = 'late';
    this.activeReviewV1 = false;
    this.activeReviewHold = null;
    this.activeReviewYields = true;
    this.coordinator.setReviewInFlight(true);
    const pass = async (): Promise<void> => {
      const outcome = await writeMissingRecord({
        membrane: route.membrane, model: route.model, system, prompt: promptOver(source.text),
        reader, rows: rows.map((row) => row.sequence), maxTokens: V1_LATE_MAX_TOKENS, signal: abort.signal, prompts: p, gate, fits,
        carryReasoning: this.config.nativeReview.carryReasoning === true,
      });
      if (outcome.ok || outcome.code === 'request-failed') route.answered(outcome.ok);
      if (!outcome.ok) {
        return failed(outcome.code, outcome.withdrawn ? 'none'
          : outcome.code === RECORD_SOURCE_UNREAD || outcome.code === RECORD_OVER_CEILING ? 'all' : 'one');
      }
      // Taken only while the stretch still lacks it.
      if (precedingTimeline(this.v1BeforeRow(ctx, target.throughSequence + 1)).kind !== 'missing') return failed('record-already-there', 'none');
      const prev = this.state;
      const own = target.inTimeline ? `[h${target.ordinal}]` : name;
      this.state = this.withV1Timeline({ ...prev, ...this.v1Recovered(target, outcome.record, '', recoveredPage(recovery.page)) }, [{
        kind: 'credited', fromSequence: target.fromSequence, throughSequence: target.throughSequence,
        fromAt: span.fromAt, throughAt: span.throughAt, rows: span.rows, recordedAt: new Date(this.now()).toISOString(),
        summary: `Only the timeline record of ${own}, written later from the whole stretch: its Review left none.`,
        handoff: outcome.record, writes: [],
        recovered: { ...(target.inTimeline ? { entry: target.ordinal } : {}), model: route.model,
          ...(route.provider !== undefined ? { provider: route.provider } : {}), ...(recovery.page !== undefined ? { page: recovery.page } : {}) },
      }]);
      try {
        this.persistState();
      } catch {
        this.state = prev;
        return failed('persistence-failed', 'one');
      }
      this.flushV1Timeline();
      console.log(`[bundle-memory] v1 Timeline record of ${name} recovered; nothing else was written or credited`);
      this.v1RecoveryDone(ctx);
    };
    const run = pass().catch(() => failed('internal-failure', 'one')).then((): MemoryReviewFailure =>
      ({ ok: false, reason: 'A Timeline record pass reviews and credits nothing', withdrawn: true })).finally(() => {
      this.coordinator.setReviewInFlight(false);
      this.activeReviewPromise = null;
      this.activeReviewMode = null;
      this.activeReviewYields = false;
      this.v1LateAbort = null;
      this.v1LateNotBefore = this.now() + V1_LATE_PAUSE_MS;
      // As after any Review: a look that this pass cut short is made again.
      void this.releasePublications();
      if (!this.detached) this.v1RecoveryDone(ctx);
    });
    this.activeReviewPromise = run;
    await run;
  }

  async tick(ctx: StrategyContext): Promise<void> {
    this.lastStrategyCtx = ctx;
    if (this.v1LostTurn && !this.coordinator.isStopped()) this.v1WakeLostTurn(ctx);
    if (this.publicationLookDue()) void this.releasePublications();
    this.v1StallCheck();
    // A held turn has priority over a late Review: its model round ends now.
    if (this.admissionPressure) this.v1LateYield();
    // A pressure episode that began beside a pass without the hold: the held
    // turn waits for the pass to end (v1Snapshot), or its stored input
    // withdraws the pass at its next effect. This tick waits for that and
    // then recovers, rather than leave the held turn to a later tick.
    if (this.activeReviewPromise && this.activeReviewYields && this.admissionPressure) {
      await this.activeReviewPromise;
    }
    // v1Snapshot: no turn is alive, so the one that was alive at a credit has ended.
    if (this.v1MoveTurnAlive && !this.coordinator.isTurnActiveOrParked()) this.v1MoveTurnAlive = false;
    if (this.v1Past !== null && this.admissionPressure === null && !this.coordinator.isTurnActiveOrParked()) this.v1TurnEnded();
    if (this.activeReviewPromise || this.detached || this.coordinator.isStopped()) return;
    const pressure = this.admissionPressure;
    if (pressure) {
      if (pressure.recovering) return;
      pressure.recovering = true;
      try {
        await this.recoverV1Pressure(ctx, pressure);
      } catch {
        const writeStop = this.v1PressureWriteStop();
        if (writeStop) this.settleV1Pressure(pressure, writeStop);
        else this.stopV1Pressure(pressure, 'recovery-fault');
      } finally {
        pressure.recovering = false;
      }
      return;
    }
    if (this.storageFault || this.coordinator.hasUnreconciledWrite()) return;
    // Step 2 of an Idle Review goes before the wake: the next window opens after it.
    if (this.v1TidyDue(ctx) && await this.startV1Tidy(ctx)) return;
    // v1HandoffWake: a credited pass left a handoff and nothing has happened since. Asked before any other
    // work of this tick: the turn it starts opens the window.
    if (this.v1HandoffWakeDue()) {
      this.v1AskHandoffWake();
      return;
    }
    if (this.config.nativeReview.enabled) {
      const native = await this.startNativeReview(ctx, false);
      if (native.started) {
        const outcome = await native.started;
        if (!outcome.ok && outcome.withdrawnError instanceof CompressionWithdrawn) {
          throw outcome.withdrawnError;
        }
        // Step 2 follows a credited step 1 at once, so that no turn opens the next window between them.
        if (this.v1TidyDue(ctx)) await this.startV1Tidy(ctx);
        return;
      }
      // A competing assessment owns the native slot: nothing else starts under it.
      if (native.busy) return;
    }
    // Nothing else started: a gap of the timeline may get its late Review.
    await this.startV1LateReview(ctx);
  }

  select(
    store: MessageStoreView,
    log: ContextLogView,
    budget: TokenBudget,
    opts?: Parameters<ContextStrategy['select']>[3],
  ): ContextEntry[] {
    const selected = this.selectEntries(store, log, budget, opts);
    const assembly = opts?.dryRun === true ? this.coordinator.currentReviewAssembly() : null;
    const shared = assembly && !assembly.source ? this.v1SharedContext(store) : null;
    if (assembly) assembly.leadTokens = shared?.leadTokens ?? 0;
    const entries = shared?.entries ?? this.opened(store, selected);
    // A native Review assembly's dry run: note what this select read, as the
    // compile will carry it before thinking binding (CompileRead). Digests
    // only; a row that can't be digested is left out, so it proves nothing.
    if (assembly) {
      const read = new Map<string, string>();
      const ambiguous = new Set<string>();
      for (const entry of entries) {
        if (entry.sourceRelation !== 'copy' || typeof entry.sourceMessageId !== 'string') continue;
        const d = compileReadDigest({ id: entry.sourceMessageId, participant: entry.participant, content: entry.content });
        if (d === undefined || read.has(entry.sourceMessageId)) ambiguous.add(entry.sourceMessageId);
        else read.set(entry.sourceMessageId, d);
      }
      for (const id of ambiguous) read.delete(id);
      assembly.reads.push(read);
    }
    // A Review's request is marked though its select is a dry run: it is
    // sent. Any other dry run is a preview, unmarked as context-manager's
    // own windowed strategy leaves it.
    if ((opts?.dryRun === true && !assembly) || shared) return entries;
    return this.withCacheMarkers(entries, assembly === null);
  }

  /** The agent's own context for a Review of the whole window, where it can be sent for one: with room for the Review beside it. */
  private v1SharedContext(store: MessageStoreView): { entries: ContextEntry[]; leadTokens: number } | null {
    const limit = this.beside ? this.coordinator.getConfiguredContextLimitTokens() : null;
    if (limit === null) return null;
    const rows = this.v1Rows(store.getAll().filter((m) => m.sequence >= this.state.anchor));
    return this.beside!.shared(rows, this.v1AdmissionCap(limit) - this.v1FixedNow());
  }

  /** The window's rows with the notes that open it. */
  private opened(store: MessageStoreView, entries: ContextEntry[]): ContextEntry[] {
    return this.withStartNote(store, this.v1WithHandoff(this.v1WithSkipNote(store, entries)));
  }

  /**
   * The final entries with the cache markers context-manager's windowed
   * strategy would place (planCacheMarkers): the end of the prefix shared
   * with the last committed request, and the end of this one. Only a
   * committing select is what the next plan compares with, so a private
   * Review leaves the ordinary turns' markers as they were. A marked entry
   * is a copy; `entries` is not written to.
   */
  private withCacheMarkers(entries: ContextEntry[], commit: boolean): ContextEntry[] {
    const { keys, markers } = planCacheMarkers(entries, this.prevCacheKeys);
    if (commit) this.prevCacheKeys = keys;
    return entries.map((entry, i) => (markers.includes(i) ? { ...entry, cacheMarker: true } : entry));
  }

  private selectEntries(
    store: MessageStoreView,
    _log: ContextLogView,
    budget: TokenBudget,
    opts?: Parameters<ContextStrategy['select']>[3],
  ): ContextEntry[] {
    this.assertStore();
    const dryRun = opts?.dryRun === true;
    if (!dryRun) {
      this.committingSelects++;
      this.v1YieldToOrdinary = false;
    }

    // 1. Fail-closed DNA verification gate: ordinary inference MUST NOT run
    //    if verified DNA could not be loaded/injected.
    const dna = this.coordinator.getDnaState();
    if (!dna.ok) {
      // Attempt one synchronous re-verification in case gatherContext wasn't invoked
      // (e.g., direct ContextManager.compile() call), still fail-closed if missing.
      const rechecked = this.coordinator.refreshAndVerifyDna();
      if (!rechecked.ok) {
        throw new DnaUnavailableError(rechecked.code, rechecked.reason);
      }
    }

    this.coordinator.pack(); // never cut on an unavailable active generation

    let usableBudget = Math.max(0, budget.maxTokens - budget.reserveForResponse);
    const allMessages = store.getAll();
    const activeMessages = allMessages.filter((m) => m.sequence >= this.state.anchor);
    const totalTokens = activeMessages.reduce((sum, m) => sum + store.estimateTokens(m), 0);
    if (!dryRun && (this.v1GiveUpBudgetOverHard() || (totalTokens > usableBudget && this.v1GiveUpSmallBudget(store)))) {
      usableBudget = this.coordinator.getUsableBudgetTokens() ?? usableBudget;
    }

    if (!dryRun) {
      this.lastUsableBudget = usableBudget;
      this.lastActivityAt = this.now();
      // The conversation goes on after a /newtopic that ended nothing. Unless its writes may have arrived: then their credit ends the topic.
      if (this.state.v1NewTopic !== undefined && !this.endingTopic && !this.activeReviewPromise && !this.coordinator.hasUnreconciledWrite()) {
        this.state = { ...this.state, v1NewTopic: undefined };
      }
    }
    const limitNow = this.v1PastState() === 'going' ? this.admissionPressure?.limit ?? this.coordinator.getConfiguredContextLimitTokens() : null;
    const past = limitNow === null ? null : pastHardLimit(this.coordinator.contextLimits, limitNow);
    if (past !== null) usableBudget = Math.max(usableBudget, past - budget.reserveForResponse);

    // A native Review request assembled over a bounded source: a dry run
    // only, and only the select made inside that assembly's own operation
    // (openNativeRound). Exactly those complete units, whatever the ordinary
    // budget. Nothing is cut, committed or resumed; an ordinary select, and
    // any other dry run made meanwhile, never takes this branch.
    const assembly = dryRun ? this.coordinator.currentReviewAssembly() : null;
    if (assembly?.source) {
      const view = assembly.source;
      assembly.selects++;
      const notes = (view.notes ?? []).map((note, index): ContextEntry => ({ index, participant: 'user', content: [{ type: 'text', text: note }] }));
      const rows = this.toEntries(
        activeMessages.filter((m) => m.sequence >= view.startSequence && m.sequence <= view.endSequence),
      );
      return [...notes, ...rows.map((entry) => ({ ...entry, index: entry.index + notes.length }))];
    }

    if (this.activeReviewPromise && !dryRun && this.activeReviewMode === 'native' && this.activeReviewV1 &&
        !this.activeReviewYields && this.activeReviewHold?.signal.aborted !== true) {
      // v1 window: AF holds the resident's ordinary starts while the private
      // pass runs, so no ordinary turn reaches here then; one that bypasses
      // the scheduler (a puppet or surgery reservation) is refused. The input
      // that woke it is already stored after the pass's frozen boundary: it
      // is retained for the next window and never credited here. Once the
      // hold has ended the pass is fenced and the turn runs as usual.
      this.coordinator.pauseOrdinaryTurnsSilently(V1_REVIEW_PAUSE_REASON);
      throw new Error(`Ordinary turn paused: ${V1_REVIEW_PAUSE_REASON}; its input is kept for the next window`);
    }

    // v1 window: the first ordinary select after a credited pass starts the
    // next window at the first unreviewed row, when that exact boundary is a
    // safe coherent cut and the tail fits (v1NextWindowStart). Otherwise the
    // window continues unchanged: nothing is cut, the pending core is not
    // activated. A temporarily held unit or a tail that doesn't fit can be
    // checked on a later select. A settled pressure episode's move (credit or
    // recorded gap through B) also runs while a write awaits reconciliation:
    // then it moves the anchor only, activating nothing.
    // A turn let go past the hard limit keeps its window as it is to its end: the next turn moves it.
    if (!dryRun && this.v1WindowBoundary !== null && this.v1PastState() !== 'going' && !this.activeReviewPromise &&
        (this.v1MoveThrough !== null || !this.coordinator.hasUnreconciledWrite())) {
      const start = this.v1NextWindowStart(store, this.v1Rows(activeMessages), usableBudget);
      if (start !== null) {
        const opens = this.v1HandoffOpens(store, activeMessages, start);
        if (!opens && this.state.v1WindowMove?.handoff !== undefined) {
          console.warn(`[bundle-memory] the window at sequence ${start} opens without the Timeline record through ` +
            `${this.state.v1WindowMove.throughSequence}: no room beside its messages, or the record does not end right before it; ` +
            'the next Memory Review is given it whole');
        }
        this.v1StartWindow(start, opens);
        this.lastSelectionCause = 'rollover';
        const kept = activeMessages.filter((m) => m.sequence >= start);
        this.v1NoteOpenStream(kept);
        return this.toEntries(kept);
      }
    }

    // Beside a yielding pass a window over the room takes the ordinary
    // over-budget path below (under v1AutoStart, the pressure episode and
    // AF's budget hold): the parked turn then waits for the pass to end, or,
    // without v1Snapshot, withdraws it. A late
    // Review's model round ends here: this turn needs the window moved or
    // the Review slot, and neither comes while the pass holds it. A turn
    // inside the room leaves the pass alone and runs on the unchanged window.
    if (this.activeReviewPromise && !dryRun && this.activeReviewYields && totalTokens > usableBudget) this.v1LateYield();
    if (this.activeReviewPromise && !dryRun && !(this.activeReviewYields && totalTokens > usableBudget)) {
      // Never pause an under-budget ordinary turn for a native or late
      // Review. An overflow Review or an over-budget turn still pauses until
      // Review finishes.
      if ((this.activeReviewMode !== 'native' && this.activeReviewMode !== 'late') ||
          totalTokens > usableBudget) {
        this.coordinator.pauseOrdinaryTurns('Memory Review in progress', null);
        throw new Error('Ordinary turn paused until Memory Review finishes');
      }
      this.v1NoteOpenStream(activeMessages);
      return this.toEntries(activeMessages);
    }

    // 2. If active window fits within budget:
    if (totalTokens <= usableBudget) {
      if (!dryRun && this.coordinator.isOrdinaryTurnsPaused() && !this.coordinator.hasUnreconciledWrite()) {
        this.coordinator.resumeOrdinaryTurns();
      }
      if (!dryRun) this.v1NoteOpenStream(activeMessages);
      return this.toEntries(activeMessages);
    }

    // 2b. Never trigger another Review or move the window after an ambiguous
    //     dispatched OKFy write until operator reconciliation + restart.
    //     gitPublication with v1AutoStart: the turn is not refused for good.
    //     It takes the pressure hold below, and recovery moves the window
    //     past an ordinary gap, the stop and its records left as they are.
    const halted = this.coordinator.getUnreconciledWrite();
    const recovers = !dryRun && this.v1Auto && this.coordinator.publications !== null &&
      (this.admissionPressure?.limit ?? this.coordinator.getConfiguredContextLimitTokens() ?? null) !== null;
    if (halted && !recovers) {
      const reason = halted.publication
        ? `rollover stopped: ${this.reviewStopText(halted)}`
        : `rollover stopped after ambiguous OKFy write outcome for ${halted.conceptId}; ` +
          `reconcile bundle before restart`;
      if (!dryRun) {
        this.coordinator.pauseOrdinaryTurnsSilently(reason);
      }
      throw new Error(`Ordinary turns paused: ${reason}`);
    }

    // 3. The active window exceeds the usable budget and the next v1 window
    //    cannot start (above). Nothing is cut here: the window moves only at
    //    a boundary a Review credited or a pressure episode settled.
    if (!dryRun) {
      const limit = this.admissionPressure?.limit ?? (this.v1Auto ? this.coordinator.getConfiguredContextLimitTokens() : null);
      if (limit !== null && limit !== undefined) {
        // v1AutoStart: the authorized recompile of a held turn grew before it
        // could reach assembled admission, or the window is over the ordinary
        // room before the admission ever ran (one large input, say). Either
        // way the turn takes the supported hold and bounded recovery (AF's
        // budget hold; don't opt unrelated raw compile failures into it): it
        // waits, its input and the history are kept as stored, and recovery
        // reviews through B.
        this.beginV1Pressure(totalTokens, usableBudget, limit, this.admissionPressure ? undefined : 'ordinary-room');
        throw new OverBudgetError({
          budget: usableBudget, actual: totalTokens, stage: 'Bundle Memory window over budget',
          diagnostics: { headTokens: 0, middleTokens: totalTokens, tailTokens: 0,
            middleCountUnit: 'raw-messages', middleChunkCount: activeMessages.length, deepestLevel: 0,
            deepestLevelKind: 'unplanned' },
        });
      }
    }
    // Without the v1 automatic start (the Pilot itinerary, or no configured
    // context limit) nothing can move an over-budget window: ordinary turns
    // stay paused (fail closed).
    const reason = `window of ${totalTokens} tokens is over the usable budget of ${usableBudget} and no v1 window move is available`;
    if (!dryRun) this.coordinator.pauseOrdinaryTurns(reason, null);
    throw new Error(`Ordinary turns paused: ${reason}`);
  }

  /** cacheTtlMs: the stream a committing select opens (a later select replaces it; only AF's receipt confirms it). */
  private v1NoteOpenStream(rows: readonly StoredMessage[]): void {
    if (!this.v1Auto || !this.noteAnsweredRequest) return;
    const through = rows.reduce((max, m) => Math.max(max, m.sequence), this.state.anchor - 1);
    this.v1OpenStream = { anchor: this.state.anchor, branch: this.branch ?? '', through, requestAt: null,
      selected: new Map(rows.map((m) => [m.id, compileReadDigest(m)])) };
  }

  /**
   * v1 window: start the next window at `start`. A settled pressure move
   * while a write awaits reconciliation moves the anchor only (the active
   * core stays; nothing pending is activated) and takes no handoff. Raw rows
   * are never deleted. `handoff`: the owed move's handoff opens this window
   * (v1HandoffOpens).
   */
  private v1StartWindow(start: Sequence, handoff = false): void {
    if (this.v1MoveThrough !== null && this.coordinator.hasUnreconciledWrite()) {
      const prev = this.state;
      this.state = {
        ...withoutPassedV1WindowMove(this.state, start),
        anchor: start,
        ...(this.state.v1Pressure ? { v1Pressure: { ...this.state.v1Pressure, moveThrough: undefined } } : {}),
      };
      try {
        this.persistState();
      } catch (err) {
        this.state = prev;
        throw err;
      }
    } else {
      const prev = this.state;
      if (this.state.v1Pressure?.moveThrough !== undefined) {
        // Saved together with the new anchor by activateRollover.
        const { moveThrough: _done, ...rest } = this.state.v1Pressure;
        this.state = { ...this.state, v1Pressure: rest };
      }
      try {
        this.activateRollover(start, handoff);
      } catch (err) {
        if (this.state.anchor !== start) this.state = { ...prev, anchor: this.state.anchor };
        throw err;
      }
    }
    this.v1WindowBoundary = null;
    this.v1MoveThrough = null;
  }

  private activateRollover(nextAnchorSequence: Sequence, handoff = false): void {
    if (this.coordinator.hasUnreconciledWrite()) {
      throw new Error('Rollover stopped after ambiguous OKFy write outcome; reconcile bundle before restart');
    }
    const pending = this.state.pendingGeneration;
    let nextActive = this.state.activeGeneration;
    const generations = [...this.state.generations];

    const core = this.coordinator.windowCore();
    const before = this.state.activeDna;
    let dna = before;
    if (pending) {
      // gatherContext precedes select: do not move the frontier on a turn
      // prepared with the old pack (including the first turn after reopen).
      if (!this.coordinator.hasGatheredPending(pending)) {
        this.coordinator.pauseOrdinaryTurns('Pending pack required for rollover', null);
        throw new Error('Retry rollover with pending memory pack');
      }
      nextActive = {
        sharedNote: pending.sharedNote,
        gen: pending.gen,
        tag: pending.tag,
        gitCommit: pending.gitCommit,
        coreSha256: pending.coreSha256,
        reviewedThroughSequence: pending.reviewedThroughSequence,
        activatedAt: Date.now(),
        provenanceCount: pending.provenance.length,
      };
      generations.push(nextActive);
      if (before) dna = { ...(pending.dna ?? before), generation: nextActive.tag };
    }

    this.state = {
      // An owed v1 move the window now passes is done (saved with the anchor).
      ...withoutPassedV1WindowMove(this.state, nextAnchorSequence, handoff),
      anchor: nextAnchorSequence,
      activeFiles: core.files,
      ...(dna ? { activeDna: dna, dnaSha256: dna.sha256 } : {}),
      activeGeneration: nextActive,
      pendingGeneration: null,
      generations,
    };
    this.persistState();
    if (dna) this.coordinator.installDna(dna);
    this.coordinator.installActiveCore(core, this.state.dnaSha256);
    this.coordinator.setActiveGeneration(nextActive);
    this.coordinator.setPendingGeneration(null);
    // A rollover past the v1 boundary (an ordinary pressure cut) already
    // dropped everything that start would have dropped.
    if (this.v1WindowBoundary !== null && nextAnchorSequence > this.v1WindowBoundary) this.v1WindowBoundary = null;
    if (this.v1MoveThrough !== null && nextAnchorSequence > this.v1MoveThrough) {
      this.v1MoveThrough = null;
      if (this.state.v1Pressure?.moveThrough !== undefined) {
        const { moveThrough: _done, ...rest } = this.state.v1Pressure;
        this.state = { ...this.state, v1Pressure: rest };
        this.persistState();
      }
    }
    this.coordinator.resumeOrdinaryTurns(
      `Real rollover activated ${nextActive.tag} (anchor=${nextAnchorSequence}); ordinary turns resumed`,
    );
    if (before && dna && dna.sha256 !== before.sha256) this.tellDnaTaken(before, dna);
  }

  /** One line for the person: an agent that has a shell can commit to its own DNA, and so can anybody with the folder. */
  private tellDnaTaken(from: DnaInUse, to: DnaInUse): void {
    let text = 'New DNA is in use';
    let taken: DnaTaken | undefined;
    try {
      taken = dnaTaken(this.coordinator.store, from, to);
      text = dnaTakenText(taken);
    } catch { /* Git does not say whose it is */ }
    this.coordinator.tell(DNA_TAKEN_KIND, text, taken ? { ...taken, files: taken.files.slice(0, 20) } : undefined);
  }

  private toEntries(messages: readonly StoredMessage[]): ContextEntry[] {
    return messages.map((msg, idx) => ({
      index: idx,
      sourceMessageId: msg.id,
      sourceMessageIds: [msg.id],
      sourceRelation: 'copy',
      participant: msg.participant,
      content: msg.content,
    }));
  }

  getStandingWindow(): StandingWindow { return this.standingWindow(); }

  private standingWindow(): StandingWindow {
    const store = this.lastStrategyCtx!.messageStore;
    const rows = this.toEntries(store.getAll().filter((m) => m.sequence >= this.state.anchor));
    return { anchor: this.state.anchor, opening: this.opened(store, rows).slice(0, -rows.length || undefined),
      ...(this.v1RequestBeside !== null ? { beside: this.v1RequestBeside } : {}) };
  }

  /** gitPublication: no conversation is begun over a bundle an earlier one published to. */
  private refuseLostConversation(): void {
    const lost = this.config.gitPublication ? lostConversation(this.coordinator.store) : null;
    if (lost !== null) throw new Error(lost);
  }

  /** `pinned`: the DNA on disk as the recipe pins it; null under gitPublication (windowDna). */
  private loadState(pinned: Extract<DnaVerificationResult, {ok: true}> | null): void {
    if (!this.store) return;
    const stored = this.withReadableFrontier(this.store.getStateJson(this.stateId) as PersistedBundleStrategyState | null);
    const inUse = pinned ? null : this.windowDna(stored);
    const dna = pinned ?? verifiedDna(inUse!);
    if (inUse) this.coordinator.installDna(inUse);
    if (stored === null || stored === undefined) {
      // Registered and never written: a first start that was cut in between. It is begun again here. Only what a written
      // state leaves behind it (an entry of the timeline, a publication) says that one is lost.
      if (this.config.nativeReview.v1Timeline && !this.v1TimelineOff && (this.store.getStateLen(this.timelineId) ?? 0) > 0)
        throw this.coordinator.packError('Missing stored memory state');
      this.refuseLostConversation();
      const core = this.coordinator.loadDiskCore(dna.text);
      this.state = defaultState(core, dna.sha256, inUse);
      this.state = this.afterEarlierHistory(this.state);
      this.persistState();
      this.coordinator.installActiveCore(core, dna.sha256);
      this.coordinator.setActiveGeneration(this.state.activeGeneration);
      this.coordinator.setPendingGeneration(null);
      return;
    }
    if (stored.version !== 3 || !Array.isArray(stored.activeFiles))
      throw this.coordinator.packError('Incompatible stored generation or DNA binding');
    if (pinned && stored.dnaSha256 !== dna.sha256 && !this.config.ownerAdoption?.dna) throw this.unadoptedDnaError(stored, dna);
    // A side field at fault costs what it saved, never the conversation: the faults that are left are of what binds it.
    // An owner's adoption is granted for one exact settled state, so with one in the recipe nothing is rebuilt.
    let raw = stored;
    const sequence = this.store.currentSequence();
    const fault = storedStateFault(stored, sequence);
    if (fault !== null) {
      if (this.config.ownerAdoption || !isPlainObject(stored.activeGeneration)) throw this.coordinator.packError(fault);
      const length = this.config.nativeReview.v1Timeline && !this.v1TimelineOff ? this.store.getStateLen(this.timelineId) ?? 0 : 0;
      const { state: mended, rebuilt } = rebuildSideFields(stored, sequence, length, this.config.gitPublication === true);
      const left = storedStateFault(mended, sequence);
      if (left) throw this.coordinator.packError(left);
      raw = mended;
      const text = `The stored memory state held ${rebuilt.join(', ')} in a form this Host does not know. What of it could not be read was left out; ` +
        'the conversation, the active core and the reviewed frontier are as they were';
      console.warn(`[bundle-memory] ${text}`);
      this.coordinator.notice('bundle-state-rebuilt', text);
    }
    if (inUse) {
      // With a write on record the binding stays as it was written beside it, for the operator's tool.
      const dnaSha256 = raw.reviewWriteJournal ? raw.dnaSha256 : (raw.pendingGeneration?.dna ?? inUse).sha256;
      raw = { ...raw, dnaSha256, activeDna: { ...inUse, generation: raw.activeGeneration.tag } };
    }
    const active = snapshot(raw.activeFiles);
    const journal: unknown = raw.reviewWriteJournal;
    const plan = this.planOwnerAdoption(raw, dna, journal !== undefined && journal !== null);
    const state = plan?.state ?? raw;
    // With a stored write journal the on-disk core may hold a landed write
    // that no generation confirms yet. That is not adopted here: the stop
    // below keeps Review, the pending pack and rollover blocked, ordinary
    // turns use the stored active core, and only explicit reconciliation
    // verifies the bundle and resumes.
    if (plan) {
      // Every input once more, immediately before the only write: a refusal
      // here still saves nothing. No lock is taken on the bundle; it must be
      // held still by the operator for the start (README).
      plan.revalidate();
      this.state = state;
      try {
        this.persistState();
        this.store.sync();
      } catch (err) {
        // The state update may have been applied (Chronicle can replay a
        // complete update past a failed checkpoint), so this is not "nothing
        // adopted". The strategy stays faulted; the next start reads back
        // whichever state is stored and either finds the grant inert
        // (adopted) or adopts it once.
        this.storageFault = true;
        const text = 'Owner edit adoption save failed after the state write was attempted ' +
          `(${err instanceof Error ? err.message : String(err)}); whether it was stored is indeterminate. ` +
          'Nothing further runs in this process. Stop the Host and start it again with the same recipe: a stored ' +
          'adoption makes the state match the bundle (reported as already adopted, recorded in ownerAdoptions), ' +
          'an unstored one is adopted once. Inspect the stored state before changing ownerAdoption';
        console.error(`[bundle-memory] ${text}`);
        throw this.coordinator.packError(text);
      }
      const text = 'Owner edit adopted and saved: ' + plan.records.map(a => a.kind === 'dna'
        ? `DNA ${a.from} -> ${a.to}`
        : `core ${a.from} -> ${a.to} at ${a.commit}, staged as ${a.stagedGeneration} (activates at the next rollover)`)
        .join('; ') + `; active ${state.activeGeneration.tag}, frontier unchanged at ${state.reviewedThroughSequence}. ` +
        'It stands even if the rest of this Host start fails; remove ownerAdoption from the recipe';
      // At a cold start no ops sink is bound yet: stderr and the stored
      // ownerAdoptions record are the receipts; the notice reaches a sink only
      // when one is already bound.
      console.warn(`[bundle-memory] ${text}`);
      this.coordinator.notice('bundle-owner-edit-adopted', text);
    } else {
      this.state = state;
      // Once, over the state of an earlier Host: a start after this one finds the DNA of the window again, whatever is committed by then.
      if (inUse && !isDeepStrictEqual(state.activeDna, stored.activeDna)) {
        try { this.persistState(); } catch { /* the next write of the state has it */ }
      }
    }
    this.coordinator.installActiveCore(active, dna.sha256);
    this.coordinator.setActiveGeneration(state.activeGeneration);
    this.coordinator.setPendingGeneration(state.pendingGeneration);
    if (journal !== undefined && journal !== null) {
      // A record that is malformed or not bound to this state still stops
      // everything; it just names no operation.
      const read = readReviewWriteJournal(journal, raw, this.store.currentSequence());
      const readable = read.ok ? read.journal : null;
      const open = readable ? openReviewWriteOperation(readable) : undefined;
      this.coordinator.recordUnreconciledWrite({
        conceptId: open?.conceptId ?? 'unknown',
        operationId: open?.operationId,
        reviewedThroughSequence: raw.reviewedThroughSequence,
        anchor: raw.anchor,
        durable: true,
        cause: readable?.blockedReason ?? 'process-lost',
      });
    }
  }

  /**
   * A stored frontier that is no sequence of this store says nothing. In its place comes the end of the last credit the
   * timeline and the rest of the state have; what main proves beyond it is credited at the first look (creditProvenRows).
   */
  private withReadableFrontier<T extends PersistedBundleStrategyState | null>(raw: T): T {
    const current = this.store!.currentSequence();
    if (raw?.version !== 3 || seqOk(raw.reviewedThroughSequence, current)) return raw;
    const credits = [...this.getV1Timeline(), ...(validV1Timeline(raw.v1Timeline) ? raw.v1Timeline?.owed ?? [] : [])]
      .flatMap((entry) => entry.kind === 'credited' && !entry.late && !entry.recovered ? [entry.throughSequence] : []);
    const known = [raw.activeGeneration?.reviewedThroughSequence, raw.pendingGeneration?.reviewedThroughSequence,
      raw.v1WindowMove?.throughSequence, raw.v1CarriedThrough, ...credits].filter((at) => seqOk(at, current)) as Sequence[];
    const reviewedThroughSequence = Math.max(0, ...known);
    console.warn(`[bundle-memory] the stored reviewed boundary is unreadable; the credits on record end at sequence ${reviewedThroughSequence}`);
    return { ...raw, reviewedThroughSequence };
  }

  /**
   * The first state over a conversation that another memory kept: it has the resident's own replies and no Bundle Memory
   * state. The account begins after its last complete turn. Everything through there is from before this memory: not
   * reviewed, no gap, never owed, found with the history search. The window opens with the last whole turns of it, word
   * for word. The generation's `reviewedThroughSequence` is that point (accountStart), and it is written with the state
   * itself: a start that is cut before that write finds the same rows and decides the same.
   */
  private afterEarlierHistory(first: PersistedBundleStrategyState): PersistedBundleStrategyState {
    const ctx = this.lastStrategyCtx!;
    // The framework is not bound yet: the name is the namespace's, the limit the recipe's.
    const own = ctx.namespace.replace(/^agents\//, '');
    if (!ctx.messageStore.getAll().some((m) => m.participant === own)) return first;
    const { units, kind, beyond } = this.v1TurnUnits(ctx.messageStore, { own, closed: true });
    const limit = this.coordinator.getConfiguredContextLimitTokens() ?? this.coordinator.recipeContextTokens ?? 0;
    const hard = Math.floor(limit * V1_CARRY_TURNS_MAX_FRACTION);
    const acted = (i: number) => kind(i) === 'reply' || kind(i) === 'action';
    // A turn ends where new input follows it, or with a reply that nothing follows. One that was cut stays in the window.
    const ended = (i: number) => {
      const next = beyond(i, 1);
      return acted(i) && !units[i]!.hasUnansweredCall && (next < 0 ? kind(i) === 'reply' : kind(next) === 'input');
    };
    const from = (i: number) => { while (i + 1 < units.length && kind(i + 1) === 'aside') i++; return i; };
    let last = units.length - 1;
    while (last >= 0 && !ended(last)) last--;
    // A turn that was cut and is itself too long for the window is from before too.
    if (last < 0 || units.slice(from(last) + 1).reduce((sum, unit) => sum + unit.tokens, 0) > hard) {
      last = units.length - 1;
      while (last >= 0 && !acted(last)) last--;
    }
    if (last < 0) return first;
    last = from(last);
    const through = units[last]!.endSeq;
    const soft = Math.floor(limit * (this.config.nativeReview.v1CarryTurnsFraction ?? 0));
    // The last whole turns, as a credited Review keeps them (v1CarryStart): the newest within `hard`, older ones within `soft`.
    let kept: number | null = null;
    for (let i = last, turns = 0, tokens = 0; i >= 0 && turns < V1_CARRY_MAX_TURNS; i--) {
      if (units[i]!.hasUnansweredCall || units[i]!.hasUncertainEffect) break;
      tokens += units[i]!.tokens;
      if (tokens > (turns === 0 ? hard : Math.min(hard, soft))) break;
      const before = beyond(i, -1);
      if (kind(i) !== 'input' || (before >= 0 && kind(before) === 'input')) continue;
      kept = i;
      turns++;
    }
    const gen0 = { ...first.activeGeneration, reviewedThroughSequence: through };
    console.warn(`[bundle-memory] first start over a conversation kept by another memory: the account begins after sequence ${through}. ` +
      `Messages up to there are not reviewed and are no gap; they stay in history. The window opens with ` +
      (kept === null ? 'what follows' : `the messages from sequence ${units[kept]!.startSeq} on`));
    return {
      ...first,
      anchor: kept === null ? through + 1 : units[kept]!.startSeq,
      ...(kept === null ? {} : { v1CarriedThrough: through }),
      reviewedThroughSequence: through,
      activeGeneration: gen0,
      generations: [gen0],
    };
  }

  /** The last sequence from before Bundle Memory (afterEarlierHistory), or null: the conversation began with it. */
  private accountStart(): Sequence | null {
    return this.state.generations[0]?.reviewedThroughSequence || null;
  }

  /** The first window over a conversation that another memory kept opens with one fixed note (prompts.memoryStart), as v1WithSkipNote's. */
  private withStartNote(store: MessageStoreView, entries: ContextEntry[]): ContextEntry[] {
    const start = this.accountStart();
    if (start === null || entries.length === 0) return entries;
    const opens = this.v1OpensAt();
    if (store.getAll().some((m) => m.sequence > start && m.sequence < opens)) return entries;
    const text = this.coordinator.reviewPrompts.text('memoryStart', { history: this.v1HistoryHint(),
      kept: this.state.v1CarriedThrough === start ? this.coordinator.reviewPrompts.text('memoryStartKept') : '' });
    return [
      { index: 0, participant: 'user', content: [{ type: 'text', text }] },
      ...entries.map((entry) => ({ ...entry, index: entry.index + 1 })),
    ];
  }

  private unadoptedDnaError(raw: PersistedBundleStrategyState, dna: Extract<DnaVerificationResult, {ok: true}>): Error {
    return this.coordinator.packError(`Incompatible stored generation or DNA binding (stored DNA ${shownDigest(raw.dnaSha256)}, ` +
      `recipe pin ${dna.sha256}, active ${shownGeneration(raw.activeGeneration)}); an owner DNA edit is adopted only by ` +
      'ownerAdoption.dna naming both');
  }

  /**
   * The recipe's ownerAdoption against a structurally valid stored state.
   * Null when nothing is adopted: no grant, or a state that already matches
   * the bundle (the on-disk core is verified as before). Otherwise the state
   * to save, its new audit records and a revalidation to run right before
   * the write; every refusal is thrown before anything is written.
   *
   * One grant is one state transition, all or nothing: it names the stored
   * active generation, every differing part, and for each named part the
   * stored binding (`from`) and the bundle's (`to`). The state must be
   * settled (no write hold, pending generation, owed v1 move or v1 pressure
   * episode: nothing of those is overwritten or carried along), and an
   * identical grant already in ownerAdoptions is refused, never replayed.
   * Core is proved from the commit, not the working tree: the core snapshot
   * of `commit`'s tree under the verified DNA must be `to`, and the complete
   * raw `core/` inventory on disk (dot, untracked, ignored and DNA-copy files
   * included) must be exactly that tree's files and bytes. It is staged as
   * the next pending generation; no frontier, anchor, generation or history
   * row changes.
   */
  private planOwnerAdoption(
    raw: PersistedBundleStrategyState,
    dna: Extract<DnaVerificationResult, {ok: true}>,
    hasJournal: boolean,
  ): { state: PersistedBundleStrategyState; records: OwnerAdoptionRecord[]; revalidate: () => void } | null {
    const grant = this.config.ownerAdoption;
    // Under gitPublication a DNA needs no adoption.
    const dnaPinned = this.coordinator.store.dnaSha256 !== undefined;
    const dnaChanged = dnaPinned && raw.dnaSha256 !== dna.sha256;
    const active = raw.activeGeneration;
    const pending = raw.pendingGeneration;
    const confirmedSha = (pending ?? active).coreSha256;
    const refuse = (why: string) => this.coordinator.packError(`Owner edit not adopted: ${why}; nothing was changed`);
    const coreMismatch = (disk?: string) => 'On-disk core differs from confirmed generation ' +
      `(confirmed ${confirmedSha}${disk ? `, on disk ${disk}` : ''}, active ${active.tag}${pending ? `, ${pending.tag} pending` : ''}); ` +
      'an owner core edit is adopted only by ' +
      'ownerAdoption.core naming both and the bundle commit';
    if (hasJournal) {
      // The on-disk core may hold a landed write no generation confirms; it
      // cannot be told apart from an owner edit until the hold is reconciled.
      if (dnaChanged || (grant?.core && grant.core.from === confirmedSha)) {
        throw refuse('a Review write hold is recorded; restore the bound bundle, start without ownerAdoption ' +
          'and reconcile the hold first');
      }
      return null;
    }
    if (!grant) {
      this.coordinator.confirmedCoreOf(dna.text, pending ?? active, snapshot(raw.activeFiles), coreMismatch());
      return null;
    }
    const disk = this.coordinator.loadDiskCore(dna.text);
    const coreChanged = disk.sha256 !== confirmedSha;
    const prior = raw.ownerAdoptions ?? [];
    const at = new Date(this.now()).toISOString();
    const records: OwnerAdoptionRecord[] = [
      ...(grant.dna ? [{ kind: 'dna' as const, from: grant.dna.from, to: grant.dna.to, activeGeneration: grant.generation, at }] : []),
      ...(grant.core ? [{
        kind: 'core' as const, from: grant.core.from, to: grant.core.to, commit: grant.core.commit,
        activeGeneration: grant.generation, stagedGeneration: `gen.${active.gen + 1}` as const, at,
      }] : []),
    ];
    if (!dnaChanged && !coreChanged) {
      // One disk read on this path (no verifyDiskCore re-read): a fresh
      // start's coordinator has no disk-core alert standing to clear.
      const used = records.map(r => prior.find(p => sameOwnerAdoption(p, r)));
      console.warn('[bundle-memory] ownerAdoption is inert: the stored state already matches the bundle (' +
        (used.every(Boolean) ? `adopted at ${used.map(u => u!.at).join(', ')}` : 'nothing to adopt') +
        '); remove it from the recipe');
      return null;
    }
    if (dnaChanged && !grant.dna) throw this.unadoptedDnaError(raw, dna);
    if (coreChanged && !grant.core) {
      this.coordinator.verifyDiskCore(dna.text, confirmedSha, coreMismatch(disk.sha256));
      throw refuse('the on-disk core changed during the start');
    }
    if (grant.generation !== active.tag) {
      throw refuse(`the stored active generation is ${active.tag}, not ownerAdoption.generation ${grant.generation}`);
    }
    const settleFirst = 'restore the bound bundle and start without ownerAdoption until it settles, then name the settled state';
    if (pending) throw refuse(`${pending.tag} is pending (staged, not yet activated); ${settleFirst}`);
    if (raw.v1WindowMove !== undefined && raw.v1WindowMove !== null) throw refuse(`a v1 window move is owed; ${settleFirst}`);
    if (raw.v1Pressure !== undefined && raw.v1Pressure !== null) {
      throw refuse(`a v1 pressure episode is held for Review; ${settleFirst}`);
    }
    if (grant.dna && raw.dnaSha256 !== grant.dna.from) {
      throw refuse(`the stored DNA binding is ${shownDigest(raw.dnaSha256)}, not ownerAdoption.dna.from (stale)`);
    }
    if (grant.core && confirmedSha !== grant.core.from) {
      throw refuse(`the confirmed core is ${confirmedSha}, not ownerAdoption.core.from (stale)`);
    }
    const replay = prior.find(p => records.some(r => sameOwnerAdoption(p, r)));
    if (replay) {
      throw refuse(`this ${replay.kind} grant was already adopted at ${replay.at}; an identical grant is applied once`);
    }
    if (grant.core && disk.sha256 !== grant.core.to) {
      throw refuse(`the on-disk core is ${disk.sha256}, not ownerAdoption.core.to`);
    }

    const store = this.coordinator.store;
    const want = grant.core;
    const committedFiles = want ? (() => {
      try {
        return store.committedCoreFiles(want.commit);
      } catch (err) {
        throw refuse(`the core committed at ${want.commit} could not be read (${err instanceof Error ? err.message : String(err)})`);
      }
    })() : null;
    if (want && committedFiles) {
      const committed = store.coreSnapshotOfFiles(committedFiles, dna.text);
      if (committed.sha256 !== want.to) {
        throw refuse(`the core committed at ${want.commit} is ${committed.sha256} under the verified DNA, not ownerAdoption.core.to`);
      }
    }
    // Everything the save depends on that can change outside the immutable
    // commit, read again in full on each call.
    const prove = (): void => {
      const now = dnaPinned ? store.loadVerifiedDna() : dna;
      if (!now.ok || now.sha256 !== dna.sha256 || now.text !== dna.text) {
        throw refuse('the DNA changed during the start; hold the bundle still while the Host starts');
      }
      let head: string | null = null;
      if (want && committedFiles) {
        try {
          head = store.gitHead();
        } catch {
          throw refuse('the bundle repository could not be read');
        }
        if (head !== want.commit) throw refuse(`the bundle HEAD is ${head}, not ownerAdoption.core.commit`);
        let inventory: Map<string, string>;
        try {
          inventory = store.rawCoreInventory();
        } catch (err) {
          throw refuse(`core/ on disk could not be read in full (${err instanceof Error ? err.message : String(err)})`);
        }
        const differs = inventoryDifference(committedFiles, inventory);
        if (differs) {
          throw refuse(`core/ on disk is not exactly the core committed at ${want.commit} (${differs}; uncommitted, ` +
            'untracked, ignored and dot files all count)');
        }
      }
      const expected = want ? want.to : confirmedSha;
      const again = this.coordinator.loadDiskCore(dna.text).sha256;
      if (again !== expected) throw refuse(`the on-disk core is now ${again}, not ${expected}; hold the bundle still while the Host starts`);
      if (want) {
        let still: string;
        try {
          still = store.gitHead();
        } catch {
          throw refuse('the bundle repository could not be read');
        }
        if (still !== head) throw refuse('the bundle HEAD moved during the start');
      }
    };
    prove();

    let state: PersistedBundleStrategyState = { ...raw, ...(dnaPinned ? { dnaSha256: dna.sha256 } : {}) };
    if (want) {
      const next: PendingGeneration = {
        // The active generation's note reference, as every staged generation carries it.
        ...(active.sharedNote ? { sharedNote: active.sharedNote } : {}),
        gen: active.gen + 1,
        tag: `gen.${active.gen + 1}`,
        gitCommit: want.commit,
        coreSha256: want.to,
        // Not credit: the frontier this state already holds.
        reviewedThroughSequence: raw.reviewedThroughSequence,
        createdAt: this.now(),
        provenance: [{ sourceType: 'external', id: `owner-adoption:${want.commit}` }],
      };
      state = { ...state, pendingGeneration: next };
    }
    const ownerAdoptions = [...prior, ...records];
    if (!validOwnerAdoptions(ownerAdoptions, active.gen)) throw refuse('the adoption record would not be valid');
    return { state: { ...state, ownerAdoptions }, records, revalidate: prove };
  }

  /**
   * v1IdleReview.fold: where step 2 of an Idle Review reads and keeps its task list's scan cursor.
   * The cursor this process saved comes first; otherwise the stored one (after a restart). A save keeps the cursor in
   * this process first, then in the store, and throws when the store refuses it.
   */
  private idleScanSink(): IdleScanSink {
    return {
      load: () => this.idleScanMemory ?? (this.idleScanStored && this.store ? this.store.getStateJson(this.idleScanId) : null),
      save: (cursor) => {
        this.idleScanMemory = { ...cursor };
        if (this.idleScanStored && this.store) this.store.setStateJson(this.idleScanId, cursor);
      },
    };
  }

  /** v1IdleReview.fold: the idle scan cursor as an idle pass would read it now (for an operator's read and tests). */
  getIdleScanCursor(): unknown {
    return this.idleScanSink().load();
  }

  private persistState(): void {
    if (!this.store) return;
    try {
      this.store.setStateJson(this.stateId, this.state);
    } catch (err) {
      this.storageFault = true;
      throw err;
    }
  }
}

/**
 * The state without its owed v1 window move when a window starting at `anchor` is past it. The handoff
 * (nativeReview.v1Handoff) belongs to one window: a new anchor drops the current one, and with `promote`
 * (v1HandoffOpens) the passed move's handoff becomes that of the window starting at `anchor`, in the same
 * state write as the anchor. Without it the passed move's handoff is dropped with the move.
 */
function withoutPassedV1WindowMove(
  state: PersistedBundleStrategyState,
  anchor: Sequence,
  promote = false,
): PersistedBundleStrategyState {
  let next = state;
  if (anchor !== state.anchor && (state.v1Handoff != null || state.v1CarriedThrough !== undefined)) {
    const { v1Handoff: _ended, v1CarriedThrough: _kept, ...rest } = next;
    next = rest;
  }
  const owed = state.v1WindowMove;
  // v1CarryTurnsPercent: the move is made too where the window starts at the turns it keeps.
  const carried = owed != null && anchor <= owed.throughSequence;
  if (owed == null || (carried && anchor !== owed.startSequence)) return next;
  // nativeReview.v1HandoffWake: the wake owed with that move ends with it, in the same state write.
  const { v1WindowMove: _passed, v1HandoffWake: _woken, ...left } = next;
  const rest = carried ? { ...left, v1CarriedThrough: owed.throughSequence } : left;
  return promote && owed.handoff !== undefined
    ? { ...rest, v1Handoff: { anchor, text: owed.handoff, ...(owed.asOfBoundary === true ? { asOfBoundary: true as const } : {}),
        ...(owed.entry === true ? { entry: true as const } : {}) } }
    : rest;
}

/** Chronicle's own word that a state is registered already. */
const stateExists = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === 'StateExists';

const seqOk = (v: unknown, max: number): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= max;
const countOk = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** A stored v1 pressure episode: absent, null, or exactly the persisted shape. */
function validV1ConfirmedEffects(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  const keys = Object.keys(e).sort().join(',');
  return keys === 'coreCreated,coreUpdated,creditedPasses,notesCreated,notesUpdated' &&
    countOk(e.creditedPasses) && countOk(e.notesCreated) && countOk(e.notesUpdated) &&
    countOk(e.coreCreated) && countOk(e.coreUpdated);
}

function validV1Pressure(value: unknown, currentSequence: number): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  return (p.boundary === null || seqOk(p.boundary, currentSequence)) &&
    countOk(p.attempts) && countOk(p.actualTokens) && countOk(p.capTokens) && countOk(p.limitTokens) &&
    typeof p.startedAt === 'string' && Number.isFinite(Date.parse(p.startedAt)) &&
    (p.moveThrough === undefined || seqOk(p.moveThrough, currentSequence)) &&
    (p.wakeRows === undefined || (Array.isArray(p.wakeRows) && p.wakeRows.every((id) => typeof id === 'string'))) &&
    validV1ConfirmedEffects(p.confirmedEffects);
}

/** A stored owed v1 window move: absent, null, or a boundary within the credited frontier. */
function validV1WindowMove(value: unknown, reviewedThroughSequence: number): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const move = value as Record<string, unknown>;
  return seqOk(move.throughSequence, reviewedThroughSequence) &&
    (move.startSequence === undefined || seqOk(move.startSequence, move.throughSequence as number)) && (move.handoff === undefined || typeof move.handoff === 'string') &&
    (move.entry === undefined || (move.entry === true && typeof move.handoff === 'string'));
}

/** A stored handoff wake: absent, null, or exactly a move's boundary, the last row at its credit and a count. */
export function validV1HandoffWake(value: unknown, currentSequence: number): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const wake = value as Record<string, unknown>;
  return Object.keys(wake).sort().join(',') === 'asked,tail,through' && seqOk(wake.tail, currentSequence) &&
    seqOk(wake.through, wake.tail as number) && countOk(wake.asked);
}

/** A stored window handoff: absent, null, or a text bound to a window start. */
/**
 * PersistedBundleStrategyState.v1Timeline: a count; owed entries numbered below it, in order; an open marker
 * numbered after them; the last reason as an object.
 */
function validV1Timeline(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const { next, owed, skipped, fault } = value as { next?: unknown; owed?: unknown; skipped?: unknown; fault?: unknown };
  if (typeof next !== 'number' || !Number.isSafeInteger(next) || next < 0 || !Array.isArray(owed)) return false;
  let above = -1;
  const numbered = (entry: unknown, kinds: readonly string[]): boolean => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const { ordinal, kind } = entry as { ordinal?: unknown; kind?: unknown };
    if (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal <= above || ordinal >= next) return false;
    if (typeof kind !== 'string' || !kinds.includes(kind)) return false;
    above = ordinal;
    return true;
  };
  for (const entry of owed as unknown[]) {
    if (!numbered(entry, ['credited', 'gap', 'skipped'])) return false;
  }
  if (skipped !== undefined && skipped !== null) {
    if (!numbered(skipped, ['skipped'])) return false;
    const count = (skipped as { count?: unknown }).count;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return false;
  }
  return fault === undefined || fault === null || (typeof fault === 'object' && !Array.isArray(fault));
}

function validV1Handoff(value: unknown, currentSequence: number): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const handoff = value as Record<string, unknown>;
  return seqOk(handoff.anchor, currentSequence) && typeof handoff.text === 'string' && (handoff.entry === undefined || handoff.entry === true);
}

/** A stored generation's tag, for a refusal: `gen.N`, else `unreadable`. */
function shownGeneration(value: unknown): string {
  const tag = value && typeof value === 'object' ? (value as { tag?: unknown }).tag : undefined;
  return typeof tag === 'string' && /^gen\.(?:0|[1-9][0-9]*)$/.test(tag) ? tag : 'unreadable';
}

/** A digest as stored, for a refusal: lowercase 64-hex, else `unreadable`. */
function shownDigest(value: unknown): string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : 'unreadable';
}

/** Stored v1 gap records: absent, or an array of exactly the persisted shape. */
function validV1Gaps(value: unknown, currentSequence: number): boolean {
  if (value === undefined) return true;
  return Array.isArray(value) && value.every((gap: unknown) => {
    if (!gap || typeof gap !== 'object' || Array.isArray(gap)) return false;
    const g = gap as Record<string, unknown>;
    return seqOk(g.fromSequence, currentSequence) && seqOk(g.throughSequence, currentSequence) &&
      (g.fromSequence as number) <= (g.throughSequence as number) &&
      V1_GAP_REASONS.includes(g.reason as V1GapReason) && typeof g.cause === 'string' && GAP_CAUSE_RE.test(g.cause) &&
      typeof g.at === 'string' && Number.isFinite(Date.parse(g.at)) && countOk(g.attempts);
  });
}
