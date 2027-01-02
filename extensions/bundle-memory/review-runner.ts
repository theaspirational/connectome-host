import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import {
  digest,
  OkfyDeleteRefusedError,
  OkfyWriteAmbiguousError,
  OkfyWriteRefusedError,
  OkfyMoveRefusedError,
  reviewDeleteRequestSha256,
  reviewMoveRequestSha256,
  REVIEW_SHOW_FETCH_MAX_CHARS,
  scopeReviewQueryToNotes,
  writableMemoryId,
  type ReviewListedConcept,
  type ReviewListing,
  type ReviewQueryResult,
  type ReviewShowResult,
  type ReviewWritePlan,
} from './okfy.js';
import type { ContentBlock, Membrane, NormalizedMessage, NormalizedRequest, NormalizedResponse } from '@animalabs/membrane';
import { CompressionWithdrawn, type Sequence, type StoredMessage } from '@animalabs/context-manager';
import type {
  BundleGenerationRecord,
  CoreSnapshot,
  PendingGeneration,
  ResolvedReadBeforeWriteConfig,
  ReviewProvenanceEntry,
  ReviewWriteHoldReason,
  ReviewWriteJournal,
  ReviewWriteJournalOp,
  SharedNote,
} from './types.js';
import { isReviewWriteOrigin, type ReviewFigures, type ReviewWriteOrigin, type ReviewWriteTrigger } from './write-origin.js';
import { MAX_IDLE_REVIEW_FOLDED, ORDINARY_REVIEW_PLAN_UPDATES, type ResolvedIdleReviewConfig } from './types.js';
import type { ReviewConfirmedWrites } from './notices/review-start-notice.js';
import { READER_CLIENT_TOOL_CALL_CAUSE } from './host-private-attempts.js';
import type { PrivatePassHoldHandle, PrivateRoundDeferralReason } from '@animalabs/agent-framework';
import { coreTextBytes } from './bundle-store.js';
import type { BundleMemoryCoordinator } from './coordinator.js';
import { buildAtomicUnits } from './cut-planner.js';
import { noteId, noteTree } from './notes-scope.js';
import { continuationCreate, linkedConceptIds, unlinkedCreate } from './notes-structure.js';
import { noteBytes } from './note-size.js';
import { noteSplitFault } from './note-split.js';
import { FACTS_NAMES_PAGE, FACTS_TYPE, inFactsFolder, type Facts } from './facts.js';
import { ownTypes } from './rules-language.js';
import { rulesCatalog } from './rules-read.js';
import { mendRules, parseGivenRules, refusedGiven, rulesFaultText, withWrites, writeRules, type GivenRules, type RulesWritten, withoutGiven } from './rules-write.js';
import { factsAnswer, factsCatalog, type FactsCatalog, type FactsOption } from './facts-read.js';
import { faultsText, givenFaults, parseGivenFacts, refusedLine, refusedRow, writeFacts, type GivenFact, type GivenFacts } from './facts-write.js';
import { guideHidden } from './guides.js';
import { pageDateFault, pageExpiresAt } from './frontmatter-dates.js';
import {
  IDLE_FOLD_SELECTION_LIMIT, MAX_IDLE_FOLD_CANDIDATES, selectIdleFolds, settleIdleFolds,
  type IdleFoldCandidate, type IdleFoldSelection,
} from './idle-fold-selection.js';
import {
  admitErrorMarks,
  admitUnusedReasoning,
  buildNativeReviewSuffix,
  consumePrivateRound,
  hasNativeToolUse,
  isOwnSignedReasoningBlock,
  type CompileRead,
  NativeReviewRoundRefusal,
  PRIVATE_ROUND_MAX_RESENDS,
  privateRoundRetryDelay,
  privateRoundRetrySettings,
  NATIVE_REVIEW_BUDGET_ALERT_KIND,
  NATIVE_REVIEW_HOST_PARTICIPANT,
  NATIVE_CREDIT_UNPROVEN_REASON,
  NATIVE_REVIEW_OVER_LIMIT_ALERT_KIND,
  nativeReviewRoundDiagnosticLine,
  nativeWriteRefusalDiagnosticLine,
  privateRoundDeferral,
  privateRoundFailureCause,
  privateRoundFailureStage,
  proveNativeExposure,
  replyText,
  replyWithReasoning,
  requestRefused,
  withoutReasoning,
  type CompiledForBase,
  type NativeCeiling,
  type NativeExposureProof,
  type PrivateRoundObservation,
  type PrivateRoundSend,
  type RoundFidelity,
  type RequestTokenEstimator,
} from './native-review.js';
import { OKFY_WRITE_REFUSAL_DETAILS } from './notices/review-detail-vocabulary.js';
import {
  DEFAULT_REVIEW_PROMPTS, REVIEW_WRITE_REFUSAL_CODES, ReviewPrompts, type PromptVars,
} from './review-prompts.js';
import { newTopicLines, type ReviewedTopic } from './new-topic.js';
import {
  buildTimelineFile, foldTimelineText, hasTimelineStartStamp, declaresType, isOkfyWriteId, isTimelinePageHead, reservedTimelineUpdate, reviewConceptTypes,
  timelineFileKind, timelineFoldState, timelineNeedsNotes, timelineRecordNeedsFold, timelineSourceIds, timelineSourceRow, timelineTypeFault, TIMELINE_NAMESPACE, type TimelineSource,
} from './timeline-file.js';
import { withServiceFields } from './page-fields.js';
import type { LateSourcePage, LateSourceReader, LateSourceRefusal } from './late-transcript.js';
import { LATE_REVIEW_ASSISTANT_PARTICIPANT } from './late-budget.js';
import {
  joinHostRuns,
  passJournalSummary,
  foldKeepCounts,
  JOURNAL_MAX_CHARS,
  type CompactionRecord,
  type NativeReviewCompaction,
  type PrivateTailNote,
} from './review-compaction.js';
import { WINDOW_OVER_CEILING, proveCompactedBoundary } from './window-compaction.js';
import { DEFAULT_READ_BEFORE_WRITE_LIMITS, NATIVE_LOOKUP_ROUND_ALLOWANCE_TOKENS, summaryRoomTokens } from './review-room.js';

/** The pass's stage, read by the caller: the last round begun, the refusals corrected in order, the folds. */
export interface ReviewProgress {
  round: number;
  corrections: string[];
  compactions?: CompactionRecord[];
  /** What the answered rounds took, as their provider reported it, and in how many of them the request held carried reasoning. */
  taken?: Pick<ReviewFigures, 'rounds' | 'inputTokens' | 'cachedTokens' | 'cacheWrittenTokens' | 'outputTokens' | 'reasoning'>;
  /** Opening scan, kept only until this pass settles. */
  idleFolds?: IdleFoldSelection;
}

export interface ReviewPreWriteRevalidation {
  ok: boolean;
  reason?: string;
  withdrawn?: boolean;
  /** Fixed lowercase code of a refusal (never content), e.g. `prefix-changed`. */
  code?: string;
}

export interface RunMemoryReviewOptions {
  /** Messages currently in the active window (anchor..head), oldest first. */
  messages: readonly StoredMessage[];
  /** Current durable reviewed watermark. */
  reviewedThroughSequence: Sequence;
  /** Optional current raw-window anchor for bounded operator reconciliation notices. */
  anchor?: Sequence;
  /** Same-model Membrane instance used to synthesize core updates. */
  membrane: Membrane;
  /** Model ID (defaults to agent's own model). */
  model: string;
  /** Token estimator for atomic unit boundary checks. */
  estimateTokens: (msg: StoredMessage) => number;
  /** Optional sequences with uncertain / in-flight effects that cannot be reviewed yet. */
  uncertainSequences?: ReadonlySet<Sequence>;
  /**
   * Optional synchronous revalidation run before each private OKFy read batch
   * and before continuing to a subsequent Read-Before-Write model round.
   */
  revalidateBeforeRead?: (
    maxSafeSequence: Sequence,
    sourceDigest: string,
  ) => ReviewPreWriteRevalidation;
  /**
   * Optional synchronous revalidation run after model inference returns and
   * immediately before any OKFy write or no-write credit is returned.
   */
  revalidateBeforeWrite?: (
    maxSafeSequence: Sequence,
    sourceDigest: string,
    writtenConceptId?: string,
  ) => ReviewPreWriteRevalidation;
  /**
   * gitPublication: the same question again for the whole plan, while OKFy waits with the finished commit, and with
   * nothing awaited before the attempt is opened. Absent: `revalidateBeforeWrite` is asked.
   */
  revalidateAtDispatch?: RunMemoryReviewOptions['revalidateBeforeWrite'];
  /** Opt-in native private pass (Read-Before-Write only). Absent: the legacy Review request. */
  native?: NativeReviewPassOptions;
  /**
   * Durable sink for the native write journal. `save` must persist the record
   * (or its removal, for null) before it returns and throw when it cannot: a
   * write is dispatched only after its exact operation record was saved.
   * A native plan is not written without it.
   */
  writeJournal?: { save(journal: ReviewWriteJournal | null): void };
  /**
   * Why this pass started, as the caller knows it at the start (write-origin.ts). Recorded once in the
   * plan's journal and sent with each of its writes. `fromSequence` is the first row of the source as the
   * caller knows it, and `throughSequence` its last (a late pass names its gap's; otherwise the frontier
   * this pass proposes). Without a first row no bounds are recorded. Absent: nothing is recorded or sent.
   */
  writeOrigin?: { trigger: ReviewWriteTrigger; gap?: number; fromSequence?: Sequence; throughSequence?: Sequence };
  /**
   * nativeReview.v1TimelineFiles: a Read-Before-Write pass that ends well, a no_change included, also writes
   * one new timeline page for its stretch (timeline-file.ts), as the last write of its own plan. Its kind is
   * `writeOrigin.trigger`'s, its period the stored times of the rows from `writeOrigin.fromSequence` (or
   * the first reviewed row) through the reviewed frontier. A page whose times cannot be read is not built,
   * and the pass goes on as without it, reporting `timelinePageMissing`. `session` and `branch` key the page's ID
   * to the stretch's state and branch (TimelineSource). Before the plan's first write the page is admitted
   * (admitTimelinePage): an ID OKFy takes, the type declared, and no other page where it goes; the page an
   * earlier attempt wrote for the same source is kept as it is and not written again.
   */
  timelineFile?: { session: string; branch: string;
    /** Whether an earlier pass has a page for all that this one read. Such a pass writes none if it changes nothing and leaves its gap open. */
    nothingNew?: () => boolean };
  /**
   * nativeReview.v1GapReview: a late pass over one old stretch. The request is the Host's own (the memory
   * pack and `late.transcript`: no resident request, no tool definitions), `messages` are the stretch's
   * stored rows (for provenance; they are not rendered here), and the outcome names the frontier it was
   * given: a late pass credits nothing. Not with `native`; needs Read-Before-Write.
   */
  late?: LateReviewPassOptions;
  /**
   * gap-review-5, with `late`: reads on what `late.transcript` shows cut, and knows what of it stands
   * unread. Absent: the source has nothing to read on, a "source" ref is answered as unknown, and no
   * evidence rule applies.
   */
  lateSource?: LateSourceReader;
}

export interface LateReviewPassOptions {
  /** The Host-built source (late-transcript.ts), sent in place of the stored rows' JSON lines. */
  transcript: string;
  /** Output tokens allowed to each round. */
  maxTokens: number;
  /** Ends a model round in flight (the resident has priority), or a fold; never passed to a write. */
  signal?: AbortSignal;
  /**
   * The ceiling of this pass's own route (late-budget.ts). Each request as assembled, with `outputReserveTokens`, is
   * measured against it right before it is sent, the first included; one over it is not sent, and the pass ends.
   */
  ceilingTokens: number;
  outputReserveTokens: number;
  estimateRequestTokens: RequestTokenEstimator;
  /** nativeReview.compaction by this pass's own route: only its rounds are folded, never its opening message. */
  compaction?: NativeReviewCompaction;
}

export interface NativeReviewPassOptions {
  pilotItinerary?: boolean;
  /**
   * The resident's assembled ordinary request (the shared main-round
   * assembly), sent unchanged (nothing removed) with the private Review
   * conversation appended to its messages.
   */
  prefix: NormalizedRequest;
  /**
   * nativeReview.v1IdleReview: this pass started while the conversation was idle (the early start or the
   * start before the cache expires), and the recipe gives such a pass guidance and limits of its own. Its
   * rounds, read calls and plan size are these; its guidance follows the recipe's ordinary one. Absent:
   * the ordinary guidance and limits, as for every other pass.
   */
  idleReview?: ResolvedIdleReviewConfig;
  /**
   * v1IdleReview.fold, step 1 of an Idle Review: the pass writes its timeline record and, if needed, core pages. Notes
   * are changed by step 2 (`tidy`), which the strategy starts once this pass is credited.
   */
  recordOnly?: true;
  /**
   * v1IdleReview.fold, step 2 of an Idle Review: the pass tidies the notes by the Host's task list. It is given no
   * message to review, so it proves no exposure, credits nothing and writes no timeline record. `record`: the page of
   * the last Idle Review, where it is still open.
   */
  tidy?: { tasks: IdleFoldTaskPlan; record?: string };
  /** nativeReview.v1Handoff: ask the final decision for the optional `handoff` (NATIVE_HANDOFF_LINE). */
  handoff?: boolean;
  /**
   * nativeReview.v1Handoff: the Host's statement of what precedes the window (timelineContextText): the first
   * window, or the whole Timeline record of the stretch before it. Sent in the opening message, never cut.
   */
  timelineContext?: string;
  /**
   * nativeReview.v1Timeline, with `handoff`: the handoff is also kept as the record of the stretch, so it is
   * asked for with NATIVE_HANDOFF_RECORD_LINE instead.
   */
  handoffRecord?: boolean;
  /**
   * nativeReview.v1TimelineHandoffInstructions, with `handoffRecord`: the recipe's guidance on what to note,
   * in place of the Host's own inside the record line (nativeHandoffRecordLine).
   */
  handoffInstructions?: string;
  /**
   * nativeReview.v1HandoffWake "hint", with `handoff`: also ask the final decision for the optional
   * `need_wake` (NATIVE_NEED_WAKE_LINE) and report an explicit `true` as MemoryReviewOutcome.needWake.
   */
  needWake?: boolean;
  /** `/newtopic` started this pass: it is told so, with what the command said (new-topic.ts). */
  newTopic?: ReviewedTopic;
  /** One round of `prefix` plus the private tail through the shared main-round opener. */
  sendRound: PrivateRoundSend;
  /**
   * nativeReview.compaction, where the installed framework and context manager can fold a private tail:
   * older rounds of the pass are folded into one note instead of the pass ending at the ceiling, and a
   * round the provider refuses as too long is folded and sent again once. With it the read-call cap
   * counts each lookup, not the whole pass. Absent: the pass runs as before.
   */
  compaction?: NativeReviewCompaction;
  ceiling: Extract<NativeCeiling, { ok: true }>;
  outputReserveTokens: number;
  estimateRequestTokens: RequestTokenEstimator;
  /** The compile `prefix` was assembled from (AF companion), for the exposure proof; absent: no credit. */
  compiled?: CompiledForBase;
  /** The Chronicle branch the Host reviews (name, and id where the store gives one). */
  branch: { name: string; id?: string };
  /**
   * Strategy-owned: the stored-history fence taken when the base was
   * assembled. Any change (ordinary work stored meanwhile) withdraws the
   * pass before its next effect, credit included.
   */
  fence?: string;
  /**
   * The last stored sequence `fence` covers (a blocked source's end, or the
   * v1 window's frozen boundary); absent: the whole stored history.
   */
  fenceThrough?: Sequence;
  /** nativeOpeningFingerprint of `prefix.messages` and `compiled`, taken at the opening; absent: no credit. */
  openedFingerprint?: string;
  /**
   * v1 window (nativeReview.v1Window): credit on the frozen offered boundary
   * (proveOfferedBoundary) instead of the per-row exposure proof, and signed
   * reasoning carriers are eligible. Absent: the prototype proof.
   */
  offeredBoundary?: true;
  /**
   * nativeReview.v1Snapshot: this pass goes on beside ordinary turns. `beforeRound` is awaited before each
   * round's checks: it returns once no ordinary turn is alive, or at once when the pass is to stop (the
   * checks that follow it decide that, and nothing is sent between them and the round).
   */
  snapshot?: true;
  beforeRound?: () => Promise<void>;
  /**
   * nativeReview.v1SnapshotBeside: the framework refused a round of this pass at admission, before its
   * transport (privateRoundDeferral). Awaited with the fixed reason. True: the same round is tried again,
   * and every check of the round is made again first. False or absent: the refusal ends the pass as a
   * withdrawal.
   */
  deferredRound?: (reason: PrivateRoundDeferralReason) => Promise<boolean>;
  /**
   * v1 window: the reviewed span as it stood before the async opener ran
   * (computeReviewPrefixDigest through `throughSequence`, the frozen
   * boundary). The pass reviews, and can credit, only that span, and only
   * while its stored version is still this one: a row edited in place while
   * the request was assembled (or later) is a different version from the
   * one offered, so nothing is credited. Required with `offeredBoundary`.
   */
  openedSpan?: { throughSequence: Sequence; sourceDigest: string };
  /**
   * v1 window: what the opening's own compile read before thinking binding
   * (CompileRead). Required for the one compile-time exception
   * proveOfferedBoundary admits (the resident's own signed reasoning left out
   * by CM thinking binding); absent, such a row is not credited.
   */
  compileRead?: CompileRead;
  /**
   * v1 window: AF's hold on the resident's ordinary starts, taken with the
   * opening. The strategy releases it when the pass settles (after any
   * credit is published) and treats its abort as a withdrawal before every
   * later effect of the pass.
   */
  hold?: PrivatePassHoldHandle;
  /**
   * nativeReview.compaction: makes the pass's request anew, from notes of the window's oldest parts and the rest of it word
   * for word (window-compaction.ts). Used before the first round where the request over the whole window is over the ceiling
   * (`needed`), and once where the provider refuses that round as too long: `refusedTokens` is then its measured size.
   * `opening` is the Review's own opening message, `check` is asked before every request. Null: no parts make it fit.
   */
  shorten?: {
    needed: boolean;
    run(reviewable: readonly StoredMessage[], opening: NormalizedMessage, check: () => ReviewPreWriteRevalidation, refusedTokens?: number): Promise<
      { ok: true; native: Pick<NativeReviewPassOptions, 'prefix' | 'sendRound' | 'compiled' | 'openedFingerprint' | 'compileRead' |
        'estimateRequestTokens' | 'ceiling' | 'compacted'> } | { ok: false; failure: MemoryReviewFailure } | null>;
  };
  /** Set by `shorten`: the notes `prefix` opens with, and the last message they stand for. Those were proven as they were read. */
  compacted?: { notes: readonly string[]; throughSequence: Sequence };
}

export type TimelinePageMissingReason = 'source-period-unavailable' | 'invalid-start' | 'invalid-end' | 'invalid-start-and-end';

export interface MemoryReviewOutcome {
  ok: true;
  /** Late pass only (nativeReview.v1GapReview): the refusals (fixed codes, comma-separated) the pass's corrective rounds answered. */
  lateCorrection?: string;
  reviewedThroughSequence: Sequence;
  pendingGeneration: PendingGeneration | null;
  reviewedCount: number;
  gitCommit: string | null;
  /** The final decision's optional handoff for the next context window (parseRbwHandoff); absent: none usable. */
  handoff?: string;
  /** NativeReviewPassOptions.needWake: the final decision said `"need_wake": true`. Absent: it was not asked, or did not say so. */
  needWake?: true;
  /**
   * nativeReview.v1TimelineFiles: the timeline page this pass wrote and had confirmed, as the window after it
   * shows it (TimelineFile.entry). Absent when disabled, kept (`timelinePageKept`) or missing (`timelinePageMissing`).
   */
  timelineEntry?: string;
  /** nativeReview.v1TimelineFiles: the page an earlier attempt wrote for this pass's source, kept and not written again. */
  timelinePageKept?: string;
  /** A page was requested but its source period was unusable. Not a write, a kept page or a credit failure. */
  timelinePageMissing?: TimelinePageMissingReason;
  /** Native: the refusals (fixed codes, comma-separated) the pass's corrective rounds answered. */
  nativeCorrection?: string;
  /** nativeReview.compaction: each fold of the pass's private tail (figures and fixed words only). */
  nativeCompactions?: CompactionRecord[];
  /**
   * Native v1 window: count of proven eligible rows whose only compiled
   * omission was the resident's own signed reasoning left out by CM thinking
   * binding (every visible block and tool exchange carried verbatim). Absent when 0.
   */
  ownSignedThinkingOmittedCount?: number;
  /**
   * A credited no_change (or empty plan) whose evidence was incomplete: the
   * latest read of `truncatedReads` concepts this pass requested was cut at
   * the show cap and never read in full. Counts only; it says nothing of why
   * the Review decided as it did.
   */
  incompleteEvidence?: { truncatedReads: number };
  /**
   * Exact counts of OKFy writes that received verified direct receipts and
   * passed post-write core verification in this pass (all zeros for an
   * explicit `no_change`; never counts offered, refused, or uncertain writes).
   */
  confirmedWrites?: ReviewConfirmedWrites;
  /** Idle only: confirmed folds of records known open at the scan. Excludes this pass's new record.
   * A partial or rotated scan gives no remaining count. Not persisted. */
  idleFolds?: { knownOpen: number; confirmed: number; remaining: number | null };
  /** The final decision's summary, as parsed (nativeReview.v1Timeline). */
  summary?: string;
  /**
   * The writes of this pass that received a verified receipt and passed the post-write core check, in the
   * order they were made, each with the commit its own receipt named (nativeReview.v1Timeline). Absent when
   * the pass wrote nothing.
   */
  /** A move names its new ID as `path` and its old one as `from`; a fold names the timeline page it marked. */
  confirmedPaths?: Array<{ path: string; mode: 'create' | 'update' | 'delete' | 'move' | 'fold'; from?: string; commit: string }>;
  /** Late pass: the final decision said its answer depends on material the source left out. */
  incomplete?: true;
  /** What the pass took: numbers only, for the log line of its end. */
  figures?: ReviewFigures;
}

/** incompleteEvidence for a credited no_change: concepts whose latest read in the pass was truncated. */
function truncatedReadEvidence(shownById: ReadonlyMap<string, ReviewShowResult>): { incompleteEvidence?: { truncatedReads: number } } {
  let truncatedReads = 0;
  for (const shown of shownById.values()) if (shown.exists && shown.truncated) truncatedReads++;
  return truncatedReads > 0 ? { incompleteEvidence: { truncatedReads } } : {};
}

export type NativeReviewFailureCode =
  | NativeReviewRoundRefusal['code']
  | 'round-failed'
  | 'window-compaction-failed'
  | 'tool-refused'
  | 'dna-unavailable'
  | 'invalid-decision'
  | 'reply-empty'
  | 'itinerary-decision-refused'
  | 'lookup-unavailable'
  | 'lookup-failed'
  | 'lookup-repeated'
  | 'revalidation-refused'
  | 'candidate-search-required'
  | 'plan-scope-refused'
  | 'plan-read-context-unproven'
  | 'plan-read-evicted'
  | 'plan-search-required'
  | 'plan-target-unread'
  | 'plan-target-truncated'
  | 'plan-base-mismatch'
  | 'plan-write-preflight-failed'
  | 'write-refused';

/** Most independent updates one native plan may carry (an idle pass may have its own: v1IdleReview). */
export const MAX_NATIVE_PLAN_UPDATES = ORDINARY_REVIEW_PLAN_UPDATES;

export interface MemoryReviewFailure {
  ok: false;
  reason: string;
  /**
   * Present when a dispatched OKFy write did not complete with a verified
   * direct committed receipt + matching core snapshot (`unknown`), or when a
   * multi-write plan stopped after at least one confirmed write with every
   * dispatched outcome known (`partial`). Either way Review and rollover are
   * stopped and nothing is credited.
   */
  writeOutcome?: 'unknown' | 'partial';
  conceptId?: string;
  operationId?: string;
  /** True when the pass was withdrawn by shutdown/surgery/hold rather than failing. */
  withdrawn?: boolean;
  /** Fixed diagnostic category; never derive this from reason or response content. */
  nativeFailureCode?: NativeReviewFailureCode;
  /**
   * The specific stage under that category, a fixed lowercase token: the
   * decision refusal (ReviewDecisionRefusalCode), the reader's refusal
   * detail or failure stage (privateRoundFailureStage), or the empty reply's
   * kind. Never response content, input values or provider text.
   */
  nativeFailureDetail?: string;
  /** Native: the round the pass had begun when it failed. */
  nativeFailureRound?: number;
  /**
   * Native round failure only: how the private stream ended, a fixed local
   * token (privateRoundFailureCause: the wrapper's PrivateCallCause,
   * `stream-cancelled`, ...). Never provider text, an error message or content.
   */
  nativeFailureCause?: string;
  /** Native: the refusals (fixed codes, comma-separated) the pass's corrective rounds answered. */
  nativeCorrection?: string;
  /** nativeReview.compaction: each fold of the pass's private tail (figures and fixed words only). */
  nativeCompactions?: CompactionRecord[];
  /** The refusing revalidation's own fixed code, when a revalidation refused (ReviewPreWriteRevalidation.code). */
  revalidationCode?: string;
  /**
   * Late pass only (nativeReview.v1GapReview): the fixed label of a failure that carries no revalidation
   * code, so that no late pass ends without saying why. Fixed words only: never an ID, a query or a text.
   */
  lateFailureCode?: string;
  /** Late pass only: the provider refused its first request as too long, and this was that request's measured size, reply included. */
  lateRefusedTokens?: number;
  /**
   * nativeReview.v1GapReview: notes of this pass's plan were confirmed before the plan ended at a later write
   * that was refused or not sent, with nothing unknown. They are kept as ordinary bundle content and no entry
   * is recorded for the gap.
   */
  lateNotesKept?: true;
  /** Late pass only: the refusals (fixed codes, comma-separated) the pass's corrective rounds answered. */
  lateCorrection?: string;
  /** What the pass took: numbers only, for the log line of its end. */
  figures?: ReviewFigures;
  /** Native pass only: stopped by the per-round budget check (alert already raised). */
  nativeBudgetStop?: true;
  /**
   * Native pass only: the final answer did not prove the whole eligible
   * span carried across the pass; nothing written or credited.
   */
  nativeCreditWithheld?: {
    finalAction: 'no_change' | 'plan';
    rounds: number;
    readCallsUsed: number;
    /** Same-pass exposure proof (bounded figures only). */
    exposure: NativeExposureProof;
  };
  withdrawnError?: unknown;
}

const MESSAGE_BLOCK_KEYS = new Set(['type', 'text', 'rawItem']);
const MESSAGE_RAW_ITEM_KEYS = new Set(['type', 'id', 'role', 'status', 'phase', 'content']);
const OUTPUT_TEXT_PART_KEYS = new Set(['type', 'text', 'annotations', 'logprobs']);
const TOOL_USE_BLOCK_KEYS = new Set(['type', 'id', 'name', 'input', 'rawItem']);
const FUNCTION_CALL_RAW_ITEM_KEYS = new Set(['type', 'id', 'call_id', 'name', 'arguments', 'status']);
const REDACTED_THINKING_BLOCK_KEYS = new Set([
  'type',
  'data',
  'rawItem',
  'itemId',
  'outputIndex',
  'tokenEstimate',
]);
const REASONING_RAW_ITEM_KEYS = new Set(['type', 'id', 'encrypted_content', 'summary', 'content', 'status']);
const MAX_JSON_NESTING_DEPTH = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function rawItemDedupKey(rawItem: Record<string, unknown>): string | null {
  if (typeof rawItem.id === 'string') {
    return `${typeof rawItem.type === 'string' ? rawItem.type : ''}:${rawItem.id}`;
  }
  try {
    return JSON.stringify(rawItem);
  } catch {
    return null;
  }
}

/**
 * Parse a JSON object string while rejecting duplicate keys at every nesting
 * level so `rawItem.arguments` cannot hide a shadowed key from `block.input`.
 */
function parseStrictJsonObject(raw: string): Record<string, unknown> | null {
  let pos = 0;
  const skipWs = () => {
    while (pos < raw.length) {
      const ch = raw[pos];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') pos++;
      else break;
    }
  };
  const parseString = (): string | null => {
    if (raw[pos] !== '"') return null;
    const start = pos++;
    while (pos < raw.length) {
      const ch = raw[pos++]!;
      if (ch === '\\') {
        if (pos >= raw.length) return null;
        pos++;
      } else if (ch === '"') {
        try {
          const parsed = JSON.parse(raw.slice(start, pos));
          return typeof parsed === 'string' ? parsed : null;
        } catch {
          return null;
        }
      }
    }
    return null;
  };
  const parseValue = (depth: number): { ok: true; value: unknown } | { ok: false } => {
    if (depth > MAX_JSON_NESTING_DEPTH) return { ok: false };
    skipWs();
    if (pos >= raw.length) return { ok: false };
    const ch = raw[pos]!;
    if (ch === '{') return parseObject(depth + 1);
    if (ch === '[') return parseArray(depth + 1);
    if (ch === '"') {
      const str = parseString();
      return str === null ? { ok: false } : { ok: true, value: str };
    }
    if (raw.startsWith('true', pos)) {
      pos += 4;
      return { ok: true, value: true };
    }
    if (raw.startsWith('false', pos)) {
      pos += 5;
      return { ok: true, value: false };
    }
    if (raw.startsWith('null', pos)) {
      pos += 4;
      return { ok: true, value: null };
    }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(raw.slice(pos));
    if (!numMatch) return { ok: false };
    const token = numMatch[0];
    pos += token.length;
    const num = Number(token);
    return Number.isFinite(num) ? { ok: true, value: num } : { ok: false };
  };
  const parseArray = (depth: number): { ok: true; value: unknown[] } | { ok: false } => {
    pos++; // '['
    skipWs();
    const out: unknown[] = [];
    if (raw[pos] === ']') {
      pos++;
      return { ok: true, value: out };
    }
    while (true) {
      const elem = parseValue(depth);
      if (!elem.ok) return { ok: false };
      out.push(elem.value);
      skipWs();
      if (raw[pos] === ',') {
        pos++;
        continue;
      }
      if (raw[pos] === ']') {
        pos++;
        return { ok: true, value: out };
      }
      return { ok: false };
    }
  };
  const parseObject = (depth: number): { ok: true; value: Record<string, unknown> } | { ok: false } => {
    pos++; // '{'
    skipWs();
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    if (raw[pos] === '}') {
      pos++;
      return { ok: true, value: out };
    }
    while (true) {
      skipWs();
      const key = parseString();
      if (key === null || seen.has(key)) return { ok: false };
      seen.add(key);
      skipWs();
      if (raw[pos] !== ':') return { ok: false };
      pos++;
      const val = parseValue(depth);
      if (!val.ok) return { ok: false };
      if (key === '__proto__') {
        Object.defineProperty(out, key, {
          value: val.value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      } else {
        out[key] = val.value;
      }
      skipWs();
      if (raw[pos] === ',') {
        pos++;
        continue;
      }
      if (raw[pos] === '}') {
        pos++;
        return { ok: true, value: out };
      }
      return { ok: false };
    }
  };
  skipWs();
  if (raw[pos] !== '{') return null;
  const result = parseObject(0);
  if (!result.ok) return null;
  skipWs();
  if (pos !== raw.length) return null;
  return result.value;
}

/**
 * Verify a Responses assistant pure-text `message` rawItem (only completed
 * `output_text` parts without annotations/logprobs; refuses `refusal`, media,
 * incomplete status, non-assistant roles, or unknown fields).
 */
function verifyResponsesMessageRawItem(rawItem: unknown): string[] | null {
  if (!isPlainObject(rawItem) || !hasOnlyKeys(rawItem, MESSAGE_RAW_ITEM_KEYS)) return null;
  if (rawItem.type !== 'message' || rawItem.role !== 'assistant') return null;
  if (rawItem.id !== undefined && (typeof rawItem.id !== 'string' || !rawItem.id)) return null;
  if (rawItem.status !== undefined && rawItem.status !== 'completed') return null;
  if (
    rawItem.phase !== undefined &&
    rawItem.phase !== null &&
    rawItem.phase !== 'commentary' &&
    rawItem.phase !== 'final_answer'
  ) {
    return null;
  }
  if (!Array.isArray(rawItem.content) || rawItem.content.length === 0) return null;

  const texts: string[] = [];
  for (const part of rawItem.content) {
    if (!isPlainObject(part) || !hasOnlyKeys(part, OUTPUT_TEXT_PART_KEYS)) return null;
    if (part.type !== 'output_text' || typeof part.text !== 'string') return null;
    if (part.annotations !== undefined && (!Array.isArray(part.annotations) || part.annotations.length !== 0)) {
      return null;
    }
    if (part.logprobs !== undefined && (!Array.isArray(part.logprobs) || part.logprobs.length !== 0)) {
      return null;
    }
    texts.push(part.text);
  }
  return texts;
}

/**
 * Verify a Responses `function_call` rawItem matches the normalized `tool_use`
 * block exactly (id/call_id, name, parsed JSON arguments, completed status).
 */
function verifyResponsesFunctionCallRawItem(
  block: Extract<ContentBlock, { type: 'tool_use' }>,
  rawItem: unknown,
): boolean {
  if (!hasOnlyKeys(block as unknown as Record<string, unknown>, TOOL_USE_BLOCK_KEYS)) return false;
  if (!isPlainObject(rawItem) || !hasOnlyKeys(rawItem, FUNCTION_CALL_RAW_ITEM_KEYS)) return false;
  if (rawItem.type !== 'function_call') return false;
  if (rawItem.id !== undefined && (typeof rawItem.id !== 'string' || !rawItem.id)) return false;
  if (rawItem.call_id !== undefined && (typeof rawItem.call_id !== 'string' || !rawItem.call_id)) return false;
  if (rawItem.status !== undefined && rawItem.status !== 'completed') return false;
  const rawCallId = typeof rawItem.call_id === 'string' ? rawItem.call_id : rawItem.id;
  if (typeof rawCallId !== 'string' || !rawCallId || rawCallId !== block.id) return false;
  if (typeof rawItem.name !== 'string' || rawItem.name !== block.name) return false;
  if (typeof rawItem.arguments !== 'string') return false;
  const parsedArgs = parseStrictJsonObject(rawItem.arguments);
  if (!parsedArgs) return false;
  return isDeepStrictEqual(parsedArgs, block.input);
}

/**
 * Narrowly recognize a verified nonvisible Responses encrypted reasoning
 * carrier (`type: 'redacted_thinking'` backed by `rawItem.type === 'reasoning'`
 * with matching `encrypted_content` and empty/absent visible `summary` and
 * `content`). Preserved in storage, never decoded or exported to Review.
 */
function isVerifiedOpaqueReasoningCarrier(block: Record<string, unknown>, rawItem: unknown): boolean {
  if (block.type !== 'redacted_thinking') return false;
  if (!hasOnlyKeys(block, REDACTED_THINKING_BLOCK_KEYS)) return false;
  if (typeof block.data !== 'string' || !block.data) return false;
  if (!isPlainObject(rawItem) || !hasOnlyKeys(rawItem, REASONING_RAW_ITEM_KEYS)) return false;
  if (rawItem.type !== 'reasoning') return false;
  if (typeof rawItem.encrypted_content !== 'string' || rawItem.encrypted_content !== block.data) return false;
  if (rawItem.id !== undefined && (typeof rawItem.id !== 'string' || !rawItem.id)) return false;
  if (block.itemId !== undefined && (typeof block.itemId !== 'string' || block.itemId !== rawItem.id)) return false;
  if (
    block.outputIndex !== undefined &&
    (typeof block.outputIndex !== 'number' || !Number.isInteger(block.outputIndex) || block.outputIndex < 0)
  ) {
    return false;
  }
  if (
    block.tokenEstimate !== undefined &&
    (typeof block.tokenEstimate !== 'number' || !Number.isFinite(block.tokenEstimate) || block.tokenEstimate < 0)
  ) {
    return false;
  }
  if (rawItem.summary !== undefined && (!Array.isArray(rawItem.summary) || rawItem.summary.length !== 0)) {
    return false;
  }
  if (rawItem.content !== undefined && (!Array.isArray(rawItem.content) || rawItem.content.length !== 0)) {
    return false;
  }
  if (rawItem.status !== undefined && rawItem.status !== 'completed') return false;
  return true;
}

// buildAtomicUnits supplies the span. Admit it only if every block can be
// quoted verbatim or projected from a verified equivalent Responses item, every
// result has an unambiguous preceding use in the unit, and no visible content
// is omitted. Original StoredMessage objects are never mutated.
/**
 * An Anthropic signed reasoning carrier as stored (`thinking` with a signature,
 * or `redacted_thinking` with opaque data), with no other member than AF's
 * pricing stamp. Admitted only for the v1 native window (signedThinking), where
 * the frozen base carries it intact (or CM thinking binding provably omits
 * only the resident's own carrier); it is never quoted to the Host.
 */
function isSignedThinkingCarrier(block: Record<string, unknown>): boolean {
  return isOwnSignedReasoningBlock(block);
}

const INLINE_IMAGE_BLOCK_KEYS = new Set(['type', 'source', 'tokenEstimate']);
const INLINE_IMAGE_SOURCE_KEYS = new Set(['type', 'data', 'mediaType', 'media_type']);

/**
 * An image block in the one form admitted for the v1 native window: inline
 * base64 bytes and nothing else (no URL source, no `sourceUrl`, no raw form,
 * no member a formatter might send in place of the bytes). The pass reads the
 * image in the request itself; the Host never quotes it. Whether the request
 * carried it is not decided here: that is the exposure proof's
 * (proveOfferedBoundary: the compile holds the stored block, the base carries
 * that object, and membrane reports the message unaltered, which it does not
 * when it sends a placeholder for bytes that are not an accepted image).
 */
function isInlineImageBlock(block: Record<string, unknown>): boolean {
  const source = block.source;
  return (
    hasOnlyKeys(block, INLINE_IMAGE_BLOCK_KEYS) &&
    isPlainObject(source) &&
    hasOnlyKeys(source, INLINE_IMAGE_SOURCE_KEYS) &&
    source.type === 'base64' &&
    typeof source.data === 'string' &&
    source.data !== '' &&
    (source.mediaType === undefined || typeof source.mediaType === 'string') &&
    (source.media_type === undefined || typeof source.media_type === 'string')
  );
}

/**
 * `signedThinking` is the v1 native window (nativeReview.v1Window): there, and
 * only there, signed reasoning carriers and inline images are eligible.
 */
function projectReviewableUnit(rows: readonly StoredMessage[], signedThinking = false): ContentBlock[][] | null {
  const calls = new Set<string>();
  const answered = new Set<string>();
  const projectedRows: ContentBlock[][] = [];

  for (const row of rows) {
    if (row.bodyGroupId) return null;
    if (
      row.metadata &&
      typeof row.metadata === 'object' &&
      (row.metadata as Record<string, unknown>).openaiResponsesItems !== undefined
    ) {
      return null;
    }
    if (!Array.isArray(row.content)) return null;

    const projectedRow: ContentBlock[] = [];
    const seenRawItemKeys = new Set<string>();
    let sawNonvisibleCarrier = false;

    for (let idx = 0; idx < row.content.length; ) {
      const block = row.content[idx]!;
      if (!isPlainObject(block)) return null;
      const hasRawItem = 'rawItem' in block && block.rawItem !== undefined;

      switch (block.type) {
        case 'text': {
          if (typeof block.text !== 'string') return null;
          if (!hasRawItem) {
            projectedRow.push(block as ContentBlock);
            idx++;
            break;
          }
          if (!hasOnlyKeys(block, MESSAGE_BLOCK_KEYS)) return null;
          const partTexts = verifyResponsesMessageRawItem(block.rawItem);
          if (!partTexts || idx + partTexts.length > row.content.length) return null;
          const key = rawItemDedupKey(block.rawItem as Record<string, unknown>);
          if (key === null || seenRawItemKeys.has(key)) return null;
          seenRawItemKeys.add(key);

          for (let partIdx = 0; partIdx < partTexts.length; partIdx++) {
            const candidate = row.content[idx + partIdx];
            if (
              !isPlainObject(candidate) ||
              !hasOnlyKeys(candidate, MESSAGE_BLOCK_KEYS) ||
              candidate.type !== 'text' ||
              typeof candidate.text !== 'string' ||
              candidate.text !== partTexts[partIdx]
            ) {
              return null;
            }
            if (partIdx > 0 && !isDeepStrictEqual(candidate.rawItem, block.rawItem)) {
              return null;
            }
            projectedRow.push({ type: 'text', text: candidate.text });
          }
          idx += partTexts.length;
          break;
        }
        case 'tool_use': {
          if (
            typeof block.id !== 'string' ||
            !block.id ||
            typeof block.name !== 'string' ||
            !block.name ||
            calls.has(block.id) ||
            block.unparseableInput !== undefined ||
            !isPlainObject(block.input)
          ) {
            return null;
          }
          const typedBlock = block as Extract<ContentBlock, { type: 'tool_use' }>;
          if (hasRawItem) {
            if (!verifyResponsesFunctionCallRawItem(typedBlock, block.rawItem)) return null;
            const key = rawItemDedupKey(block.rawItem as Record<string, unknown>);
            if (key === null || seenRawItemKeys.has(key)) return null;
            seenRawItemKeys.add(key);
            projectedRow.push({
              type: 'tool_use',
              id: typedBlock.id,
              name: typedBlock.name,
              input: typedBlock.input,
            });
          } else {
            projectedRow.push(typedBlock);
          }
          calls.add(typedBlock.id);
          idx++;
          break;
        }
        case 'tool_result': {
          if (hasRawItem) return null;
          const typedBlock = block as Extract<ContentBlock, { type: 'tool_result' }>;
          if (
            typeof typedBlock.toolUseId !== 'string' ||
            !calls.has(typedBlock.toolUseId) ||
            answered.has(typedBlock.toolUseId)
          ) {
            return null;
          }
          if (
            typeof typedBlock.content !== 'string' &&
            !(
              Array.isArray(typedBlock.content) &&
              typedBlock.content.every(
                (b) => b.type === 'text' && typeof b.text === 'string' && b.rawItem === undefined,
              )
            )
          ) {
            return null;
          }
          answered.add(typedBlock.toolUseId);
          projectedRow.push(typedBlock);
          idx++;
          break;
        }
        case 'image': {
          // v1 native window only, inline form only; carried as stored.
          if (!signedThinking || !isInlineImageBlock(block)) return null;
          projectedRow.push(block as ContentBlock);
          idx++;
          break;
        }
        case 'thinking': {
          if (!signedThinking || !isSignedThinkingCarrier(block)) return null;
          // Signed reasoning: kept intact in storage and in the frozen base, never quoted to Review.
          sawNonvisibleCarrier = true;
          idx++;
          break;
        }
        case 'redacted_thinking': {
          if (!hasRawItem && signedThinking && isSignedThinkingCarrier(block)) {
            sawNonvisibleCarrier = true;
            idx++;
            break;
          }
          if (!hasRawItem || !isVerifiedOpaqueReasoningCarrier(block, block.rawItem)) return null;
          const key = rawItemDedupKey(block.rawItem as Record<string, unknown>);
          if (key === null || seenRawItemKeys.has(key)) return null;
          seenRawItemKeys.add(key);
          // Nonvisible provider metadata: keep intact in storage, never quote to Review.
          sawNonvisibleCarrier = true;
          idx++;
          break;
        }
        default:
          return null;
      }
    }

    // Refuse rows that contain only nonvisible reasoning carriers and no visible content.
    if (sawNonvisibleCarrier && projectedRow.length === 0) return null;
    projectedRows.push(projectedRow);
  }

  return answered.size === calls.size ? projectedRows : null;
}

export interface ReadBeforeWriteUpdate {
  path: string;
  mode: 'create' | 'update';
  /** The version the reply says it changes. The Host has its own from its read: only the base of an older one refuses (resolveBase). */
  baseSha256?: string;
  /** The whole page. With `patch` it is empty until the Host has applied the patch (resolvePatches). */
  content: string;
  /** Instead of `content`, on an update: exact pieces of the page as it is, each with what takes its place. */
  patch?: ReadonlyArray<{ old: string; new: string }>;
  rationale?: string;
  /** Late pass: the stored rows of the stretch (their sequence numbers) this update rests on. */
  evidence?: number[];
}

/**
 * An idle Review delete (okfy_reorganize action "delete"): a notes/ page outside notes/timeline/, at the base
 * this pass read. `replacedBy`: the notes/ page that holds what it said (merged into or split out to); OKFy
 * rewrites every link to the deleted page there. Without it, a page that still links to it refuses the plan.
 */
export interface ReadBeforeWriteDelete {
  path: string;
  baseSha256: string;
  replacedBy?: string;
  rationale?: string;
}

/**
 * An idle Review move (okfy_reorganize action "move"): a notes/ page outside notes/timeline/, at the base this pass
 * read, to a new notes/ ID outside notes/timeline/ that this pass read as absent. OKFy moves the page whole and
 * rewrites every link to it.
 */
export interface ReadBeforeWriteMove {
  path: string;
  baseSha256: string;
  destination: string;
  rationale?: string;
}

export type ReadBeforeWriteStep =
  | {
      action: 'no_change';
      summary: string;
      candidates: string[];
      handoff?: string;
      needWake?: true;
      incomplete?: true;
      /** The idle_work option: whether the final decision said its record leaves work for Idle (absent: it did not say). */
      idleWork?: boolean;
      /** What the topic pages should say, left for Idle Review on the pass's timeline page ("for_notes"). */
      forNotes?: string;
      splitSkipped?: { page: string; reason: string };
      /** The `facts` option: rows and names for the pages under notes/facts/, which the Host writes (facts-write.ts). */
      given?: GivenFacts;
    }
  | {
      action: 'lookup';
      summary: string;
      candidates: string[];
      /** `type: 'timeline'`: a search of the Host's timeline records alone; without it they are left out. */
      queries: Array<{ text: string; type?: 'timeline' }>;
      shows: string[];
      /** Late pass: refs of omitted parts of the source to read on. Absent: none asked. */
      source?: string[];
      /** Ordinary and idle native passes: branches of the bundle to list as a tree ("tree"). Absent: none asked. */
      trees?: ReadBeforeWriteTreeRequest[];
    }
  | {
      action: 'plan';
      summary: string;
      candidates: string[];
      updates: ReadBeforeWriteUpdate[];
      /** Idle pass only, where OKFy can delete: the pages this plan deletes, after its notes writes. */
      deletes?: ReadBeforeWriteDelete[];
      /** Idle pass only, where OKFy can move: the pages this plan moves, after its notes writes and before its deletes. */
      moves?: ReadBeforeWriteMove[];
      /**
       * Idle pass only, with v1IdleReview.fold: the timeline pages this plan carried into topic pages; the Host marks
       * each `folded: true` after every other write of the plan, its core writes included.
       */
      folded?: string[];
      handoff?: string;
      needWake?: true;
      incomplete?: true;
      /** The idle_work option: whether the final decision said its record leaves work for Idle (absent: it did not say). */
      idleWork?: boolean;
      /** What the topic pages should say, left for Idle Review on the pass's timeline page ("for_notes"). */
      forNotes?: string;
      splitSkipped?: { page: string; reason: string };
      /** The `facts` option: rows and names for the pages under notes/facts/, which the Host writes (facts-write.ts). */
      given?: GivenFacts;
    };

/** One entry of a lookup's "tree": a core/ or notes/ branch (or the root of either) and how many levels to list. */
export interface ReadBeforeWriteTreeRequest {
  path: string;
  depth: number;
}

/** A late pass's final decision may also say that its answer depends on what the source left out. */
const RBW_LATE_FINAL_KEYS = new Set(['action', 'summary', 'candidates', 'updates', 'handoff', 'incomplete']);
/** The most characters of the reason an idle pass gives for splitting no oversized page. */
const MAX_SPLIT_REASON_CHARS = 300;
const RBW_NO_CHANGE_KEYS = new Set(['action', 'summary', 'candidates', 'updates', 'handoff']);
const RBW_LOOKUP_KEYS = new Set(['action', 'summary', 'candidates', 'queries', 'shows']);
const RBW_PLAN_KEYS = new Set(['action', 'summary', 'candidates', 'updates', 'handoff']);
/** An idle plan that may fold timeline pages (v1IdleReview.fold). */
const RBW_FOLD_PLAN_KEYS = new Set([...RBW_PLAN_KEYS, 'folded']);
/** The pages a plan may fold: the Host's own timeline pages. */
const foldableTimelineId = (id: string): boolean => id.startsWith('notes/timeline/') && writableMemoryId.test(id);
const RBW_QUERY_ITEM_KEYS = new Set(['text', 'type']);
const RBW_UPDATE_ITEM_KEYS = new Set(['path', 'mode', 'baseSha256', 'content', 'patch', 'rationale']);
/** A late lookup may also read on what its source shows cut, and a late update names the rows it rests on. */
const RBW_LATE_LOOKUP_KEYS = new Set([...RBW_LOOKUP_KEYS, 'source']);
/** An ordinary or idle native lookup may also ask for trees. */
const RBW_TREE_LOOKUP_KEYS = new Set([...RBW_LOOKUP_KEYS, 'tree']);
const RBW_TREE_ITEM_KEYS = new Set(['path', 'depth']);
/** The most trees one lookup asks for, and the levels one may list. */
export const MAX_RBW_TREES = 4;
export const MAX_RBW_TREE_DEPTH = 8;
export const DEFAULT_RBW_TREE_DEPTH = 2;
/** A branch a tree may start at: `core` or `notes`, or a deeper prefix of either. */
const TREE_PATH_RE = /^(?:core|notes)(?:\/[a-z0-9][a-z0-9_-]*)*$/;
const RBW_LATE_UPDATE_ITEM_KEYS = new Set([...RBW_UPDATE_ITEM_KEYS, 'evidence']);
/** An idle pass that may delete: a delete entry names the page that replaces it. */
const RBW_DELETE_UPDATE_ITEM_KEYS = new Set([...RBW_UPDATE_ITEM_KEYS, 'replacedBy']);
/** An idle pass that may move: a move entry names its new ID. */
const RBW_MOVE_UPDATE_ITEM_KEYS = new Set([...RBW_UPDATE_ITEM_KEYS, 'destination']);
const RBW_REORGANIZE_UPDATE_ITEM_KEYS = new Set([...RBW_DELETE_UPDATE_ITEM_KEYS, 'destination']);
/** The pages an idle delete may name: notes/, never the Host's own timeline pages. */
const deletableNoteId = (id: string): boolean => id.startsWith('notes/') && !id.startsWith('notes/timeline/') && writableMemoryId.test(id);
export const MAX_RBW_SOURCE_REFS = 8;
export const MAX_RBW_EVIDENCE_ROWS = 32;
/**
 * Late: how many rounds of one pass the Host may answer a plan with the unread cut text its evidence names, and how
 * many omitted parts it may read on in each.
 */
export const MAX_LATE_AUTO_READS = 3;
export const MAX_LATE_AUTO_READ_REFS = MAX_RBW_EVIDENCE_ROWS;
/** A ref as the late source prints it: row, block and the first omitted character. */
const SOURCE_REF_RE = /^s\d{1,15}\.\d{1,6}@\d{1,9}$/;
const MAX_RBW_CANDIDATES = 32;
const MAX_RBW_CANDIDATE_CHARS = 300;
const MAX_RBW_SUMMARY_CHARS = 1000;
/** The length a Review is asked to keep its Timeline record to. A longer record is kept whole: nothing is cut. */
export const MAX_RBW_HANDOFF_CHARS = 2400;
const MAX_RBW_RATIONALE_CHARS = 500;
const MAX_RBW_QUERY_CHARS = 500;
const MAX_RBW_UPDATE_BYTES = 256 * 1024;

/**
 * The size limits the decision parser enforces (parseReadBeforeWriteStep,
 * after trimming each string), stated to the model from the same constants
 * so the protocol and the parser cannot disagree.
 */
export function readBeforeWriteFieldLimitsLine(p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS): string {
  return p.text('fieldLimits', {
    summaryChars: MAX_RBW_SUMMARY_CHARS, candidates: MAX_RBW_CANDIDATES, candidateChars: MAX_RBW_CANDIDATE_CHARS,
    queryChars: MAX_RBW_QUERY_CHARS, rationaleChars: MAX_RBW_RATIONALE_CHARS, contentBytes: MAX_RBW_UPDATE_BYTES,
  });
}
export const READ_BEFORE_WRITE_FIELD_LIMITS_LINE = readBeforeWriteFieldLimitsLine();
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * The fixed detail of a refused field (ReviewDecisionError.detail): the field as the Host names it, with an
 * index where it has one, and either the size it had against its limit or the word "type". Never its content.
 */
const fieldOver = (field: string, got: number, limit: number): string => `${field}:${got}>${limit}`;
/** The same for the model: a clause of the refusal text (refusalText). */
const sizeFault = (field: string, got: number, limit: number, unit: string): string => `${field} holds ${got} ${unit}, at most ${limit} fit`;
/** An ID the reply named, quoted for the refusal text, its middle never needed. */
const quotedId = (id: string): string => JSON.stringify(id.length > 120 ? `${id.slice(0, 120)}\u2026` : id);

function parseRbwCandidates(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new ReviewDecisionError('field-invalid', '"candidates" must be an array of strings', 'candidates:type');
  }
  if (raw.length > MAX_RBW_CANDIDATES) {
    throw new ReviewDecisionError('field-invalid', sizeFault('"candidates"', raw.length, MAX_RBW_CANDIDATES, 'entries'),
      fieldOver('candidates', raw.length, MAX_RBW_CANDIDATES));
  }
  const out: string[] = [];
  for (const [index, item] of raw.entries()) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new ReviewDecisionError('field-invalid', `candidates[${index}] must be a non-empty string`, `candidates[${index}]:type`);
    }
    const trimmed = item.trim();
    if (trimmed.length > MAX_RBW_CANDIDATE_CHARS) {
      throw new ReviewDecisionError('field-invalid', sizeFault(`candidates[${index}]`, trimmed.length, MAX_RBW_CANDIDATE_CHARS, 'characters'),
        fieldOver(`candidates[${index}]`, trimmed.length, MAX_RBW_CANDIDATE_CHARS));
    }
    out.push(trimmed);
  }
  return out;
}

/**
 * The optional Timeline record of a final decision (`no_change` or `plan`; its field is named `handoff`). Never a
 * reason to refuse the reply: a value that is not text, or is empty, is no record, and the credit says so
 * (timelineRecordAtCredit). A record is never cut, whatever its length. Control characters other than a line end
 * and a tab are removed.
 */
export function parseRbwHandoff(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  return text.length > 0 ? text : undefined;
}

/**
 * The Host protocol line that asks a final decision for the wake hint (NativeReviewPassOptions.needWake).
 * It follows the handoff line. The hint is the Review's assessment for the Host,
 * which then gives the resident one turn to read the handoff; it permits nothing, and only an explicit
 * `true` counts. Recipe key: prompts.needWake.
 */
export const NATIVE_NEED_WAKE_LINE = DEFAULT_REVIEW_PROMPTS.text('needWake');

/** The Host protocol line that asks a final decision for the handoff (NativeReviewPassOptions.handoff). Recipe key: prompts.handoff. */
export function nativeHandoffLine(p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS): string {
  return p.text('handoff', { maxChars: MAX_RBW_HANDOFF_CHARS });
}
export const NATIVE_HANDOFF_LINE = nativeHandoffLine();

/**
 * The same request when the handoff is also kept, with its dates, in the timeline (NativeReviewPassOptions.
 * handoffRecord). It differs from NATIVE_HANDOFF_LINE in what a later reader of many
 * handoffs needs: the stretch this Review covers and nothing carried over from the handoff before it, in the
 * order it happened; names instead of "this" and "that"; the reason of a decision when the conversation
 * states one, never one inferred from the order of events; and a handoff also for a stretch that left nothing
 * open. In the resident's context it still lives for one window, and it still is not memory.
 * Recipe keys: prompts.handoffRecord.*.
 */
/** The record line's opening: the field, when, its limit, what it is about and who reads it. */
export const NATIVE_HANDOFF_RECORD_OPENING = DEFAULT_REVIEW_PROMPTS.text('handoffRecord.opening', { maxChars: MAX_RBW_HANDOFF_CHARS });
/** The record line's rules: what a handoff may hold and what it is not. */
export const NATIVE_HANDOFF_RECORD_RULES = DEFAULT_REVIEW_PROMPTS.text('handoffRecord.rules');
/** The record line's closing: a longer Timeline record is kept whole. */
export const NATIVE_HANDOFF_RECORD_CLOSING = DEFAULT_REVIEW_PROMPTS.text('handoffRecord.closing');
/**
 * What stands before a recipe's guidance in the record line (nativeReview.v1TimelineHandoffInstructions).
 * The guidance is trusted operator text on what is worth noting and how to arrange it.
 * It is below the Host's protocol, as REVIEW_GUIDANCE_HEADER's is; the Host does not interpret it.
 */
export const NATIVE_HANDOFF_RECORD_GUIDANCE_HEADER = DEFAULT_REVIEW_PROMPTS.text('handoffRecord.guidanceHeader');
/** What stands after a recipe's guidance, before the Host's rules. */
export const NATIVE_HANDOFF_RECORD_RULES_HEADER = DEFAULT_REVIEW_PROMPTS.text('handoffRecord.rulesHeader');

/**
 * The record line a Review is sent. Without recipe guidance: the opening, the arrangement, the rules, the
 * occasion and the closing. With it, the opening, the guidance in place of the arrangement and the occasion,
 * then the rules and the closing.
 */
export function nativeHandoffRecordLine(instructions?: string, p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS): string {
  const opening = p.text('handoffRecord.opening', { maxChars: MAX_RBW_HANDOFF_CHARS });
  if (instructions === undefined) {
    return opening + p.text('handoffRecord.arrangement') + p.text('handoffRecord.rules') +
      p.text('handoffRecord.occasion') + p.text('handoffRecord.closing');
  }
  return `${opening}${p.text('handoffRecord.guidanceHeader')}\n${instructions}\n` +
    p.text('handoffRecord.rulesHeader') + p.text('handoffRecord.rules') + p.text('handoffRecord.closing');
}
export const NATIVE_HANDOFF_RECORD_LINE = nativeHandoffRecordLine();

function parseRbwSummary(raw: unknown): string {
  if (raw === undefined) return '';
  if (typeof raw !== 'string') {
    throw new ReviewDecisionError('field-invalid', '"summary" must be a string', 'summary:type');
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_RBW_SUMMARY_CHARS) {
    throw new ReviewDecisionError('field-invalid', sizeFault('"summary"', trimmed.length, MAX_RBW_SUMMARY_CHARS, 'characters'),
      fieldOver('summary', trimmed.length, MAX_RBW_SUMMARY_CHARS));
  }
  return trimmed;
}

/**
 * Why a Review reply is not an admissible decision: a fixed lowercase code
 * (never derived from the reply), carried beside the parser's own message.
 * The code is what reaches the Host log, notices and the corrective round;
 * the message stays where it always went.
 */
export type ReviewDecisionRefusalCode =
  | 'no-json-object'
  | 'multiple-decisions'
  | 'not-object'
  | 'action-missing'
  | 'action-unsupported'
  | 'unsupported-keys'
  | 'conflicting-fields'
  | 'field-invalid'
  | 'path-refused'
  | 'too-many-updates'
  | 'mode-unsupported'
  | 'content-invalid'
  | 'base-invalid'
  | 'lookup-empty';

export class ReviewDecisionError extends Error {
  /**
   * `detail`: for `path-refused`, the field and the kind of fault as fixed words (`shows-extension`); never
   * the ID. For `field-invalid`, where the parser knows it, the field and its numbers (`candidates[1]:302>300`)
   * or the word "type" (`summary:type`); never the field's content.
   */
  constructor(readonly code: ReviewDecisionRefusalCode, message: string, readonly detail?: string) {
    super(message);
    this.name = 'ReviewDecisionError';
  }
}

const refuse = (code: ReviewDecisionRefusalCode, message: string, detail?: string): never => {
  throw new ReviewDecisionError(code, message, detail);
};

/** What is wrong with a concept ID the parser refuses, as one fixed word. The ID is never part of it. */
export type RefusedIdShape = 'dna' | 'placeholder' | 'extension' | 'root' | 'case' | 'shape';
export function refusedIdShape(id: string): RefusedIdShape {
  if (id === 'dna' || id.startsWith('dna/')) return 'dna';
  if (/\.\.\.|[*?<>\u2026]/.test(id)) return 'placeholder';
  if (/\.[A-Za-z0-9]{1,8}$/.test(id)) return 'extension';
  if (!/^(?:core|notes)\//i.test(id)) return 'root';
  if (writableMemoryId.test(id.toLowerCase())) return 'case';
  return 'shape';
}

const ID_FAULT: Readonly<Record<RefusedIdShape, string>> = {
  dna: 'names dna/, which no Review reads or writes',
  placeholder: 'is a placeholder or a pattern, not an ID',
  extension: 'ends in a file extension (an ID has none: no ".md")',
  root: 'does not start with notes/ or core/',
  case: 'has an uppercase letter (an ID is lowercase)',
  shape: 'is not a page ID (lowercase a-z, 0-9, "-" and "_", with "/" between folders)',
};
/** What is wrong with a refused ID, for the model: the field, the ID as the reply gave it, and the fault. */
const idFault = (field: string, id: string): string => `${field} ${quotedId(id)} ${ID_FAULT[refusedIdShape(id)]}`;

/** The longest reply the decision locator scans for embedded objects (a plan holds at most 4 × 256 KiB bodies). */
const MAX_DECISION_SCAN_CHARS = 2 * 1024 * 1024;

/**
 * Brace regions at the top level of a reply: from a `{` outside any region
 * to its matching `}`, counting braces outside JSON strings only. Regions
 * never nest (an object's inner objects are part of it) and are not
 * re-entered: a region that does not parse is not searched for an inner
 * object, so a malformed outer decision cannot surrender a nested one.
 * An unclosed `{` ends the scan as one unterminated region.
 */
function topLevelBraceRegions(text: string): Array<{ text: string; closed: boolean }> {
  const regions: Array<{ text: string; closed: boolean }> = [];
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf('{', i);
    if (start < 0) break;
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let j = start; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (ch === '\\') j++;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) { end = j; break; }
    }
    if (end < 0) {
      regions.push({ text: text.slice(start), closed: false });
      break;
    }
    regions.push({ text: text.slice(start, end + 1), closed: true });
    i = end + 1;
  }
  return regions;
}

const DECISION_KEY_RE = /"action"\s*:/;

/**
 * Locate the one decision object of a Review reply.
 *
 * Strict (the legacy lane): the whole reply, or one Markdown fence that is
 * the whole reply, must be a JSON object.
 *
 * Tolerant (the native lane): that first; otherwise every top-level brace
 * region of the reply (prose, a fence and trailing prose around it) is
 * parsed as strict JSON (duplicate keys refused at every level). A decision
 * candidate is an object carrying an `action` key, or an unparseable region
 * that names one (a draft decision that did not parse). Exactly one
 * candidate, or several that are identical, is the decision. Two that
 * differ refuse the reply (`multiple-decisions`): the Host never picks one
 * of competing plans. A lone object without `action` is `action-missing`.
 */
export function locateDecisionObject(rawText: string, tolerant: boolean): Record<string, unknown> {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = (fenced ? fenced[1]! : trimmed).trim();
  let whole: unknown;
  let wholeError: unknown;
  try {
    whole = JSON.parse(candidate);
  } catch (err) {
    wholeError = err;
  }
  if (wholeError === undefined) {
    if (!isPlainObject(whole)) return refuse('not-object', 'it is JSON but not an object');
    if (!tolerant) return whole;
    // The same bytes again, strictly: a duplicate key is two competing values.
    const strict = parseStrictJsonObject(candidate);
    return strict ?? refuse('multiple-decisions', 'its JSON object repeats a key, and the Host does not choose between the values');
  }
  if (!tolerant) {
    return refuse('no-json-object',
      `it is not valid JSON: ${wholeError instanceof Error ? wholeError.message : String(wholeError)}`);
  }
  if (trimmed.length > MAX_DECISION_SCAN_CHARS) {
    return refuse('no-json-object', 'it is too long to find a decision object in');
  }
  const objects: Array<Record<string, unknown>> = [];
  let unparsedDecisions = 0;
  for (const region of topLevelBraceRegions(trimmed)) {
    const parsed = region.closed ? parseStrictJsonObject(region.text) : null;
    if (parsed) objects.push(parsed);
    else if (DECISION_KEY_RE.test(region.text)) unparsedDecisions++;
  }
  const decisions = objects.filter((o) => Object.prototype.hasOwnProperty.call(o, 'action'));
  if (decisions.length + unparsedDecisions === 0) {
    if (objects.length === 1) return objects[0]!;
    return objects.length === 0
      ? refuse('no-json-object', 'it holds no complete JSON object')
      : refuse('action-missing', 'it holds several JSON objects and none has an "action"');
  }
  if (unparsedDecisions > 0) {
    return refuse(decisions.length === 0 ? 'no-json-object' : 'multiple-decisions',
      decisions.length === 0
        ? 'its decision object is not valid JSON'
        : 'it holds a decision object beside a draft that is not valid JSON');
  }
  const first = decisions[0]!;
  if (decisions.some((d) => !isDeepStrictEqual(d, first))) {
    return refuse('multiple-decisions', 'it holds more than one decision object and they differ; the Host does not choose between them');
  }
  return first;
}

/** A field another action owns, present with content (an empty array or null is no content). */
function carries(value: unknown): boolean {
  return value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);
}

/**
 * Parse one structured Read-Before-Write Memory Review model step
 * (`no_change`, `lookup`, or `plan`). Rejects unknown actions, destructive
 * deletes/reorganize operations, DNA edits, and a plan with more than
 * `maxPlanUpdates` updates (one unless the caller admits a bounded
 * multi-update plan, as the native pass does).
 *
 * `tolerant` (the native lane) changes only how the decision is found and
 * which keys are ignored, never what it may do: the object may sit in
 * prose or a Markdown fence with prose around it (locateDecisionObject), and
 * keys the protocol does not define are ignored at the top level and in
 * query and update entries. A field that belongs to another action
 * (`queries`/`shows` on a no_change or plan, `updates` on a lookup) still
 * refuses the reply, as does every required field, type, size, path and
 * mode check below, unchanged. Every refusal is a ReviewDecisionError with a
 * fixed code.
 */
export function parseReadBeforeWriteStep(
  rawText: string,
  maxPlanUpdates = 1,
  options: { tolerant?: boolean; late?: boolean; needWake?: boolean; deletes?: boolean; moves?: boolean; tree?: boolean;
    folds?: boolean; idleWork?: boolean; split?: boolean; forNotes?: boolean; facts?: boolean; rules?: boolean } = {},
): ReadBeforeWriteStep {
  const tolerant = options.tolerant === true;
  const late = options.late === true;
  // An idle pass whose OKFy deletes: an update entry may be `"mode": "delete"` (never a late pass).
  const deletesAllowed = options.deletes === true && !late;
  // An idle pass whose OKFy moves: an update entry may be `"mode": "move"` (never a late pass).
  const movesAllowed = options.moves === true && !late;
  // An idle pass with v1IdleReview.fold: a plan may list timeline pages in "folded" (never a late pass). A no_change
  // or lookup that carries them is refused: nothing it does carries a page into a topic.
  const foldsAllowed = options.folds === true && !late;
  // Late pass only: `"incomplete": true` on a final decision. Any other value of the key is refused.
  const incompleteOf = (raw: unknown): { incomplete?: true } => {
    if (!late || raw === undefined || raw === false) return {};
    if (raw !== true) refuse('field-invalid', '"incomplete" must be true or false', 'incomplete:type');
    return { incomplete: true };
  };
  // nativeReview.v1HandoffWake "hint" only: `"need_wake": true` on a final decision. Any other value of the
  // key is no hint and never a refusal; a pass that did not ask for the key does not read it.
  const needWakeOf = (raw: unknown): { needWake?: true } => (options.needWake === true && raw === true ? { needWake: true } : {});
  // v1IdleReview.fold, a pass whose own timeline record may be written folded: `"idle_work"` on a final decision says
  // whether that record stays open for Idle (timelineRecordNeedsFold). Anything but true or false is no answer and
  // never a refusal; a pass that was not offered the key does not read
  // it (a strict late pass refuses it as an unknown key, as before).
  const idleWorkOf = (raw: unknown): { idleWork?: boolean } =>
    (options.idleWork === true && typeof raw === 'boolean' ? { idleWork: raw } : {});
  const withIdleWork = (keys: ReadonlySet<string>): ReadonlySet<string> =>
    (options.idleWork === true ? new Set([...keys, 'idle_work', ...(options.forNotes === true ? ['for_notes'] : [])]) : keys);
  // A pass whose timeline page holds what the topic pages should say: `"for_notes"`, whole. Anything but text is
  // refused, since nothing else would say what was lost with it.
  const forNotesOf = (raw: unknown): { forNotes?: string } => {
    if (options.forNotes !== true || raw === undefined || raw === null) return {};
    if (typeof raw !== 'string') refuse('field-invalid', '"for_notes" must be one text', 'for_notes:type');
    const text = parseRbwHandoff(raw);
    return text !== undefined ? { forNotes: text } : {};
  };
  // An idle pass whose task list names oversized pages: `"split_skipped": {"page", "reason"}` on a final decision.
  // Anything else under the key is no reason (the Host then asks for one), and a pass not offered it does not read it.
  const splitSkippedOf = (raw: unknown): { splitSkipped?: { page: string; reason: string } } => {
    if (options.split !== true || !isPlainObject(raw)) return {};
    const { page, reason } = raw as Record<string, unknown>;
    if (typeof page !== 'string' || typeof reason !== 'string') return {};
    const said = reason.replace(/\s+/g, ' ').trim();
    return said && said.length <= MAX_SPLIT_REASON_CHARS ? { splitSkipped: { page: page.trim(), reason: said } } : {};
  };
  const withSplit = (keys: ReadonlySet<string>): ReadonlySet<string> =>
    (options.split === true || options.facts === true
      ? new Set([...keys, ...(options.split === true ? ['split_skipped'] : []), ...(options.facts === true ? ['facts', 'names'] : []), ...(options.rules === true ? ['events', 'rules'] : [])]) : keys);
  // The `facts` option: rows and names on any final decision. A pass not offered them does not read them.
  const givenOf = (raw: Record<string, unknown>): { given?: GivenFacts } => {
    if (options.facts !== true) return {};
    const given = parseGivenFacts(raw.facts, raw.names, late);
    if (typeof given === 'string') return refuse('field-invalid', given, 'facts:type');
    const rules = options.rules === true ? parseGivenRules(raw.events, raw.rules, late) : undefined;
    if (typeof rules === 'string') return refuse('field-invalid', rules, 'rules:type');
    return given || rules ? { given: { ...(given ?? { facts: [], names: [] }), ...(rules ? { rules } : {}) } } : {};
  };
  const parsed = locateDecisionObject(rawText, tolerant);
  /** The fields of the reply that its action does not take. */
  const foreignKeys = (keys: ReadonlySet<string>, owned: readonly string[]): string[] =>
    tolerant ? owned.filter((k) => carries(parsed[k])) : Object.keys(parsed).filter((k) => !keys.has(k));
  const refuseForeign = (foreign: readonly string[]): void => {
    if (foreign.length === 0) return;
    refuse(tolerant ? 'conflicting-fields' : 'unsupported-keys',
      `a ${quotedId(String(parsed.action))} does not take ${foreign.slice(0, 8).map(quotedId).join(', ')}`);
  };
  const action = parsed.action;
  if (typeof action !== 'string') {
    return refuse('action-missing', 'its JSON object has no "action" that is a string');
  }

  if (action === 'no_change') {
    refuseForeign(foreignKeys(withSplit(withIdleWork(late ? RBW_LATE_FINAL_KEYS : RBW_NO_CHANGE_KEYS)),
      ['queries', 'shows', ...(foldsAllowed ? ['folded'] : [])]));
    if (parsed.updates !== undefined && (!Array.isArray(parsed.updates) || parsed.updates.length !== 0)) {
      refuse('conflicting-fields', 'a "no_change" does not take "updates"; send a "plan" to write');
    }
    const handoff = parseRbwHandoff(parsed.handoff);
    return {
      action: 'no_change',
      summary: parseRbwSummary(parsed.summary),
      candidates: parseRbwCandidates(parsed.candidates),
      ...(handoff !== undefined ? { handoff } : {}),
      ...needWakeOf(parsed.need_wake),
      ...incompleteOf(parsed.incomplete),
      ...idleWorkOf(parsed.idle_work),
      ...forNotesOf(parsed.for_notes),
      ...splitSkippedOf(parsed.split_skipped),
      ...givenOf(parsed as Record<string, unknown>),
    };
  }

  if (action === 'lookup') {
    const treesAllowed = options.tree === true && !late;
    refuseForeign(foreignKeys(late ? RBW_LATE_LOOKUP_KEYS : treesAllowed ? RBW_TREE_LOOKUP_KEYS : RBW_LOOKUP_KEYS,
      ['updates', ...(foldsAllowed ? ['folded'] : [])]));
    const queries: Array<{ text: string; type?: 'timeline' }> = [];
    if (parsed.queries !== undefined) {
      if (!Array.isArray(parsed.queries)) {
        refuse('field-invalid', '"queries" must be an array', 'queries:type');
      }
      for (const [index, item] of (parsed.queries as unknown[]).entries()) {
        if (!isPlainObject(item) || (!tolerant && !hasOnlyKeys(item, RBW_QUERY_ITEM_KEYS))) {
          refuse('field-invalid', `queries[${index}] must be {"text":"..."}`, `queries[${index}]:type`);
        }
        const entry = item as Record<string, unknown>;
        if (typeof entry.text !== 'string' || !entry.text.trim()) {
          refuse('field-invalid', `queries[${index}].text must be a non-empty string`, `queries[${index}].text:type`);
        }
        const text = (entry.text as string).trim();
        if (text.length > MAX_RBW_QUERY_CHARS) {
          refuse('field-invalid', sizeFault(`queries[${index}].text`, text.length, MAX_RBW_QUERY_CHARS, 'characters'),
            fieldOver(`queries[${index}].text`, text.length, MAX_RBW_QUERY_CHARS));
        }
        // `"type": "timeline"` searches the timeline records alone; any other type is refused.
        if (entry.type !== undefined && entry.type !== null && entry.type !== 'timeline') {
          refuse('field-invalid', `queries[${index}].type may only be "timeline"`, `queries[${index}].type:type`);
        }
        queries.push({ text, ...(entry.type === 'timeline' ? { type: 'timeline' as const } : {}) });
      }
    }
    const shows: string[] = [];
    if (parsed.shows !== undefined) {
      if (!Array.isArray(parsed.shows)) {
        refuse('field-invalid', '"shows" must be an array of page IDs', 'shows:type');
      }
      for (const [index, id] of (parsed.shows as unknown[]).entries()) {
        if (typeof id !== 'string' || !id.trim()) {
          refuse('field-invalid', `shows[${index}] must be a page ID`, `shows[${index}]:type`);
        }
        const trimmed = (id as string).trim();
        if (!writableMemoryId.test(trimmed)) {
          refuse('path-refused', idFault(`shows[${index}]`, trimmed),
            `shows-${refusedIdShape(trimmed)}`);
        }
        shows.push(trimmed);
      }
    }
    // Late pass only: refs of omitted parts of its source, as the source printed them.
    const source: string[] = [];
    if (late && parsed.source !== undefined) {
      if (!Array.isArray(parsed.source)) {
        refuse('field-invalid', '"source" must be an array of refs', 'source:type');
      }
      const refs = parsed.source as unknown[];
      if (refs.length > MAX_RBW_SOURCE_REFS) {
        refuse('field-invalid', sizeFault('"source"', refs.length, MAX_RBW_SOURCE_REFS, 'refs'),
          fieldOver('source', refs.length, MAX_RBW_SOURCE_REFS));
      }
      for (const [index, ref] of refs.entries()) {
        if (typeof ref !== 'string' || !SOURCE_REF_RE.test(ref)) {
          refuse('field-invalid', `source[${index}] must be a ref copied as the source gives it`, `source[${index}]:type`);
        }
        source.push(ref as string);
      }
    }
    // Ordinary and idle native passes: branches to list as a tree.
    const trees: ReadBeforeWriteTreeRequest[] = [];
    if (treesAllowed && parsed.tree !== undefined && parsed.tree !== null) {
      if (!Array.isArray(parsed.tree)) {
        refuse('field-invalid', '"tree" must be an array of {"path","depth"}', 'tree:type');
      }
      const raw = parsed.tree as unknown[];
      if (raw.length > MAX_RBW_TREES) {
        refuse('field-invalid', sizeFault('"tree"', raw.length, MAX_RBW_TREES, 'entries'),
          fieldOver('tree', raw.length, MAX_RBW_TREES));
      }
      for (const [index, item] of raw.entries()) {
        if (!isPlainObject(item) || (!tolerant && !hasOnlyKeys(item, RBW_TREE_ITEM_KEYS))) {
          refuse('field-invalid', `tree[${index}] must be {"path":"notes/...","depth":N}`, `tree[${index}]:type`);
        }
        const entry = item as Record<string, unknown>;
        const path = typeof entry.path === 'string' ? entry.path.trim() : '';
        if (!TREE_PATH_RE.test(path)) {
          refuse('path-refused', `tree[${index}].path ${quotedId(path)} must be core, notes or a branch of either`,
            `tree-${path === '' ? 'shape' : refusedIdShape(path)}`);
        }
        const depth = entry.depth === undefined || entry.depth === null ? DEFAULT_RBW_TREE_DEPTH : entry.depth;
        if (typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 1 || depth > MAX_RBW_TREE_DEPTH) {
          refuse('field-invalid', `tree[${index}].depth must be a whole number from 1 to ${MAX_RBW_TREE_DEPTH}`,
            `tree[${index}].depth:type`);
        }
        trees.push({ path, depth: depth as number });
      }
    }
    if (queries.length === 0 && shows.length === 0 && source.length === 0 && trees.length === 0) {
      refuse('lookup-empty', 'the lookup asks for no query and no show');
    }
    return {
      action: 'lookup',
      summary: parseRbwSummary(parsed.summary),
      candidates: parseRbwCandidates(parsed.candidates),
      queries,
      shows,
      ...(source.length > 0 ? { source } : {}),
      ...(trees.length > 0 ? { trees } : {}),
    };
  }

  if (action === 'plan') {
    refuseForeign(foreignKeys(withSplit(withIdleWork(late ? RBW_LATE_FINAL_KEYS : foldsAllowed ? RBW_FOLD_PLAN_KEYS : RBW_PLAN_KEYS)),
      ['queries', 'shows']));
    if (!Array.isArray(parsed.updates)) {
      refuse('field-invalid', 'a "plan" needs an "updates" array', 'updates:type');
    }
    const rawUpdates = parsed.updates as unknown[];
    if (rawUpdates.length > maxPlanUpdates) {
      refuse('too-many-updates', sizeFault('"updates"', rawUpdates.length, maxPlanUpdates, 'entries'));
    }
    const updates: ReadBeforeWriteUpdate[] = [];
    const deletes: ReadBeforeWriteDelete[] = [];
    const moves: ReadBeforeWriteMove[] = [];
    const itemKeys = late ? RBW_LATE_UPDATE_ITEM_KEYS
      : deletesAllowed && movesAllowed ? RBW_REORGANIZE_UPDATE_ITEM_KEYS
        : deletesAllowed ? RBW_DELETE_UPDATE_ITEM_KEYS : movesAllowed ? RBW_MOVE_UPDATE_ITEM_KEYS : RBW_UPDATE_ITEM_KEYS;
    for (const [updateIndex, raw] of rawUpdates.entries()) {
      if (!isPlainObject(raw) || (!tolerant && !hasOnlyKeys(raw, itemKeys))) {
        refuse('field-invalid', !isPlainObject(raw) ? `updates[${updateIndex}] must be an object`
          : `updates[${updateIndex}] does not take ${Object.keys(raw).filter((k) => !itemKeys.has(k)).slice(0, 8).map(quotedId).join(', ')}`,
        `updates[${updateIndex}]:type`);
      }
      const item = raw as Record<string, unknown>;
      if (typeof item.path !== 'string' || !item.path.trim()) {
        refuse('field-invalid', `updates[${updateIndex}].path must be a page ID`, `updates[${updateIndex}].path:type`);
      }
      const path = (item.path as string).trim();
      if (!writableMemoryId.test(path)) {
        refuse('path-refused', idFault(`updates[${updateIndex}].path`, path), `path-${refusedIdShape(path)}`);
      }
      if (item.mode === 'delete' && deletesAllowed) {
        if (movesAllowed && carries(item.destination)) {
          refuse('conflicting-fields', `the delete of ${path} names "destination", which only a move does`);
        }
        deletes.push(parseRbwDelete(item, path, updateIndex));
        continue;
      }
      if (item.mode === 'move' && movesAllowed) {
        if (deletesAllowed && carries(item.replacedBy)) {
          refuse('conflicting-fields', `the move of ${path} names "replacedBy", which only a delete does`);
        }
        moves.push(parseRbwMove(item, path, updateIndex));
        continue;
      }
      if (item.mode !== 'create' && item.mode !== 'update') {
        const modes = ['"create"', '"update"', ...(deletesAllowed ? ['"delete"'] : []), ...(movesAllowed ? ['"move"'] : [])];
        refuse('mode-unsupported', `the update of ${path} has "mode" ${quotedId(String(item.mode))}; this pass takes ${modes.join(', ')}`);
      }
      if (deletesAllowed && carries(item.replacedBy)) {
        refuse('conflicting-fields', `the ${String(item.mode)} of ${path} names "replacedBy", which only a delete does`);
      }
      if (movesAllowed && carries(item.destination)) {
        refuse('conflicting-fields', `the ${String(item.mode)} of ${path} names "destination", which only a move does`);
      }
      const mode = item.mode as 'create' | 'update';
      const patch = item.patch === undefined || item.patch === null ? undefined : parseRbwPatch(item, path, mode);
      if (!patch && (typeof item.content !== 'string' || !item.content.trim())) {
        refuse('content-invalid', `the ${mode} of ${path} needs a non-empty "content"${mode === 'update' ? ' or a "patch"' : ''}`);
      }
      const content = patch ? '' : item.content as string;
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > MAX_RBW_UPDATE_BYTES) {
        refuse('content-invalid', sizeFault(`the "content" of ${path}`, bytes, MAX_RBW_UPDATE_BYTES, 'bytes'));
      }
      let baseSha256: string | undefined;
      // The Host writes against the version it read for this pass; a base that is none is as none given (resolveBase).
      const named = typeof item.baseSha256 === 'string' ? item.baseSha256.trim() : '';
      if (mode === 'create' ? named === 'absent' : SHA256_HEX_RE.test(named)) baseSha256 = named;
      let rationale: string | undefined;
      if (item.rationale !== undefined) {
        if (typeof item.rationale !== 'string') {
          refuse('field-invalid', `the "rationale" of ${path} must be a string`, `updates[${updateIndex}].rationale:type`);
        }
        const trimmedRationale = (item.rationale as string).trim();
        if (trimmedRationale.length > MAX_RBW_RATIONALE_CHARS) {
          refuse('field-invalid', sizeFault(`the "rationale" of ${path}`, trimmedRationale.length, MAX_RBW_RATIONALE_CHARS, 'characters'),
            fieldOver(`updates[${updateIndex}].rationale`, trimmedRationale.length, MAX_RBW_RATIONALE_CHARS));
        }
        rationale = trimmedRationale;
      }
      // Late pass only: the rows of the stretch this update rests on, as whole numbers.
      let evidence: number[] | undefined;
      if (late && item.evidence !== undefined) {
        const field = `updates[${updateIndex}].evidence`;
        if (!Array.isArray(item.evidence) || item.evidence.length === 0 ||
            !(item.evidence as unknown[]).every((row) => Number.isSafeInteger(row) && (row as number) >= 0)) {
          refuse('field-invalid', `the "evidence" of ${path} must be a non-empty array of message numbers`, `${field}:type`);
        }
        const rows = item.evidence as number[];
        if (rows.length > MAX_RBW_EVIDENCE_ROWS) {
          refuse('field-invalid', `${sizeFault(`the "evidence" of ${path}`, rows.length, MAX_RBW_EVIDENCE_ROWS, 'rows')}. Do not shorten ` +
            'the list to fit it: for each conclusion name only the rows it directly rests on, and give conclusions on separate subjects ' +
            'separate updates, one for each page. If one conclusion needs more rows than that, leave it out, say so in the Open part of ' +
            '"handoff", and add "incomplete": true',
            fieldOver(field, rows.length, MAX_RBW_EVIDENCE_ROWS));
        }
        evidence = [...new Set(rows)];
      }
      updates.push({
        path,
        mode,
        ...(baseSha256 !== undefined ? { baseSha256 } : {}),
        content,
        ...(patch ? { patch } : {}),
        ...(rationale !== undefined ? { rationale } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
      });
    }
    if (deletes.length > 0 || moves.length > 0) {
      // One step for each page: a deleted page is neither written nor deleted twice, and what replaces it stays.
      // A moved page and its new ID are named by no other entry of the plan.
      const touched = new Set(updates.map((u) => u.path));
      const deleted = new Set<string>();
      const moved = new Set<string>();
      for (const d of deletes) {
        if (touched.has(d.path) || deleted.has(d.path)) {
          refuse('conflicting-fields', `the plan names ${d.path} more than once`);
        }
        deleted.add(d.path);
      }
      for (const m of moves) {
        for (const id of [m.path, m.destination]) {
          if (touched.has(id) || deleted.has(id) || moved.has(id)) {
            refuse('conflicting-fields', `the plan names ${id} more than once`);
          }
          moved.add(id);
        }
      }
      for (const d of deletes) {
        if (d.replacedBy !== undefined && deleted.has(d.replacedBy)) {
          refuse('conflicting-fields', `the delete of ${d.path} is replaced by ${d.replacedBy}, which the plan also deletes`);
        }
        if (d.replacedBy !== undefined && moved.has(d.replacedBy)) {
          refuse('conflicting-fields', `the delete of ${d.path} is replaced by ${d.replacedBy}, which the plan also moves`);
        }
      }
    }
    const folded = foldsAllowed ? parseRbwFolded(parsed.folded,
      new Set([...updates.map((u) => u.path), ...deletes.map((d) => d.path), ...moves.flatMap((m) => [m.path, m.destination])])) : [];
    const handoff = parseRbwHandoff(parsed.handoff);
    return {
      action: 'plan',
      summary: parseRbwSummary(parsed.summary),
      candidates: parseRbwCandidates(parsed.candidates),
      updates,
      ...(deletes.length > 0 ? { deletes } : {}),
      ...(moves.length > 0 ? { moves } : {}),
      ...(folded.length > 0 ? { folded } : {}),
      ...(handoff !== undefined ? { handoff } : {}),
      ...needWakeOf(parsed.need_wake),
      ...incompleteOf(parsed.incomplete),
      ...idleWorkOf(parsed.idle_work),
      ...forNotesOf(parsed.for_notes),
      ...splitSkippedOf(parsed.split_skipped),
      ...givenOf(parsed as Record<string, unknown>),
    };
  }

  return refuse('action-unsupported',
    `its "action" is ${quotedId(action)}; it must be "no_change", "lookup" or "plan"`,
  );
}

/** The `"patch"` of an update: a non-empty list of {"old","new"} strings, in place of "content". */
function parseRbwPatch(item: Record<string, unknown>, path: string, mode: 'create' | 'update'): Array<{ old: string; new: string }> {
  if (mode !== 'update') refuse('conflicting-fields', `the create of ${path} names "patch", which only an update does`);
  if (carries(item.content) && item.content !== '') refuse('conflicting-fields', `the update of ${path} has both "content" and "patch"; send one of them`);
  const raw = item.patch;
  if (!Array.isArray(raw) || raw.length === 0) {
    return refuse('content-invalid', `the "patch" of ${path} must be a non-empty array of {"old":"...","new":"..."}`);
  }
  return (raw as unknown[]).map((entry, index) => {
    const edit = isPlainObject(entry) ? entry : {};
    if (typeof edit.old !== 'string' || edit.old === '' || typeof edit.new !== 'string' || edit.old === edit.new) {
      return refuse('content-invalid', `patch[${index}] of ${path} must be {"old":"<text of the page>","new":"<other text>"}`);
    }
    return { old: edit.old, new: edit.new };
  });
}

/** One `"mode": "delete"` entry of an idle plan, already known to name a writable path. */
function parseRbwDelete(item: Record<string, unknown>, path: string, index: number): ReadBeforeWriteDelete {
  if (!deletableNoteId(path)) {
    refuse('path-refused', `the delete of ${path} is refused: only a notes/ page outside notes/timeline/ may be deleted`, 'path-delete-scope');
  }
  if (carries(item.content)) {
    refuse('content-invalid', `the delete of ${path} must carry no "content"`);
  }
  if (typeof item.baseSha256 !== 'string' || !SHA256_HEX_RE.test(item.baseSha256.trim())) {
    refuse('base-invalid', `the delete of ${path} needs the "baseSha256" that "shows" returned in this pass`);
  }
  const baseSha256 = (item.baseSha256 as string).trim();
  let replacedBy: string | undefined;
  if (item.replacedBy !== undefined && item.replacedBy !== null) {
    if (typeof item.replacedBy !== 'string') {
      refuse('field-invalid', `the "replacedBy" of ${path} must be a page ID`, `updates[${index}].replacedBy:type`);
    }
    replacedBy = (item.replacedBy as string).trim();
    if (!deletableNoteId(replacedBy) || replacedBy === path) {
      refuse('path-refused', `the "replacedBy" of ${path} is ${quotedId(replacedBy)}: it must be another notes/ page outside notes/timeline/`,
        writableMemoryId.test(replacedBy) ? 'replacedBy-delete-scope' : `replacedBy-${refusedIdShape(replacedBy)}`);
    }
  }
  let rationale: string | undefined;
  if (item.rationale !== undefined) {
    if (typeof item.rationale !== 'string') {
      refuse('field-invalid', `the "rationale" of ${path} must be a string`);
    }
    rationale = (item.rationale as string).trim();
    if (rationale.length > MAX_RBW_RATIONALE_CHARS) {
      refuse('field-invalid', sizeFault(`the "rationale" of ${path}`, rationale.length, MAX_RBW_RATIONALE_CHARS, 'characters'),
        fieldOver(`updates[${index}].rationale`, rationale.length, MAX_RBW_RATIONALE_CHARS));
    }
  }
  return { path, baseSha256, ...(replacedBy !== undefined ? { replacedBy } : {}), ...(rationale !== undefined ? { rationale } : {}) };
}

/**
 * The `"folded"` list of an idle plan (v1IdleReview.fold): absent, null or empty is none; otherwise an array of at
 * most MAX_IDLE_REVIEW_FOLDED distinct notes/timeline/ IDs that no other entry of the plan names.
 */
function parseRbwFolded(raw: unknown, named: ReadonlySet<string>): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) refuse('field-invalid', '"folded" must be an array of timeline page IDs', 'folded:type');
  const items = raw as unknown[];
  if (items.length > MAX_IDLE_REVIEW_FOLDED) {
    refuse('field-invalid', sizeFault('"folded"', items.length, MAX_IDLE_REVIEW_FOLDED, 'pages'),
      fieldOver('folded', items.length, MAX_IDLE_REVIEW_FOLDED));
  }
  const out: string[] = [];
  for (const [index, item] of items.entries()) {
    if (typeof item !== 'string' || !item.trim()) {
      refuse('field-invalid', `folded[${index}] must be a timeline page ID`, `folded[${index}]:type`);
    }
    const id = (item as string).trim();
    if (!foldableTimelineId(id)) {
      refuse('path-refused', `folded[${index}] ${quotedId(id)} is not a notes/timeline/ page`,
        writableMemoryId.test(id) ? 'folded-fold-scope' : `folded-${refusedIdShape(id)}`);
    }
    if (out.includes(id) || named.has(id)) refuse('conflicting-fields', `the plan names ${id} more than once`);
    out.push(id);
  }
  return out;
}

/** One `"mode": "move"` entry of an idle plan, already known to name a writable path. */
function parseRbwMove(item: Record<string, unknown>, path: string, index: number): ReadBeforeWriteMove {
  if (!deletableNoteId(path)) {
    refuse('path-refused', `the move of ${path} is refused: only a notes/ page outside notes/timeline/ may be moved`, 'path-move-scope');
  }
  if (carries(item.content)) {
    refuse('content-invalid', `the move of ${path} must carry no "content"`);
  }
  if (typeof item.baseSha256 !== 'string' || !SHA256_HEX_RE.test(item.baseSha256.trim())) {
    refuse('base-invalid', `the move of ${path} needs the "baseSha256" that "shows" returned in this pass`);
  }
  const baseSha256 = (item.baseSha256 as string).trim();
  if (typeof item.destination !== 'string' || !item.destination.trim()) {
    refuse('field-invalid', `the move of ${path} needs a "destination"`, `updates[${index}].destination:type`);
  }
  const destination = (item.destination as string).trim();
  if (!deletableNoteId(destination) || destination === path) {
    refuse('path-refused', `the "destination" of ${path} is ${quotedId(destination)}: it must be another notes/ page outside notes/timeline/`,
      writableMemoryId.test(destination) ? 'destination-move-scope' : `destination-${refusedIdShape(destination)}`);
  }
  let rationale: string | undefined;
  if (item.rationale !== undefined) {
    if (typeof item.rationale !== 'string') {
      refuse('field-invalid', `the "rationale" of ${path} must be a string`);
    }
    rationale = (item.rationale as string).trim();
    if (rationale.length > MAX_RBW_RATIONALE_CHARS) {
      refuse('field-invalid', sizeFault(`the "rationale" of ${path}`, rationale.length, MAX_RBW_RATIONALE_CHARS, 'characters'),
        fieldOver(`updates[${index}].rationale`, rationale.length, MAX_RBW_RATIONALE_CHARS));
    }
  }
  return { path, baseSha256, destination, ...(rationale !== undefined ? { rationale } : {}) };
}

function findProjectedReviewableFrontier(
  messages: readonly StoredMessage[],
  reviewedThroughSequence: Sequence,
  estimateTokens: (msg: StoredMessage) => number,
  uncertainSequences?: ReadonlySet<Sequence>,
  maxSequenceLimit?: Sequence,
  signedThinking = false,
): { reviewableMessages: StoredMessage[]; projectedContents: ContentBlock[][]; maxSafeSequence: Sequence } {
  const units = buildAtomicUnits(messages, estimateTokens, uncertainSequences);
  const reviewableMessages: StoredMessage[] = [];
  const projectedContents: ContentBlock[][] = [];
  let maxSafeSequence = reviewedThroughSequence;

  for (const unit of units) {
    if (maxSequenceLimit !== undefined && unit.startSeq > maxSequenceLimit) {
      break;
    }
    if (maxSequenceLimit !== undefined && unit.endSeq > maxSequenceLimit) {
      // An atomic unit straddles or grew past the snapshot boundary; refuse to split.
      break;
    }
    if (unit.hasIncompleteToolExchange || unit.hasUncertainEffect) {
      // Never treat incomplete tool exchanges or uncertain effects as reviewed.
      break;
    }
    // Only advance over content we can render in full, in complete atomic units.
    const projectedUnit = projectReviewableUnit(messages.slice(unit.startIdx, unit.endIdx + 1), signedThinking);
    if (!projectedUnit) break;
    if (unit.startSeq <= reviewedThroughSequence && reviewedThroughSequence < unit.endSeq) break;
    for (let idx = unit.startIdx; idx <= unit.endIdx; idx++) {
      const m = messages[idx]!;
      if (m.sequence > reviewedThroughSequence) {
        reviewableMessages.push(m);
        projectedContents.push(projectedUnit[idx - unit.startIdx]!);
      }
    }
    if (unit.endSeq > maxSafeSequence) {
      maxSafeSequence = unit.endSeq;
    }
  }

  return { reviewableMessages, projectedContents, maxSafeSequence };
}

/**
 * Compute a content-bound digest over the complete contiguous prefix
 * `anchor..maxSafeSequence` and its projected reviewable units so callers can
 * revalidate that no message in the reviewed span changed, disappeared, became
 * held/uncertain, or had an atomic exchange altered while Review was in flight.
 */
export function computeReviewPrefixDigest(
  messages: readonly StoredMessage[],
  anchor: Sequence,
  reviewedThroughSequence: Sequence,
  estimateTokens: (msg: StoredMessage) => number,
  uncertainSequences?: ReadonlySet<Sequence>,
  maxSequenceLimit?: Sequence,
  /** v1 native window only: signed reasoning carriers and inline images are eligible (never quoted). */
  signedThinking = false,
): {
  reviewableMessages: StoredMessage[];
  projectedContents: ContentBlock[][];
  maxSafeSequence: Sequence;
  sourceDigest: string;
} {
  const { reviewableMessages, projectedContents, maxSafeSequence } = findProjectedReviewableFrontier(
    messages,
    reviewedThroughSequence,
    estimateTokens,
    uncertainSequences,
    maxSequenceLimit,
    signedThinking,
  );
  const prefixRows = messages.filter((m) => m.sequence >= anchor && m.sequence <= maxSafeSequence);
  const sourceDigest = digest(
    JSON.stringify({
      anchor,
      reviewedThroughSequence,
      maxSafeSequence,
      prefix: prefixRows.map((m) => ({
        sequence: m.sequence,
        id: m.id,
        participant: m.participant,
        content: m.content,
      })),
      reviewable: reviewableMessages.map((m, idx) => ({
        sequence: m.sequence,
        id: m.id,
        participant: m.participant,
        projected: projectedContents[idx]!,
      })),
    }),
  );
  return { reviewableMessages, projectedContents, maxSafeSequence, sourceDigest };
}

/**
 * Determine the highest sequence among `messages` that is safe to review right
 * now: stops strictly before any incomplete tool exchange or uncertain effect.
 */
export function findReviewableFrontier(
  messages: readonly StoredMessage[],
  reviewedThroughSequence: Sequence,
  estimateTokens: (msg: StoredMessage) => number,
  uncertainSequences?: ReadonlySet<Sequence>,
  signedThinking = false,
  /** No unit ending after this sequence is reviewable (none: no limit). */
  maxSequenceLimit?: Sequence,
): { reviewableMessages: StoredMessage[]; maxSafeSequence: Sequence } {
  const { reviewableMessages, maxSafeSequence } = findProjectedReviewableFrontier(
    messages,
    reviewedThroughSequence,
    estimateTokens,
    uncertainSequences,
    maxSequenceLimit,
    signedThinking,
  );
  return { reviewableMessages, maxSafeSequence };
}

export interface ConfirmedReviewWrite {
  path: string;
  /**
   * delete: an idle Review delete (okfy_reorganize action "delete"); move: an idle Review move (action "move").
   * Either one's content is empty. fold: the Host's update of a timeline page to `folded: true` (v1IdleReview.fold),
   * written as any update; its content is the page as the pass read it with that one frontmatter line changed.
   */
  mode: 'create' | 'update' | 'delete' | 'move' | 'fold';
  content: string;
  base: string;
  /** delete only: the page that replaces it. */
  replacedBy?: string;
  /** move only: the page's new ID. */
  destination?: string;
  /** delete and move: the bases read at the plan (read again just before its dispatch). */
  bases?: Record<string, string>;
}

/**
 * An explicit OKFy refusal of a plan's first write, with nothing confirmed
 * and the plan's journal removed: what the native corrective round needs.
 * Host-internal; never put on an outcome, a notice or a log as is.
 */
interface ZeroEffectWriteRefusal {
  /** What was refused is the plan as a whole (its opening or its publication): no page of it is at fault. */
  wholePlan?: true;
  /** A Timeline page of this source was written by an earlier attempt and kept. */
  timelineLanded?: true;
  conceptId: string;
  baseSha256: string;
  operationId: string;
  /** OKFy's code, only for an explicit (`effect: "refused"`) coded refusal. */
  okfyCode?: string;
  /** OKFy's refusal text: opt-in screened diagnostic only. */
  okfyMessage?: string;
}

/** OKFy explicit write-refusal codes the Host knows, with their fixed stage token. */
const KNOWN_OKFY_REFUSAL_DETAILS: Readonly<Record<string, typeof OKFY_WRITE_REFUSAL_DETAILS[number]>> = {
  E_UNKNOWN_TYPE: 'okfy-e-unknown-type',
  E_FRONTMATTER: 'okfy-e-frontmatter',
  E_PROPOSAL_TRUNCATED: 'okfy-e-proposal-truncated',
  E_DIRECT_RETYPE: 'okfy-e-direct-retype',
  E_DIRECT_OWNER_FIELD: 'okfy-e-direct-owner-field',
  E_DIRECT_INVALID: 'okfy-e-direct-invalid',
  E_WRITE_BASE_MOVED: 'okfy-e-write-base-moved',
  E_PROPOSAL_INJECTION: 'okfy-e-proposal-injection',
  E_PROPOSAL_SECRET: 'okfy-e-proposal-secret',
  E_PROPOSAL_SOURCE: 'okfy-e-proposal-source',
};

/**
 * The fixed stage token of an OKFy refusal code (`E_UNKNOWN_TYPE` ->
 * `okfy-e-unknown-type`), by exact membership: any other code (store input,
 * not a Host value, even when it has the code form) is `okfy-other`, so it is
 * never echoed into a failure detail, the normal log line or a notice. The
 * original code stays in the refused write's private record
 * (ZeroEffectWriteRefusal); only the opt-in private round diagnostic
 * (nativeWriteRefusalDiagnosticLine) prints it raw.
 */
export function okfyRefusalDetail(code: string | undefined): typeof OKFY_WRITE_REFUSAL_DETAILS[number] | undefined {
  if (code === undefined) return undefined;
  return Object.hasOwn(KNOWN_OKFY_REFUSAL_DETAILS, code) ? KNOWN_OKFY_REFUSAL_DETAILS[code]! : 'okfy-other';
}

/**
 * Apply a plan's writes in order, each as its own OKFy operation. There is no
 * transaction across them and none is claimed:
 *  - every write is CAS-guarded by its own base and needs its own verified
 *    direct receipt, and the core snapshot must show exactly the confirmed
 *    transitions so far;
 *  - the plan is credited only when every write is confirmed;
 *  - a definite refusal before anything landed leaves no effect (no stop);
 *  - a definite refusal after confirmed writes that touched only notes/ keeps
 *    those notes, credits nothing and ends the pass like any refused write (no
 *    stop): the refused write did not land, core is as the generation has it,
 *    and the next pass reads the kept notes before it writes;
 *  - the pre-write gate withdrawing the pass before a later write (ordinary
 *    priority, stored ordinary work) after confirmed writes that touched only
 *    notes/ is the same yield as before the first write: the notes are kept,
 *    the later writes are not sent, nothing is credited, no stop;
 *  - any unknown outcome, or any other stop after a confirmed write, keeps the
 *    landed effects, credits nothing and stops Review and rollover.
 * With a journal (the native pass) each operation's exact, value-free record
 * is saved durably before its dispatch and the stop survives a restart;
 * nothing is replayed.
 */
/**
 * The record of why a pass started, for its plan's journal: the caller's trigger, its gap number for a gap,
 * and the bounds of the source. The first row is the caller's (the reviewed frontier is not it: a gap the
 * window moved past lies after the frontier and is not this pass's source); the last is the caller's or the
 * frontier this pass proposes. No first row, or one after the last: no bounds, rather than unreliable ones.
 * Undefined when the caller names no trigger, or the record would not be a valid one.
 */
export function reviewWriteOrigin(
  options: Pick<RunMemoryReviewOptions, 'writeOrigin'>,
  proposedThroughSequence: Sequence,
): ReviewWriteOrigin | undefined {
  const asked = options.writeOrigin;
  if (!asked) return undefined;
  const from = asked.fromSequence;
  const through = asked.throughSequence ?? proposedThroughSequence;
  const origin: ReviewWriteOrigin = {
    trigger: asked.trigger,
    ...(asked.trigger === 'gap' && asked.gap !== undefined ? { gap: asked.gap } : {}),
    ...(from !== undefined && from <= through ? { fromSequence: from, throughSequence: through } : {}),
  };
  return isReviewWriteOrigin(origin) ? origin : undefined;
}

/** The failure of a pass whose gate refused before any write of its plan was sent. */
function revalidationRefused(gate: ReviewPreWriteRevalidation, native: boolean): MemoryReviewFailure {
  return {
    ok: false,
    reason: gate.reason ?? 'Memory Review became stale before write',
    ...(native ? {
      nativeFailureCode: 'revalidation-refused' as const,
      ...(gate.code ? { nativeFailureDetail: gate.code } : {}),
    } : {}),
    ...(gate.withdrawn ? { withdrawn: true } : {}), ...(gate.code ? { revalidationCode: gate.code } : {}),
  };
}

/** Exported for tests of the publication (bundle-memory-publication-plan.test.ts). */
export async function applyConfirmedReviewWrites(params: {
  coordinator: BundleMemoryCoordinator;
  options: RunMemoryReviewOptions;
  dnaText: string;
  currentGen: BundleGenerationRecord;
  pending: PendingGeneration | null;
  sharedNote: SharedNote | undefined;
  maxSafeSequence: Sequence;
  sourceDigest: string;
  reviewedCount: number;
  writes: readonly ConfirmedReviewWrite[];
  provenance: ReviewProvenanceEntry[];
  /** Set when the plan ended on an explicit refusal of its first write with no effect left behind. */
  zeroEffectRefusal?: { value?: ZeroEffectWriteRefusal };
}): Promise<MemoryReviewOutcome | MemoryReviewFailure> {
  const {
    coordinator,
    options,
    dnaText,
    currentGen,
    pending,
    sharedNote,
    maxSafeSequence,
    sourceDigest,
    reviewedCount,
    writes,
    provenance,
  } = params;
  const nextGenNum = currentGen.gen + 1;
  const nextGenTag: `gen.${number}` = `gen.${nextGenNum}`;
  // One record for the whole plan, fixed here before any dispatch (reviewWriteOrigin).
  const origin = reviewWriteOrigin(options, maxSafeSequence);
  const preflightFailed = (reason: string): MemoryReviewFailure => ({
    ok: false,
    ...(options.native ? { nativeFailureCode: 'plan-write-preflight-failed' as const } : {}),
    reason,
  });

  let before: CoreSnapshot;
  // Whether the origin also goes as OKFy's fields `label` and `span`: asked of the client once, before the snapshot
  // and the journal, and recorded with the plan. No answer is "no", and so is the answer of a client that is
  // no longer the connected one when it comes.
  let originStructured = false;
  try {
    if (!coordinator.reviewMemory) throw new Error('memory review is not connected');
    if (origin && writes.length > 0) {
      const asked = coordinator.reviewMemory;
      try {
        originStructured = (await asked.takesOrigin?.()) === true;
      } catch {
        originStructured = false;
      }
      if (coordinator.reviewMemory !== asked) originStructured = false;
      if (!coordinator.reviewMemory) throw new Error('memory review is not connected');
    }
    before = coordinator.confirmedDiskCore();
  } catch (err) {
    return preflightFailed(String(err));
  }
  if (writes.length === 0) return preflightFailed('Memory Review plan has no write');
  const confirmedPaths: NonNullable<MemoryReviewOutcome['confirmedPaths']> = [];
  const sink = options.writeJournal;
  if (options.native && !sink) {
    return preflightFailed('Native Review write requires a durable write journal');
  }
  // Only the confirmed transitions may enter the next generation. In particular,
  // do not promote unrelated files just because a note or core write succeeded.
  const expected = new Map(before.files.map(f => [f.relativePath, digest(f.content)]));
  const writer = coordinator.reviewWriterIdentity();
  if (!writer) return preflightFailed('memory review is not connected');
  const journal: ReviewWriteJournal = {
    version: 2,
    planId: randomUUID(),
    createdAt: Date.now(),
    activeGeneration: currentGen.tag,
    reviewedThroughSequence: options.reviewedThroughSequence,
    proposedThroughSequence: maxSafeSequence,
    coreBefore: [...expected].map(([relativePath, sha256]) => ({ relativePath, sha256 })),
    coreBeforeSha256: before.sha256,
    writer,
    ...(origin ? { origin } : {}),
    ...(origin && originStructured ? { originStructured: true as const } : {}),
    ops: writes.map((w): ReviewWriteJournalOp => w.mode === 'move'
      ? {
          conceptId: w.path,
          mode: 'move',
          operationId: randomUUID(),
          baseSha256: w.base,
          requestSha256: reviewMoveRequestSha256(w.path, w.bases ?? { [w.path]: w.base, [w.destination!]: 'absent' }, w.destination!),
          destination: w.destination!,
          bases: w.bases ?? { [w.path]: w.base, [w.destination!]: 'absent' },
          status: 'planned',
        }
      : w.mode === 'delete'
      ? {
          conceptId: w.path,
          mode: 'delete',
          operationId: randomUUID(),
          baseSha256: w.base,
          requestSha256: reviewDeleteRequestSha256(w.path, w.bases ?? { [w.path]: w.base }, w.replacedBy),
          ...(w.replacedBy !== undefined ? { destination: w.replacedBy } : {}),
          bases: w.bases ?? { [w.path]: w.base },
          status: 'planned',
        }
      : {
          conceptId: w.path,
          mode: w.mode,
          operationId: randomUUID(),
          baseSha256: w.base,
          requestSha256: digest(w.content),
          status: 'planned',
        }),
    state: 'writing',
  };
  /** Durable save; false when the record could not be saved. */
  const save = (value: ReviewWriteJournal | null): boolean => {
    if (!sink) return true;
    try {
      sink.save(value);
      return true;
    } catch {
      return false;
    }
  };

  if (coordinator.reviewMemory!.publications) {
    return publishReviewPlan({ ...params, before, journal, save, preflightFailed, nextGen: { gen: nextGenNum, tag: nextGenTag } });
  }

  let confirmedCount = 0;
  let notesCreated = 0;
  let notesUpdated = 0;
  let notesDeleted = 0;
  let notesMoved = 0;
  let timelineFolded = 0;
  let coreCreated = 0;
  let coreUpdated = 0;
  let lastConfirmed: { commit: string; sha256: string } | undefined;
  let lastNote: SharedNote | undefined;
  let coreSnapshot: CoreSnapshot = before;
  let stop:
    | {
        kind: 'refused' | 'unknown' | 'stopped'; index: number; reason: string; operationId?: string;
        okfyCode?: string; okfyMessage?: string;
        /** Set when the pre-write gate stopped a later write before it was dispatched. */
        gate?: ReviewPreWriteRevalidation;
      }
    | undefined;
  for (let index = 0; index < writes.length; index++) {
    const write = writes[index]!;
    const op = journal.ops[index]!;
    if (index > 0) {
      // Each later write is a new effect, not the receipt of one in flight:
      // it passes the same gate as the first (ordinary priority, Host
      // quiescence, stop, state and source). A refusal here keeps what
      // landed; whether a durable partial hold is left is decided below.
      const gate = options.revalidateBeforeWrite?.(maxSafeSequence, sourceDigest, write.path);
      if (gate && !gate.ok) {
        stop = { kind: 'stopped', index, reason: gate.reason ?? 'Memory Review became stale during its write plan', operationId: op.operationId, gate };
        break;
      }
      const now = coordinator.reviewWriterIdentity();
      if (!now || now.host !== writer.host || now.epoch !== writer.epoch) {
        stop = { kind: 'stopped', index, reason: 'Memory Review client changed during its write plan', operationId: op.operationId };
        break;
      }
    }
    if (write.mode === 'delete') {
      // The bases are read again now, after the writes before it: a page this plan just wrote may link to the
      // deleted one. The request recorded is the one sent; a refusal here sent nothing.
      try {
        const memory = coordinator.reviewMemory;
        if (!memory?.deleteBases || !memory.remove) throw new Error('memory review cannot delete');
        const bases = await memory.deleteBases(write.path, write.base, write.replacedBy);
        op.bases = bases;
        op.requestSha256 = reviewDeleteRequestSha256(write.path, bases, write.replacedBy);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (err instanceof OkfyDeleteRefusedError) {
          op.status = 'refused';
          stop = { kind: 'refused', index, reason, operationId: op.operationId };
        } else {
          if (confirmedCount === 0) return preflightFailed(reason);
          stop = { kind: 'stopped', index, reason, operationId: op.operationId };
        }
        break;
      }
    }
    if (write.mode === 'move') {
      // As for a delete: the bases are read again now, after the writes before it.
      try {
        const memory = coordinator.reviewMemory;
        if (!memory?.moveBases || !memory.move) throw new Error('memory review cannot move');
        const bases = await memory.moveBases(write.path, write.base, write.destination!);
        op.bases = bases;
        op.requestSha256 = reviewMoveRequestSha256(write.path, bases, write.destination!);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (err instanceof OkfyMoveRefusedError) {
          op.status = 'refused';
          stop = { kind: 'refused', index, reason, operationId: op.operationId };
        } else {
          if (confirmedCount === 0) return preflightFailed(reason);
          stop = { kind: 'stopped', index, reason, operationId: op.operationId };
        }
        break;
      }
    }
    // A fold: the page as this pass read it, unless a move or delete of this plan, confirmed before it, rewrote its
    // links; then the page as it is now with `folded: true`, at the base read now. The request recorded is the one sent.
    let content = write.content;
    let base = write.base;
    if (write.mode === 'fold' && journal.ops.slice(0, index).some((done) => done.status === 'confirmed' &&
        (done.mode === 'move' || done.mode === 'delete') && done.bases?.[write.path] !== undefined)) {
      try {
        const memory = coordinator.reviewMemory;
        if (!memory?.show) throw new Error('memory review cannot read');
        const now = await memory.show(write.path, { maxChars: REVIEW_SHOW_FETCH_MAX_CHARS });
        const folded = now.exists && !now.truncated && typeof now.content === 'string' && now.sha256
          ? foldTimelineText(now.content) : null;
        if (folded === null || !now.sha256) throw new Error(`${write.path} no longer reads as a timeline page to fold`);
        content = folded;
        base = now.sha256;
        op.baseSha256 = base;
        op.requestSha256 = digest(content);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (confirmedCount === 0) return preflightFailed(reason);
        stop = { kind: 'stopped', index, reason, operationId: op.operationId };
        break;
      }
    }
    op.status = 'in-flight';
    if (!save(journal)) {
      // Not dispatched: the exact operation record could not be made durable.
      op.status = 'planned';
      const reason = 'Memory Review write journal could not be saved before dispatch';
      if (confirmedCount === 0) return preflightFailed(reason);
      stop = { kind: 'stopped', index, reason, operationId: op.operationId };
      break;
    }
    try {
      if (write.mode === 'move') {
        // An idle move: OKFy moves the notes/ page whole to its new ID and rewrites the links to it.
        const moved = await coordinator.reviewMemory!.move!(write.path, op.bases!, op.operationId, write.destination!);
        coreSnapshot = coordinator.loadDiskCore(dnaText);
        if (expected.size !== coreSnapshot.files.length ||
            coreSnapshot.files.some(f => expected.get(f.relativePath) !== digest(f.content)))
          throw new Error('Core snapshot does not match the confirmed transition');
        op.status = 'confirmed';
        op.commit = moved.commit;
        op.versionSha256 = 'absent';
        confirmedCount++;
        confirmedPaths.push({ path: write.destination!, mode: 'move', from: write.path, commit: moved.commit });
        notesMoved++;
        lastConfirmed = { commit: moved.commit, sha256: moved.sha256 };
        if (lastNote?.id === write.path) lastNote = undefined;
        if (!save(journal) && index + 1 < writes.length) {
          stop = {
            kind: 'stopped', index: index + 1,
            reason: 'Memory Review write journal could not be saved after a confirmed write',
            operationId: journal.ops[index + 1]!.operationId,
          };
          break;
        }
        continue;
      }
      if (write.mode === 'delete') {
        // An idle delete: OKFy removes the notes/ page (and rewrites the links to it, when it is replaced).
        const removed = await coordinator.reviewMemory!.remove!(write.path, op.bases!, op.operationId, write.replacedBy);
        coreSnapshot = coordinator.loadDiskCore(dnaText);
        if (expected.size !== coreSnapshot.files.length ||
            coreSnapshot.files.some(f => expected.get(f.relativePath) !== digest(f.content)))
          throw new Error('Core snapshot does not match the confirmed transition');
        op.status = 'confirmed';
        op.commit = removed.commit;
        op.versionSha256 = 'absent';
        confirmedCount++;
        confirmedPaths.push({ path: write.path, mode: 'delete', commit: removed.commit });
        notesDeleted++;
        lastConfirmed = { commit: removed.commit, sha256: 'absent' };
        if (lastNote?.id === write.path) lastNote = undefined;
        if (!save(journal) && index + 1 < writes.length) {
          stop = {
            kind: 'stopped', index: index + 1,
            reason: 'Memory Review write journal could not be saved after a confirmed write',
            operationId: journal.ops[index + 1]!.operationId,
          };
          break;
        }
        continue;
      }
      // The origin sent is the recorded one, read from the plan's own journal.
      const confirmed = await coordinator.reviewMemory!.write(write.path, content, base, provenance, op.operationId,
        options.native ? { branch: options.native.branch.name } : undefined, journal.origin, journal.originStructured === true);
      coreSnapshot = coordinator.loadDiskCore(dnaText);
      if (write.path.startsWith('core/')) expected.set(write.path + '.md', confirmed.sha256);
      if (expected.size !== coreSnapshot.files.length ||
          coreSnapshot.files.some(f => expected.get(f.relativePath) !== digest(f.content)))
        throw new Error('Core snapshot does not match the confirmed transition');
      op.status = 'confirmed';
      op.commit = confirmed.commit;
      op.versionSha256 = confirmed.sha256;
      confirmedCount++;
      confirmedPaths.push({ path: write.path, mode: write.mode, commit: confirmed.commit });
      if (write.mode === 'fold') {
        timelineFolded++;
      } else if (write.path.startsWith('core/')) {
        if (write.mode === 'create') coreCreated++;
        else coreUpdated++;
      } else {
        if (write.mode === 'create') notesCreated++;
        else notesUpdated++;
      }
      lastConfirmed = confirmed;
      // A fold marks a timeline page; the note the next generation names stays the last topic page written.
      if (write.path.startsWith('notes/') && write.mode !== 'fold' && !coordinator.isFactsPage(write.path)) lastNote = { id: write.path, sha256: confirmed.sha256 };
    } catch (err) {
      if (err instanceof OkfyWriteRefusedError) {
        op.status = 'refused';
        stop = {
          kind: 'refused', index, reason: err.message, operationId: op.operationId,
          ...(err.okfyCode ? { okfyCode: err.okfyCode } : {}),
          ...(err.okfyMessage ? { okfyMessage: err.okfyMessage } : {}),
        };
      } else {
        op.status = 'uncertain';
        // With a journal the recorded ID is the request's own. Without one
        // (a client that generated its own) only the client's error names it.
        const operationId = sink ? op.operationId
          : err instanceof OkfyWriteAmbiguousError ? err.operationId : undefined;
        stop = { kind: 'unknown', index, reason: String(err), ...(operationId ? { operationId } : {}) };
      }
      break;
    }
    if (!save(journal) && index + 1 < writes.length) {
      // The landed effect stays; without a durable record no further write is dispatched.
      stop = {
        kind: 'stopped', index: index + 1,
        reason: 'Memory Review write journal could not be saved after a confirmed write',
        operationId: journal.ops[index + 1]!.operationId,
      };
      break;
    }
  }

  if (stop) {
    if (stop.kind !== 'unknown' && confirmedCount === 0) {
      // Nothing landed and nothing is unknown: no effect to reconcile. The
      // journal is removed; if even that cannot be saved the stop is kept.
      if (save(null)) {
        // As a refusal of the gate before the plan: nothing of it was sent.
        if (stop.gate) return revalidationRefused(stop.gate, options.native !== undefined);
        if (stop.kind !== 'refused') return preflightFailed(stop.reason);
        const detail = okfyRefusalDetail(stop.okfyCode);
        if (params.zeroEffectRefusal && stop.operationId) {
          params.zeroEffectRefusal.value = {
            conceptId: writes[stop.index]!.path,
            baseSha256: writes[stop.index]!.base,
            operationId: stop.operationId,
            ...(stop.okfyCode ? { okfyCode: stop.okfyCode } : {}),
            ...(stop.okfyMessage ? { okfyMessage: stop.okfyMessage } : {}),
          };
        }
        return {
          ok: false,
          ...(options.native ? {
            nativeFailureCode: 'write-refused' as const,
            ...(detail ? { nativeFailureDetail: detail } : {}),
          } : {}),
          ...(options.late && !options.native ? { lateFailureCode: `late-write-refused${detail ? `/${detail}` : ''}` } : {}),
          reason: stop.reason,
        };
      }
    }
    // The core is read again now, after the refused call returned: the
    // snapshot above is from the last confirmed write and would miss a core
    // change made while the refused write was in flight. An unreadable core
    // counts as changed.
    const coreUnchangedNow = (): boolean => {
      try {
        return coordinator.loadDiskCore(dnaText).sha256 === before.sha256;
      } catch {
        return false;
      }
    };
    if (stop.kind === 'refused' && coreCreated + coreUpdated === 0 && coreUnchangedNow()) {
      // The store explicitly refused this write, so nothing about it is
      // unknown, and every confirmed write before it was a note: the core on
      // disk is still the active generation's. There is nothing to reconcile.
      // The kept notes are ordinary bundle content; the window stays
      // uncredited, so a later pass reviews it again and reads those notes
      // before it writes. If the journal cannot be removed the stop is kept.
      if (save(null)) {
        const detail = okfyRefusalDetail(stop.okfyCode);
        return {
          ok: false,
          ...(options.native ? {
            nativeFailureCode: 'write-refused' as const,
            ...(detail ? { nativeFailureDetail: detail } : {}),
          } : {}),
          ...(options.late && !options.native ? { lateFailureCode: `late-write-refused-partial${detail ? `/${detail}` : ''}`, lateNotesKept: true as const } : {}),
          reason: `Memory Review write ${stop.index + 1} of ${writes.length} was refused after ` +
            `${confirmedCount} confirmed note write(s), which are kept: ${stop.reason}`,
        };
      }
    }
    if (stop.kind === 'stopped' && stop.gate?.withdrawn === true && coreCreated + coreUpdated === 0 && coreUnchangedNow()) {
      // The gate withdrew the pass before this write was dispatched (an
      // ordinary turn took priority, or ordinary work was stored meanwhile),
      // so nothing is in flight or unknown, and every confirmed write before
      // it was a note: the core on disk is still the active generation's.
      // The same yield as a withdrawal before the first write, with the
      // notes kept: the later writes of this plan are never sent, nothing is
      // credited, and the next pass reads the window and those notes again
      // before it writes. A gate refusal that is not a withdrawal (state,
      // storage, DNA) still leaves the stop, and so does a journal that
      // cannot be removed.
      if (save(null)) {
        return {
          ok: false,
          ...(options.native ? {
            nativeFailureCode: 'revalidation-refused' as const,
            ...(stop.gate.code ? { nativeFailureDetail: stop.gate.code } : {}),
          } : {}),
          withdrawn: true,
          ...(stop.gate.code ? { revalidationCode: stop.gate.code } : {}),
          ...(options.late && !options.native ? { lateFailureCode: `late-write-withdrawn-partial${stop.gate.code ? `/${stop.gate.code}` : ''}`, lateNotesKept: true as const } : {}),
          reason: `Memory Review write ${stop.index + 1} of ${writes.length} was not sent after ` +
            `${confirmedCount} confirmed note write(s), which are kept: ${stop.reason}`,
        };
      }
    }
    const cause = stop.kind !== 'unknown' ? 'incomplete-plan' as const : 'uncertain-effect' as const;
    journal.state = 'blocked';
    journal.blockedReason = cause;
    const durable = sink !== undefined && save(journal);
    const haltedWrite = coordinator.recordUnreconciledWrite({
      conceptId: journal.ops[stop.index]!.conceptId,
      operationId: stop.operationId,
      reviewedThroughSequence: options.reviewedThroughSequence,
      anchor: options.anchor,
      ...(sink ? { durable, cause } : {}),
    });
    return {
      ok: false,
      reason: stop.kind === 'unknown'
        ? stop.reason
        : `Memory Review write plan incomplete after ${confirmedCount} of ${writes.length} confirmed writes: ${stop.reason}`,
      writeOutcome: stop.kind === 'unknown' ? 'unknown' : 'partial',
      conceptId: haltedWrite.conceptId,
      ...(haltedWrite.operationId ? { operationId: haltedWrite.operationId } : {}),
    };
  }

  const gitCommit = lastConfirmed!.commit;
  const pendingGeneration: PendingGeneration = {
    sharedNote: lastNote ?? sharedNote,
    gen: nextGenNum,
    tag: nextGenTag,
    gitCommit,
    coreSha256: coreSnapshot.sha256,
    reviewedThroughSequence: maxSafeSequence,
    createdAt: Date.now(),
    provenance: [...(pending?.provenance ?? []), ...provenance],
    ...(pending?.dna ? { dna: pending.dna } : {}),
  };

  return {
    ok: true,
    reviewedThroughSequence: maxSafeSequence,
    pendingGeneration,
    reviewedCount,
    gitCommit,
    confirmedWrites: { notesCreated, notesUpdated, coreCreated, coreUpdated, ...(notesDeleted > 0 ? { notesDeleted } : {}),
      ...(notesMoved > 0 ? { notesMoved } : {}), ...(timelineFolded > 0 ? { timelineFolded } : {}) },
    confirmedPaths,
  };
}

/**
 * gitPublication: a plan's writes as the steps of one OKFy plan (ReviewWritePlan), published as one commit or not at all.
 *  - Every step is staged in OKFy's private clone, in order, and what a later step rests on is read there. After each the
 *    staged core must be the confirmed core with exactly the plan's own core writes. Nothing of it is live.
 *  - The plan's journal is saved once, whole, before the publication: a Host that ends while it stages leaves no record,
 *    because it leaves no effect. Its first operation is `in-flight` from the moment the attempt is durable; the others
 *    stay `planned`, since only the one attempt says what became of them.
 *  - Anything that ends the plan before OKFy announced the publication left nothing: no stop, no credit.
 *  - Credit needs the settled publication and then the live core, read again, to be the one that was staged.
 *    Where only the live core is not, the hold has the receipt of every operation (`confirmed`).
 */
async function publishReviewPlan(params: Parameters<typeof applyConfirmedReviewWrites>[0] & {
  before: CoreSnapshot;
  journal: ReviewWriteJournal;
  save(value: ReviewWriteJournal | null): boolean;
  preflightFailed(reason: string): MemoryReviewFailure;
  nextGen: Pick<PendingGeneration, 'gen' | 'tag'>;
}): Promise<MemoryReviewOutcome | MemoryReviewFailure> {
  const { coordinator, options, dnaText, sharedNote, maxSafeSequence, sourceDigest, writes, provenance, before, journal, save, preflightFailed } = params;
  const memory = coordinator.reviewMemory!;
  const expected = new Map(before.files.map(f => [f.relativePath, digest(f.content)]));
  const isExpected = (core: CoreSnapshot) => core.files.length === expected.size &&
    core.files.every(f => expected.get(f.relativePath) === digest(f.content));
  const sameWriter = () => {
    const now = coordinator.reviewWriterIdentity();
    return coordinator.reviewMemory === memory && now?.host === journal.writer.host && now.epoch === journal.writer.epoch;
  };
  let saved = false;
  let index = 0;
  let plan: ReviewWritePlan | undefined;

  /** The hold of a plan whose effect, or whose record, is not settled. Durable only where its record is saved as such. */
  const held = (cause: ReviewWriteHoldReason, reason: string, unknown: boolean): MemoryReviewFailure => {
    if (unknown && journal.ops[0]!.status === 'planned') journal.ops[0]!.status = 'uncertain';
    journal.state = 'blocked';
    journal.blockedReason = cause;
    const sink = options.writeJournal;
    const durable = sink !== undefined && save(journal);
    const halted = coordinator.recordUnreconciledWrite({
      conceptId: journal.ops[0]!.conceptId, operationId: journal.ops[0]!.operationId,
      reviewedThroughSequence: options.reviewedThroughSequence, anchor: options.anchor, ...(sink ? { durable, cause } : {}),
    });
    return { ok: false, reason, writeOutcome: unknown ? 'unknown' : 'partial', conceptId: halted.conceptId,
      ...(halted.operationId ? { operationId: halted.operationId } : {}) };
  };
  /** The end of a plan of which nothing was published. */
  const nothing = async (failure: MemoryReviewFailure): Promise<MemoryReviewFailure> => {
    await plan?.discard();
    // Its attempt is fenced: what was sent is known to have had no effect (the account of a Gap Review reads this).
    for (const op of journal.ops) if (op.status === 'in-flight') op.status = 'refused';
    return !saved || save(null) ? failure : held('incomplete-plan', `${failure.reason}; its record could not be removed`, false);
  };
  const refused = (reason: string, okfyCode?: string, okfyMessage?: string): MemoryReviewFailure => {
    const detail = okfyRefusalDetail(okfyCode);
    const { path, base } = writes[index]!;
    if (params.zeroEffectRefusal) {
      params.zeroEffectRefusal.value = { conceptId: path, baseSha256: base, operationId: journal.ops[index]!.operationId,
        ...(plan === undefined || saved ? { wholePlan: true as const } : {}),
        ...(okfyCode ? { okfyCode } : {}), ...(okfyMessage ? { okfyMessage } : {}) };
    }
    return {
      ok: false,
      ...(options.native ? { nativeFailureCode: 'write-refused' as const, ...(detail ? { nativeFailureDetail: detail } : {}) } : {}),
      ...(options.late && !options.native ? { lateFailureCode: `late-write-refused${detail ? `/${detail}` : ''}` } : {}),
      reason,
    };
  };

  /** Whether each write changed anything. */
  const effects: boolean[] = [];
  const unsent: { gate?: ReviewPreWriteRevalidation } = {};
  let commit: string | null;
  try {
    if (!memory.openPlan) throw new Error('memory review cannot publish a plan');
    plan = await memory.openPlan(journal.planId, journal.origin, journal.originStructured === true);
    const stagedCore = () => coordinator.store.coreSnapshotOfFiles(
      plan!.core.map(page => ({ relativePath: page.path, bytes: Buffer.from(page.content) })), dnaText);
    if (stagedCore().sha256 !== before.sha256) throw new Error('the committed core is not the confirmed core');
    for (; index < writes.length; index++) {
      const write = writes[index]!;
      const op = journal.ops[index]!;
      if (index > 0) {
        // The resident's own work goes first between two steps as well: what is staged is given up.
        const gate = options.revalidateBeforeWrite?.(maxSafeSequence, sourceDigest, write.path);
        if (gate && !gate.ok) return await nothing(revalidationRefused(gate, options.native !== undefined));
        if (!sameWriter()) throw new Error('Memory Review client changed during its write plan');
      }
      // A page an earlier step of this plan changed (its links) is at the version that step gave it.
      const staged = plan.version(write.path);
      if (write.mode === 'delete' || write.mode === 'move') {
        const base = staged ?? write.base;
        const bases = write.mode === 'move' ? await plan.moveBases(write.path, base, write.destination!)
          : await plan.deleteBases(write.path, base, write.replacedBy);
        op.baseSha256 = base;
        op.bases = bases;
        op.requestSha256 = write.mode === 'move' ? reviewMoveRequestSha256(write.path, bases, write.destination!)
          : reviewDeleteRequestSha256(write.path, bases, write.replacedBy);
        effects.push(write.mode === 'move' ? await plan.move(write.path, bases, op.operationId, write.destination!)
          : await plan.remove(write.path, bases, op.operationId, write.replacedBy));
      } else {
        let { content, base } = write;
        if (write.mode === 'fold' && staged !== undefined && staged !== base) {
          const now = await plan.show(write.path, { maxChars: REVIEW_SHOW_FETCH_MAX_CHARS });
          const folded = now.exists && !now.truncated && typeof now.content === 'string' && now.sha256 ? foldTimelineText(now.content) : null;
          if (folded === null || !now.sha256) throw new Error(`${write.path} no longer reads as a timeline page to fold`);
          [content, base] = [folded, now.sha256];
          op.baseSha256 = base;
          op.requestSha256 = digest(content);
        }
        effects.push(await plan.write(write.path, content, base, provenance, op.operationId,
          options.native ? { branch: options.native.branch.name } : undefined, journal.origin, journal.originStructured === true));
        if (write.path.startsWith('core/') && effects[index]) expected.set(`${write.path}.md`, plan.version(write.path)!);
      }
      if (!isExpected(stagedCore())) throw new Error('the staged core is not the confirmed core with this plan\'s writes');
    }
    index = 0;
    if (!save(journal)) throw new Error('Memory Review write journal could not be saved before its publication');
    saved = true;
    const authorize = (): boolean => {
      try {
        const gate = (options.revalidateAtDispatch ?? options.revalidateBeforeWrite)?.(maxSafeSequence, sourceDigest, writes[0]!.path);
        if (gate && !gate.ok) unsent.gate = gate;
        else if (!sameWriter()) unsent.gate = { ok: false, reason: 'Memory Review client changed during its write plan' };
        else if (coordinator.confirmedDiskCore().sha256 !== before.sha256) unsent.gate = { ok: false, reason: 'the core on disk is not the confirmed core any more' };
      } catch (err) {
        unsent.gate = { ok: false, reason: `Memory Review could not be revalidated before its publication: ${err}` };
      }
      return unsent.gate === undefined;
    };
    commit = (await plan.publish(authorize, () => {
      journal.ops[0]!.status = 'in-flight';
      if (!save(journal)) throw new Error('Memory Review write journal could not be saved with its attempt');
    }))?.commit ?? null;
  } catch (err) {
    if (err instanceof OkfyWriteAmbiguousError) {
      // The Host settles an interrupted publication itself; one that was answered and failed the Host's check is the operator's.
      return held(err.answered ? 'credit-not-finalized' : 'uncertain-effect', String(err), true);
    }
    if (unsent.gate) return nothing(revalidationRefused(unsent.gate, options.native !== undefined));
    if (err instanceof OkfyWriteRefusedError) return nothing(refused(err.message, err.okfyCode, err.okfyMessage));
    const reason = err instanceof Error ? err.message : String(err);
    return nothing(err instanceof OkfyDeleteRefusedError || err instanceof OkfyMoveRefusedError ? refused(reason) : preflightFailed(reason));
  }

  // Settled. The live core, as it is now, must be the staged one before anything is credited.
  let live: CoreSnapshot | null = null;
  try {
    live = coordinator.loadDiskCore(dnaText);
  } catch { /* unreadable: not the staged one */ }
  if (!live || !isExpected(live)) {
    const reason = 'Core snapshot does not match the published plan';
    if (commit === null) return nothing(preflightFailed(reason));
    // The answer passed every check, so the record has its receipts. The Host lifts the hold once the published core is back.
    for (const op of journal.ops) {
      op.status = 'confirmed';
      op.commit = commit;
      op.versionSha256 = op.mode === 'delete' || op.mode === 'move' ? 'absent' : plan.version(op.conceptId) ?? op.baseSha256;
    }
    return held('credit-not-finalized', reason, true);
  }
  const done = { ok: true as const, reviewedThroughSequence: maxSafeSequence, reviewedCount: params.reviewedCount };
  if (commit === null) {
    // Every page is as the Review asked for already: no commit, and the credit of a no_change.
    if (!save(null)) return held('incomplete-plan', 'the record of a plan without effect could not be removed', false);
    return { ...done, pendingGeneration: coordinator.getPendingGeneration(), gitCommit: null,
      confirmedWrites: { notesCreated: 0, notesUpdated: 0, coreCreated: 0, coreUpdated: 0 } };
  }
  const published = writes.filter((_, i) => effects[i]);
  const count = (mode: ConfirmedReviewWrite['mode'], root: 'core/' | 'notes/') => published.filter(w => w.mode === mode && w.path.startsWith(root)).length;
  const [notesDeleted, notesMoved, timelineFolded] = [count('delete', 'notes/'), count('move', 'notes/'), count('fold', 'notes/')];
  // A fold marks a timeline page, and a page that was deleted or moved afterwards is not there.
  const lastNote = published.filter(w => (w.mode === 'create' || w.mode === 'update') && w.path.startsWith('notes/') && !params.coordinator.isFactsPage(w.path) &&
    plan!.version(w.path) !== 'absent').at(-1)?.path;
  return {
    ...done,
    pendingGeneration: {
      sharedNote: lastNote !== undefined ? { id: lastNote, sha256: plan.version(lastNote)! } : sharedNote,
      ...params.nextGen,
      gitCommit: commit,
      coreSha256: live.sha256,
      reviewedThroughSequence: maxSafeSequence,
      createdAt: Date.now(),
      provenance: [...(params.pending?.provenance ?? []), ...provenance],
      ...(params.pending?.dna ? { dna: params.pending.dna } : {}),
    },
    gitCommit: commit,
    confirmedWrites: { notesCreated: count('create', 'notes/'), notesUpdated: count('update', 'notes/'),
      coreCreated: count('create', 'core/'), coreUpdated: count('update', 'core/'), ...(notesDeleted > 0 ? { notesDeleted } : {}),
      ...(notesMoved > 0 ? { notesMoved } : {}), ...(timelineFolded > 0 ? { timelineFolded } : {}) },
    confirmedPaths: published.map(w => w.mode === 'move'
      ? { path: w.destination!, mode: 'move' as const, from: w.path, commit: commit! }
      : { path: w.path, mode: w.mode, commit: commit! }),
  };
}

function buildDetailedTranscriptProvenance(reviewableMessages: readonly StoredMessage[]): ReviewProvenanceEntry[] {
  return reviewableMessages.map((m) => {
    const ts =
      m.timestamp instanceof Date
        ? m.timestamp.toJSON() ?? undefined // Invalid Date: untimed, not a reason to lose the plan.
        : typeof m.timestamp === 'string' && m.timestamp
          ? m.timestamp
          : undefined;
    const external = m.metadata?.external as { channelId?: unknown } | undefined;
    const channelId =
      typeof external?.channelId === 'string' && external.channelId
        ? external.channelId
        : typeof m.metadata?.channelId === 'string' && m.metadata.channelId
          ? m.metadata.channelId
          : undefined;
    return {
      sourceType: 'chronicle-message',
      id: m.id,
      sequence: m.sequence,
      ...(channelId ? { channelId } : {}),
      participant: m.participant,
      ...(ts ? { timestamp: ts } : {}),
    };
  });
}

/**
 * Header of the recipe Review guidance section. The guidance follows the
 * Host-owned protocol and is subordinate to it; the Host does not interpret it.
 * Recipe key: prompts.guidanceHeader.
 */
export const REVIEW_GUIDANCE_HEADER = DEFAULT_REVIEW_PROMPTS.text('guidanceHeader');

/**
 * Header of the guidance a recipe gives to an idle pass only (nativeReview.v1IdleReview.instructions). It
 * follows the recipe's ordinary guidance and is as subordinate to the Host's protocol; the Host does not
 * interpret it. The header says what the pass is: the guidance may ask for more work than an ordinary pass
 * does, and the plan size stated above is already that of this pass.
 * Recipe key: prompts.idleGuidanceHeader.
 */
export const IDLE_REVIEW_GUIDANCE_HEADER = DEFAULT_REVIEW_PROMPTS.text('idleGuidanceHeader');

/**
 * The Host-owned Read-Before-Write protocol, shared by the legacy Review
 * prompt (which follows it with the quoted transcript) and the native Review
 * suffix (which follows it with the eligible span of the conversation above).
 * Recipe keys: prompts.protocol and the texts it places (protocolStep2, protocolStep2Core, protocolStep2Pressure,
 * protocolStep2Record, protocolStep2Gap, protocolCreate, protocolCreateNone, protocolUpdateLimitOne, protocolUpdateLimit, fieldLimits),
 * then pressureRecord and the two guidance headers.
 * `record`: a pass whose timeline record takes what the topic pages should say ("for_notes"); `idle`: step 1 of an Idle Review.
 */
export function readBeforeWriteProtocolLines(
  generationTag: string,
  rbw: PassReadLimits,
  reviewInstructions: string | undefined,
  maxPlanUpdates = 1,
  nativeCore = false,
  idleInstructions?: string,
  p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS,
  record?: 'pressure' | 'gap' | 'idle',
): string[] {
  return [
    ...p.paragraphs('protocol', {
      generationTag,
      step2: p.text(record !== undefined ? { pressure: 'protocolStep2Pressure', gap: 'protocolStep2Gap', idle: 'protocolStep2Record' }[record]
        : nativeCore ? 'protocolStep2Core' : 'protocolStep2'),
      examplePath: record === 'pressure' || record === 'idle' ? 'core/example' : 'notes/example',
      create: p.text(record === 'gap' ? 'protocolCreateNone' : 'protocolCreate'),
      dnaProposals: record === 'idle' ? 'the timeline record' : record ? '"for_notes"' : 'notes/dna-proposals/',
      updateLimit: maxPlanUpdates === 1 ? p.text('protocolUpdateLimitOne') : p.text('protocolUpdateLimit', { maxUpdates: maxPlanUpdates }),
      fieldLimits: readBeforeWriteFieldLimitsLine(p),
      queryHits: rbw.maxQueryHits,
      showChars: rbw.maxShowChars,
    }),
    ...(record === 'pressure' ? [p.text('pressureRecord')] : []),
    ...(reviewInstructions !== undefined ? [`${p.text('guidanceHeader')}\n${reviewInstructions}`] : []),
    ...(idleInstructions !== undefined ? [`${p.text('idleGuidanceHeader')}\n${idleInstructions}`] : []),
  ];
}

/**
 * The late Review's line on secrets and private details. A late pass has the Host's own
 * lines only, so what a recipe tells an ordinary Review about them does not reach it. It is guidance for the
 * model, for the notes and for the timeline's handoff alike; the Host filters nothing by it.
 */
export const LATE_PRIVACY_LINE = DEFAULT_REVIEW_PROMPTS.text('gap.privacy');

/**
 * nativeReview.v1GapReview: Host lines appended to the protocol of a late pass. What a late Review is, how it
 * treats what memory already holds, what the shortened source means, its plan scope, and the record it writes.
 * Recipe keys: prompts.gap.*.
 */
export const LATE_REVIEW_LINES: readonly string[] = lateReviewLines();

/** `record`: the pass's timeline record takes what would be a new page ("for_notes"), and pages keep to `maxNoteBytes`. */
export function lateReviewLines(p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS, record?: { maxNoteBytes?: number }): readonly string[] {
  // In the order of the Gap Review text: what it is, what memory holds, notes, what differs from them, evidence, core, the record, the
  // shortened source, IDs and privacy.
  return [
    p.text('gap.intro'),
    p.text('gap.history'),
    p.text(record ? 'gap.record' : 'gap.appendOnly'),
    // A recipe's own text on the notes, worded before this one was a text of its own, says itself what to do then.
    ...(p.overridden().includes(record ? 'gap.record' : 'gap.appendOnly') && !p.overridden().includes('gap.conflict') ? [] : [p.text('gap.conflict', { record: record ? '"for_notes"' : '"handoff"' })]),
    ...(record?.maxNoteBytes !== undefined ? [p.text('gap.noteSize', { maxNoteBytes: record.maxNoteBytes })] : []),
    p.text('gap.evidence', { maxRows: MAX_RBW_EVIDENCE_ROWS }),
    p.text('gap.planScope', { maxUpdates: MAX_NATIVE_PLAN_UPDATES }),
    p.text('gap.handoff'),
    p.text('gap.source', { maxRefs: MAX_RBW_SOURCE_REFS }),
    p.text('gap.ids'),
    p.text('gap.privacy'),
  ];
}

/** A concept file's text after its YAML frontmatter block, trimmed. */
export function conceptBody(file: string): string {
  const frontmatter = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(file);
  return (frontmatter ? file.slice(frontmatter[0].length) : file).trim();
}

/** The digest of stored rows as one stretch: each row's sequence, id, participant and content, in order. */
export function storedRowsDigest(rows: readonly StoredMessage[]): string {
  return digest(JSON.stringify(rows.map((m) => [m.sequence, m.id, m.participant, m.content])));
}

/** A late pass's source and digest: the rows it was given, and the frontier it was given (it credits nothing). */
function lateReviewSource(options: RunMemoryReviewOptions): ReturnType<typeof computeReviewPrefixDigest> {
  const rows = [...options.messages];
  return {
    reviewableMessages: rows,
    projectedContents: [],
    maxSafeSequence: options.reviewedThroughSequence,
    sourceDigest: storedRowsDigest(rows),
  };
}

/** The most entries one tree answer lists; the rest are counted, not listed. */
export const MAX_REVIEW_TREE_ENTRIES = 300;

/** The answer to one "tree" entry of a lookup. */
export interface ReviewTreeAnswer {
  path: string;
  depth: number;
  /** Pages beneath `path`, at any depth. */
  pages?: number;
  entries?: Array<{ path: string; kind: 'folder'; pages: number } | { path: string; kind: 'page'; title?: string; bytes?: number }>;
  /** More entries than MAX_REVIEW_TREE_ENTRIES: the rest are not listed. */
  truncated?: true;
  /** The listing was not the whole bundle: the tree may lack pages. */
  incomplete?: string;
  /** No listing could be read: no tree. */
  unavailable?: string;
}

/** v1IdleReview.fold: the most entries of each part of the idle task list, and the most page heads read for it. */
export const IDLE_FOLD_TASK_TIMELINE_PAGES = IDLE_FOLD_SELECTION_LIMIT;
export const IDLE_FOLD_TASK_OVERSIZED_PAGES = 10;
export const IDLE_FOLD_TASK_MAX_READS = MAX_IDLE_FOLD_CANDIDATES;
/** v1IdleReview.fold with maxNoteBytes: the most notes/ pages one task list measures on disk (metadata; a head when over the limit). */
export const IDLE_FOLD_TASK_MAX_SIZE_CHECKS = 500;
/** v1IdleReview.fold: the most topic pages past their `expires` one task list names; at most IDLE_FOLD_TASK_MAX_READS heads are read for them. */
export const IDLE_FOLD_TASK_EXPIRED_PAGES = 5;

/**
 * v1IdleReview.fold: resume boundaries kept across passes and restarts (IdleScanSink).
 * When one pass can read every listed timeline head, `timeline` keeps the common turn boundary of both classes
 * (IdleFoldSelection.resumeAfter), or the last read ID if nothing waits. For a longer listing it is the last ID
 * of the scan's forward step (timelineStride), which can be short of the last read ID. The next scan starts after
 * that boundary, rereading the overlap. `sizes` is the last notes/ page ID checked on disk, `expires` the last one
 * whose head was read for its `expires` date. All scans wrap in ID order, reaching late pages that sort before the
 * cursor. An ID no longer listed still places a scan by its order.
 */
export interface IdleScanCursor {
  version: 1;
  timeline?: string;
  sizes?: string;
  expires?: string;
}

/**
 * Where the scans' cursor is kept across passes and restarts. `load` gives what `save` last stored (or null); `save`
 * must keep it before it returns and throw when it cannot. Without one every task list scans from the first ID.
 */
export interface IdleScanSink { load(): unknown; save(cursor: IdleScanCursor): void }

/** A stored cursor as the Host wrote it, or null (absent, or anything else: the scans then start at the first ID). */
export function readIdleScanCursor(raw: unknown): IdleScanCursor | null {
  if (!isPlainObject(raw) || raw.version !== 1) return null;
  const id = (value: unknown): value is string => typeof value === 'string' && writableMemoryId.test(value);
  return {
    version: 1,
    ...(id(raw.timeline) ? { timeline: raw.timeline } : {}),
    ...(id(raw.sizes) ? { sizes: raw.sizes } : {}),
    ...(id(raw.expires) ? { expires: raw.expires } : {}),
  };
}

/**
 * Visit at most `budget` of `sorted` (ascending by ID) once each, starting at the first ID after `after` and wrapping
 * to the first ID past the end. Returns how many were visited, the index it started at, and the last ID visited (the
 * default cursor), if any.
 */
function rotatingScan<T extends { id: string }>(sorted: readonly T[], after: string | undefined, budget: number,
                                                visit: (item: T) => void): { visited: number; start: number; last?: string } {
  if (sorted.length === 0 || budget <= 0) return { visited: 0, start: 0 };
  let start = after === undefined ? 0 : sorted.findIndex((item) => item.id > after);
  if (start < 0) start = 0;
  const visited = Math.min(sorted.length, budget);
  let last: string | undefined;
  for (let k = 0; k < visited; k++) {
    const item = sorted[(start + k) % sorted.length]!;
    last = item.id;
    visit(item);
  }
  return { visited, start, ...(last !== undefined ? { last } : {}) };
}

/**
 * Advance by the same step on every long scan, including exact ends and wraps. A step coprime to the actual
 * listing length visits every start before repeating. Never step past a head we did not read.
 */
function timelineStride(total: number): number {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  let step = IDLE_FOLD_TASK_MAX_READS;
  while (gcd(total, step) !== 1) step--;
  return step;
}

const byId = <T extends { id: string }>(a: T, b: T): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The core text an idle pass's request carries, by generation, in UTF-8 bytes (coreTextBytes): sizes only, no text. */
export interface IdleCoreSizes {
  /** The core in the request's system text. */
  active: { tag: string; bytes: number };
  /** The confirmed core that is not active yet, which the request carries after the task list. */
  pending?: { tag: string; bytes: number };
}

/** One idle task list and the scan behind it (planIdleFoldTasks). */
export interface IdleFoldTaskPlan {
  /** The list for the pass's opening (the core sizes alone when there is no work to list), or null when it has nothing. */
  text: string | null;
  /** The IDs of the oversized pages the list names. */
  listed: string[];
  /** Where the scans stopped: the cursor the next pass starts from. */
  cursor: IdleScanCursor;
  /** Timeline pages in the listing, and how many of their heads this list read (or tried to). */
  timeline: { total: number; checked: number; open: number; unreadable: number };
  /** All distinct known open records and the bounded priority list drawn from them. */
  selection: IdleFoldSelection;
  /** notes/ pages outside the timeline, and how many have a size this list knows (listing or disk). Absent: no maxNoteBytes. */
  sizes?: { total: number; checked: number; oversized: number };
  /** The topic pages the list names as past their `expires` date, the longest past first. */
  expired: string[];
  /** The listing said it is not the whole bundle. */
  incomplete?: string;
}

/**
 * v1IdleReview.fold: the Host's task list at the start of an idle pass, from the live listing of the bundle, and the
 * cursor the next pass starts from. Pure: the caller reads and keeps the cursor.
 *
 * Timeline pages: at most IDLE_FOLD_TASK_MAX_READS heads are read (`frontmatterOf`), in ID order. A complete listing of
 * no more than that is read whole from its first page. Its count is exact only if every head is verified.
 * Any other is read from the first ID after `cursor.timeline`, wrapping round (rotatingScan). Only then does
 * selectIdleFolds choose up to IDLE_FOLD_TASK_TIMELINE_PAGES open records, giving priority to those marked as needing notes. A folded page is
 * left out. A head that cannot be read as a timeline record is counted as unreadable, never as folded. The listing carries no
 * frontmatter but type, title and description, so the head is read on disk. Because the cursor moves on, a bundle of
 * any size is gone round in passes of at most IDLE_FOLD_TASK_MAX_READS heads: no page waits behind 200 folded ones.
 *
 * When more are open than are listed, some places stay with the oldest and the others go round (selectIdleFolds), so
 * pages that cannot be folded do not keep later ones off the list. Where one pass reads every listed head the cursor
 * keeps the turns. On a longer static listing of distinct IDs, every page starts a scan within one cycle and an
 * open starting page is always offered. A change to the listing can change the cycle.
 *
 * Oversized pages (only with maxNoteBytes): notes/ pages outside the timeline over it, largest first, at most
 * IDLE_FOLD_TASK_OVERSIZED_PAGES, with their sizes in bytes. A listed size is of the raw file, so it only settles a
 * page within the limit. With `sizeOf` (the size as the limit counts it, note-size.ts) every other page, unsized or
 * listed over the limit, is measured by it, at most IDLE_FOLD_TASK_MAX_SIZE_CHECKS pages a pass, from the first ID
 * after `cursor.sizes` and wrapping. A page with no known size is never listed and never estimated. Without `sizeOf`
 * the listed sizes are taken as given (the pinned OKFy listing reports none).
 *
 * Expired pages: topic pages (notes/ outside the timeline) whose `expires` has passed at `now`, the longest past first,
 * at most IDLE_FOLD_TASK_EXPIRED_PAGES. At most IDLE_FOLD_TASK_MAX_READS heads are read for them, from the first ID
 * after `cursor.expires` and wrapping. A page with no `expires`, or one that is not a date, is never listed.
 *
 * When the list is not empty and a scan did not cover the whole listing this pass, or the listing says it is not
 * the whole bundle, the list says so (idleFoldTasksScan, idleFoldTasksSizeScan, idleFoldTasksIncomplete): what was
 * not checked is not claimed folded or small.
 *
 * With `core`, the text ends with the size of the core the request carries (idleFoldTasksCore, and
 * idleFoldTasksPendingCore for a pending one). With no work to list it is those lines alone, without the list's lead.
 */
export function planIdleFoldTasks(
  listing: ReviewListing,
  frontmatterOf: (id: string) => string | null,
  maxNoteBytes: number | undefined,
  p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS,
  scan: { cursor?: IdleScanCursor | null; sizeOf?: (id: string) => number | null; core?: IdleCoreSizes; now?: number;
    /** Pages that are the Host's to keep, so that no task names them. */
    kept?: (id: string) => boolean } = {},
): IdleFoldTaskPlan {
  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
  const cursor = scan.cursor ?? null;
  const timeline = listing.concepts.filter((c) => c.id.startsWith('notes/timeline/'));
  // Only writable IDs may reach the file reader or become cursors. A rejected row still prevents a whole scan.
  const scannable = timeline.filter((c) => foldableTimelineId(c.id)).sort(byId);
  const open: IdleFoldCandidate[] = [];
  const titles = new Map<string, string>();
  let unreadable = 0;
  const readsAll = scannable.length <= IDLE_FOLD_TASK_MAX_READS;
  const scanAfter = readsAll && listing.incomplete === undefined ? undefined : cursor?.timeline;
  const timelineScan = rotatingScan(scannable, scanAfter, IDLE_FOLD_TASK_MAX_READS, (page) => {
    let head: string | null;
    try {
      head = frontmatterOf(page.id);
    } catch {
      head = null;
    }
    if (head === null || !isTimelinePageHead(head)) {
      unreadable++;
      return;
    }
    const state = timelineFoldState(head);
    if (state === null) unreadable++;
    else if (state === 'unfolded') {
      open.push({ id: page.id, needsNotes: timelineNeedsNotes(head) });
      titles.set(page.id, page.title);
    }
  });
  // After a wrap, ID order comes back where it is the order of age or of the turns. Otherwise keep scan order.
  const dated = open.every(({ id }) => hasTimelineStartStamp(id));
  // A long scan normally varies turns by start index. If a wrap sorts the opening head behind older pages,
  // give it the first turn after the cursor instead. In scan order it already has a reserved place.
  const startsOpen = open.length > 0 && open[0]!.id === scannable[timelineScan.start]!.id;
  const wrapped = timelineScan.start + timelineScan.visited > scannable.length;
  const selection = selectIdleFolds({
    candidates: dated || readsAll ? open.sort(byId) : open,
    order: dated ? 'oldest-first' : 'unknown',
    complete: listing.incomplete === undefined && timelineScan.visited === timeline.length && unreadable === 0,
    rotation: readsAll || (dated && wrapped && startsOpen) ? { after: cursor?.timeline ?? '' } : { turn: timelineScan.start },
  });
  // Only a scan that reads every head can spend its cursor on the selection rather than on head coverage.
  const timelineNext = readsAll
    ? selection.resumeAfter ?? timelineScan.last ?? cursor?.timeline
    : scannable[(timelineScan.start + timelineStride(scannable.length) - 1) % scannable.length]!.id;
  const priority = selection.selected.filter((page) => page.needsNotes).length;
  const unfolded = selection.selected.map((page) => {
    const title = oneLine(titles.get(page.id)!);
    return `- ${page.id}${title ? `: ${title}` : ''}`;
  });

  const notes = listing.concepts.filter((c) => c.id.startsWith('notes/') && !c.id.startsWith('notes/timeline/') && !scan.kept?.(c.id)).sort(byId);
  const now = scan.now ?? Date.now();
  const past: Array<{ page: ReviewListedConcept; at: number }> = [];
  const expiresScan = rotatingScan(notes.filter((c) => writableMemoryId.test(c.id)), cursor?.expires, IDLE_FOLD_TASK_MAX_READS, (page) => {
    try {
      const at = pageExpiresAt(frontmatterOf(page.id) ?? '');
      if (at !== null && at <= now) past.push({ page, at });
    } catch {
      // A page that cannot be read is not known to be past anything.
    }
  });

  let sizes: IdleFoldTaskPlan['sizes'];
  let sizesLast: string | undefined;
  let oversized: string[] = [];
  let listed: string[] = [];
  if (maxNoteBytes !== undefined) {
    const settled = (c: ReviewListedConcept) => c.bytes !== undefined && (!scan.sizeOf || c.bytes <= maxNoteBytes);
    const known: Array<{ id: string; bytes: number }> = notes.filter(settled).map((c) => ({ id: c.id, bytes: c.bytes! }));
    const unsettled = notes.filter((c) => !settled(c));
    let checked = known.length;
    if (scan.sizeOf && unsettled.length > 0) {
      const sizeOf = scan.sizeOf;
      const sizeScan = rotatingScan(unsettled, cursor?.sizes, IDLE_FOLD_TASK_MAX_SIZE_CHECKS, (page) => {
        let bytes: number | null;
        try {
          bytes = sizeOf(page.id);
        } catch {
          bytes = null;
        }
        if (bytes !== null && Number.isSafeInteger(bytes) && bytes >= 0) {
          known.push({ id: page.id, bytes });
          checked++;
        }
      });
      sizesLast = sizeScan.last;
    }
    const over = known.filter((c) => c.bytes > maxNoteBytes).sort((a, b) => b.bytes - a.bytes || (a.id < b.id ? -1 : 1));
    listed = over.slice(0, IDLE_FOLD_TASK_OVERSIZED_PAGES).map((c) => c.id);
    oversized = over.slice(0, IDLE_FOLD_TASK_OVERSIZED_PAGES).map((c) => `- ${c.id}: ${c.bytes} bytes`);
    sizes = { total: notes.length, checked, oversized: over.length };
  }
  // Not a page listed as oversized: the pass may change that one only by a split, which keeps its frontmatter (resolveSplit).
  const expired = past.filter(({ page }) => !listed.includes(page.id)).sort((a, b) => a.at - b.at || byId(a.page, b.page))
    .slice(0, IDLE_FOLD_TASK_EXPIRED_PAGES).map(({ page }) => page);

  const nextCursor: IdleScanCursor = {
    version: 1,
    ...(timelineNext !== undefined ? { timeline: timelineNext } : {}),
    ...((sizesLast ?? cursor?.sizes) !== undefined ? { sizes: sizesLast ?? cursor!.sizes } : {}),
    ...((expiresScan.last ?? cursor?.expires) !== undefined ? { expires: expiresScan.last ?? cursor!.expires } : {}),
  };
  const facts = {
    cursor: nextCursor,
    listed,
    timeline: { total: timeline.length, checked: timelineScan.visited, open: selection.openIds.length, unreadable },
    selection,
    ...(sizes ? { sizes } : {}),
    expired: expired.map((page) => page.id),
    ...(listing.incomplete ? { incomplete: listing.incomplete } : {}),
  };
  const core = scan.core ? [
    p.text('idleFoldTasksCore', { generationTag: scan.core.active.tag, coreBytes: scan.core.active.bytes }),
    ...(scan.core.pending
      ? [p.text('idleFoldTasksPendingCore', { generationTag: scan.core.pending.tag, coreBytes: scan.core.pending.bytes })] : []),
  ] : [];
  if (unfolded.length === 0 && oversized.length === 0 && expired.length === 0) return { text: core.length > 0 ? core.join('\n') : null, ...facts };
  return {
    text: [
      p.text('idleFoldTasks'),
      ...(unfolded.length > 0 || !selection.complete
        ? [p.text(selection.complete ? 'idleFoldTasksOpen' : 'idleFoldTasksPartial', { count: selection.openIds.length })] : []),
      ...(unfolded.length > 0 ? [
        ...(selection.overLimit === 'over' ? [p.text('idleFoldTasksOver', { limit: IDLE_FOLD_TASK_TIMELINE_PAGES })] : []),
        ...(priority > 0 ? [p.text('idleFoldTasksPriority', { count: priority })] : []),
        ...(selection.oldestOf === 'all-open' ? [p.text('idleFoldTasksOrder')] : []),
        p.text('idleFoldTasksTimeline', { count: unfolded.length }),
        ...unfolded,
      ] : []),
      ...(oversized.length > 0 ? [p.text('idleFoldTasksOversized', { maxNoteBytes: maxNoteBytes!, count: oversized.length }), ...oversized] : []),
      ...(expired.length > 0 ? [
        p.text('idleFoldTasksExpired', {
          today: new Date(now).toISOString().slice(0, 10), count: expired.length, checked: expiresScan.visited, total: notes.length,
        }),
        ...expired.map((page) => `- ${page.id}${oneLine(page.title) ? `: ${oneLine(page.title)}` : ''}`),
      ] : []),
      ...(timelineScan.visited < timeline.length
        ? [p.text('idleFoldTasksScan', { checked: timelineScan.visited, total: timeline.length })] : []),
      ...(sizes && sizes.checked < sizes.total ? [p.text('idleFoldTasksSizeScan', { checked: sizes.checked, total: sizes.total })] : []),
      ...(listing.incomplete ? [p.text('idleFoldTasksIncomplete')] : []),
      ...core,
    ].join('\n'),
    ...facts,
  };
}

/**
 * v1IdleReview.fold: the task list of one idle pass that keeps no cursor (planIdleFoldTasks from the first ID), or
 * null when it has nothing to list.
 */
export function buildIdleFoldTaskList(
  listing: ReviewListing,
  frontmatterOf: (id: string) => string | null,
  maxNoteBytes: number | undefined,
  p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS,
): string | null {
  return planIdleFoldTasks(listing, frontmatterOf, maxNoteBytes, p).text;
}

/** The listing without the pages on a tool that is off (guides.ts). */
const shownListing = (listing: ReviewListing, { facts }: BundleMemoryCoordinator): ReviewListing =>
  listing.concepts.some(({ id }) => guideHidden(id, facts)) ? { ...listing, concepts: listing.concepts.filter(({ id }) => !guideHidden(id, facts)) } : listing;

/**
 * v1IdleReview.fold: the task plan of step 2 of an Idle Review, or null if no listing or plan was available.
 * Heads and sizes come from the local bundle (BundleStore.conceptHead: at most a frontmatter's worth of bytes read;
 * conceptNoteBytes: metadata, and such a head for a page over the limit on disk). The cursor is read from `idleScan` and the next one saved there before the pass
 * goes on, whatever the pass then does, so a pass that fails or is withdrawn still moves the scan on and a restart
 * resumes it. A cursor that cannot be read starts the scans at the first ID; one that cannot be saved leaves the
 * stored one (a later pass reads those pages again: nothing is skipped).
 */
export async function idleFoldTaskPlan(
  coordinator: BundleMemoryCoordinator,
  idleScan?: IdleScanSink,
): Promise<IdleFoldTaskPlan | null> {
  const { maxNoteBytes } = coordinator.config.nativeReview;
  const memory = coordinator.reviewMemory;
  if (!memory?.list) return null;
  let listing: ReviewListing;
  try {
    listing = shownListing(await memory.list(coordinator.facts ? FACTS_TYPE : undefined), coordinator);
  } catch (err) {
    console.warn(`[bundle-memory] idle task list not built: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
    return null;
  }
  let cursor: IdleScanCursor | null = null;
  try {
    cursor = readIdleScanCursor(idleScan?.load() ?? null);
  } catch (err) {
    console.warn(`[bundle-memory] idle scan cursor not read; the scan starts at the first page: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
  }
  let plan: IdleFoldTaskPlan;
  try {
    // The core sizes are of the texts the pass's request carries: the active core in its system text, and a pending one
    // that differs from it.
    const active = coordinator.getActiveGeneration();
    const pending = coordinator.getPendingGeneration();
    const current = coordinator.confirmedDiskCore();
    plan = planIdleFoldTasks(listing, (id) => coordinator.store.conceptFrontmatter(id), maxNoteBytes, coordinator.reviewPrompts, {
      cursor,
      core: {
        active: { tag: active.tag, bytes: coordinator.activeCoreTextBytes() },
        ...(pending && current.sha256 !== active.coreSha256 ? { pending: { tag: pending.tag, bytes: coreTextBytes(coordinator.shownCore(current)) } } : {}),
      },
      ...(coordinator.facts ? { kept: (id: string) => coordinator.isFactsPage(id) } : {}),
      ...(maxNoteBytes !== undefined ? { sizeOf: (id: string) => coordinator.store.conceptNoteBytes(id, maxNoteBytes) } : {}),
    });
  } catch (err) {
    console.warn(`[bundle-memory] idle task list not built: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
    return null;
  }
  if (idleScan) {
    try {
      idleScan.save(plan.cursor);
    } catch (err) {
      console.warn(`[bundle-memory] idle scan cursor not saved; a later pass reads these pages again: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
    }
  }
  return plan;
}

/** The `facts` option: a Review's search tells the facts it finds as the agent's does, in place of hits on their pages. */
function withFacts(result: ReviewQueryResult, coordinator: BundleMemoryCoordinator, option: FactsOption): ReviewQueryResult {
  try {
    const facts = coordinator.diskFacts();
    const other = (id: string): boolean => !coordinator.isFactsPage(id);
    return { ...result, results: result.results.filter(({ id }) => other(id)), omitted: result.omitted.filter(other), ...factsAnswer(facts, result.query, option, Date.now()) };
  } catch (err) {
    console.warn(`[bundle-memory] the facts of a search not read: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
    return result;
  }
}

/** The `rules` option: how a Review gives events, the names there are, and (`tidy`) how rules are written, those there are and what is wrong with them. */
function rulesLines(coordinator: BundleMemoryCoordinator, pass: 'record' | 'tidy' | 'late'): string[] {
  const p = coordinator.reviewPrompts;
  const how = [p.text('events'), ...(pass === 'tidy' ? [p.text('rules')] : pass === 'record' ? [p.text('eventsRecord')] : [])];
  try {
    const { events, waited, rules, faults, contradictions } = rulesCatalog(coordinator.diskFacts(), Date.now());
    const list = (rows: readonly string[]): string => rows.map(row => `- ${row}`).join('\n');
    return [...how,
      ...(events.length ? [p.text('eventsInUse', { events: events.join(', ') })] : []),
      ...(waited.length ? [p.text('eventsWaited', { events: waited.join(', ') })] : []),
      ...(pass === 'tidy' ? [
        ...(rules ? [p.text('rulesInUse', { rules })] : []),
        ...(contradictions.length ? [p.text('rulesNever', { rows: list(contradictions) })] : []),
        ...(faults.length ? [p.text('rulesFaults', { rows: list(faults) })] : []),
      ] : []),
    ];
  } catch (err) {
    console.warn(`[bundle-memory] the rules were not read: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
    return how;
  }
}

/** The `facts` option: how a Review gives facts, the names this memory uses for them already, and (`tidy`, step 2 of an Idle Review) what is to be settled. */
function factsLines(coordinator: BundleMemoryCoordinator, option: FactsOption, pass: 'record' | 'tidy' | 'late'): string[] {
  const p = coordinator.reviewPrompts;
  const how = [p.text('facts', { timeZone: option.timeZone }), p.text(pass === 'tidy' ? 'factsTidy' : pass === 'late' ? 'gap.facts' : 'factsRecord')];
  let catalog: FactsCatalog;
  try {
    catalog = factsCatalog(coordinator.diskFacts(), option, Date.now());
  } catch (err) {
    console.warn(`[bundle-memory] the names of the facts not read: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
    return how;
  }
  const { subjects, properties, faults, open } = catalog;
  const list = (rows: readonly string[]): string => rows.map(row => `- ${row}`).join('\n');
  return [
    ...how,
    ...(subjects.length ? [p.text('factsInUse', { subjects: subjects.join(', '), properties: properties.join(', ') })] : pass === 'tidy' ? [p.text('factsNone')] : []),
    ...(pass === 'tidy' && open.length ? [p.text('factsOpen', { rows: list(open) })] : []),
    ...(pass === 'tidy' && faults.length ? [p.text('factsFaults', { rows: list(faults) })] : []),
    ...(option.rules ? rulesLines(coordinator, pass) : []),
  ];
}

/** Whether a task plan holds work for step 2: an open record, a page past its date, or an oversized one that this store can split. */
export function hasIdleWork(plan: IdleFoldTaskPlan, splits: boolean): boolean {
  return plan.timeline.open > 0 || plan.expired.length > 0 || (splits && plan.listed.length > 0);
}

/** One tree of a lookup, from the live listing of the bundle (notes-scope noteTree). `facts`: the folder of facts shows only when it is asked for. */
export function reviewTreeAnswer(request: ReadBeforeWriteTreeRequest, listing: ReviewListing | null,
                                 unavailable: string | null, facts = false): ReviewTreeAnswer {
  if (!listing) return { path: request.path, depth: request.depth, unavailable: unavailable ?? 'no listing' };
  const hidden = facts && !inFactsFolder(`${request.path}/`);
  const tree = noteTree(listing.concepts.filter(({ id }) => !hidden || !inFactsFolder(id)).map((c) => ({ id: c.id, ...(c.bytes !== undefined ? { size: c.bytes } : {}) })),
    request.path, request.depth);
  const titles = new Map(listing.concepts.map((c) => [c.id, c.title]));
  const entries = tree.entries.slice(0, MAX_REVIEW_TREE_ENTRIES).map((e) => {
    if (e.kind === 'folder') return e;
    const title = titles.get(e.path);
    return { ...e, ...(title ? { title } : {}) };
  });
  return {
    path: request.path, depth: request.depth, pages: tree.pages, entries,
    ...(tree.entries.length > MAX_REVIEW_TREE_ENTRIES ? { truncated: true as const } : {}),
    ...(listing.incomplete ? { incomplete: listing.incomplete } : {}),
  };
}

/**
 * nativeReview.maxNoteBytes: the notes/ or core/ updates of a plan over the limit, as their indexes; bytes are counted
 * without the fields OKFy adds (note-size.ts). An update of a
 * page that is already over the limit is let through when it makes the page smaller than it is now (`currentBytes`:
 * the page's size as this pass read it whole, counted the same way, or undefined), so a long page can be cut down in steps; one that keeps
 * its size or grows it, and every create, keeps the limit.
 */
export function oversizedNoteUpdates(
  updates: readonly ReadBeforeWriteUpdate[],
  maxNoteBytes: number | undefined,
  currentBytes?: (path: string) => number | undefined,
): number[] {
  if (maxNoteBytes === undefined) return [];
  return updates.flatMap(({ path, mode, content }, index) => {
    if (!(path.startsWith('notes/') || path.startsWith('core/'))) return [];
    const bytes = noteBytes(content);
    if (bytes <= maxNoteBytes) return [];
    const before = mode === 'update' ? currentBytes?.(path) : undefined;
    return before !== undefined && bytes < before ? [] : [index];
  });
}

/** Host scope lines appended to the native (non-itinerary) protocol. Recipe key: prompts.planScope. */
export const nativePlanScopeLines = (maxUpdates: number, p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS): readonly string[] =>
  p.paragraphs('planScope', { maxUpdates });

/** The scope lines of an ordinary pass (an idle pass with its own plan size: nativePlanScopeLines). */
export const NATIVE_PLAN_SCOPE_LINES: readonly string[] = nativePlanScopeLines(MAX_NATIVE_PLAN_UPDATES);

/** Fixed lowercase detail for `plan-scope-refused` (no concept IDs or body content). */
export type PlanScopeRefusalDetail =
  | 'update-count'
  | 'path-outside-scope'
  | 'duplicate-path'
  | 'duplicate-body'
  | 'core-embeds-dna'
  | 'create-target-exists'
  | 'note-too-large'
  | 'split-missing'
  | 'split-unsafe'
  | 'split-unsupported'
  | 'continuation-page'
  | 'note-unlinked'
  | 'frontmatter-date'
  | 'facts-page'
  | 'timeline-reserved'
  | 'patch-refused'
  | 'update-drops-text';

/**
 * Native plan scope: between one and MAX_NATIVE_PLAN_UPDATES updates, each to
 * a canonical notes/ or core/ concept (the parser already refuses dna/ and
 * every other path), with same-plan duplicates and collisions resolved before
 * any write: a repeated path (two writes to one target, whatever their modes)
 * or the same body under two paths refuses the whole plan. A core body must
 * not carry the verified DNA text: the core snapshot drops such a file, so
 * the confirmed transition could not be proven after the write.
 */
function nativePlanScopeRefusal(
  updates: readonly ReadBeforeWriteUpdate[],
  dnaText: string,
  confirmedCore?: () => readonly string[],
  maxUpdates = MAX_NATIVE_PLAN_UPDATES,
  deleteCount = 0,
): { detail: PlanScopeRefusalDetail; reason: string; refusal: Omit<ReviewRefusal, 'code'> } | null {
  // An idle plan's deletes count toward its size like its updates.
  if (updates.length + deleteCount < 1 || updates.length + deleteCount > maxUpdates) {
    return {
      detail: 'update-count',
      reason: `Native Review requires between one and ${maxUpdates} notes/ or core/ updates`,
      refusal: { key: 'plan-update-count', vars: { got: updates.length + deleteCount, limit: maxUpdates } },
    };
  }
  const dna = dnaText.trim();
  const paths = new Set<string>();
  const bodies = new Map<string, string>();
  for (const { path, content } of updates) {
    if (!writableMemoryId.test(path) || !(path.startsWith('notes/') || path.startsWith('core/'))) {
      return {
        detail: 'path-outside-scope',
        reason: 'Native Review requires notes/ or core/ updates only',
        refusal: { why: idFault('an update "path"', path) },
      };
    }
    if (paths.has(path)) {
      return {
        detail: 'duplicate-path',
        reason: `Native Review refused plan: more than one update targets ${path}`,
        refusal: { key: 'plan-duplicate-path', vars: { page: path } },
      };
    }
    paths.add(path);
    const body = digest(content.trim());
    if (bodies.has(body)) {
      return {
        detail: 'duplicate-body',
        reason: 'Native Review refused plan: two updates carry the same body',
        refusal: { key: 'plan-duplicate-body', vars: { page: path, other: bodies.get(body)! } },
      };
    }
    bodies.set(body, path);
    if (path.startsWith('core/') && dna.length > 0 && content.includes(dna)) {
      return {
        detail: 'core-embeds-dna',
        reason: 'Native Review refused core update that embeds protected DNA',
        refusal: { key: 'plan-core-embeds-dna', vars: { page: path } },
      };
    }
  }
  // A new leaf must not copy an existing or proposed core body under a
  // different title. The model checks semantic overlap against the same
  // active and pending versions. Late plans cannot create core files.
  const creates = updates.filter(u => u.mode === 'create' && u.path.startsWith('core/'));
  if (confirmedCore && creates.length) {
    const coreBodies = new Map(confirmedCore().map((text) => [conceptBody(text), 'a core page']));
    for (const update of updates) {
      if (update.mode === 'update' && update.path.startsWith('core/')) coreBodies.set(conceptBody(update.content), update.path);
    }
    for (const create of creates) {
      const body = conceptBody(create.content);
      if (coreBodies.has(body)) {
        return { detail: 'duplicate-body', reason: 'Native Review refused a repeated core body under a new ID',
          refusal: { key: 'plan-duplicate-body', vars: { page: create.path, other: coreBodies.get(body)! } } };
      }
      coreBodies.set(body, create.path);
    }
  }
  return null;
}

/** Why a plan with a reserved timeline write was refused, for the operator (no path, no content). */
const TIMELINE_RESERVED_REASON =
  'Memory Review refused plan: notes/timeline/ and the concept type timeline are written by the Host only';

/** Fixed hyphenated lowercase token for a `dna-unavailable` failure detail. */
function dnaUnavailableDetail(code: 'missing' | 'link' | 'layout' | 'empty' | 'hash_mismatch' | 'unreadable'): string {
  return code.replace(/_/g, '-');
}

/**
 * The private round cause (privateRoundFailureCause) of a native tool call
 * the private Messages reader refused at its block start: the gate's own
 * fixed code, never a tool name, id or input.
 */
const READER_TOOL_CALL_CAUSE = READER_CLIENT_TOOL_CALL_CAUSE;

/**
 * The update content format the memory store accepts, for the native
 * protocol: one concept file, Markdown with YAML frontmatter, its `type`
 * taken from the bundle's own declared types when the Host could read them,
 * without the type of the Host's own timeline pages and `hostTypes` (reviewConceptTypes).
 * Recipe keys: prompts.contentFormat, contentFormatTypes, contentFormatTypesUnknown.
 */
export function nativeContentFormatLine(declaredTypes: readonly string[] | null, p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS, hostTypes?: readonly string[]): string {
  const types = reviewConceptTypes(declaredTypes, hostTypes);
  const typeRule = types.length > 0
    ? p.text('contentFormatTypes', { types: types.join(', ') })
    : p.text('contentFormatTypesUnknown');
  return p.text('contentFormat', { typeRule });
}

/**
 * OKFy direct-write refusals a corrective round may answer: each is raised
 * by OKFy (`write_direct`) before anything is written and
 * concerns only the text the resident sent. Every other code (a moved base,
 * a store, ledger or lane condition) is not corrected.
 * Their words: prompts.corrections.writeWhy.<code> (writeRefusal).
 */
const OKFY_CORRECTABLE_WRITE_REFUSALS: ReadonlySet<string> = new Set(REVIEW_WRITE_REFUSAL_CODES);
/** Of these, OKFy's scan of every text it stores: words like an instruction to a model, a value like a secret. */
const OKFY_TEXT_REFUSALS: ReadonlySet<string> = new Set(['E_PROPOSAL_INJECTION', 'E_PROPOSAL_SECRET']);
/** Whether OKFy refused this one page for what was sent as its text, and not the plan or the state of the store. */
/** The most pages of facts one plan goes on without: past that it is the store that refuses, not the pages. */
const MAX_FACTS_LEFT = 8;
const refusedForItsText = (refusal: ZeroEffectWriteRefusal): refusal is ZeroEffectWriteRefusal & { okfyCode: string } =>
  refusal.wholePlan !== true && refusal.okfyCode !== undefined && OKFY_CORRECTABLE_WRITE_REFUSALS.has(refusal.okfyCode);

/**
 * Why the Host refused a reply, in every kind of Review: `code` names the refusal for the log and for the rule that a
 * cause refused twice ends the pass; the rest is what the model is told (refusalText).
 */
export interface ReviewRefusal {
  code: string;
  /** The exact fault as a clause (the parser's own message), or absent: the text of `key`. */
  why?: string;
  /** prompts.corrections.why.<key>; default: `code`. */
  key?: string;
  /** The facts of the text: the page, the field, the numbers. */
  vars?: PromptVars;
  /** A rule of the protocol the fault is about. */
  more?: string;
  /** What the page holds is itself the fault (a secret, an instruction): its text goes on no other page (leaveOut). */
  unrepeatable?: true;
  /** The other faults of the same cause in the same reply, so that one correction can mend them all: `key` and `vars` of each. */
  also?: ReadonlyArray<Pick<ReviewRefusal, 'key' | 'vars'>>;
}

/** The most faults of one cause that one correction names; the rest is counted. */
const MAX_NAMED_FAULTS = 12;

/** The Host's one answer to a reply it refused (prompts.corrections.frame): the exact fault, and how the pass goes on. */
export function refusalText(refusal: ReviewRefusal, p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS): string {
  const text = (fault: Pick<ReviewRefusal, 'key' | 'vars'>): string => p.text(`corrections.why.${fault.key ?? refusal.code}`, fault.vars);
  const also = refusal.also ?? [];
  const why = [refusal.why ?? text(refusal), ...also.slice(0, MAX_NAMED_FAULTS - 1).map(text),
    ...(also.length >= MAX_NAMED_FAULTS ? [p.text('corrections.moreFaults', { count: also.length - MAX_NAMED_FAULTS + 1 })] : [])].join('; also, ');
  return p.text('corrections.frame', { code: refusal.code, why, more: refusal.more ? ` ${refusal.more}` : '' });
}

/** The refusal of a reply the parser took no decision from. The label carries the parser's fixed word for the fault. */
export function decisionRefusal(error: ReviewDecisionError, p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS): ReviewRefusal {
  return {
    code: `invalid-decision-${error.code}${error.detail ? `/${error.detail}` : ''}`,
    why: error.message,
    ...(error.code === 'path-refused' ? { more: p.text('corrections.idRule') } : {}),
  };
}

/** The refusal of a page OKFy would not write (OKFY_CORRECTABLE_WRITE_REFUSALS). */
export function writeRefusal(page: string, okfyCode: string, declaredTypes: readonly string[] | null,
  p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS, hostTypes?: readonly string[]): ReviewRefusal {
  const types = reviewConceptTypes(declaredTypes, hostTypes);
  const fault = p.text(`corrections.writeWhy.${okfyCode === 'E_UNKNOWN_TYPE' && types.length === 0 ? 'E_UNKNOWN_TYPE_UNDECLARED' : okfyCode}`,
    { types: types.join(', ') });
  return {
    code: `write-refused-${okfyRefusalDetail(okfyCode) ?? 'okfy'}`,
    key: 'write-refused',
    vars: { page, fault },
    // What the store's scan of the text found has nothing to do with the format.
    ...(OKFY_TEXT_REFUSALS.has(okfyCode) ? {} : { more: nativeContentFormatLine(declaredTypes, p, hostTypes) }),
  };
}

/**
 * The text a `"patch"` makes of a page: each entry's "old" stands in the page exactly once, and no two of them touch.
 * Each is looked up in the page as it was, so their order does not matter. A refusal names every entry that is not found once.
 */
export function patchedPage(
  page: string, text: string, patch: NonNullable<ReadBeforeWriteUpdate['patch']>,
): { text: string } | { refusal: ReviewRefusal } {
  const refused = (key: string, vars: PromptVars): { refusal: ReviewRefusal } =>
    ({ refusal: { code: 'plan-patch-refused', key, vars: { page, ...vars } } });
  const spots: Array<{ index: number; from: number; to: number }> = [];
  const faults: Array<Pick<ReviewRefusal, 'key' | 'vars'>> = [];
  for (const [index, edit] of patch.entries()) {
    let count = 0;
    let from = -1;
    for (let at = text.indexOf(edit.old); at >= 0; at = text.indexOf(edit.old, at + 1)) {
      if (count++ === 0) from = at;
    }
    if (count === 1) spots.push({ index, from, to: from + edit.old.length });
    else faults.push(count === 0 ? { key: 'plan-patch-absent', vars: { page, index } } : { key: 'plan-patch-repeated', vars: { page, index, count } });
  }
  if (faults.length > 0) return { refusal: { code: 'plan-patch-refused', ...faults[0]!, ...(faults.length > 1 ? { also: faults.slice(1) } : {}) } };
  spots.sort((a, b) => a.from - b.from);
  let out = '';
  let at = 0;
  for (const [n, spot] of spots.entries()) {
    if (spot.from < at) return refused('plan-patch-overlap', { index: spots[n - 1]!.index, other: spot.index });
    out += text.slice(at, spot.from) + patch[spot.index]!.new;
    at = spot.to;
  }
  out += text.slice(at);
  const bytes = Buffer.byteLength(out, 'utf8');
  return bytes > MAX_RBW_UPDATE_BYTES ? refused('plan-patch-size', { bytes, limit: MAX_RBW_UPDATE_BYTES }) : { text: out };
}

/** The faults of a refusal for the log of the Host: the page and the fixed word for each, no text of a page. */
const faultsNamed = (faults: ReadonlyArray<Pick<ReviewRefusal, 'key' | 'vars'>>): string =>
  faults.slice(0, MAX_NAMED_FAULTS).map(({ key, vars }) => `${vars?.page} (${key})`).join(', ');

/** The most corrective rounds one pass gets, each for another cause (correctionCause). */
const MAX_REVIEW_CORRECTIONS = 2;

/**
 * What a correction answers, without the field, index or size a label names (`/...`). A decision with no search
 * before it is one cause, whether it is a plan or a no_change with candidates.
 */
function correctionCause(label: string): string {
  const code = label.split('/')[0]!;
  return code === 'candidate-search-required' || code === 'plan-search-required' ? 'search-required' : code;
}

/** gap-review-5: why a "source" ref was not read (prompts.corrections.sourceRefused.<why>). */
function lateSourceRefused(why: LateSourceRefusal, p: ReviewPrompts): string {
  return p.text(`corrections.sourceRefused.${why}`);
}

type LateEvidenceFault = 'evidence-outside' | 'evidence-required' | 'evidence-unread';

/**
 * nativeReview.v1GapReview: what a late pass hands back. A failure with no code of its own gets a fixed
 * label, and either result names the corrections the pass used (comma-separated, in order).
 */
function lateStage(
  result: MemoryReviewOutcome | MemoryReviewFailure,
  correction: string | null,
): MemoryReviewOutcome | MemoryReviewFailure {
  const stage = correction ? { lateCorrection: correction } : {};
  if (result.ok) return { ...result, ...stage };
  const labelled = result.revalidationCode !== undefined || result.lateFailureCode !== undefined ||
    result.withdrawn === true || result.writeOutcome !== undefined;
  return { ...result, ...(labelled ? {} : { lateFailureCode: 'late-unlabelled' }), ...stage };
}

/** Late: characters of a source page counted as one token when the page is sized to its room (below the estimator's dense rate). */
const SOURCE_CHARS_PER_TOKEN = 2;
/** Late: how often the pages of one lookup are measured, each time at half the length, before they stand as they are. */
const SOURCE_SIZE_ATTEMPTS = 5;

/** Late, without compaction: the share of a small room that source pages leave free. */
const SOURCE_HELD_SHARE = 3 / 4;

/**
 * Late, without compaction: what a page that cannot end its cut text leaves free for the pass to go on in, while the
 * pass may still open its first note. It is one more lookup, a search and a note read at their caps and the step that
 * asks for them, so that a note can still be read and then written after a page. Where that is more than
 * SOURCE_HELD_SHARE of `roomTokens`, it is that share: a small room still serves a page.
 * `roomTokens` is what the ceiling leaves beside everything but the source pages of this pass, those of earlier rounds
 * included, so that pages asked for one after another do not use up what the first one left.
 */
function sourceLookupHeadroomTokens(rbw: PassReadLimits, roomTokens: number): number {
  const lookup = rbw.maxQueryTokens + Math.ceil(rbw.maxShowChars / SOURCE_CHARS_PER_TOKEN) + NATIVE_LOOKUP_ROUND_ALLOWANCE_TOKENS;
  return Math.min(lookup, Math.ceil(Math.max(0, roomTokens) * SOURCE_HELD_SHARE));
}

/**
 * Late, without compaction: what such a page still leaves free once no first note is to follow it, while another lookup
 * may. It is one round without a search or a note, so that the Review can follow the page's `next` and be answered, if
 * only that no room is left. Without it that request is over the ceiling and the pass ends unrecorded.
 * It does not hold a second note's room.
 */
function sourceContinuationTokens(roomTokens: number): number {
  return Math.min(NATIVE_LOOKUP_ROUND_ALLOWANCE_TOKENS, Math.ceil(Math.max(0, roomTokens) * SOURCE_HELD_SHARE));
}

/** The Read-Before-Write limits of one pass. */
type PassReadLimits = Extract<ResolvedReadBeforeWriteConfig, { enabled: true }>;

/** Waits `ms`, or until `ended` says the pass is over (looked at every 100 ms at the latest). */
export async function waitForResend(ms: number, ended: () => boolean): Promise<void> {
  const until = Date.now() + ms;
  for (let left = ms; left > 0 && !ended(); left = until - Date.now()) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(left, 100)));
  }
}

async function runReadBeforeWriteReview(params: {
  coordinator: BundleMemoryCoordinator;
  options: RunMemoryReviewOptions;
  rbw: PassReadLimits;
  dnaText: string;
  currentCore: CoreSnapshot;
  currentGen: BundleGenerationRecord;
  pending: PendingGeneration | null;
  sharedNote: SharedNote | undefined;
  reviewableMessages: readonly StoredMessage[];
  projectedContents: readonly ContentBlock[][];
  maxSafeSequence: Sequence;
  sourceDigest: string;
  transcriptLines: readonly string[];
  /** Native: the last round begun and the refusal a corrective round answered, read by the caller. */
  progress?: ReviewProgress;
}): Promise<MemoryReviewOutcome | MemoryReviewFailure> {
  const progress: ReviewProgress = params.progress ?? { round: 0, corrections: [] };
  const {
    coordinator,
    options,
    rbw,
    dnaText,
    currentCore,
    currentGen,
    pending,
    sharedNote,
    reviewableMessages,
    maxSafeSequence,
    sourceDigest,
    transcriptLines,
  } = params;
  const native = options.native;
  const tidy = native?.tidy;
  const late = native ? undefined : options.late;
  // The texts the model sees: the recipe's prompts over the Host's defaults.
  const p = coordinator.reviewPrompts;
  const confirmedCore = () => {
    const files = currentCore.files.map(file => file.content);
    return pending ? files.concat(coordinator.activeCoreContents()) : files;
  };
  // v1IdleReview: an idle pass's own plan size.
  const planLimit = native?.idleReview && !native.pilotItinerary ? native.idleReview.maxPlanUpdates : MAX_NATIVE_PLAN_UPDATES;
  // v1IdleReview.fold: a native or late pass that writes its own timeline record says in `"idle_work"` whether it
  // leaves work for Idle (prompt keys idleWork, gap.idleWork; timelineRecordNeedsFold).
  const idleWorkAvailable = coordinator.config.nativeReview.v1IdleReview?.fold === true && options.timelineFile !== undefined
    && (late !== undefined || (native !== undefined && !native.pilotItinerary));
  // nativeReview.v1TimelineFiles: the stretch the pass's timeline page is of, or why it has none.
  const timelineStretch = (): TimelineSource | TimelinePageMissingReason => {
    const through = options.writeOrigin?.throughSequence ?? maxSafeSequence;
    const from = options.writeOrigin?.fromSequence ?? reviewableMessages[0]?.sequence;
    // Never substitute an interior row's time or identity for a missing boundary.
    const start = options.messages.find(m => m.sequence === from);
    const end = options.messages.find(m => m.sequence === through);
    if (!start || !end || start.sequence > end.sequence) return 'source-period-unavailable';
    const first = timelineSourceRow(start);
    const last = timelineSourceRow(end);
    if (!first || !last) return first ? 'invalid-end' : last ? 'invalid-start' : 'invalid-start-and-end';
    return { session: options.timelineFile!.session, branch: options.timelineFile!.branch, first, last };
  };
  // Whether the pass's timeline page will be written and stays with Idle until it is folded. Any pass then leaves on it a page
  // of its plan that cannot be written (leaveOut), and a Pressure or Gap Review what the topic pages should say
  // ("for_notes"). The first changes core only; the second adds to topic pages that
  // exist and creates none. Where that page has no date, stands already from an earlier attempt, or cannot be looked for,
  // the pass writes topic pages itself, as every other pass does.
  const recordTakesNotes = (): boolean => {
    if (!idleWorkAvailable) return false;
    const stretch = timelineStretch();
    try {
      return typeof stretch !== 'string' &&
        timelineSourceIds(stretch).every((id) => coordinator.store.conceptFileDigest(id) === 'absent');
    } catch {
      return false;
    }
  };
  const recordOpen = recordTakesNotes();
  const pressureRecord = recordOpen && native !== undefined && options.writeOrigin?.trigger === 'context-full';
  const gapRecord = recordOpen && late !== undefined;
  // Not for a late pass with no record to put the rest on (it only adds), nor for the pilot itinerary.
  const maxNoteBytes = (native && !native.pilotItinerary) || gapRecord ? coordinator.config.nativeReview.maxNoteBytes : undefined;
  // An idle pass whose OKFy deletes (okfy_reorganize action "delete" and okfy_links): its plan may delete,
  // merge into or split out of a notes/ page. Asked once; no answer is "no".
  let deleteAvailable = false;
  if (native?.idleReview && !native.pilotItinerary && coordinator.reviewMemory?.takesDelete) {
    try {
      deleteAvailable = (await coordinator.reviewMemory.takesDelete()) === true;
    } catch {
      deleteAvailable = false;
    }
  }
  // An idle pass whose OKFy moves (okfy_reorganize action "move"): its plan may move a notes/ page to a new
  // notes/ ID. Asked once; no answer is "no".
  let moveAvailable = false;
  if (native?.idleReview && !native.pilotItinerary && coordinator.reviewMemory?.takesMove) {
    try {
      moveAvailable = (await coordinator.reviewMemory.takesMove()) === true;
    } catch {
      moveAvailable = false;
    }
  }
  // v1IdleReview.fold: step 2 of an Idle Review may fold timeline pages into topic pages, and opens with the Host's task list.
  const foldAvailable = tidy !== undefined;
  if (tidy) progress.idleFolds = tidy.tasks.selection;
  // The oversized pages this pass is to split one of, or say why not. A split is published only by a store that
  // publishes a whole plan or nothing of it.
  const toSplit = new Set(tidy?.tasks.listed ?? []);
  const splitAtomic = Boolean(coordinator.reviewMemory?.publications);
  // Ordinary and idle native passes: a lookup may list branches of the bundle as trees ("tree").
  const treeAvailable = native !== undefined && !native.pilotItinerary;
  // Late: the fixed label of a failure that has no revalidation code (nothing for any other pass).
  const lateCode = (code: string): { lateFailureCode?: string } => (late ? { lateFailureCode: `late-${code}` } : {});
  // Review plans: the concept types this bundle declares, for the content
  // format line and the type correction (null when the Host cannot read them).
  /** The types that are the Host's besides the timeline's. */
  const hostTypes = ownTypes(coordinator.config);
  let declaredTypes: string[] | null = null;
  if ((native && !native.pilotItinerary) || late) {
    try {
      declaredTypes = coordinator.store.declaredConceptTypes();
    } catch {
      declaredTypes = null;
    }
  }
  const protocolLines = native?.pilotItinerary
    ? p.paragraphs('pilot')
    // gap-review-5: a late pass has the Host's own lines only. The recipe's Review instructions are written
    // for an ordinary Review. Only the late protocol describes its source and later-decision check.
    : readBeforeWriteProtocolLines(currentGen.tag, rbw, late ? undefined : coordinator.config.reviewInstructions,
        native || late ? planLimit : 1, native !== undefined, native?.idleReview?.instructions, p,
        pressureRecord ? 'pressure' : gapRecord ? 'gap' : native?.recordOnly ? 'idle' : undefined);

  const initialPrompt = native
    ? buildNativeReviewSuffix({
        protocolLines: native.pilotItinerary ? protocolLines : [
          ...protocolLines,
          ...(native.recordOnly ? [p.text('idleStep1')] : []),
          ...(tidy ? [p.text('idleStep2')] : []),
          p.text('lookupTree', { maxTrees: MAX_RBW_TREES, maxDepth: MAX_RBW_TREE_DEPTH, defaultDepth: DEFAULT_RBW_TREE_DEPTH }),
          ...nativePlanScopeLines(planLimit, p),
          ...(pressureRecord || native.recordOnly ? [] : p.paragraphs('planScopeStructure')),
          ...(native.idleReview ? p.paragraphs('planScopeIdleLinks') : []),
          ...(deleteAvailable
            ? p.paragraphs('idleDelete', { maxUpdates: planLimit, move: moveAvailable ? '' : p.text('idleMoveUnavailable') })
            : []),
          ...(moveAvailable ? p.paragraphs('idleMove', { maxUpdates: planLimit }) : []),
          ...(foldAvailable ? p.paragraphs('idleFold', { maxFolded: MAX_IDLE_REVIEW_FOLDED }) : []),
          ...(coordinator.facts && !native.pilotItinerary ? factsLines(coordinator, coordinator.facts, tidy ? 'tidy' : 'record') : []),
          ...(tidy?.record !== undefined ? [p.text('idleFoldRecord', { page: tidy.record })] : []),
          ...(tidy?.tasks.text ? [tidy.tasks.text] : []),
          ...(toSplit.size > 0 ? [p.text(splitAtomic ? 'idleSplit' : 'idleSplitUnavailable')] : []),
          ...(maxNoteBytes !== undefined ? [p.text('planScopeNoteSize', { maxNoteBytes })] : []),
          nativeContentFormatLine(declaredTypes, p, hostTypes),
          ...(native.handoff
            ? [native.handoffRecord ? nativeHandoffRecordLine(native.handoffInstructions, p) : nativeHandoffLine(p),
              ...(native.needWake ? [p.text('needWake')] : [])]
            : []),
          ...(idleWorkAvailable && !native.recordOnly ? [p.text('idleWork')] : []),
          ...(native.newTopic ? newTopicLines(native.newTopic, native.handoff === true, p) : []),
        ],
        pilotItinerary: native.pilotItinerary,
        reviewable: reviewableMessages,
        projected: params.projectedContents,
        maxSafeSequence,
        ...(native.timelineContext !== undefined ? { timelineContext: native.timelineContext } : {}),
        // Step 2 follows a pass that often changed no core: the active core is in the request already.
        ...(pending && !(tidy && currentCore.sha256 === coordinator.getActiveGeneration().coreSha256) ? { pendingCoreText: coordinator.shownCore(currentCore).text } : {}),
        prompts: p,
      })
    : late
      ? [
          ...protocolLines,
          ...lateReviewLines(p, gapRecord ? { ...(maxNoteBytes !== undefined ? { maxNoteBytes } : {}) } : undefined),
          ...(idleWorkAvailable ? [p.text('gap.idleWork')] : []),
          ...(coordinator.facts ? factsLines(coordinator, coordinator.facts, 'late') : []),
          nativeContentFormatLine(declaredTypes, p, hostTypes),
          '',
          // Only a pending core that differs from the active one: the active core is in the pack already.
          ...(pending && currentCore.sha256 !== coordinator.getActiveGeneration().coreSha256
            ? [p.text('pendingCore', { core: coordinator.shownCore(currentCore).text })] : []),
          late.transcript,
        ].join('\n\n')
      : [
        ...protocolLines,
        '',
        ...(pending ? [p.text('pendingCore', { core: coordinator.shownCore(currentCore).text })] : []),
        p.text('transcriptHeader'),
        transcriptLines.join('\n'),
      ].join('\n\n');

  // The native pass speaks as the resident (its request's own assistant
  // participant), so its private rounds render as the resident's turns after
  // the Host suffix; the legacy pass keeps its own participant names.
  const hostParticipant = native ? NATIVE_REVIEW_HOST_PARTICIPANT : 'MemoryReview';
  const assistantParticipant = native ? native.prefix.assistantParticipant! : LATE_REVIEW_ASSISTANT_PARTICIPANT;

  const conversation: NormalizedMessage[] = [
    {
      participant: hostParticipant,
      content: [{ type: 'text', text: initialPrompt }],
    },
  ];
  // The pass over the window with notes in place of its oldest parts, from its first round; null where there are no such parts.
  const overShortened = async (refusedTokens?: number): Promise<MemoryReviewOutcome | MemoryReviewFailure | null> => {
    if (!native?.shorten) return null;
    const { shorten, ...whole } = native;
    const shortened = await shorten.run(reviewableMessages, conversation[0]!, () => coordinator.isStopped()
      ? { ok: false, reason: 'Bundle memory module stopped during Review', withdrawn: true, code: 'module-stopped' }
      : options.revalidateBeforeRead?.(maxSafeSequence, sourceDigest) ?? { ok: true }, refusedTokens);
    if (!shortened?.ok) return shortened?.failure ?? null;
    return runReadBeforeWriteReview({ ...params, options: { ...options, native: { ...whole, ...shortened.native } } });
  };
  const shortenedPass = native?.shorten?.needed ? await overShortened() : null;
  // agent.mayPassHardLimit: a window whose parts did not come under the hard limit is reviewed past it as it stands.
  const parts = shortenedPass && !shortenedPass.ok ? shortenedPass.nativeFailureDetail : undefined;
  if (shortenedPass && !(native?.ceiling.pastTokens !== undefined && parts === WINDOW_OVER_CEILING)) return shortenedPass;
  let overLimitWarned = false;
  // nativeReview.carryReasoning: the reasoning of each reply goes back beside its text, in every later request of this pass
  // (one model, one route) and in nothing else. It leaves the pass, that of every round so far at once, where a fold is due
  // (it was given over what the fold removes, and a provider may refuse it after another beginning), where the request would
  // be over the ceiling with it, where an answer of the Host has no room beside it, and where the provider refuses the
  // request that holds it; after a refusal none is carried.
  let carryReasoning = coordinator.config.nativeReview.carryReasoning === true;
  let carriedReply: ContentBlock[] | null = null;
  const replyMessageOf = (text: string): NormalizedMessage =>
    ({ participant: assistantParticipant, content: carriedReply ?? [{ type: 'text', text }] });
  const plainConversation = (): NormalizedMessage[] => conversation.map(withoutReasoning);
  const carriesReasoning = (): boolean => conversation.some((message) => withoutReasoning(message) !== message);
  // False: none was carried, and the request is as it was.
  const dropReasoning = (): boolean => {
    if (!carriesReasoning()) return false;
    conversation.splice(0, conversation.length, ...plainConversation());
    return true;
  };
  // The same, and that of the reply being answered, so that its answer has the room.
  const dropReasoningForAnswer = (): boolean => {
    const ofReply = carriedReply !== null;
    carriedReply = null;
    return dropReasoning() || ofReply;
  };

  let readCallsUsed = 0;
  let hadCandidates = false;
  // The pass asked for a search, and there was no room for even its answer: it may then decide without one.
  let noRoomToSearch = false;
  const queries: ReviewQueryResult[] = [];
  const seenQueryHitIds = new Set<string>();
  let incompleteQueryReason: string | null = null;
  const shownById = new Map<string, ReviewShowResult>();
  // The versions of each page the pass was shown.
  const readVersions = new Map<string, Set<string>>();
  // The latest read of each page that a round the model answered carried. A fold may remove a read before it was
  // ever sent: that one is no evidence for anything the pass writes, and an earlier version the model did see
  // stays the evidence (also once folded away). Without a fold this is shownById at every decision.
  const seenById = new Map<string, ReviewShowResult>();
  // nativeReview.compaction: the folds of this pass's private tail. Each Host results message is mapped to
  // what its round searched and read (the pass journal), so a fold knows which reads it removes: a note
  // whose read text was folded away is `evicted` until it is shown again, and a plan may not update it.
  const compaction = native ? (native.pilotItinerary ? undefined : native.compaction) : late?.compaction;
  // What each request of a native or late pass is measured against, as assembled and with the output reserve.
  const bound = native
    ? { ceilingTokens: native.ceiling.ceilingTokens, outputReserveTokens: native.outputReserveTokens, estimate: native.estimateRequestTokens }
    : late
      ? { ceilingTokens: late.ceilingTokens, outputReserveTokens: late.outputReserveTokens, estimate: late.estimateRequestTokens }
      : undefined;
  // The request a round would send over a tail (joinHostRuns: a fold's note joins the opening prompt; unchanged without a fold).
  // The pack is the one taken after the round's own DNA check, so that measuring a tail later in the round cannot fail on it.
  let roundPack = '';
  const requestOver = (tail: readonly NormalizedMessage[]): NormalizedRequest => native
    ? { ...native.prefix, messages: [...native.prefix.messages, ...joinHostRuns(tail, hostParticipant)] }
    : {
        messages: joinHostRuns(tail, hostParticipant),
        system: roundPack,
        assistantParticipant,
        config: {
          model: options.model,
          maxTokens: late ? late.maxTokens : 4096,
        },
      };
  // Late, without compaction: what the source pages of the rounds so far take of the ceiling.
  let sourcePageTokens = 0;
  // No lookup is counted, so a pass must not go round in a circle: a lookup that asks only what the pass was answered
  // already, with nothing new since, is refused (`lookup-repeated`). `news` moves on with each first answer, with a
  // correction or a reading on by the Host, and when a fold takes an answer away for the first time. `answeredAt`: the
  // news at which each part of a lookup, and each lookup as a whole, was last answered.
  let news = 0;
  const answeredAt = new Map<string, number>();
  const foldedAsks = new Set<string>();
  const compactions: CompactionRecord[] = [];
  let lastFold: PrivateTailNote | undefined;
  let lastFoldRound = -1;
  // The last lookup had room for no page although a fold would make some: the next round folds first.
  let foldNext = false;
  let contextRetryUsed = false;
  let lateRefusedTokens: number | undefined;
  type RoundReads = { queries: ReviewQueryResult[]; shows: ReviewShowResult[]; source?: LateSourcePage[]; asks?: readonly string[] };
  const roundReads = new Map<NormalizedMessage, RoundReads>();
  const seenReads = new Set<RoundReads>();
  // Late, one rule: once the Host has read on for a plan (`autoReads`), every cut block a later plan cites counts as read
  // only by pages the request that decides still holds, whoever asked for them and whenever a fold removed the others,
  // also before the Host read on. In a pass where the Host has not read on, a block the Review asked for keeps its credit
  // once seen, also when folded away.
  // `autoBlocks` are held so already, at every fold; one that loses text is in `autoLost` until it is supplied again.
  // `askedFolded`: the Review asked for it and a fold removed some of it while it was not held. It is held as soon as a
  // plan cites it after the Host has read on; until then the Host does not begin it, which would show only the rest of it.
  const autoBlocks = new Set<string>();
  const autoLost = new Set<string>();
  const askedFolded = new Set<string>();
  let autoReads = 0;
  const sourceBlock = (ref: string): string => ref.slice(0, ref.indexOf('@'));
  // The model answered the conversation as it stands (a reply, or a tool call the Host refused).
  const markSeen = (): void => {
    for (const message of conversation) {
      const reads = roundReads.get(message);
      if (!reads || seenReads.has(reads)) continue;
      seenReads.add(reads);
      for (const shown of reads.shows) seenById.set(shown.id, shown);
    }
  };
  // The page's latest read found nothing there, and the model never saw that: a plan that must have read the page
  // as absent (a core create, a move's new ID) has not.
  const absenceUnseen = (id: string): boolean =>
    shownById.get(id)?.exists === false && seenById.get(id)?.exists !== false;
  // The Host's text of the pass's latest correction: a fold that removes it before it was sent puts it back.
  let correctionNote: ContentBlock | undefined;
  const evicted = new Set<string>();
  // Native: the request fidelity of every round of the pass so far, folded:
  // established only while each round reported it, with every round's
  // altered indices. A lookup round whose fidelity was unknown or altered
  // (a hook that rewrote shared content, say) may have left its effect on
  // what the answer rests on, so it withholds the credit too.
  let passFidelity: RoundFidelity | undefined = { established: true, altered: [] };
  // The pass fidelity before the latest round folded in its own.
  let priorFidelity: RoundFidelity | undefined = passFidelity;

  // What the model is told of a failure it can mend by another reply; a failure without one ends the pass.
  const mending = new WeakMap<MemoryReviewFailure, ReviewRefusal>();
  const because = (failure: MemoryReviewFailure, refusal: ReviewRefusal): MemoryReviewFailure => {
    mending.set(failure, refusal);
    return failure;
  };
  // A refusal of one page of a plan, with the fixed code of the pass's own kind. `text`: another key or wording than the code's.
  const pageRefused = (code: 'plan-target-unread' | 'plan-target-truncated' | 'plan-base-mismatch' | 'plan-read-evicted', page: string,
                       reason: string, text: Omit<ReviewRefusal, 'code'> = {}): MemoryReviewFailure => because({
    ok: false,
    ...(native ? { nativeFailureCode: code } : {}),
    ...lateCode(code),
    reason,
  }, { code, ...text, vars: { page, ...text.vars } });
  // A plan outside its scope: `detail` is the fixed word of the fault.
  const scopeRefused = (detail: PlanScopeRefusalDetail, reason: string, refusal: ReviewRefusal): MemoryReviewFailure => because({
    ok: false,
    ...(native ? { nativeFailureCode: 'plan-scope-refused' as const, nativeFailureDetail: detail } : {}),
    ...(!late ? {} : detail === 'create-target-exists' ? lateCode('plan-create-target-exists')
      : { revalidationCode: detail === 'timeline-reserved' || detail === 'frontmatter-date' || detail === 'facts-page' ? `late-plan-${detail}`
        : detail === 'update-drops-text' ? 'late-update-drops-text' : 'late-plan-scope-refused' }),
    reason,
  }, refusal);
  const targetExists = (page: string, reason: string): MemoryReviewFailure =>
    scopeRefused('create-target-exists', reason, { code: 'plan-scope-refused', key: 'plan-target-exists', vars: { page } });

  // Resolve one update's write base against this pass's own reads (and, for
  // core, the confirmed snapshot and disk). Pure apart from one disk digest:
  // the plan is checked with it before the first write, and again below. An update
  // that carries a patch was made from the page's whole text (resolvePatches), so a read
  // cut short, or none of a core page (its text is in the pack), is no bar to it.
  const resolveBase = (update: ReadBeforeWriteUpdate): { base: string } | MemoryReviewFailure => {
    const { path } = update;
    const core = path.startsWith('core/');
    const shown = shownById.get(path);
    const unread = (reason: string): MemoryReviewFailure => pageRefused('plan-target-unread', path, reason);
    const observedCore = core ? currentCore.files.find((f) => f.relativePath === `${path}.md`) : undefined;
    if (update.mode === 'update') {
      if (core && !observedCore) {
        return shown && !shown.exists
          ? pageRefused('plan-target-unread', path, `Read-before-write refused update: ${path} does not exist`, { key: 'plan-target-absent' })
          : unread(`Read-before-write refused update: ${path} is not a confirmed core concept`);
      }
      const needsRead = !(core && (update.patch || !native));
      if (needsRead && (!shown || !shown.exists || !shown.sha256)) {
        return shown && !shown.exists
          ? pageRefused('plan-target-unread', path, `Read-before-write refused update: ${path} does not exist`, { key: 'plan-target-absent' })
          : unread(`Read-before-write required: ${path} must be read via okfy_show before updating`);
      }
      if (shown?.truncated && !update.patch) {
        return pageRefused('plan-target-truncated', path, `Read-before-write refused full replacement of truncated page ${path}`);
      }
      const base = observedCore ? digest(observedCore.content) : shown!.sha256!;
      if (shown && (!shown.exists || shown.sha256 !== base)) {
        return pageRefused('plan-base-mismatch', path, `Read-before-write refused update: ${path} read state does not match confirmed core`,
          { key: 'plan-base-moved' });
      }
      // The Host writes against its own read, so a missing base, or one of no version the pass was shown, says nothing.
      // The base of an older version it was shown does: the text may have been made from that one.
      if (update.baseSha256 !== undefined && update.baseSha256 !== base && (readVersions.get(path)?.has(update.baseSha256) ||
          (core && coordinator.activeCoreContents().some((text) => digest(text) === update.baseSha256)))) {
        return pageRefused('plan-base-mismatch', path, `Read-before-write base version mismatch for ${path}`, { vars: { sha: base } });
      }
      return { base };
    }
    if (observedCore) return targetExists(path, `Read-before-write refused blind create: ${path} already exists (use mode "update")`);
    // Native core create: a new always-injected concept needs positive
    // absence evidence from this pass, not just a missing snapshot entry
    // (the snapshot omits a core file that embeds DNA). Search is
    // notes-only and proves nothing about core, so the evidence is the
    // private exact-ID read answering "not found" plus the file being
    // absent on disk. The write itself is create-only (`expect_sha256: absent`):
    // OKFy refuses it if the concept exists.
    if (core && native) {
      if (!shown) return unread(`Read-before-write required: absence of core concept ${path} must be read via okfy_show before creating it`);
      let onDisk: string;
      try {
        onDisk = coordinator.store.conceptFileDigest(path);
      } catch (err) {
        return {
          ok: false,
          nativeFailureCode: 'plan-write-preflight-failed',
          reason: `Read-before-write could not check ${path} on disk: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (onDisk !== 'absent') return targetExists(path, `Read-before-write refused blind create: ${path} exists in bundle`);
    }
    if (seenQueryHitIds.has(path) || shown?.exists === true) {
      return targetExists(path, `Read-before-write refused blind create: ${path} already exists (read with okfy_show and update instead)`);
    }
    return { base: 'absent' };
  };

  // The whole text of a page a patch changes, as it is at the base the update will be written against: the core text
  // the pass was started on, or what "shows" returned; where that was cut or compacted, the file of the same digest.
  const patchBase = (path: string): string | null => {
    const core = path.startsWith('core/') ? currentCore.files.find((f) => f.relativePath === `${path}.md`) : undefined;
    if (core) return core.content;
    const shown = shownById.get(path);
    if (!shown?.exists || !shown.sha256) return null;
    if (!shown.truncated && !shown.provenanceCompacted && typeof shown.content === 'string') return shown.content;
    try {
      return coordinator.store.conceptFileText(path, shown.sha256);
    } catch {
      return null;
    }
  };
  // The page an update changes, as the Host has it whole, or undefined: what a patch was applied to, or the read of the pass.
  const wholeBefore = (update: ReadBeforeWriteUpdate): string | undefined => {
    if (update.mode !== 'update') return undefined;
    if (update.patch) return patchBase(update.path) ?? undefined;
    const shown = shownById.get(update.path);
    return shown?.exists && !shown.truncated && typeof shown.content === 'string' ? shown.content : undefined;
  };
  // Put the whole page in place of each patch, so that every check of the plan and OKFy itself see the page as it will be.
  // Every bad patch of the plan is named in one refusal: the same cause is corrected once in a pass.
  const resolvePatches = (updates: readonly ReadBeforeWriteUpdate[]): MemoryReviewFailure | null => {
    const refusals: ReviewRefusal[] = [];
    for (const update of updates) {
      if (!update.patch) continue;
      const text = patchBase(update.path);
      if (text === null) {
        // A page not read, in a pass that has searched nothing: the search comes first, and one refusal says so.
        if (!searched()) return searchRequired('plan-search-required');
        const resolved = resolveBase(update);
        return 'ok' in resolved ? resolved : pageRefused('plan-base-mismatch', update.path,
          `Read-before-write could not read ${update.path} at the version this pass read`, { key: 'plan-base-moved' });
      }
      const patched = patchedPage(update.path, text, update.patch);
      if ('refusal' in patched) {
        refusals.push(patched.refusal);
        continue;
      }
      update.content = patched.text;
    }
    const [first, ...others] = refusals;
    if (first) {
      const also = [...(first.also ?? []), ...others.flatMap((refusal) => [refusal, ...(refusal.also ?? [])])];
      return scopeRefused('patch-refused', `Memory Review refused the patch of ${faultsNamed([first, ...also])}`, { ...first, ...(also.length > 0 ? { also } : {}) });
    }
    return null;
  };

  // Every kind of Review: at most MAX_REVIEW_CORRECTIONS corrective private rounds per pass, each after a reply the
  // Host refused before any effect (no text, no decision object, a native tool call, a plan outside scope or on a page
  // not read). Nothing of the refused reply is dispatched, read, written or credited; the next round is the resident's
  // answer to the Host's text (refusalText). A cause refused a second time ends the pass: nothing after it is
  // corrected, also not for another cause.
  let causeRepeated = false;
  // The question about the rows of a decision is asked once and takes nothing from the corrections of the rest.
  const correctionLeft = (): boolean => !causeRepeated && progress.corrections.filter((code) => code !== 'plan-fact-row').length < MAX_REVIEW_CORRECTIONS;
  // Asked only about a refusal that stands, since a repeat is remembered. True: the pass goes on with the correction.
  const correct = (refusal: ReviewRefusal | undefined, refusedReply: string | null): boolean => {
    if (!refusal || !(native ? !native.pilotItinerary : late)) return false;
    if (!correctionLeft() && refusal.code !== 'plan-fact-row') return false;
    causeRepeated = progress.corrections.some((used) => correctionCause(used) === correctionCause(refusal.code));
    if (causeRepeated) return false;
    progress.corrections.push(refusal.code);
    if (refusal.code !== 'lookup-repeated') news++;
    const note: ContentBlock = { type: 'text', text: refusalText(refusal, p) };
    correctionNote = note;
    if (refusedReply !== null) {
      conversation.push(replyMessageOf(refusedReply));
      conversation.push({ participant: hostParticipant, content: [note] });
    } else {
      // No reply of the resident's to carry (a tool call membrane cancelled
      // or the private reader refused at its block start): the
      // refusal joins the Host's own last private message, so the tail
      // never holds two Host turns in a row for a serializer to merge.
      const last = conversation[conversation.length - 1]!;
      const joined = { ...last, content: [...last.content, note] };
      conversation[conversation.length - 1] = joined;
      // nativeReview.compaction: the new message still carries what the old one showed (or the note of a fold).
      const reads = roundReads.get(last);
      if (reads) roundReads.set(joined, reads);
      if (lastFold?.note === last) lastFold = { ...lastFold, note: joined };
    }
    return true;
  };
  // The room a fold's note of the rounds so far takes. It is never longer than what it replaces (foldTail).
  const summaryRoom = (): number => summaryRoomTokens(compaction?.summaryMaxTokens ?? 0, bound!.ceilingTokens - tailTokens(conversation.slice(0, 1)));
  const foldNoteTokens = (): number => Math.min(summaryRoom(), tailTokens(conversation) - tailTokens(conversation.slice(0, 1)));
  // Late: the pages of the source the request shows, as it stands.
  const shownSource = (): LateSourcePage[] => conversation.flatMap((message) => roundReads.get(message)?.source ?? []);
  // Late: of this block only `shown` counts as read. What is lost so is supplied whole, if at all, so the Host may begin it.
  const holdBlock = (ref: string, shown: readonly LateSourcePage[]): void => {
    const block = sourceBlock(ref);
    autoBlocks.add(block);
    askedFolded.delete(block);
    options.lateSource!.holdTo(ref, shown);
    if (!options.lateSource!.isReadToEnd(ref)) autoLost.add(block);
  };
  // nativeReview.compaction: the assembled request over a tail, as a round would send it, with the output reserve.
  const tailTokens = (tail: readonly NormalizedMessage[]): number => bound!.estimate(requestOver(tail)) + bound!.outputReserveTokens;
  // Past this a round folds first: a share of the room above the opening message, which no fold can shorten and which
  // may itself be most of the ceiling. A share of the whole would then fold on every round, for little.
  const foldTrigger = (fraction: number): number => {
    const opening = tailTokens(conversation.slice(0, 1));
    return opening + fraction * (bound!.ceilingTokens - opening);
  };
  // A fold that keeps no round removes the last Host message before it was ever sent. What the next round must
  // still know of it: a correction word for word, and that the results of a lookup were not seen (if they were not).
  const unsentAfterFullFold = (round: number): NormalizedMessage[] => {
    const last = conversation[conversation.length - 1]!;
    const reads = roundReads.get(last);
    const content: ContentBlock[] = [
      ...(reads && !seenReads.has(reads) ? [{ type: 'text' as const, text: p.text('compaction.unseen') }] : []),
      ...(reads?.source?.length && !seenReads.has(reads)
        ? [{ type: 'text' as const, text: p.text('compaction.unseenSource', { refs: reads.source.map((page) => page.ref).join(', ') }) }] : []),
      ...(correctionNote && last.content.includes(correctionNote) ? [correctionNote] : []),
    ];
    return content.length > 0 ? [{ participant: hostParticipant, content }] : [];
  };
  // The kept-round counts to try for this round (empty: there is nothing to fold). A request that still fits is
  // folded only as configured. One over the ceiling, or refused by the provider as too long, may keep fewer
  // rounds, none at the last, rather than end the pass. After a refusal the Host knows no limit of the provider's:
  // the first count whose result is smaller than the refused request, and under the Host's own ceiling, is the one
  // that is sent, and it is sent once. It may still be too long, and no lower count is sent after it.
  const foldPlan = (reason: CompactionRecord['reason'], round: number, tokensBefore: number): number[] => {
    if (!bound || !compaction) return [];
    const plain = plainConversation();
    const starts = plain.flatMap((m, i) => (m.participant === assistantParticipant ? [i] : []));
    if (reason === 'ceiling' && tokensBefore <= bound.ceilingTokens) {
      // The last round is kept whatever the recipe says: the model has not seen its results, and they fit.
      const keep = foldNext ? 1 : Math.max(1, compaction.keepRecentRounds);
      return starts.length > keep ? [keep] : [];
    }
    return foldKeepCounts(starts.length, compaction.keepRecentRounds, (keep) => tailTokens([
      plain[0]!, ...(keep > 0 ? plain.slice(starts[starts.length - keep]!) : unsentAfterFullFold(round)),
    ]) <= bound.ceilingTokens);
  };
  // Fold the older rounds of the tail into one note (AF compactPrivateTail with the context manager's chain; the
  // Host's pass journal is its model-free summary), at the first count of `keeps` whose result, measured as
  // assembled with the output reserve, is smaller and fits the ceiling. Until then the tail is left as it is.
  // False: nothing was folded, and the round goes on to its ceiling check.
  const foldTail = async (
    reason: CompactionRecord['reason'], round: number, tokensBefore: number, keeps: readonly number[],
  ): Promise<boolean> => {
    if (!bound || !compaction) return false;
    lastFoldRound = round;
    const readsOf = (messages: Iterable<NormalizedMessage>) => {
      const queriesRun: ReviewQueryResult[] = [];
      const shown: ReviewShowResult[] = [];
      const source: Array<{ page: LateSourcePage; seen: boolean; held: boolean }> = [];
      for (const message of messages) {
        const reads = roundReads.get(message);
        if (!reads) continue;
        queriesRun.push(...reads.queries);
        shown.push(...reads.shows);
        for (const page of reads.source ?? []) source.push({ page, seen: seenReads.has(reads), held: autoReads > 0 });
      }
      return { queries: queriesRun, shows: shown, source };
    };
    // Reads the span removes and no message left in the tail shows again.
    const removedReads = (span: ReadonlySet<NormalizedMessage>): Set<string> => {
      const kept = new Set(readsOf(conversation.filter((m) => !span.has(m))).shows.map((r) => r.id));
      return new Set(readsOf(span).shows.filter((r) => r.exists && !kept.has(r.id)).map((r) => r.id));
    };
    for (const keepRecentRounds of keeps) {
      if (coordinator.isStopped() || late?.signal?.aborted) return false;
      let folded;
      try {
        folded = await compaction.fold(plainConversation(), {
          keepRecentRounds,
          summaryMaxTokens: summaryRoom(),
          ...(lastFold ? { previous: lastFold } : {}),
          ...(late?.signal ? { signal: late.signal } : {}),
          journal: (span, previous) => {
            const spanSet = new Set(span as readonly NormalizedMessage[]);
            const reads = readsOf(spanSet);
            return passJournalSummary({ ...reads, evicted: removedReads(spanSet),
              unseenAbsent: new Set(reads.shows.map((r) => r.id).filter(absenceUnseen)), ...(previous !== undefined ? { previous } : {}) });
          },
        });
      } catch {
        return false;
      }
      // Late: the resident took priority while the summary was written. Nothing of the fold is used.
      if (late?.signal?.aborted) return false;
      if (!folded) continue;
      const tail = [...folded.tail, ...(keepRecentRounds === 0 ? unsentAfterFullFold(round) : [])];
      const tokensAfter = tailTokens(tail);
      if (tokensAfter >= tokensBefore || tokensAfter > bound.ceilingTokens) continue;
      const replaced = new Set(conversation.slice(folded.replaced.from, folded.replaced.to));
      const removed = removedReads(replaced);
      let roundsFolded = 0;
      for (const message of replaced) if (message.participant === assistantParticipant) roundsFolded++;
      // Late: what the fold removes before the Review was sent it was not read. A part of the source counts as unread
      // again (a gap closes on what was read), and a search whose hits were never seen is no search before a write.
      if (late) {
        for (const message of replaced) {
          const reads = roundReads.get(message);
          if (!reads || seenReads.has(reads)) continue;
          for (const page of reads.source ?? []) options.lateSource?.withdraw(page);
          for (const query of reads.queries) queries.splice(queries.indexOf(query), 1);
        }
      }
      conversation.splice(0, conversation.length, ...tail);
      if (late && options.lateSource) {
        const shown = shownSource();
        for (const { page, seen } of readsOf(replaced).source) {
          const block = sourceBlock(page.ref);
          if (!autoBlocks.has(block)) {
            if (seen || autoReads > 0) askedFolded.add(block);
            continue;
          }
          holdBlock(page.ref, shown);
        }
      }
      for (const id of removed) evicted.add(id);
      const taken = [...replaced].flatMap((message) => roundReads.get(message)?.asks ?? []).filter((ask) => !foldedAsks.has(ask));
      if (taken.length > 0) news++;
      for (const ask of taken) foldedAsks.add(ask);
      lastFold = folded.compaction;
      compactions.push({
        round,
        reason,
        tokensBefore,
        tokensAfter,
        method: folded.outcome.method,
        summarySha256: digest(folded.compaction.summary),
        roundsFolded,
        evicted: [...removed].sort(),
      });
      progress.compactions = compactions;
      return true;
    }
    return false;
  };
  // gap-review-5, late: reading on what the source shows cut. The Host serves it from this pass's own
  // source (no OKFy read, not one of the read calls); a ref it does not serve is answered by a fixed word.
  // A page is no longer than the ceiling has room for beside the message's other content; its "next" names the rest.
  // The room for source pages is what the ceiling leaves beside this lookup without them, over the rounds so far or,
  // where a fold can still give those back, over the opening message.
  // Without compaction a page that ends its cut text comes first: it is served whole wherever the request, as
  // assembled, holds it, also in the room a later note would need. No write may cite that row, and no gap closes,
  // on less. A page that cannot end its cut leaves one lookup's room (sourceLookupHeadroomTokens) while the pass has
  // been shown no note and may still open one, and after that a bare round's (sourceContinuationTokens): a source
  // lookup is no read call, so its "next" may be followed with none left. Only the last lookup leaves nothing.
  // With compaction the room of a fold's note is left free. Text that grows as it
  // is serialized is measured, and served shorter.
  // `forPlan` (autoReadEvidence): a page that ends its cut text comes first with compaction too, measured, beside the
  // room of a fold's note: the text a plan rests on must stand in one request. Without compaction only such pages are
  // served (every other ref: no room). A part the request already shows may be served again.
  type SourceAnswer = LateSourcePage | { ref: string; refused: string };
  const serveSource = (
    round: number, refs: readonly string[], replyMessage: NormalizedMessage,
    resultsWith: (source: readonly SourceAnswer[]) => NormalizedMessage, forPlan = false,
  ): { message: NormalizedMessage; pages: LateSourcePage[]; freeTokens: number; noRoom: boolean } => {
    const reader = options.lateSource;
    const roundPages: LateSourcePage[] = [];
    let noRoom = false;
    // `whole`: the pages, by their place in the lookup, that were served already and end their cut text.
    const readSource = (roomChars: number, whole: ReadonlyMap<number, LateSourcePage>): SourceAnswer[] => {
      let room = roomChars;
      return refs.map((ref, index) => {
        const done = whole.get(index);
        if (done) return done;
        const read = reader ? reader.page(ref, room) : { ok: false as const, why: 'unknown' as const };
        if (!read.ok) {
          noRoom ||= read.why === 'noRoom';
          return { ref, refused: lateSourceRefused(read.why, p) };
        }
        room -= read.page.text.length;
        roundPages.push(read.page);
        return read.page;
      });
    };
    const kept = compaction ? conversation.slice(0, 1) : conversation;
    const freeTokens = (results: NormalizedMessage): number => bound!.ceilingTokens - tailTokens([...kept, replyMessage, results]);
    const freeBefore = freeTokens(resultsWith([]));
    const whole = new Map<number, LateSourcePage>();
    const noteTokens = compaction ? foldNoteTokens() : 0;
    if ((!compaction || forPlan) && reader) {
      for (const [index, ref] of refs.entries()) {
        if (!forPlan && reader.isReadToEnd(ref)) continue;
        const read = reader.page(ref);
        if (!read.ok) continue;
        whole.set(index, read.page);
        // Measured with a refusal in the place of every other ref (no room: nothing more is served here).
        if (reader.isReadToEnd(ref) && freeTokens(resultsWith(readSource(0, whole))) >= noteTokens) continue;
        whole.delete(index);
        reader.withdraw(read.page);
      }
    }
    const free = whole.size > 0 ? freeTokens(resultsWith([...whole.values()])) : freeBefore;
    const firstNoteMayFollow = ![...shownById.values()].some((shown) => shown.exists);
    const roomTokens = freeBefore + sourcePageTokens;
    const heldTokens = compaction ? noteTokens
      : firstNoteMayFollow ? sourceLookupHeadroomTokens(rbw, roomTokens)
      : sourceContinuationTokens(roomTokens);
    let roomChars = forPlan && !compaction ? 0 : Math.max(0, (free - heldTokens) * SOURCE_CHARS_PER_TOKEN);
    let message: NormalizedMessage;
    for (let attempt = 1; ; attempt++) {
      message = resultsWith(readSource(roomChars, whole));
      if (attempt === SOURCE_SIZE_ATTEMPTS || roundPages.length === 0 || freeTokens(message) >= heldTokens) break;
      for (const page of roundPages.splice(0)) reader?.withdraw(page);
      roomChars = Math.floor(roomChars / 2);
    }
    roundPages.push(...whole.values());
    sourcePageTokens += Math.max(0, freeBefore - freeTokens(message));
    return { message, pages: roundPages, freeTokens: freeTokens(message), noRoom: noRoom && roundPages.length === 0 };
  };
  // Late: a plan whose evidence names cut text this pass has not read is answered with that text, before any write,
  // instead of being told to ask for it. The plan is not kept: the next reply is a new decision, checked again in full.
  // It is not a correction, so it may come before or after one. False: nothing was served, and the plan is
  // refused as before. That is so when its rounds are used up, when no round is left to decide in, when the request
  // would be over the ceiling, and when no part could be read to its end by it (or, where a fold can still make room,
  // read on in a further round).
  // Where a fold removed what was supplied, everything of this plan's evidence (`rows`: what it cites) that the Host
  // supplied, or that the request still shows, goes into the one new message, each part whole: the latest round is what a
  // fold keeps, and parts supplied again one by one would push each other out. What does not fit together so is not
  // supplied again.
  const autoReadEvidence = (round: number, responseText: string, field: string, unreadRefs: readonly string[], rows: readonly number[]): boolean => {
    const reader = options.lateSource;
    if (!late || !reader || autoReads >= MAX_LATE_AUTO_READS) return false;
    const visible = new Set(shownSource().map((page) => sourceBlock(page.ref)));
    const cited = reader.cutsIn(rows).filter((ref) => visible.has(sourceBlock(ref)));
    let unread = unreadRefs;
    let together = false;
    if (unread.some((ref) => autoLost.has(sourceBlock(ref)))) {
      const begun = new Set([...unread, ...cited].map(sourceBlock));
      const all = reader.cutsIn(rows).filter((ref) => !askedFolded.has(sourceBlock(ref)) && (begun.has(sourceBlock(ref)) || autoBlocks.has(sourceBlock(ref))));
      together = all.length <= MAX_LATE_AUTO_READ_REFS;
      if (together) unread = [...all, ...unread.filter((ref) => askedFolded.has(sourceBlock(ref)))];
    }
    // Only parts the pass may still read to their end: characters spent on another would be evidence for nothing.
    let allowance = reader.remainingChars;
    const refs: string[] = [];
    for (const ref of unread) {
      if (askedFolded.has(sourceBlock(ref))) continue;
      const chars = together ? reader.omittedChars(ref) : reader.unreadChars(ref);
      if (refs.length === MAX_LATE_AUTO_READ_REFS || chars > allowance) {
        if (together) return false;
        continue;
      }
      allowance -= chars;
      refs.push(ref);
    }
    if (refs.length === 0) return false;
    const stillUnread = unread.filter((ref) => !refs.includes(ref));
    // Without a fold to come the request only grows: what found no room in it now finds none later.
    const foldMayFollow = compaction !== undefined;
    const room = p.text(foldMayFollow ? 'results.autoSourceRoomLater' : 'results.autoSourceNoRoom');
    const replyMessage = replyMessageOf(responseText);
    const tokensBefore = sourcePageTokens;
    const { message, pages, freeTokens } = serveSource(round, refs, replyMessage,
      (source) => ({
        participant: hostParticipant,
        content: [{
          type: 'text',
          text: `${p.text('results.autoSource', { field, room })}\n` + JSON.stringify({
            round,
            source,
            ...(stillUnread.length > 0 ? { stillUnread: stillUnread.slice(0, MAX_RBW_SOURCE_REFS), stillUnreadCount: stillUnread.length } : {}),
            remainingSourceChars: reader.remainingChars,
            remainingHostReads: MAX_LATE_AUTO_READS - autoReads - 1,
            sourceNotice: p.text('results.sourceNotice'),
          }),
        }],
      }), true);
    if (freeTokens < 0 || !pages.some((page) => page.next === undefined || foldMayFollow) ||
        (together && (pages.length < refs.length || pages.some((page) => page.next !== undefined)))) {
      for (const page of pages) reader.withdraw(page);
      sourcePageTokens = tokensBefore;
      return dropReasoningForAnswer() && autoReadEvidence(round, responseText, field, unreadRefs, rows);
    }
    autoReads++;
    news++;
    conversation.push(replyMessage, message);
    roundReads.set(message, { queries: [], shows: [], source: pages });
    // Also one shown in part only: its pages folded away before are read no more than those a fold removes from now on.
    for (const ref of cited) holdBlock(ref, shownSource());
    for (const page of pages) {
      autoBlocks.add(sourceBlock(page.ref));
      if (reader.isReadToEnd(page.ref)) autoLost.delete(sourceBlock(page.ref));
    }
    return true;
  };

  // An OKFy write refusal earns the correction only when it is explicit, of
  // a kind the resident can mend in its own text (OKFY_CORRECTABLE_WRITE_REFUSALS),
  // and the Host itself still sees no effect: the target is at the base the
  // plan wrote against, OKFy's ledger holds no receipt of the refused
  // operation, and no write is held for reconciliation. Anything else (a
  // moved base, an uncoded refusal, an unreadable store) is not retried.
  // `record`: the ID of the pass's own timeline page. The Host built it, so only the words it holds are the resident's.
  const mendableWrite = (refusal: ZeroEffectWriteRefusal, record: string | undefined): ReviewRefusal | null => {
    if (!refusedForItsText(refusal)) return null;
    const ofRecord = refusal.conceptId === record;
    if (ofRecord && !OKFY_TEXT_REFUSALS.has(refusal.okfyCode)) return null;
    // A Timeline page an earlier attempt wrote for this source has landed: no correction after it.
    if (refusal.timelineLanded) return null;
    try {
      if (coordinator.hasUnreconciledWrite()) return null;
      if (coordinator.store.conceptFileDigest(refusal.conceptId) !== refusal.baseSha256) return null;
      if (coordinator.store.readDirectReceipts(new Set([refusal.operationId])).length > 0) return null;
    } catch {
      return null;
    }
    const why = writeRefusal(refusal.conceptId, refusal.okfyCode, declaredTypes, p, hostTypes);
    return ofRecord ? { ...why, key: 'record-refused' } : coordinator.isFactsPage(refusal.conceptId) ? { ...why, key: ofRules(refusal).size ? 'events-refused' : 'facts-refused' } : why;
  };

  // The page OKFy refused for its text with nothing of the plan written, for leaveOut. Any other refusal (the page or the
  // branch moved, a merge under way, a failed clone) says nothing against the page: the plan is refused whole, and a later pass reads anew.
  const unwritten = (refusal: ZeroEffectWriteRefusal | undefined): ReviewRefusal | undefined =>
    !refusal || !refusedForItsText(refusal) || refusal.timelineLanded ? undefined
      : { code: `write-refused-${okfyRefusalDetail(refusal.okfyCode)}`, vars: { page: refusal.conceptId },
        ...(OKFY_TEXT_REFUSALS.has(refusal.okfyCode) ? { unrepeatable: true as const } : {}) };

  // Validate one plan against this pass's own reads and apply it. Every
  // update is checked before the first write; a refusal of the first write
  // with nothing landed is reported through `zeroEffectRefusal`.
  // nativeReview.v1TimelineFiles: distinguish not requested from a missing page. Keep the reason local to
  // this decision: a refused plan can still be corrected and only the final outcome should carry it.
  const timelinePages = new WeakMap<ConfirmedReviewWrite, { entry: string; sourceIds: readonly string[] }>();
  // `unsaid`: which of the Review's own words the store refused, so that the page is written without them and stays open
  // (withoutItsWords): what it left for the topic pages ("for_notes"), its record, or both.
  let unsaid: 'notes' | 'record' | 'all' | null = null;
  // `changed`: false for a pass that writes nothing but this page. Step 1 of an Idle Review is asked for `"idle_work"` in
  // every case, as a Gap Review is, and that answer alone decides: what it put in core needs no step 2. With v1IdleReview.fold its page is written already
  // folded, unless Idle must still weigh it (timelineRecordNeedsFold); without fold every page is `folded: false`.
  const timelinePage = (decision: { summary: string; handoff?: string; incomplete?: true; idleWork?: boolean; forNotes?: string; given?: GivenFacts }, changed = true):
      { page: ConfirmedReviewWrite | null; timelinePageMissing?: TimelinePageMissingReason } => {
    if (!options.timelineFile) return { page: null };
    const open = decision.incomplete === true || options.lateSource?.saidUnread === true;
    // What it leaves for the topic pages is on no page but this one.
    if (!changed && open && decision.forNotes === undefined && decision.given === undefined && options.timelineFile.nothingNew?.()) return { page: null };
    const source = timelineStretch();
    if (typeof source === 'string') {
      if (source !== 'source-period-unavailable') console.warn('[bundle-memory] v1 timeline page not written: cannot read both source times');
      return { page: null, timelinePageMissing: source };
    }
    const kind = timelineFileKind(options.writeOrigin?.trigger ?? 'unknown');
    const foldedAtOnce = coordinator.config.nativeReview.v1IdleReview?.fold === true && !timelineRecordNeedsFold({
      // `late`, not the page's kind: the page of a gap with no timeline entry is of kind "review".
      gapReview: late !== undefined || native?.recordOnly === true, changed: changed && !native?.recordOnly, ...(decision.incomplete ? { incomplete: true } : {}),
      ...(decision.idleWork !== undefined ? { idleWork: decision.idleWork } : {}),
      ...(decision.forNotes !== undefined ? { forNotes: true } : {}),
    });
    const stored = { fromSequence: source.first.sequence, throughSequence: source.last.sequence };
    const recordUnsaid = unsaid === 'record' || unsaid === 'all';
    const forNotes = decision.forNotes !== undefined && (unsaid === 'notes' || unsaid === 'all')
      ? p.text('record.wordlessNotes', stored) : decision.forNotes;
    const handoff = recordUnsaid ? p.text('record.wordless', stored) : decision.handoff;
    const page = buildTimelineFile({
      kind,
      source,
      summary: recordUnsaid ? p.text('record.wordlessSummary') : decision.summary,
      ...(handoff !== undefined ? { handoff } : {}),
      ...(forNotes !== undefined ? { forNotes } : {}),
      ...(foldedAtOnce && !unsaid ? { folded: true as const } : {}),
      ...(recordUnsaid ? { recordless: true as const } : {}),
      ...(late !== undefined ? { gapClosed: !open } : {}),
    });
    if (!page) return { page: null, timelinePageMissing: 'source-period-unavailable' };
    const write: ConfirmedReviewWrite = { path: page.path, mode: 'create', content: page.content, base: 'absent' };
    timelinePages.set(write, { entry: page.entry, sourceIds: timelineSourceIds(source) });
    return { page: write };
  };

  // nativeReview.v1TimelineFiles: the page is checked before the plan's first write, so that a page the store would
  // refuse never follows writes that landed. Refused here, with nothing written: an ID outside OKFy's grammar, a
  // bundle that does not declare the type, a page at any ID of this source that the Host did not write for it, or
  // one not committed as it is on disk. A committed timeline page at an ID of this source is the page an earlier
  // attempt wrote for the same stretch (its credit did not finish): it is kept as it is, not written, renamed or
  // replaced, and the plan goes on without it.
  const admitTimelinePage = (page: ConfirmedReviewWrite):
      { write: ConfirmedReviewWrite } | { kept: string } | MemoryReviewFailure => {
    const refused = (detail: 'timeline-id-invalid' | 'timeline-type-undeclared' | 'timeline-target-exists',
      reason: string): MemoryReviewFailure => ({
      ok: false,
      ...(native ? { nativeFailureCode: 'plan-write-preflight-failed' as const, nativeFailureDetail: detail } : {}),
      ...lateCode('plan-write-preflight-failed'),
      reason,
    });
    const sourceIds = timelinePages.get(page)?.sourceIds ?? [page.path];
    if (!sourceIds.every(isOkfyWriteId)) return refused('timeline-id-invalid', `Timeline page ID ${page.path} is not one OKFy takes`);
    let declared: string[] | null;
    try {
      declared = coordinator.store.declaredConceptTypes();
    } catch {
      declared = null;
    }
    if (timelineTypeFault(declared) !== null) {
      return refused('timeline-type-undeclared', 'The bundle does not declare the concept type timeline (meta/extraction-plan.md types)');
    }
    try {
      const found = sourceIds.filter((id) => coordinator.store.conceptFileDigest(id) !== 'absent');
      if (found.length === 0) return { write: page };
      const id = found[0]!;
      const front = found.length === 1 ? coordinator.store.conceptFrontmatter(id) : null;
      const kept = front !== null && isTimelinePageHead(front) &&
        coordinator.store.committedFileDigest(coordinator.store.gitHead(), `${id}.md`) === coordinator.store.conceptFileDigest(id);
      if (!kept) return refused('timeline-target-exists', `A page the Host cannot take as this stretch's record stands at ${id}`);
      return { kept: id };
    } catch (err) {
      return refused('timeline-target-exists', `The timeline page's place could not be checked: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // The Host's own timeline pages and their type (reservedTimelineUpdate): the refusal of a plan that writes one, or
  // updates a page that has the type now. A pass that may delete can replace a page given the type by mistake.
  const timelineReserved = (updates: readonly ReadBeforeWriteUpdate[]): MemoryReviewFailure | null => {
    const at = reservedTimelineUpdate(updates, (path) => {
      const shown = shownById.get(path);
      return shown?.exists && typeof shown.content === 'string' ? shown.content : undefined;
    });
    return at < 0 ? null : scopeRefused('timeline-reserved', TIMELINE_RESERVED_REASON, {
      code: 'plan-timeline-reserved',
      vars: {
        page: updates[at]!.path,
        misclassified: p.text(deleteAvailable ? 'corrections.timelineMisclassifiedReplace' : 'corrections.timelineMisclassifiedKeep'),
      },
    });
  };

  // Page facts (frontmatter-dates.ts): a verified_at or expires a create or update sets is an ISO date. A line the page
  // already had, as this pass read it, is kept.
  const pageDateRefused = (updates: readonly ReadBeforeWriteUpdate[]): MemoryReviewFailure | null => {
    for (const update of updates) {
      const { path, mode, content } = update;
      const shown = shownById.get(path);
      const before = mode !== 'update' ? undefined
        : wholeBefore(update) ?? (shown?.exists && typeof shown.content === 'string' ? shown.content : undefined);
      const fault = pageDateFault(content, before);
      if (!fault) continue;
      return scopeRefused('frontmatter-date', 'Memory Review refused plan: a verified_at or expires field is not an ISO date',
        { code: 'plan-frontmatter-date', vars: { page: path, field: fault.field, value: quotedId(fault.value) } });
    }
    return null;
  };

  // The `facts` option: the Host alone writes the pages of facts, from the rows a decision gives.
  const factsPageRefused = (step: PlanStep): MemoryReviewFailure | null => {
    if (!coordinator.facts) return null;
    const page = [...step.updates.map(({ path }) => path), ...(step.deletes ?? []).map(({ path }) => path),
      ...(step.moves ?? []).flatMap(({ path, destination }) => [path, destination])].find((id) => coordinator.isFactsPage(id)) ??
      step.updates.find(({ content }) => ownTypes(coordinator.config).some((type) => declaresType(content, type)))?.path;
    return page === undefined ? null : scopeRefused('facts-page', 'The Host writes the pages of facts from the "facts" of a decision',
      { code: 'plan-scope-refused', key: coordinator.facts.rules ? 'plan-rules-page' : 'plan-facts-page', vars: { page } });
  };
  /** The rows of a final decision that are to be looked at again: said once, after which the rest is taken without them. */
  const factsToMend = (given: GivenFacts): string | null => {
    const { facts } = coordinator;
    if (!facts || progress.corrections.includes('plan-fact-row')) return null;
    try {
      const there = coordinator.diskFacts();
      const ofFacts = faultsText(givenFaults(given, there, facts.timeZone));
      if (!given.rules) return ofFacts;
      // The rules are tried over the facts that come with them.
      const after = withWrites(there, writeFacts(given, there, facts.timeZone).writes);
      return [ofFacts, rulesFaultText(mendRules(given.rules, after, Date.now(), { still: new Set(coordinator.changedFacts()) }).faults)].filter(Boolean).join('\n') || null;
    } catch (err) {
      console.warn(`[bundle-memory] the given facts were not checked: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
      return null;
    }
  };
  /** The page that the last writes put each given row on, and the text of those pages. */
  let factsPlaced: ReadonlyMap<GivenFact, string> = new Map();
  let factsText: ReadonlyMap<string, string> = new Map();
  /** The same of the given events and rules. */
  let rulesPlaced: RulesWritten['placed'] = new Map();
  /** The given row on the line that OKFy named when it refused a page of facts, or undefined where that is none of them. */
  const factAtFault = ({ conceptId, okfyMessage }: ZeroEffectWriteRefusal): GivenFact | undefined => {
    const text = factsText.get(conceptId);
    const own = [...factsPlaced].flatMap(([row, page]) => (page === conceptId ? [row] : []));
    return text === undefined ? undefined : refusedRow(text, okfyMessage, own);
  };
  /** The given events and rules that may be what OKFy refused a page of the Host's for. */
  const ofRules = ({ conceptId, okfyMessage }: ZeroEffectWriteRefusal): ReturnType<typeof refusedGiven> =>
    factAtFault({ conceptId, okfyMessage } as ZeroEffectWriteRefusal) ? new Set() : refusedGiven(conceptId, factsText.get(conceptId) ?? '', okfyMessage, rulesPlaced);
  /** The pages that the given events and rules change, over `after`, the facts as they are with the given ones. What goes wrong here costs the facts nothing. */
  const rulesWrites = (given: GivenRules, after: Facts, options: NonNullable<Parameters<typeof writeRules>[2]>): ReturnType<typeof writeRules>['writes'] => {
    try {
      // Only what can be worked out together with what is there.
      const { given: kept, faults } = mendRules(given, after, Date.now(), options);
      const more = writeRules(kept, after, options);
      rulesPlaced = more.placed;
      const count = (rules: GivenRules): number => rules.events.length + rules.rules.length;
      console.log(`[bundle-memory] events: ${more.added} added, ${more.known} known already, ${more.removed} removed; rules: ${more.rulesAdded} added, ${more.rulesRemoved} removed; ${Math.max(0, count(given) - count(kept)) + more.unusable + more.rulesHeld} left out`);
      if (more.unchanged.length) console.warn(`[bundle-memory] rows of events to be put right by hand: ${more.unchanged.join('; ')}`.slice(0, 1000));
      if (faults.length) console.warn(`[bundle-memory] events and rules that are not written: ${faults.join('; ')}`.slice(0, 1000));
      return more.writes;
    } catch (err) {
      console.warn(`[bundle-memory] the given events and rules were not written: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
      return [];
    }
  };
  /** The writes that put the given rows on their pages, as those are on disk now. `leave`: pages that are not changed. */
  const factsWrites = (given: GivenFacts | undefined, leave: ReadonlySet<string>): ConfirmedReviewWrite[] => {
    const { facts } = coordinator;
    if (!facts || !given) return [];
    const root = coordinator.config.bundlePath;
    const there = coordinator.diskFacts();
    const pages = new Map(there.pages.map(({ id, text }) => [id, text]));
    // A page with a change that is not committed is somebody's at work: OKFy writes no such page.
    const still = new Set([...leave, ...coordinator.changedFacts()]);
    const options = { still, taken: (id: string): boolean => still.has(id) || lstatSync(join(root, `${id}.md`), { throwIfNoEntry: false }) !== undefined };
    const { writes, added, known, removed, unusable, placed } = writeFacts(given, there, facts.timeZone, options);
    const closed = there.pages.filter((one) => one.closed);
    if (closed.length) console.warn(`[bundle-memory] pages of facts that take no change: ${closed.slice(0, 5).map((one) => `${one.id} (${one.closed})`).join(', ')}${closed.length > 5 ? ` and ${closed.length - 5} more` : ''}`);
    console.log(`[bundle-memory] facts: ${added} added, ${known} known already, ${removed} removed, ${unusable} left out; ${writes.length} pages`);
    rulesPlaced = new Map();
    const made = new Map(writes.map((write) => [write.id, write]));
    for (const { id, mode, content } of given.rules ? rulesWrites(given.rules, withWrites(there, writes), options) : []) made.set(id, { id, mode: made.get(id)?.mode ?? mode, content });
    for (const { id, text } of there.rules) pages.set(id, text);
    factsPlaced = placed;
    factsText = new Map([...made.values()].map(({ id, content }) => [id, content]));
    return [...made.values()].map(({ id, mode, content }) => ({ path: id, mode, content, base: mode === 'create' ? 'absent' : digest(pages.get(id)!) }));
  };

  // Page structure of an ordinary or idle plan (notes-structure.ts): a notes/ create that continues another page
  // ("part 2", or "-2" beside the same ID without it) is refused; in an idle pass so is a new page linked neither
  // way within the plan. A page exists when this pass read it, a search returned it, or its file is on disk.
  const structureRefused = (updates: readonly ReadBeforeWriteUpdate[]): MemoryReviewFailure | null => {
    const exists = (id: string): boolean => {
      if (shownById.get(id)?.exists === true || seenQueryHitIds.has(id)) return true;
      try {
        return coordinator.store.conceptFileDigest(id) !== 'absent';
      } catch {
        return false;
      }
    };
    const continued = continuationCreate(updates, exists);
    if (continued >= 0) {
      return scopeRefused('continuation-page', 'Native Review refused plan: a notes/ create names a continuation of another page',
        { code: 'plan-continuation-page', vars: { page: updates[continued]!.path } });
    }
    const unlinked = native?.idleReview ? unlinkedCreate(updates) : -1;
    return unlinked < 0 ? null
      : scopeRefused('note-unlinked', 'Native Review refused plan: a notes/ page the idle plan creates is linked neither way',
          { code: 'plan-note-unlinked', vars: { page: updates[unlinked]!.path } });
  };

  // An idle delete rests on this pass's own complete read of the page, at the base it names; what replaces
  // it is a page this pass read or one its plan writes.
  const resolveDelete = (
    removal: ReadBeforeWriteDelete,
    updates: readonly ReadBeforeWriteUpdate[],
  ): { base: string } | MemoryReviewFailure => {
    if (!deleteAvailable) {
      return { ok: false, nativeFailureCode: 'plan-scope-refused', nativeFailureDetail: 'delete-unavailable',
        reason: 'Native Review refused plan: this pass cannot delete' };
    }
    const shown = shownById.get(removal.path);
    if (!shown || !shown.exists || !shown.sha256) {
      return pageRefused('plan-target-unread', removal.path, `Read-before-write required: note ${removal.path} must be read via okfy_show before deleting it`);
    }
    if (shown.truncated) {
      return pageRefused('plan-target-truncated', removal.path, `Read-before-write refused delete of truncated note ${removal.path}`,
        { key: 'plan-relocate-truncated' });
    }
    if (removal.baseSha256 !== shown.sha256) {
      return pageRefused('plan-base-mismatch', removal.path, `Read-before-write base version mismatch for delete of ${removal.path}`,
        { vars: { sha: shown.sha256 } });
    }
    if (sharedNote?.id === removal.path) {
      return { ok: false, nativeFailureCode: 'plan-scope-refused', nativeFailureDetail: 'delete-shared-note',
        reason: `Native Review refused delete of ${removal.path}: a pending generation names it` };
    }
    if (removal.replacedBy !== undefined && !updates.some((u) => u.path === removal.replacedBy) &&
        shownById.get(removal.replacedBy)?.exists !== true) {
      return pageRefused('plan-target-unread', removal.replacedBy,
        `Read-before-write required: ${removal.replacedBy}, which replaces ${removal.path}, must be read via okfy_show or written by this plan`);
    }
    return { base: shown.sha256 };
  };
  // The bases OKFy needs for a delete, read before the plan is journaled; a page that would still link to the
  // deleted one refuses the plan here, with nothing written.
  const deleteBasesOf = async (
    removal: ReadBeforeWriteDelete,
    base: string,
    updates: readonly ReadBeforeWriteUpdate[],
  ): Promise<{ bases: Record<string, string> } | MemoryReviewFailure> => {
    const memory = coordinator.reviewMemory;
    if (!memory?.deleteBases || !memory.remove) {
      return { ok: false, nativeFailureCode: 'plan-write-preflight-failed', reason: 'memory review cannot delete' };
    }
    try {
      // Notes the plan writes come before its deletes: their links are read again just before the delete. (The
      // timeline pages it folds come after them, and after the core writes.)
      const writtenFirst = new Set(updates.filter((u) => u.path.startsWith('notes/')).map((u) => u.path));
      return { bases: await memory.deleteBases(removal.path, base, removal.replacedBy, writtenFirst) };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return err instanceof OkfyDeleteRefusedError
        ? because({ ok: false, nativeFailureCode: 'plan-scope-refused', nativeFailureDetail: 'delete-linked', reason: `Native Review refused delete: ${reason}` },
            { code: 'plan-delete-linked', vars: { page: removal.path, links: reason } })
        : { ok: false, nativeFailureCode: 'plan-write-preflight-failed', reason: `Native Review could not read the links of ${removal.path}: ${reason}` };
    }
  };

  // An idle move rests on this pass's own complete read of the page, at the base it names, and on a read of
  // its new ID that found no page there.
  const resolveMove = (move: ReadBeforeWriteMove): { base: string } | MemoryReviewFailure => {
    if (!moveAvailable) {
      return { ok: false, nativeFailureCode: 'plan-scope-refused', nativeFailureDetail: 'move-unavailable',
        reason: 'Native Review refused plan: this pass cannot move' };
    }
    const shown = shownById.get(move.path);
    if (!shown || !shown.exists || !shown.sha256) {
      return pageRefused('plan-target-unread', move.path, `Read-before-write required: note ${move.path} must be read via okfy_show before moving it`);
    }
    if (shown.truncated) {
      return pageRefused('plan-target-truncated', move.path, `Read-before-write refused move of truncated note ${move.path}`,
        { key: 'plan-relocate-truncated' });
    }
    if (move.baseSha256 !== shown.sha256) {
      return pageRefused('plan-base-mismatch', move.path, `Read-before-write base version mismatch for move of ${move.path}`,
        { vars: { sha: shown.sha256 } });
    }
    if (sharedNote?.id === move.path) {
      return { ok: false, nativeFailureCode: 'plan-scope-refused', nativeFailureDetail: 'move-shared-note',
        reason: `Native Review refused move of ${move.path}: a pending generation names it` };
    }
    const target = shownById.get(move.destination);
    if (!target) {
      return pageRefused('plan-target-unread', move.destination,
        `Read-before-write required: ${move.destination}, the new ID of ${move.path}, must be read via okfy_show and found absent`);
    }
    let onDisk: string;
    try {
      onDisk = coordinator.store.conceptFileDigest(move.destination);
    } catch (err) {
      return { ok: false, nativeFailureCode: 'plan-write-preflight-failed',
        reason: `Read-before-write could not check ${move.destination} on disk: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (target.exists || seenQueryHitIds.has(move.destination) || onDisk !== 'absent') {
      return targetExists(move.destination, `Read-before-write refused move: ${move.destination} exists in bundle`);
    }
    return { base: shown.sha256 };
  };
  // The bases OKFy needs for a move, read before the plan is journaled; a page outside notes/ that links to
  // the moved one refuses the plan here, with nothing written.
  const moveBasesOf = async (
    move: ReadBeforeWriteMove,
    base: string,
    updates: readonly ReadBeforeWriteUpdate[],
  ): Promise<{ bases: Record<string, string> } | MemoryReviewFailure> => {
    const memory = coordinator.reviewMemory;
    if (!memory?.moveBases || !memory.move) {
      return { ok: false, nativeFailureCode: 'plan-write-preflight-failed', reason: 'memory review cannot move' };
    }
    try {
      // Notes the plan writes come before its moves: their links are read again just before the move. (The
      // timeline pages it folds come after them, and after the core writes.)
      const writtenFirst = new Set(updates.filter((u) => u.path.startsWith('notes/')).map((u) => u.path));
      return { bases: await memory.moveBases(move.path, base, move.destination, writtenFirst) };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return err instanceof OkfyMoveRefusedError
        ? because({ ok: false, nativeFailureCode: 'plan-scope-refused', nativeFailureDetail: 'move-linked', reason: `Native Review refused move: ${reason}` },
            { code: 'plan-move-linked', vars: { page: move.path, links: reason } })
        : { ok: false, nativeFailureCode: 'plan-write-preflight-failed', reason: `Native Review could not read the links of ${move.path}: ${reason}` };
    }
  };

  // v1IdleReview.fold: a timeline page a plan folds rests on this pass's own complete read of it, is not folded yet,
  // and is linked from a notes/ page outside the timeline that the same plan creates or updates (its content was
  // carried there). Its write is the page exactly as read with `folded: true`, at the base read.
  const resolveFold = (id: string, updates: readonly ReadBeforeWriteUpdate[]):
      { base: string; content: string } | MemoryReviewFailure => {
    const refused = (detail: 'fold-unread' | 'fold-folded' | 'fold-unlinked', reason: string, key = `plan-${detail}`): MemoryReviewFailure => because(
      { ok: false, nativeFailureCode: 'plan-scope-refused', nativeFailureDetail: detail, reason },
      { code: 'plan-fold-refused', key, vars: { page: id } });
    if (!foldAvailable) {
      return { ok: false, nativeFailureCode: 'plan-scope-refused', nativeFailureDetail: 'fold-unavailable',
        reason: 'Native Review refused plan: this pass cannot fold' };
    }
    const shown = shownById.get(id);
    if (!shown || !shown.exists || !shown.sha256 || shown.truncated || typeof shown.content !== 'string') {
      return refused('fold-unread', `Native Review refused fold of ${id}: it must be read in full via okfy_show in this pass`,
        shown?.truncated ? 'plan-fold-truncated' : undefined);
    }
    const content = foldTimelineText(shown.content);
    if (content === null) {
      return refused('fold-folded', `Native Review refused fold of ${id}: its frontmatter does not read as not folded`);
    }
    const carried = updates.some((u) => u.path.startsWith('notes/') && !u.path.startsWith('notes/timeline/') &&
      linkedConceptIds(u.path, u.content).includes(id));
    if (!carried) {
      return refused('fold-unlinked', `Native Review refused fold of ${id}: no notes/ page this plan writes links to it`);
    }
    return { base: shown.sha256, content };
  };

  // Idle splits (note-split.ts): a final decision of a pass whose task list names oversized pages splits one of them
  // or names why not, and changes none of them any other way. `record`: the line for the Host's log.
  const resolveSplit = (step: Extract<ReadBeforeWriteStep, { action: 'no_change' | 'plan' }>):
      { record: string | null } | MemoryReviewFailure => {
    if (toSplit.size === 0) return { record: null };
    const refused = (code: string, detail: PlanScopeRefusalDetail, reason: string, fault = ''): MemoryReviewFailure =>
      scopeRefused(detail, reason, { code, vars: { fault } });
    const updates = step.action === 'plan' ? step.updates : [];
    const changed = updates.filter((u) => toSplit.has(u.path));
    const deleted = step.action === 'plan' ? (step.deletes ?? []).filter((d) => toSplit.has(d.path)) : [];
    if (!splitAtomic) {
      if (changed.length > 0 || deleted.length > 0) {
        return refused('plan-split-unsupported', 'split-unsupported',
          'Native Review refused plan: a split needs whole-plan publication (gitPublication), which this memory store does not have');
      }
      return { record: `Oversized notes not split (${toSplit.size} listed): whole-plan publication (gitPublication) is off, ` +
        'so a split could be published in part.' };
    }
    const read = (u: ReadBeforeWriteUpdate): string | null =>
      u.patch || !shownById.get(u.path)?.provenanceCompacted ? wholeBefore(u) ?? null : null;
    const page = (u: ReadBeforeWriteUpdate) => ({ id: u.path, before: read(u), after: u.content });
    const fault = deleted.length > 0 ? `${deleted[0]!.path} is deleted, not split`
      : noteSplitFault(changed.map(page),
          // An update of a page not read in full takes no line: what it gains cannot be told from what it had.
          updates.filter((u) => u.path.startsWith('notes/') && !u.path.startsWith('notes/timeline/') &&
            (u.mode === 'create' || read(u) !== null)).map(page));
    if (fault !== null) {
      return refused('plan-split-refused', 'split-unsafe', `Native Review refused split: ${fault}`, fault);
    }
    if (changed.length > 0) return { record: null };
    const skipped = step.splitSkipped;
    if (skipped && toSplit.has(skipped.page)) return { record: `Not split: ${skipped.page}: ${skipped.reason}` };
    return refused('plan-split-missing', 'split-missing',
      'Native Review refused decision: no listed oversized page is split and no reason is given for one');
  };
  // The pages this kind of pass leaves to its record. Asked before anything else of a plan: a page it may not write
  // needs no read and no better patch first.
  const leftToRecord = (updates: readonly ReadBeforeWriteUpdate[]): MemoryReviewFailure | null => {
    const coreOnly = pressureRecord || native?.recordOnly === true;
    const note = coreOnly ? updates.find((update) => !update.path.startsWith('core/'))
      : gapRecord ? updates.find((update) => update.mode === 'create') : undefined;
    return note ? scopeRefused('path-outside-scope', `This Review leaves ${coreOnly ? 'topic' : 'new'} pages to its timeline record`,
      { code: 'plan-scope-refused', key: pressureRecord ? 'plan-core-only' : coreOnly ? 'plan-step1-core-only' : 'plan-gap-create',
        vars: { page: note.path } }) : null;
  };
  // One page of a plan that cannot be written does not lose the others: once no correction is left for it, it is taken out
  // of the plan, and what it was to say goes with "for_notes" onto the pass's timeline page, which so stays open for Idle
  // Review. False, and the whole plan is refused as before: the pass has no such page; the plan deletes, moves, folds or
  // splits pages; another page of it links to this one or gave lines to it; or the text would make the record too long to
  // be read whole. A text with a secret or an instruction in it, or one that holds the DNA, is named and not repeated.
  type PlanStep = Extract<ReadBeforeWriteStep, { action: 'plan' }>;
  let leftOut = false;
  const leaveOut = (step: PlanStep, refusal: ReviewRefusal | undefined): boolean => {
    if (!recordOpen || !refusal || step.deletes?.length || step.moves?.length || step.folded?.length) return false;
    const at = step.updates.map((update) => update.path).lastIndexOf(String(refusal.vars?.page));
    if (at < 0 || step.updates.some((update) => toSplit.has(update.path))) return false;
    const page = step.updates[at]!;
    const textOf = (update: ReadBeforeWriteUpdate): string => update.content || (update.patch ?? []).map((edit) => edit.new).join('\n');
    const linesOf = (text: string): string[] => conceptBody(text).split('\n').map((line) => line.trim()).filter(Boolean);
    const others = step.updates.filter((_, i) => i !== at);
    const lines = new Set(linesOf(textOf(page)));
    if (others.some((other) => {
      if (page.mode === 'create' && linkedConceptIds(other.path, textOf(other)).includes(page.path)) return true;
      const kept = new Set(linesOf(textOf(other)));
      const had = other.patch ? other.patch.map((edit) => edit.old).join('\n') : wholeBefore(other) ?? '';
      return linesOf(had).some((line) => !kept.has(line) && lines.has(line));
    })) return false;
    const present = new Set(linesOf(wholeBefore(page) ?? ''));
    const text = refusal.key === 'plan-core-embeds-dna' || refusal.unrepeatable ? ''
      : page.patch ? page.patch.map((edit) => edit.new).join('\n') : conceptBody(page.content).split('\n').filter((line) => !present.has(line.trim())).join('\n').trim();
    const forNotes = [...(step.forNotes !== undefined ? [step.forNotes] : []),
      p.text(text ? 'record.leftOut' : 'record.leftOutNoText', { page: page.path, code: refusal.code, text })].join('\n\n');
    if (forNotes.length > REVIEW_SHOW_FETCH_MAX_CHARS / 2) return false;
    step.updates.splice(at, 1);
    step.forNotes = forNotes;
    leftOut = true;
    console.warn(`[bundle-memory] Memory Review left one page out of its plan (${refusal.code}); its timeline page ` +
      (text ? 'keeps its text for Idle Review' : 'names it, without its text'));
    return true;
  };
  // What still stands against a plan once the pages it can do without are left out of it. `check`: the same check again.
  const unlessLeftOut = async (
    step: PlanStep, failure: MemoryReviewFailure, check: () => MemoryReviewFailure | null | Promise<MemoryReviewFailure | null>,
  ): Promise<MemoryReviewFailure | null> => {
    let standing: MemoryReviewFailure | null = failure;
    while (standing && leaveOut(step, mending.get(standing))) standing = await check();
    return standing;
  };
  // Every check of a plan's own text, for every kind of pass and in one order, before anything of it is written: what
  // may be written and folded, the sizes, the dates, the structure. Null: nothing to refuse.
  const planRefused = (step: PlanStep): MemoryReviewFailure | null => {
    const { updates } = step;
    const factsPage = factsPageRefused(step);
    if (factsPage) return factsPage;
    if (updates.length === 0 && (leftOut || (step.given && !step.deletes && !step.moves && !step.folded))) return null;
    const reserved = timelineReserved(updates);
    if (reserved) return reserved;
    for (const id of step.folded ?? []) {
      const resolved = resolveFold(id, updates);
      if ('ok' in resolved) return resolved;
    }
    const outside = late ? updates.find((update) => !update.path.startsWith('notes/')) : undefined;
    if (outside) {
      return scopeRefused('path-outside-scope', 'A late Memory Review writes notes/ only',
        { code: 'plan-scope-refused', key: 'plan-notes-only', vars: { page: outside.path } });
    }
    // Where no pin has the core snapshot drop a copy of the DNA, a DNA of a few words may stand in a page by chance.
    const copied = coordinator.store.dnaSha256 === undefined && dnaText.trim().length < 80 ? '' : dnaText;
    const scope = nativePlanScopeRefusal(updates, copied, late ? undefined : confirmedCore, planLimit,
      (step.deletes?.length ?? 0) + (step.moves?.length ?? 0));
    if (scope) return scopeRefused(scope.detail, scope.reason, { code: 'plan-scope-refused', ...scope.refusal });
    // A page already over the limit may shrink: its size is that of the whole page, as this pass read it or a patch found it.
    const oversized = oversizedNoteUpdates(updates, maxNoteBytes, (path) => {
      const before = wholeBefore(updates.find((update) => update.path === path)!);
      return before === undefined ? undefined : noteBytes(before);
    });
    if (oversized.length > 0) {
      const key = late ? 'plan-gap-note-too-large' : 'plan-note-too-large';
      const faults = oversized.map((index) => ({ key, vars: { page: updates[index]!.path, bytes: noteBytes(updates[index]!.content), maxNoteBytes: maxNoteBytes! } }));
      return scopeRefused('note-too-large',
        `Memory Review refused plan: over ${maxNoteBytes} bytes and not shorter than before: ${faults.map(({ vars }) => `${vars.page} (${vars.bytes})`).join(', ')}`,
        { code: 'plan-note-too-large', ...faults[0]!, ...(faults.length > 1 ? { also: faults.slice(1) } : {}) });
    }
    const dated = pageDateRefused(updates);
    if (dated) return dated;
    // No "part 2" of another page, and (idle) no new page that nothing links to.
    if (native) return structureRefused(updates);
    // A late update only adds: the text this pass read stays in the new one word for word (a patch: each "old" in its
    // "new"). So a late Review cannot put what the old stretch said over a later statement, whatever it decided.
    const rewrites = updates.find((update) => {
      if (!late || update.mode !== 'update') return false;
      if (update.patch) return update.patch.some((edit) => !edit.new.includes(edit.old));
      const shown = shownById.get(update.path);
      const body = shown?.exists && typeof shown.content === 'string' ? conceptBody(shown.content) : '';
      return body !== '' && !update.content.includes(body);
    });
    return rewrites ? scopeRefused('update-drops-text',
      'A late Memory Review update must keep the present body of the note word for word and only add to it',
      { code: 'update-drops-text', vars: { page: rewrites.path } }) : null;
  };
  // The base of every update, delete and move of a plan, as the write itself will check them again.
  const targetsRefused = async (step: Extract<ReadBeforeWriteStep, { action: 'plan' }>): Promise<MemoryReviewFailure | null> => {
    for (const update of step.updates) {
      const resolved = resolveBase(update);
      if ('ok' in resolved) return resolved;
    }
    for (const move of step.moves ?? []) {
      const resolved = resolveMove(move);
      if ('ok' in resolved) return resolved;
      const bases = await moveBasesOf(move, resolved.base, step.updates);
      if ('ok' in bases) return bases;
    }
    for (const removal of step.deletes ?? []) {
      const resolved = resolveDelete(removal, step.updates);
      if ('ok' in resolved) return resolved;
      const bases = await deleteBasesOf(removal, resolved.base, step.updates);
      if ('ok' in bases) return bases;
    }
    return null;
  };
  // A pass that changes no topic page (a Pressure Review with its record, step 1 of an Idle Review) can repeat none: nothing
  // it decides needs a search first.
  const searched = (): boolean => queries.length > 0 || pressureRecord || native?.recordOnly === true;
  const searchRequired = (code: 'plan-search-required' | 'candidate-search-required'): MemoryReviewFailure => because({
    ok: false,
    ...(native ? { nativeFailureCode: code } : {}),
    ...lateCode(code),
    reason: code === 'plan-search-required'
      ? 'Read-before-write required: must search existing notes via okfy_query before writing'
      : 'Read-before-write required: candidate durable facts were identified without searching existing notes via okfy_query',
  }, { code });
  /** Step 2 writes no record of its own, so why it split no listed page is said in the Host's log. */
  const saySplit = (record: string | null): void => {
    if (record !== null) console.log(`[bundle-memory] Idle Review, step 2: ${record}`);
  };

  const executePlan = async (
    updates: readonly ReadBeforeWriteUpdate[],
    zeroEffectRefusal: { value?: ZeroEffectWriteRefusal },
    page: ConfirmedReviewWrite | null = null,
    deletes: readonly ReadBeforeWriteDelete[] = [],
    moves: readonly ReadBeforeWriteMove[] = [],
    folded: readonly string[] = [],
    given?: GivenFacts,
    leaveFacts: ReadonlySet<string> = new Set(),
  ): Promise<MemoryReviewOutcome | MemoryReviewFailure> => {
    // Every kind of pass: no write of a plan is sent when one of its updates is a Host timeline page or has its type.
    // (The pass's own page comes from the Host as `page`, its folds as `folded`; neither is an update.)
    const reserved = timelineReserved(updates);
    if (reserved) return reserved;
    // A plan with no update of its own carries only the Host's timeline page: no search is needed for it.
    // Nor for facts: what a row says again is found by the Host.
    const pageOnly = updates.length === 0 && deletes.length === 0 && moves.length === 0 && folded.length === 0;
    // Host Read-Before-Write enforcement: never allow a blind write without search/read.
    if (!searched() && !pageOnly) return searchRequired('plan-search-required');

    // Every update is validated against this pass's own reads before the first
    // write is dispatched; one refusal refuses the whole plan with no effect.
    const writes: ConfirmedReviewWrite[] = [];
    for (const update of updates) {
      const resolved = resolveBase(update);
      // The same object, not a copy: what may be done about it is kept by it (`mending`).
      if ('ok' in resolved) return resolved.lateFailureCode === undefined ? Object.assign(resolved, lateCode('plan-target-refused')) : resolved;
      writes.push({ path: update.path, mode: update.mode, content: update.content, base: resolved.base });
    }
    try {
      writes.push(...factsWrites(given, leaveFacts));
    } catch (err) {
      // Whatever is wrong with the pages of facts, the memory goes on without them.
      console.error(`[bundle-memory] the facts of a Review are not written: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500));
    }
    if (deletes.length > 0 || moves.length > 0 || folded.length > 0) {
      // The folds go last, after every other write of the plan, its core writes included: a timeline page is marked
      // folded only once everything the plan carried out of it (into topic pages, or a rule into core)
      // is confirmed, so a pass that stops before that leaves the page unfolded for a later pass. Each is written
      // at the base this pass read, unless a move or delete of this plan rewrote its links first: then it is read
      // again just before its dispatch (applyConfirmedReviewWrites).
      const folds: ConfirmedReviewWrite[] = [];
      for (const id of folded) {
        const resolved = resolveFold(id, updates);
        if ('ok' in resolved) return resolved;
        folds.push({ path: id, mode: 'fold', content: resolved.content, base: resolved.base });
      }
      // The moves and deletes go after the plan's notes writes (what replaces a page is written before it goes,
      // and a page that links to it can drop the link first) and before its core writes, so that a refused move
      // or delete leaves only notes behind. The moves go first: a delete then reads the links as they are moved.
      const relocations: ConfirmedReviewWrite[] = [];
      for (const move of moves) {
        const resolved = resolveMove(move);
        if ('ok' in resolved) return resolved;
        const bases = await moveBasesOf(move, resolved.base, updates);
        if ('ok' in bases) return bases;
        relocations.push({
          path: move.path, mode: 'move', content: '', base: resolved.base, bases: bases.bases, destination: move.destination,
        });
      }
      const removals: ConfirmedReviewWrite[] = [];
      for (const removal of deletes) {
        const resolved = resolveDelete(removal, updates);
        if ('ok' in resolved) return resolved;
        const bases = await deleteBasesOf(removal, resolved.base, updates);
        if ('ok' in bases) return bases;
        removals.push({
          path: removal.path, mode: 'delete', content: '', base: resolved.base, bases: bases.bases,
          ...(removal.replacedBy !== undefined ? { replacedBy: removal.replacedBy } : {}),
        });
      }
      // A plan that folds, moves or deletes: its notes writes in their order, then its moves, then its deletes, then
      // its core writes, then its folds (and the pass's own timeline page after them all).
      const notesFirst = writes.filter((w) => !w.path.startsWith('core/'));
      const coreWrites = writes.filter((w) => w.path.startsWith('core/'));
      writes.splice(0, writes.length, ...notesFirst, ...relocations, ...removals, ...coreWrites, ...folds);
    }
    let keptPage: string | undefined;
    if (page) {
      const admitted = admitTimelinePage(page);
      if ('ok' in admitted) return admitted;
      if ('write' in admitted) writes.push(admitted.write);
      else keptPage = admitted.kept;
    }

    const finalDna = coordinator.refreshAndVerifyDna();
    if (!finalDna.ok) {
      return {
        ok: false,
        ...(native ? { nativeFailureCode: 'dna-unavailable' as const, nativeFailureDetail: dnaUnavailableDetail(finalDna.code) } : {}),
        ...lateCode('dna-unavailable'),
        reason: `Memory Review blocked: verified DNA unavailable (${finalDna.reason})`,
      };
    }

    if (options.revalidateBeforeWrite) {
      const preWrite = options.revalidateBeforeWrite(maxSafeSequence, sourceDigest, writes[0]?.path);
      if (!preWrite.ok) {
        return revalidationRefused(preWrite, native !== undefined);
      }
    }

    if (writes.length === 0) {
      // Only the Host's page, which an earlier attempt already wrote for this source, or facts that are on their pages
      // already: nothing to write; the pass is credited as a no_change, on the page that stands.
      return {
        ok: true,
        reviewedThroughSequence: maxSafeSequence,
        pendingGeneration: coordinator.getPendingGeneration(),
        reviewedCount: reviewableMessages.length,
        gitCommit: null,
        confirmedWrites: { notesCreated: 0, notesUpdated: 0, coreCreated: 0, coreUpdated: 0 },
        ...(keptPage !== undefined ? { timelinePageKept: keptPage } : {}),
      };
    }

    // Derive evidence strictly from actual admitted Chronicle rows and verified okfy_show reads the model saw.
    const provenance = buildDetailedTranscriptProvenance(reviewableMessages);
    const inspectedNotes = [...seenById.values()]
      .filter((rec): rec is ReviewShowResult & { sha256: string } => rec.exists && typeof rec.sha256 === 'string')
      .sort((a, b) => a.id.localeCompare(b.id));
    for (const rec of inspectedNotes) {
      provenance.push({ sourceType: 'bundle-note', id: `${rec.id}@${rec.sha256}` });
    }

    const applied = await applyConfirmedReviewWrites({
      zeroEffectRefusal,
      coordinator,
      options,
      dnaText,
      currentGen,
      pending,
      sharedNote,
      maxSafeSequence,
      sourceDigest,
      reviewedCount: reviewableMessages.length,
      writes,
      provenance,
    });
    if (keptPage !== undefined && zeroEffectRefusal.value) zeroEffectRefusal.value.timelineLanded = true;
    // The page is confirmed with the plan's other writes or the plan is not credited at all.
    if (!applied.ok) return applied;
    const entry = page && keptPage === undefined ? timelinePages.get(page)?.entry : undefined;
    return { ...applied, ...(entry !== undefined ? { timelineEntry: entry } : {}), ...(keptPage !== undefined ? { timelinePageKept: keptPage } : {}) };
  };

  // The store refused the words of the pass's own timeline page and no correction is left for it. It does not say which
  // words, so the page is tried without what they left for the topic pages, then without the record, then without both,
  // and points at the stored conversation for what is not there. Without the record the outcome has none and no summary,
  // so the stretch still owes it, and the Host takes it from the conversation again (record-recovery.ts).
  const withoutItsWords = (step: FinalStep, page: ConfirmedReviewWrite | null, refusal: ZeroEffectWriteRefusal | undefined): boolean => {
    if (!page || !refusal || refusal.conceptId !== page.path || !refusedForItsText(refusal)) return false;
    const notes = step.forNotes !== undefined;
    const next = unsaid === null && notes ? 'notes' : unsaid === null || unsaid === 'notes' ? 'record' : unsaid === 'record' && notes ? 'all' : null;
    if (next === null) return false;
    unsaid = next;
    if (next === 'record') {
      step.summary = '';
      delete step.handoff;
    }
    console.warn(`[bundle-memory] the memory store refused the words of a timeline record (${okfyRefusalDetail(refusal.okfyCode)}); ` +
      (next === 'notes' ? 'the Host writes that page without what it left for the topic pages'
        : `the Host writes that page without ${next === 'all' ? 'any of them' : 'the record'}, and the record is owed`));
    return true;
  };
  // Write a final decision with the pass's own page, and go on past a refusal of one page of it with nothing written:
  // a correction where the resident can mend it (`corrected`), or else the plan without that page or its words. A refusal
  // of the plan as a whole is tried once more.
  type FinalStep = Extract<ReadBeforeWriteStep, { action: 'no_change' | 'plan' }>;
  const settle = async (
    step: FinalStep, ownPage: ConfirmedReviewWrite | null, round: number, responseText: string,
  ): Promise<MemoryReviewOutcome | MemoryReviewFailure | 'corrected'> => {
    const plan = step.action === 'plan' ? step : undefined;
    let page = ownPage;
    let again = true;
    /** Pages of facts that stand at another version than Git's, as while a person edits one: the rows go beside them. */
    const leaveFacts = new Set<string>();
    let factsAgain = true;
    let factsLeftOut = 0;
    let rulesLeftOut = 0;
    for (;;) {
      const refusal: { value?: ZeroEffectWriteRefusal } = {};
      const applied = await executePlan(plan?.updates ?? [], refusal, page, plan?.deletes ?? [], plan?.moves ?? [], plan?.folded ?? [], step.given, leaveFacts);
      if (applied.ok || applied.writeOutcome !== undefined) return applied;
      const ofFacts = step.given && refusal.value && coordinator.isFactsPage(refusal.value.conceptId) ? refusal.value : undefined;
      // The row of this reply that the store named the line of: it alone is at fault, whatever page it went to.
      const atFault = ofFacts && refusedForItsText(ofFacts) ? factAtFault(ofFacts) : undefined;
      if (ofFacts && refusedForItsText(ofFacts) && ofFacts.conceptId === FACTS_NAMES_PAGE) {
        console.warn(`[bundle-memory] the memory store refused the names of facts (${okfyRefusalDetail(ofFacts.okfyCode)}); the rest is written without them`);
        step.given = { ...step.given!, names: [] };
        leaveFacts.add(FACTS_NAMES_PAGE);
        continue;
      }
      // A page that was there already: what is wrong with it may be a person's, and its rows may go beside it. Where they are
      // at fault themselves, the store says so of the new page.
      const rulesAtFault = ofFacts && refusedForItsText(ofFacts) && step.given!.rules ? ofRules(ofFacts) : new Set<never>();
      const standing = ofFacts !== undefined && !atFault && !ofFacts.wholePlan && ofFacts.baseSha256 !== 'absent' && !leaveFacts.has(ofFacts.conceptId);
      if (ofFacts && rulesAtFault.size && !(standing && refusedLine(factsText.get(ofFacts.conceptId) ?? '', ofFacts.okfyMessage) === undefined)) {
        if (correct(mendableWrite(ofFacts, page?.path) ?? undefined, responseText)) return 'corrected';
        // Without them the page may hold all the rest.
        console.warn(`[bundle-memory] the memory store refused ${rulesAtFault.size} given events or rules for ${ofFacts.conceptId} (${okfyRefusalDetail(ofFacts.okfyCode)}); the rest is written without them`);
        rulesLeftOut += rulesAtFault.size;
        const rules = rulesLeftOut > MAX_FACTS_LEFT ? undefined : withoutGiven(step.given!.rules!, rulesAtFault);
        if (rules) step.given!.rules = rules; else delete step.given!.rules;
        continue;
      }
      if (standing && refusedForItsText(ofFacts)) {
        console.warn(`[bundle-memory] the memory store takes no change of ${ofFacts.conceptId} (${okfyRefusalDetail(ofFacts.okfyCode)}): the rows go beside it`);
        leaveFacts.add(ofFacts.conceptId);
        continue;
      }
      if (refusal.value) {
        // An explicit OKFy refusal before any effect, of a kind the resident
        // can mend in its own text, gets a correction: the
        // replacement is a new decision, checked again in full, and its writes
        // are new operations.
        const corrected = correct(mendableWrite(refusal.value, page?.path) ?? undefined, responseText);
        if (native && coordinator.nativeRoundDiagnosticsEnabled) {
          coordinator.recordNativeReviewRoundDiagnostic(
            nativeWriteRefusalDiagnosticLine(round, refusal.value.okfyCode, refusal.value.okfyMessage, corrected));
        }
        if (corrected) return 'corrected';
        // The plan itself was refused (the branch moved, a merge under way, a failed clone): the same plan once more, on
        // what is there now and with every check anew, before the pass is given up. No page is at fault, so none is left out.
        if (again && !refusal.value.timelineLanded && refusal.value.okfyCode !== undefined &&
            refusal.value.okfyCode !== 'E_WRITE_BASE_MOVED' && !refusedForItsText(refusal.value)) {
          again = false;
          continue;
        }
      }
      if (ofFacts && !refusedForItsText(ofFacts) && (factsAgain || standing)) {
        // Nothing against the rows: the Host makes the pages again from what is there now, then without the page that does not hold
        // still, and after some of these beside every page there is. A row that is to go needs its page, so then one by one.
        if (!factsAgain) leaveFacts.add(ofFacts.conceptId);
        if (leaveFacts.size >= MAX_FACTS_LEFT && !step.given!.facts.some(({ remove }) => remove)) for (const { id } of coordinator.diskFacts().pages) if (id !== FACTS_NAMES_PAGE) leaveFacts.add(id);
        factsAgain = false;
        continue;
      }
      if (ofFacts && refusedForItsText(ofFacts)) {
        // The store does not take the words of a row: the rest of the decision is written without it, or, where nothing says
        // which row it is, without the facts of that page.
        console.warn(`[bundle-memory] the memory store refused ${atFault ? 'a fact' : 'the facts'} for ${ofFacts.conceptId} (${okfyRefusalDetail(ofFacts.okfyCode)}); the rest is written without ${atFault ? 'it' : 'them'}`);
        const alone = atFault && ++factsLeftOut <= MAX_FACTS_LEFT ? atFault : undefined;
        const facts = step.given!.facts.filter((row) => (alone ? row !== alone : factsPlaced.get(row) !== ofFacts.conceptId));
        if (facts.length < step.given!.facts.length) step.given = { ...step.given!, facts };
        else delete step.given;
        continue;
      }
      if (!withoutItsWords(step, page, refusal.value) && !(plan && leaveOut(plan, mending.get(applied) ?? unwritten(refusal.value)))) {
        // Late: a write OKFy refused with nothing landed has no code of its own.
        return refusal.value && applied.revalidationCode === undefined &&
          applied.lateFailureCode === undefined ? { ...applied, ...lateCode('write-refused') } : applied;
      }
      ({ page } = timelinePage(step));
    }
  };

  // Native: a failed round may be sent again, unless the pass is a pilot's or promises that a round which reached
  // its transport is not sent again (v1SnapshotBeside, deferredRound). Counted: the failed sends of the round now
  // tried, and the resends of the whole pass (PRIVATE_ROUND_MAX_RESENDS).
  const retrySettings = native && !native.pilotItinerary && !native.deferredRound
    ? privateRoundRetrySettings(coordinator.reviewRetry) : null;
  let roundSends = { round: 0, failed: 0 };
  let resends = 0;
  // The failure a resend answers, until that resend's stream reaches its consumer.
  let resentFailure: unknown;
  // A round was answered: what it took, and what of the reply goes back. A reply that was cut short carries nothing.
  const roundAnswered = (content: readonly ContentBlock[], usage: NormalizedResponse['details']['usage'] | undefined, whole: boolean): void => {
    const taken = progress.taken ??= { rounds: 0, inputTokens: 0, cachedTokens: 0, cacheWrittenTokens: 0, outputTokens: 0,
      ...(carryReasoning ? { reasoning: 0 } : {}) };
    taken.rounds++;
    // membrane's input is without what was read from the cache or written to it.
    taken.inputTokens += (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0) + (usage?.cacheCreationTokens ?? 0);
    taken.cachedTokens += usage?.cacheReadTokens ?? 0;
    taken.cacheWrittenTokens += usage?.cacheCreationTokens ?? 0;
    taken.outputTokens += usage?.outputTokens ?? 0;
    if (taken.reasoning !== undefined && carriesReasoning()) taken.reasoning++;
    carriedReply = carryReasoning && whole ? replyWithReasoning(content) : null;
  };
  rounds:
  for (let round = 1; ; round++) {
    progress.round = round;
    // v1Snapshot: a round is sent only while no ordinary turn is alive. Every check of the round is made
    // after this wait, and nothing is awaited between them and the send.
    if (native?.beforeRound) await native.beforeRound();
    const halted = coordinator.getUnreconciledWrite();
    if (halted) {
      return {
        ok: false,
        reason:
          `Memory Review stopped: ambiguous OKFy write outcome for ${halted.conceptId}` +
          `${halted.operationId ? ` (op=${halted.operationId})` : ''}; ` +
          `reconcile bundle before restart`,
        writeOutcome: 'unknown',
        conceptId: halted.conceptId,
        ...(halted.operationId ? { operationId: halted.operationId } : {}),
      };
    }
    if (coordinator.isStopped()) {
      return { ok: false, reason: 'Bundle memory module stopped during Review', withdrawn: true };
    }
    const roundDna = coordinator.refreshAndVerifyDna();
    if (!roundDna.ok) {
      return {
        ok: false,
        ...(native ? { nativeFailureCode: 'dna-unavailable' as const, nativeFailureDetail: dnaUnavailableDetail(roundDna.code) } : {}),
        ...lateCode('dna-unavailable'),
        reason: `Memory Review blocked: verified DNA unavailable (${roundDna.reason})`,
      };
    }
    // The native pass also checks before its first round: the ordinary
    // resident has priority over every inference the pass would start.
    if ((round > 1 || native) && options.revalidateBeforeRead) {
      const canContinue = options.revalidateBeforeRead(maxSafeSequence, sourceDigest);
      if (!canContinue.ok) {
        return {
          ok: false,
          ...(native ? {
            nativeFailureCode: 'revalidation-refused' as const,
            ...(canContinue.code ? { nativeFailureDetail: canContinue.code } : {}),
          } : {}),
          reason: canContinue.reason ?? 'Memory Review became stale before next read-before-write round',
          ...(canContinue.withdrawn ? { withdrawn: true } : {}), ...(canContinue.code ? { revalidationCode: canContinue.code } : {}),
        };
      }
    }

    // Native: the tail as sent (joinHostRuns: a fold's note joins the opening prompt; unchanged without a fold).
    const sentTail = (): NormalizedMessage[] => joinHostRuns(conversation, hostParticipant);
    if (!native) roundPack = coordinator.pack();
    const request = requestOver(conversation);

    // Every round: the actual assembled request (prefix, suffix and every
    // lookup result so far) plus the output reserve, against the ceiling.
    const requestTokens = bound ? bound.estimate(request) : 0;
    const totalTokens = requestTokens + (bound?.outputReserveTokens ?? 0);
    if (bound) {
      if (totalTokens > bound.ceilingTokens && dropReasoning()) {
        round--;
        continue rounds;
      }
      // nativeReview.compaction: past the trigger, fold the older rounds (once a round), then make every check of the round again, folded or not: the fold awaited a
      // model call, and nothing may be awaited between the checks and the send.
      if (
        compaction && lastFoldRound !== round &&
        (foldNext || totalTokens > foldTrigger(compaction.triggerFraction))
      ) {
        const keeps = foldPlan('ceiling', round, totalTokens);
        const makesRoom = foldNext;
        foldNext = false;
        if (keeps.length > 0) {
          // The fold would take the carried reasoning too: it goes first, and the rounds are folded where that is not enough.
          if (makesRoom || !dropReasoning()) await foldTail('ceiling', round, totalTokens, keeps);
          round--;
          continue rounds;
        }
      }
      // Late: not sent. The opening message is never shortened to fit, so a first round over the ceiling ends here too.
      if (late && totalTokens > bound.ceilingTokens) {
        return {
          ok: false,
          ...lateCode(round === 1 ? 'source-over-ceiling' : 'round-exceeds-ceiling'),
          reason: `Late Memory Review stopped before round ${round}: assembled request ~${requestTokens} tokens + output reserve ` +
            `${bound.outputReserveTokens} exceeds the ceiling ${bound.ceilingTokens} of its route; nothing written or credited`,
        };
      }
    }
    if (native) {
      const figures = {
        round,
        requestTokens,
        outputReserveTokens: native.outputReserveTokens,
        ceilingTokens: native.ceiling.ceilingTokens,
        configuredLimitTokens: native.ceiling.configuredLimitTokens,
        reviewedThroughSequence: options.reviewedThroughSequence,
        readCallsUsed,
      };
      // agent.mayPassHardLimit: what no fold makes smaller is sent all the same, up to the model's limit, or the Review could not end.
      if (totalTokens > Math.max(native.ceiling.ceilingTokens, native.ceiling.pastTokens ?? 0)) {
        const reason =
          `Native Memory Review stopped before round ${round}: assembled request ~${requestTokens} tokens + ` +
          `output reserve ${native.outputReserveTokens} exceeds the Review ceiling ${native.ceiling.ceilingTokens} ` +
          `(configured limit ${native.ceiling.configuredLimitTokens}${native.ceiling.overrideActive ? ', Review-only override' : ''}); ` +
          `nothing written or credited; raw history, input and reviewed frontier ${options.reviewedThroughSequence} preserved`;
        coordinator.notice(NATIVE_REVIEW_BUDGET_ALERT_KIND, reason, { code: 'round-exceeds-ceiling', ...figures });
        return { ok: false, reason, nativeBudgetStop: true };
      }
      if (totalTokens > native.ceiling.configuredLimitTokens && !overLimitWarned) {
        overLimitWarned = true;
        coordinator.notice(
          NATIVE_REVIEW_OVER_LIMIT_ALERT_KIND,
          native.ceiling.pastTokens !== undefined
            ? `Native Memory Review round ${round} goes past the hard context limit ${native.ceiling.configuredLimitTokens} (~${totalTokens} tokens ` +
              `with its reply), as the recipe allows: the Review could not end under it. The model takes ${native.ceiling.pastTokens}.`
            : `Native Memory Review round ${round} crosses the configured context limit ` +
              `${native.ceiling.configuredLimitTokens} (~${totalTokens} tokens with output reserve) under the ` +
              `Review-only ceiling ${native.ceiling.ceilingTokens} (local operator maximum; a provider may still ` +
              `refuse). Ordinary turns keep the configured limit.`,
          figures,
        );
      }
    }

    let responseText = '';
    let content: ContentBlock[] = [];
    carriedReply = null;
    // v1SnapshotBeside: whether this round's stream was handed to its consumer (so it was opened).
    let handedOver = false;
    // Opt-in local diagnostic (CONNECTOME_NATIVE_REVIEW_OUTCOME=1): what this
    // round showed its reader, written once with how the round ended.
    let observed: PrivateRoundObservation | undefined;
    const diagnose = native && coordinator.nativeRoundDiagnosticsEnabled
      ? (outcome: string) => coordinator.recordNativeReviewRoundDiagnostic(nativeReviewRoundDiagnosticLine(round, outcome, observed))
      : () => {};
    try {
      let names: string[] | null = null;
      if (native) {
        // The budgeted request above is exactly what this round sends: the
        // frozen base plus the same private tail.
        const observe = coordinator.nativeRoundDiagnosticsEnabled ? (o: PrivateRoundObservation) => { observed = o; } : undefined;
        const tail = sentTail();
        const result = await native.sendRound(tail, (stream) => {
          handedOver = true;
          // The resend reached its transport: from here the round ends by its own outcome, not the earlier one.
          resentFailure = undefined;
          return consumePrivateRound(stream, `native-review round ${round}`, observe ? { observe } : {});
        });
        content = result.kind === 'response' ? result.content : [];
        if (result.kind === 'response') roundAnswered(content, result.usage, true);
        // A failed tool result sent with membrane's error line stays altered
        // unless the report's call ids match this round's own messages.
        const roundFidelity = result.kind === 'response'
          ? admitUnusedReasoning(admitErrorMarks(result.fidelity, [...native.prefix.messages, ...tail]), native.prefix.messages.length)
          : undefined;
        priorFidelity = passFidelity;
        passFidelity =
          passFidelity && roundFidelity && roundFidelity.established && passFidelity.established
            ? { established: true, altered: [...passFidelity.altered, ...roundFidelity.altered] }
            : undefined;
        if (result.kind === 'tool-use') names = result.toolNames;
      } else {
        const response = late?.signal
          ? await options.membrane.complete(request, { signal: late.signal })
          : await options.membrane.complete(request);
        content = response.content;
        roundAnswered(content, response.details?.usage, response.stopReason === 'end_turn');
      }
      markSeen();
      if (native && !names && hasNativeToolUse(content)) {
        names = content
          .filter((b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use')
          .map((b) => (typeof b.name === 'string' ? b.name.slice(0, 64) : 'unknown'))
          .slice(0, 4);
      }
      if (names) {
        diagnose('tool-call-refused');
        if (correct({ code: 'tool-call-refused' }, null)) {
          // The cancelled round carries nothing forward (no reply, no read):
          // its unknown fidelity cannot reach what a later answer rests on.
          passFidelity = priorFidelity;
          continue rounds;
        }
        return {
          ok: false,
          nativeFailureCode: 'tool-refused',
          reason:
            `Native Memory Review refused a native tool call (${names.join(', ')}); nothing was dispatched, ` +
            'written or credited',
        };
      }
      responseText = replyText(content);
    } catch (caught) {
      let err = caught;
      // v1SnapshotBeside: the framework refused this round at admission, before its opener was called, so
      // nothing of it was sent. The same round is tried again after a wait, and the loop makes every
      // check of the round again before it sends (the stop, the DNA, the priority, the cut, the ceiling).
      // No other failure of a send comes here: under deferredRound a round that reached its transport is not
      // sent again, whatever its failure (the provider-failure retry below is off).
      // Two witnesses, both needed: the framework's typed refusal, and the Host's own account that the
      // round's stream was never handed to its consumer.
      const deferral = native?.deferredRound && !handedOver ? privateRoundDeferral(err) : null;
      if (deferral && native?.deferredRound && await native.deferredRound(deferral)) {
        round--;
        continue rounds;
      }
      // A retry the framework did not let through (a provider wait or host hold the failure itself armed): nothing
      // was sent, and the pass ends as that failure would have ended it.
      if (resentFailure !== undefined) err = resentFailure;
      if (err instanceof CompressionWithdrawn) {
        diagnose('withdrawn');
        return {
          ok: false,
          reason: err.message,
          withdrawn: true,
          withdrawnError: err,
        };
      }
      const stage = native ? privateRoundFailureStage(err) : undefined;
      const cause = native ? privateRoundFailureCause(err) : undefined;
      // nativeReview.compaction: a round the provider refused as too long for the model generated nothing;
      // it is folded and sent again, once a pass, after every check of the round is made again. A second refusal
      // ends the pass, though fewer rounds could still be kept.
      if (
        bound && compaction && !contextRetryUsed && !late?.signal?.aborted &&
        (cause === 'classified-context-length' || compaction.isContextLengthRefusal(err))
      ) {
        contextRetryUsed = true;
        const refusedTokens = bound.estimate(request) + bound.outputReserveTokens;
        // The first request holds no round that a fold could take: the window itself is too long for the provider.
        if (conversation.length === 1) {
          if (late) lateRefusedTokens = refusedTokens;
          diagnose('context-length-window');
          const overParts = await overShortened(refusedTokens);
          if (overParts) return overParts;
        }
        if (await foldTail('context-length', round, refusedTokens, foldPlan('context-length', round, refusedTokens))) {
          diagnose('context-length-folded');
          round--;
          continue rounds;
        }
      }
      // nativeReview.carryReasoning: the provider refused the request itself (nothing was generated), and it held reasoning.
      // Sent once more without it. Only fixed words are said: a provider may quote the reasoning in its refusal.
      if (!late?.signal?.aborted && requestRefused(err) && dropReasoning()) {
        carryReasoning = false;
        console.warn(`[bundle-memory] private Review round ${round}: the provider refused the request with the reasoning of earlier rounds; ` +
          'sent again without it, and this Review carries none from here on');
        diagnose('reasoning-refused');
        round--;
        continue rounds;
      }
      // A native tool call the private Messages reader refused at its block
      // start (its fixed `client-tool-call` code, nothing of the block handed
      // on: no name, id or input; the call is not sent again). Like a tool
      // call membrane cancelled above, nothing was dispatched, read, written
      // or credited, so it takes a correction while a round is
      // left. Only that exact reader cause qualifies: every other failure
      // (provider, transport, deadline, a cancelled stream) still ends the
      // pass, and the next round's own checks (stop, hold, priority, fence,
      // DNA, ceiling) run before anything is sent again.
      if (native && cause === READER_TOOL_CALL_CAUSE && stage === READER_TOOL_CALL_CAUSE &&
          correct({ code: 'tool-call-refused' }, null)) {
        // The refused round carries nothing forward: no fidelity was folded
        // in (the round threw before it). The model had its request, though.
        markSeen();
        diagnose('tool-call-refused');
        continue rounds;
      }
      if (stage) diagnose(stage);
      // Native: a transient provider failure of this round's send. Nothing came of it (no reply, read or write),
      // so the same round, and it alone, is sent again after membrane's wait, while membrane's policy and the
      // pass's PRIVATE_ROUND_MAX_RESENDS allow. The loop makes every check of the round again before it sends (the stop, the DNA, the priority, the ceiling).
      if (retrySettings && handedOver && resends < PRIVATE_ROUND_MAX_RESENDS) {
        if (roundSends.round !== round) roundSends = { round, failed: 0 };
        const delayMs = privateRoundRetryDelay(err, ++roundSends.failed, retrySettings);
        if (delayMs !== null) {
          console.warn(`[bundle-memory] private Review round ${round} failed (${stage}); sent again in ${Math.round(delayMs)}ms`);
          resentFailure = err;
          resends++;
          await waitForResend(delayMs, () => coordinator.isStopped() || native?.hold?.signal.aborted === true);
          round--;
          continue rounds;
        }
      }
      return {
        ok: false,
        ...(native ? {
          nativeFailureCode: err instanceof NativeReviewRoundRefusal ? err.code : 'round-failed',
          nativeFailureDetail: stage,
          ...(cause !== undefined ? { nativeFailureCause: cause } : {}),
        } : {}),
        // A late pass: the request itself failed (provider, transport), nothing was decided. Not a request
        // the Host itself ended for the resident.
        ...(late && !late.signal?.aborted ? { revalidationCode: 'late-request-failed' } : {}),
        ...(lateRefusedTokens !== undefined ? { lateRefusedTokens } : {}),
        reason: `Memory Review model call failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const postDna = coordinator.refreshAndVerifyDna();
    if (!postDna.ok) {
      return {
        ok: false,
        ...(native ? { nativeFailureCode: 'dna-unavailable' as const, nativeFailureDetail: dnaUnavailableDetail(postDna.code) } : {}),
        ...lateCode('dna-unavailable'),
        reason: `Memory Review blocked: verified DNA unavailable (${postDna.reason})`,
      };
    }

    // A reply with no text at all (none, or only its own reasoning) is an
    // unusable round, not a decision to parse; it is answered like one.
    if ((native || late) && responseText === '') {
      const detail = content.some((b) => b?.type === 'thinking' || b?.type === 'redacted_thinking') ? 'thinking-only' : 'no-text';
      diagnose(`reply-empty-${detail}`);
      if (correct({ code: 'reply-empty' }, null)) continue rounds;
      return {
        ok: false,
        ...(native ? { nativeFailureCode: 'reply-empty' as const, nativeFailureDetail: detail } : {}),
        ...lateCode('reply-empty'),
        reason: `${native ? 'Native' : 'Late'} Memory Review round ${round} returned no text (${detail}); nothing was read, written or credited`,
      };
    }

    let step: ReadBeforeWriteStep;
    try {
      step = parseReadBeforeWriteStep(responseText, (native && !native.pilotItinerary) || late ? planLimit : 1,
        { tolerant: native !== undefined, late: late !== undefined, ...(native?.handoff && native.needWake ? { needWake: true } : {}),
          ...(deleteAvailable ? { deletes: true } : {}), ...(moveAvailable ? { moves: true } : {}),
          ...(coordinator.facts && !native?.pilotItinerary ? { facts: true, ...(coordinator.facts.rules ? { rules: true } : {}) } : {}),
          ...(foldAvailable ? { folds: true } : {}),
          ...(idleWorkAvailable ? { idleWork: true } : {}),
          ...(pressureRecord || gapRecord ? { forNotes: true } : {}),
          ...(toSplit.size > 0 && splitAtomic ? { split: true } : {}),
          ...(treeAvailable ? { tree: true } : {}) });
    } catch (err) {
      const refusal = err instanceof ReviewDecisionError ? decisionRefusal(err, p) : { code: 'invalid-decision-unclassified' };
      const word = err instanceof ReviewDecisionError ? err.code : 'unclassified';
      diagnose(`invalid-decision-${word}`);
      if (err instanceof ReviewDecisionError && correct(refusal, responseText)) continue rounds;
      return {
        ok: false,
        ...(native ? { nativeFailureCode: 'invalid-decision' as const, nativeFailureDetail: word } : {}),
        // Late: the field and the kind of fault of a refused ID join the label.
        ...lateCode(refusal.code),
        reason: `Memory Review reply refused: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    diagnose(step.action.replace(/_/g, '-'));
    leftOut = false;
    // A plan that changes no page and gives its record is a no_change by another name. One with neither is refused: what it
    // was to write is missing. The record of a Pressure Review may be "for_notes" alone.
    if (!native?.pilotItinerary && step.action === 'plan' && step.updates.length === 0 && !step.deletes && !step.moves && !step.folded &&
        (pressureRecord || step.handoff !== undefined)) {
      step = { ...step, action: 'no_change' };
    }

    if (step.action !== 'lookup' && step.given) {
      if (options.lateSource?.saidUnread) {
        // gap-review-5: what a late pass says beside messages it did not read to the end never covers what was said. The gap stays open
        // and is read again, which then says it.
        for (const fact of [...step.given.facts, ...(step.given.rules?.events ?? [])]) if (!/^guess/i.test(fact.basis)) fact.basis = `guess (${fact.basis})`;
      }
      const fault = factsToMend(step.given);
      if (fault !== null && correct({ code: 'plan-fact-row', vars: { fault } }, responseText)) continue rounds;
    }

    if (native?.pilotItinerary && step.action !== 'no_change') {
      return {
        ok: false,
        nativeFailureCode: 'itinerary-decision-refused',
        reason: 'Pilot Memory Review refused a lookup or plan; nothing read, written or credited',
      };
    }

    if (step.candidates.length > 0) {
      hadCandidates = true;
    }

    if (step.action === 'lookup') {
      const asks = {
        queries: step.queries.map((q) => JSON.stringify(['query', q.type ?? '', q.text])),
        shows: step.shows.map((id) => JSON.stringify(['show', id])),
        trees: (step.trees ?? []).map((tree) => JSON.stringify(['tree', tree.path, tree.depth])),
        source: (step.source ?? []).map((ref) => JSON.stringify(['source', ref])),
      };
      const allAsks = Object.values(asks).flat();
      const wholeLookup = JSON.stringify(allAsks);
      if (answeredAt.get(wholeLookup) === news || allAsks.every((ask) => answeredAt.get(ask) === news)) {
        if (correct({ code: 'lookup-repeated' }, responseText)) continue rounds;
        return {
          ok: false,
          ...(native ? { nativeFailureCode: 'lookup-repeated' as const } : {}),
          ...lateCode('lookup-repeated'),
          reason: 'Memory Review ended: its lookup asked again only for what the pass was answered already, with nothing new since',
        };
      }
      const answered: string[] = [];
      if (options.revalidateBeforeRead) {
        const preRead = options.revalidateBeforeRead(maxSafeSequence, sourceDigest);
        if (!preRead.ok) {
          return {
            ok: false,
            ...(native ? {
              nativeFailureCode: 'revalidation-refused' as const,
              ...(preRead.code ? { nativeFailureDetail: preRead.code } : {}),
            } : {}),
            reason: preRead.reason ?? 'Memory Review became stale before OKFy read',
            ...(preRead.withdrawn ? { withdrawn: true } : {}), ...(preRead.code ? { revalidationCode: preRead.code } : {}),
          };
        }
      }
      const reviewMemory = coordinator.reviewMemory;
      if (!reviewMemory || typeof reviewMemory.query !== 'function' || typeof reviewMemory.show !== 'function') {
        return {
          ok: false,
          ...(native ? { nativeFailureCode: 'lookup-unavailable' as const } : {}),
          ...lateCode('lookup-unavailable'),
          reason: 'Read-before-write unavailable: private OKFy read-only query/show client is not connected',
        };
      }

      const roundQueries: ReviewQueryResult[] = [];
      const roundShown: ReviewShowResult[] = [];
      const roundShows: Array<{
        id: string;
        exists: boolean;
        sha256?: string;
        truncated: boolean;
        content?: string;
        warning?: string;
      }> = [];

      // What this lookup asked for and is not answered yet. What has no room stays here, and is named to the model,
      // which can ask for it in its next lookup.
      const notRead = {
        queries: step.queries.map((q) => q.text), shows: [...step.shows], tree: (step.trees ?? []).map((tree) => tree.path),
      };
      let roundTrees: ReviewTreeAnswer[] | null = null;
      // Whether a fold before the next round can make room that this answer has not: it removes the pages of the rounds
      // so far, or their searches, unless one has just done so.
      const foldHelps = compaction !== undefined && conversation.some((message) => {
        const reads = roundReads.get(message);
        return reads !== undefined && (reads.shows.length > 0 || (reads.source?.length ?? 0) > 0 ||
          (reads.queries.length > 0 && lastFoldRound !== round));
      });
      const resultsWith = (roundSource: readonly SourceAnswer[] | null): NormalizedMessage => {
        const left = Object.fromEntries(Object.entries(notRead).filter(([, asked]) => asked.length > 0));
        const nothingRead = roundQueries.length === 0 && roundShows.length === 0 && !roundTrees?.length;
        return {
          participant: hostParticipant,
          content: [
            {
              type: 'text',
              text:
                `${p.text('results.header')}\n` +
                JSON.stringify({
                  round,
                  queries: roundQueries,
                  shows: roundShows,
                  ...(roundTrees ? { trees: roundTrees } : {}),
                  ...(Object.keys(left).length > 0
                    ? { notRead: left, notReadNotice: p.text(nothingRead && !foldHelps ? 'results.notReadAny' : 'results.notRead') } : {}),
                  ...(roundSource ? {
                    source: roundSource,
                    remainingSourceChars: options.lateSource?.remainingChars ?? 0,
                    sourceNotice: p.text('results.sourceNotice'),
                  } : {}),
                  notice: p.text('results.notice'),
                }),
            },
          ],
        };
      };
      // The room under the ceiling is the only bound of a lookup: a read whose answer the next request could not hold is
      // not taken, and neither is what follows it. With a fold the earlier rounds may go, and their note is what stays
      // beside the answer; without one a small share is left for one more bare round, so that the pass can still end.
      const freeTokens = (): number => (bound ? bound.ceilingTokens - tailTokens([
        ...(compaction ? conversation.slice(0, 1) : conversation), replyMessageOf(responseText), resultsWith(null),
      ]) : Number.POSITIVE_INFINITY);
      const heldTokens = !bound ? 0 : compaction ? foldNoteTokens()
        : Math.min(NATIVE_LOOKUP_ROUND_ALLOWANCE_TOKENS, Math.max(0, Math.floor(freeTokens() / 8)));
      const answerFits = (): boolean => freeTokens() >= heldTokens || (dropReasoningForAnswer() && freeTokens() >= heldTokens);
      let full = false;

      // Native: priority is rechecked before each read call, not once per batch.
      const nativeBeforeCall = (): MemoryReviewFailure | null => {
        if (!native || !options.revalidateBeforeRead) return null;
        const check = options.revalidateBeforeRead(maxSafeSequence, sourceDigest);
        return check.ok
          ? null
          : {
              ok: false,
              nativeFailureCode: 'revalidation-refused',
              ...(check.code ? { nativeFailureDetail: check.code } : {}),
              reason: check.reason ?? 'Memory Review became stale before OKFy read',
              ...(check.withdrawn ? { withdrawn: true } : {}), ...(check.code ? { revalidationCode: check.code } : {}),
            };
      };

      for (const [qi, q] of step.queries.entries()) {
        if (qi > 0) {
          const stop = nativeBeforeCall();
          if (stop) return stop;
        }
        let result: ReviewQueryResult;
        try {
          // Search is notes-only; a core/ concept is reached by exact-ID show.
          // Timeline records only in a search that asks for them (queryMemory, scopeReviewQueryToNotes).
          result = scopeReviewQueryToNotes(await reviewMemory.query(q.text, {
            n: rbw.maxQueryHits,
            maxTokens: rbw.maxQueryTokens,
            ...(q.type ? { type: q.type } : {}),
            ...(coordinator.facts ? { facts: coordinator.facts.rules ? { rules: true as const } : true } : {}),
          }), q.type);
        } catch (err) {
          return {
            ok: false,
            ...(native ? { nativeFailureCode: 'lookup-failed' as const, nativeFailureDetail: 'query-failed' as const } : {}),
            ...lateCode('lookup-failed-query'),
            reason: `Read-before-write query unavailable/failed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        if (coordinator.facts && q.type !== 'timeline') result = withFacts(result, coordinator, coordinator.facts);
        roundQueries.push(result);
        notRead.queries.shift();
        if (!answerFits()) {
          roundQueries.pop();
          notRead.queries.unshift(q.text);
          full = true;
          noRoomToSearch = true;
          break;
        }
        answered.push(asks.queries[qi]!);
        readCallsUsed++;
        queries.push(result);
        if (result.incomplete && !incompleteQueryReason) {
          incompleteQueryReason =
            result.incompleteReason ?? `query "${result.query}" returned malformed or non-canonical hits`;
        }
        for (const hit of result.results) {
          // A timeline record is no topic page a create could repeat: a search of the timeline leaves no hit to open.
          if (q.type === 'timeline' && typeof hit.id === 'string' && noteId.test(hit.id)) continue;
          if (typeof hit.id === 'string' && noteId.test(hit.id)) {
            seenQueryHitIds.add(hit.id);
          } else if (!incompleteQueryReason) {
            incompleteQueryReason = `query "${result.query}" returned a non-canonical hit ID`;
          }
        }
        // "omitted" IDs are lower-ranked matches listed for information.
        for (const omittedId of result.omitted ?? []) {
          if (!(typeof omittedId === 'string' && noteId.test(omittedId)) && !incompleteQueryReason) {
            incompleteQueryReason = `query "${result.query}" returned a non-canonical omitted hit ID`;
          }
        }
      }

      for (const [si, conceptId] of (full ? [] : step.shows).entries()) {
        if (si > 0 || step.queries.length > 0) {
          const stop = nativeBeforeCall();
          if (stop) return stop;
        }
        let shown: ReviewShowResult | undefined;
        // A record is folded only from a whole read of it, however much its Review left on it for the topic pages: the
        // room of the pass is the only bound.
        const whole = foldAvailable && conceptId.startsWith(TIMELINE_NAMESPACE);
        for (const maxChars of whole ? new Set([REVIEW_SHOW_FETCH_MAX_CHARS, DEFAULT_READ_BEFORE_WRITE_LIMITS.maxShowChars, rbw.maxShowChars]) : [rbw.maxShowChars]) {
          let read: ReviewShowResult;
          try {
            read = await reviewMemory.show(conceptId, { maxChars });
          } catch (err) {
            return {
              ok: false,
              ...(native ? { nativeFailureCode: 'lookup-failed' as const, nativeFailureDetail: 'show-failed' as const } : {}),
              ...lateCode('lookup-failed-show'),
              reason: `Read-before-write show unavailable/failed for ${conceptId}: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
          const writtenAt = late && read.exists && read.commit ? coordinator.store.pageWrittenAt(read.commit, conceptId) : null;
          roundShows.push({
            id: read.id,
            exists: read.exists,
            ...(writtenAt ? { last_changed: writtenAt } : {}),
            ...(read.sha256 ? { sha256: read.sha256 } : {}),
            truncated: read.truncated,
            ...(read.content !== undefined ? { content: read.content } : {}),
            ...(read.truncated ? { warning: p.text('results.truncated') } : {}),
            ...(read.provenanceCompacted
              ? { view: p.text('results.provenance', { storedRefChars: read.provenanceCompacted.storedRefChars }) } : {}),
          });
          notRead.shows.shift();
          if (answerFits()) {
            shown = read;
            break;
          }
          roundShows.pop();
          notRead.shows.unshift(conceptId);
        }
        if (!shown) {
          full = true;
          break;
        }
        answered.push(asks.shows[si]!);
        readCallsUsed++;
        shownById.set(conceptId, shown);
        if (shown.sha256) readVersions.set(conceptId, (readVersions.get(conceptId) ?? new Set()).add(shown.sha256));
        evicted.delete(conceptId);
        roundShown.push(shown);
      }

      // Ordinary and idle native passes: the trees asked for, from one live listing of the bundle (each tree is
      // one read call). A listing that fails or is not served is answered per tree, not by ending the pass.
      if (step.trees && step.trees.length > 0 && !full) {
        if (step.queries.length > 0 || step.shows.length > 0) {
          const stop = nativeBeforeCall();
          if (stop) return stop;
        }
        let listing: ReviewListing | null = null;
        let unavailable: string | null = null;
        if (typeof reviewMemory.list !== 'function') {
          unavailable = 'the memory store does not list its pages';
        } else {
          try {
            listing = shownListing(await reviewMemory.list(step.trees.some(({ path }) => inFactsFolder(`${path}/`)) || !coordinator.facts ? undefined : FACTS_TYPE), coordinator);
          } catch (err) {
            unavailable = `the listing failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
          }
        }
        roundTrees = [];
        for (const [ti, request] of step.trees.entries()) {
          roundTrees.push(reviewTreeAnswer(request, listing, unavailable, coordinator.facts !== undefined));
          notRead.tree.shift();
          if (!answerFits()) {
            roundTrees.pop();
            notRead.tree.unshift(request.path);
            full = true;
            break;
          }
          answered.push(asks.trees[ti]!);
          readCallsUsed++;
        }
      }

      const serve = (refs: readonly string[]) => serveSource(round, refs, replyMessageOf(responseText), resultsWith);
      let served = late && step.source ? serve(step.source) : null;
      if (served?.noRoom && dropReasoningForAnswer()) served = serve(step.source!);
      const resultsMessage = served?.message ?? resultsWith(null);
      const roundPages = served?.pages ?? [];
      foldNext = foldHelps && ((full && roundShown.length === 0) || served?.noRoom === true);
      conversation.push(replyMessageOf(responseText), resultsMessage);
      answered.push(...asks.source.filter((_, i) => roundPages.some((page) => page.ref === step.source![i])));
      if (answered.some((ask) => !answeredAt.has(ask))) news++;
      for (const ask of [...answered, wholeLookup]) answeredAt.set(ask, news);
      roundReads.set(resultsMessage, { queries: roundQueries, shows: roundShown, asks: [...answered, wholeLookup],
        ...(roundPages.length > 0 ? { source: roundPages } : {}) });
      continue;
    }

    if (step.action === 'plan') {
      // nativeReview.compaction: a page whose read text a fold removed (and no later round showed again) is not
      // written anew as a whole, which would be from a summary of it; a patch of it is held to the page itself
      // (resolvePatches). A page read only in a round the model never saw is not read: none of a plan rests on it.
      const unseen = [...(step.deletes ?? []).flatMap((d) => [d.path, ...(d.replacedBy ? [d.replacedBy] : [])]),
        ...(step.moves ?? []).map((m) => m.path), ...(step.folded ?? [])]
        .find((path) => shownById.get(path)?.exists && seenById.get(path)?.sha256 !== shownById.get(path)!.sha256 &&
          !step.updates.some((u) => u.path === path));
      const plan = step;
      const untouchable = (): MemoryReviewFailure | null => {
        const replaced = plan.updates.find((u) => u.mode === 'update' && !u.patch && evicted.has(u.path))?.path;
        const page = replaced ?? unseen;
        // What only the Host writes is refused first: reading it again would not help.
        return leftToRecord(plan.updates) ?? timelineReserved(plan.updates) ?? (page !== undefined
          ? pageRefused('plan-read-evicted', page,
              `${native ? 'Native' : 'Late'} Review plan rests on the text of ${page}, which the pass folded away and did not read again; nothing was written or credited`,
              replaced === undefined ? { key: 'plan-target-unread' } : {})
          : resolvePatches(plan.updates));
      };
      const failure = untouchable();
      if (failure) {
        if (correct(mending.get(failure), responseText)) continue rounds;
        const standing = await unlessLeftOut(plan, failure, untouchable);
        if (standing) return standing;
      }
      // Before every check of the text: what is not the Review's to decide on a page is filled, not refused. (A Gap Review
      // looks at an old stretch: when it checked a page is not for the Host to say.)
      const today = late ? undefined : new Date().toISOString().slice(0, 10);
      for (const update of step.updates) update.content = withServiceFields(update.content, wholeBefore(update), today);
    }

    let nativeOmittedOwnThinkingCount = 0;
    if (native) {
      // The same full-span exposure proof gates both final actions. A
      // lookup round can influence the plan, so use fidelity for the whole
      // pass, not just the round that returned the plan.
      const boundAgent = coordinator.getAgentName();
      const ownParticipant =
        boundAgent.length > 0 && native.prefix.assistantParticipant === boundAgent ? boundAgent : undefined;
      // Step 2 of an Idle Review credits no message, so there is no exposure to prove.
      const { compacted } = native;
      const eligible = compacted ? reviewableMessages.filter((row) => row.sequence > compacted.throughSequence) : reviewableMessages;
      const exposure = tidy ? undefined : native.offeredBoundary
        ? proveCompactedBoundary({
            base: native.prefix.messages,
            compiled: native.compiled,
            fidelity: passFidelity,
            eligible,
            branch: native.branch,
            ...(native.openedFingerprint !== undefined ? { openedFingerprint: native.openedFingerprint } : {}),
            ...(ownParticipant !== undefined ? { ownParticipant } : {}),
            ...(native.compileRead !== undefined ? { compileRead: native.compileRead } : {}),
          }, compacted?.notes ?? [])
        : proveNativeExposure({
            base: native.prefix.messages,
            compiled: native.compiled,
            fidelity: passFidelity,
            eligible: reviewableMessages,
            branch: native.branch,
            ...(native.openedFingerprint !== undefined ? { openedFingerprint: native.openedFingerprint } : {}),
          });
      if (step.action === 'no_change' && hadCandidates && !searched() && !noRoomToSearch) {
        const failure = searchRequired('candidate-search-required');
        if (correct(mending.get(failure), responseText)) continue rounds;
        return failure;
      }
      if (step.action === 'no_change' && options.revalidateBeforeWrite) {
        const preCredit = options.revalidateBeforeWrite(maxSafeSequence, sourceDigest, undefined);
        if (!preCredit.ok) {
          return {
            ok: false,
            nativeFailureCode: 'revalidation-refused',
            ...(preCredit.code ? { nativeFailureDetail: preCredit.code } : {}),
            reason: preCredit.reason ?? 'Memory Review became stale before credit',
            ...(preCredit.withdrawn ? { withdrawn: true } : {}), ...(preCredit.code ? { revalidationCode: preCredit.code } : {}),
          };
        }
      }
      if (exposure && (exposure.stop || exposure.provedCount !== eligible.length ||
          exposure.provedThroughSequence !== maxSafeSequence)) {
        return {
          ok: false,
          reason: NATIVE_CREDIT_UNPROVEN_REASON,
          nativeCreditWithheld: { finalAction: step.action, rounds: round, readCallsUsed, exposure },
        };
      }
      nativeOmittedOwnThinkingCount = exposure?.ownSignedThinkingOmittedCount ?? 0;
      if (step.action === 'no_change') {
        const split = resolveSplit(step);
        if ('ok' in split) {
          if (correct(mending.get(split), responseText)) continue rounds;
          return split;
        }
        saySplit(split.record);
        // nativeReview.v1TimelineFiles: a no_change still writes its stretch's page, with the facts given beside it, as a plan of
        // nothing else; nothing is credited unless it is confirmed.
        const { page, ...timelineOutcome } = timelinePage(step, false);
        if (page || step.given) {
          const written = await settle(step, page, round, responseText);
          if (written === 'corrected') continue rounds;
          if (!written.ok) return written;
          return {
            ...written,
            ...timelineOutcome,
            summary: step.summary,
            ...(step.handoff !== undefined ? { handoff: step.handoff } : {}),
            ...(step.needWake ? { needWake: true as const } : {}),
            ...(nativeOmittedOwnThinkingCount > 0 ? { ownSignedThinkingOmittedCount: nativeOmittedOwnThinkingCount } : {}),
            ...truncatedReadEvidence(shownById),
          };
        }
        return {
          ok: true,
          ...timelineOutcome,
          reviewedThroughSequence: maxSafeSequence,
          pendingGeneration: coordinator.getPendingGeneration(),
          reviewedCount: reviewableMessages.length,
          gitCommit: null,
          confirmedWrites: { notesCreated: 0, notesUpdated: 0, coreCreated: 0, coreUpdated: 0 },
          summary: step.summary,
          ...(step.handoff !== undefined ? { handoff: step.handoff } : {}),
          ...(step.needWake ? { needWake: true as const } : {}),
          ...(nativeOmittedOwnThinkingCount > 0 ? { ownSignedThinkingOmittedCount: nativeOmittedOwnThinkingCount } : {}),
          ...truncatedReadEvidence(shownById),
        };
      }
      const plan = step;
      const refused = planRefused(plan);
      if (refused) {
        if (correct(mending.get(refused), responseText)) continue rounds;
        const standing = await unlessLeftOut(plan, refused, () => planRefused(plan));
        if (standing) return standing;
      }
      const split = resolveSplit(step);
      if ('ok' in split) {
        if (correct(mending.get(split), responseText)) continue rounds;
        return split;
      }
      saySplit(split.record);
      // Unlike ordinary source exposure, the private read results have no
      // stored-row provenance. They are authored in this pass; an alteration
      // anywhere in that tail leaves the plan's read context unproven.
      // Where the exposure is not proved (step 2), a fidelity nobody reported is no evidence either.
      if ((tidy && !passFidelity?.established) || passFidelity?.altered.some((index) => index >= native.prefix.messages.length)) {
        return { ok: false, nativeFailureCode: 'plan-read-context-unproven', reason: 'Native Review private read context was altered' };
      }
      if ((native.fence === undefined && !tidy) || !options.revalidateBeforeWrite) {
        return {
          ok: false,
          nativeFailureCode: 'revalidation-refused',
          nativeFailureDetail: 'source-fence-missing',
          reason: 'Native Review write requires the current source fence',
        };
      }
    }

    if (step.action === 'no_change' || (step.action === 'plan' && step.updates.length === 0 && !step.deletes?.length && !step.moves?.length)) {
      if (hadCandidates && !searched() && !noRoomToSearch) {
        const failure = searchRequired('candidate-search-required');
        if (correct(mending.get(failure), responseText)) continue rounds;
        return failure;
      }
      const { page, ...timelineOutcome } = timelinePage(step, false);
      if (page || step.given) {
        // nativeReview.v1TimelineFiles: the page, with the facts given beside it, is all this pass writes (its gate runs before it).
        const written = await settle(step, page, round, responseText);
        if (written === 'corrected') continue rounds;
        if (!written.ok) return written;
        return {
          ...written,
          ...timelineOutcome,
          summary: step.summary,
          ...(step.handoff !== undefined ? { handoff: step.handoff } : {}),
          ...(late && step.incomplete ? { incomplete: true as const } : {}),
          // A native plan comes here when every page of it was left out.
          ...(step.needWake ? { needWake: true as const } : {}),
          ...(nativeOmittedOwnThinkingCount > 0 ? { ownSignedThinkingOmittedCount: nativeOmittedOwnThinkingCount } : {}),
          ...truncatedReadEvidence(shownById),
        };
      }
      if (options.revalidateBeforeWrite) {
        const preWrite = options.revalidateBeforeWrite(maxSafeSequence, sourceDigest, undefined);
        if (!preWrite.ok) {
          return {
            ok: false,
            reason: preWrite.reason ?? 'Memory Review became stale before credit',
            ...(preWrite.withdrawn ? { withdrawn: true } : {}), ...(preWrite.code ? { revalidationCode: preWrite.code } : {}),
          };
        }
      }
      return {
        ok: true,
        ...timelineOutcome,
        reviewedThroughSequence: maxSafeSequence,
        pendingGeneration: coordinator.getPendingGeneration(),
        reviewedCount: reviewableMessages.length,
        gitCommit: null,
        confirmedWrites: { notesCreated: 0, notesUpdated: 0, coreCreated: 0, coreUpdated: 0 },
        summary: step.summary,
        ...(step.handoff !== undefined ? { handoff: step.handoff } : {}),
        ...(late && step.incomplete ? { incomplete: true as const } : {}),
        ...truncatedReadEvidence(shownById),
      };
    }

    // What every plan of every pass has to hold before its first write: its own text, a search made first, and the version
    // of each page it changes. (A native plan's own text was checked above, before its credit and its fence.)
    const plan = step;
    const unwritable = (): MemoryReviewFailure | null =>
      (native ? null : planRefused(plan)) ?? (searched() ? null : searchRequired('plan-search-required'));
    const refused = unwritable();
    if (refused) {
      if (correct(mending.get(refused), responseText)) continue rounds;
      const standing = await unlessLeftOut(plan, refused, unwritable);
      if (standing) return standing;
    }
    if (late) {
      // gap-review-5: a late update is not written on what this pass did not read. Each update names the
      // rows of the stretch it rests on; a named row (or the other half of its tool exchange) with a cut
      // text, input or result whose omitted part was not read to its end refuses the plan, and so does an
      // update with no rows named while such cuts stand in the stretch. The Host checks the rows the
      // Review named; it cannot know of a row the Review used and did not name. The unread parts are read on for the
      // Review where they fit (autoReadEvidence); otherwise the plan is answered with the correction, or refused.
      const reader = options.lateSource;
      if (reader) {
        const stretch = new Set<number>(options.messages.map((row) => row.sequence));
        const cited = step.updates.flatMap((update) => update.evidence ?? []);
        // Once the Host has read on, read is what this request shows, whenever a fold removed the rest.
        if (autoReads > 0) {
          const shown = shownSource();
          for (const ref of reader.cutsIn(cited)) if (askedFolded.has(sourceBlock(ref))) holdBlock(ref, shown);
        }
        const open = reader.unread();
        const anyUnread = open.texts + open.inputs + open.results > 0;
        let fault: { code: LateEvidenceFault; field: string; refs: string[]; row?: number } | null = null;
        // Every update's unread parts, once each; a fault only the Review can mend is answered before any of them is read.
        const unreadRefs = new Set<string>();
        for (const [index, update] of step.updates.entries()) {
          const field = `updates[${index}].evidence`;
          if (!update.evidence) {
            if (anyUnread) fault = { code: 'evidence-required', field, refs: [] };
          } else if (update.evidence.some((row) => !stretch.has(row))) {
            fault = { code: 'evidence-outside', field, refs: [], row: update.evidence.find((row) => !stretch.has(row))! };
          } else {
            const refs = reader.unreadIn(update.evidence);
            for (const ref of refs) unreadRefs.add(ref);
            if (refs.length > 0 && !fault) fault = { code: 'evidence-unread', field, refs };
          }
          if (fault && fault.code !== 'evidence-unread') break;
        }
        if (fault?.code === 'evidence-unread' && autoReadEvidence(round, responseText, fault.field, [...unreadRefs], cited)) continue rounds;
        if (fault) {
          const listed = fault.refs.slice(0, MAX_RBW_SOURCE_REFS);
          const more = fault.refs.length - listed.length;
          if (correct({
            code: fault.code,
            vars: {
              field: fault.field, value: fault.row ?? '',
              refs: listed.join(', ') + (more > 0 ? p.text('corrections.evidenceMore', { count: more }) : ''),
            },
          }, responseText)) continue rounds;
          return {
            ok: false,
            reason: `A late Memory Review plan was refused for its evidence (${fault.code}, ${fault.field})`,
            revalidationCode: `late-${fault.code}`,
          };
        }
      }
    }

    // Asked only while a correction is left: the links of a delete or a move are read here and again before the write.
    if (correctionLeft()) {
      const failure = await targetsRefused(step);
      if (failure && correct(mending.get(failure), responseText)) continue rounds;
    }

    // The scope check above bounded the plan and refused same-plan duplicates.
    const { page, ...timelineOutcome } = timelinePage(step);
    const applied = await settle(step, page, round, responseText);
    if (applied === 'corrected') continue rounds;
    if (!applied.ok) return applied;
    return {
      ...applied,
      ...timelineOutcome,
      summary: step.summary,
      ...(step.handoff !== undefined ? { handoff: step.handoff } : {}),
      ...(step.needWake ? { needWake: true as const } : {}),
      ...(late && step.incomplete ? { incomplete: true as const } : {}),
      ...(nativeOmittedOwnThinkingCount > 0 ? { ownSignedThinkingOmittedCount: nativeOmittedOwnThinkingCount } : {}),
    };
  }

}

/**
 * Execute one autonomous Memory Review pass using the SAME model via Membrane.
 *
 * Invariants:
 * - Allowed to run while ordinary turns are paused.
 * - Never reviews or marks incomplete tool exchanges / uncertain effects as reviewed.
 * - Reviews the contiguous renderable prefix regardless of audience labels.
 * - Refuses any direct edit to protected `dna/`.
 * - Confirms the OKFy direct write receipt with source evidence and stages
 *   `gen.N` for activation at a real rollover.
 */
export async function runMemoryReview(
  coordinator: BundleMemoryCoordinator,
  options: RunMemoryReviewOptions,
): Promise<MemoryReviewOutcome | MemoryReviewFailure> {
  const halted = coordinator.getUnreconciledWrite();
  if (halted) {
    return {
      ok: false,
      reason:
        `Memory Review stopped: ambiguous OKFy write outcome for ${halted.conceptId}` +
        `${halted.operationId ? ` (op=${halted.operationId})` : ''}; ` +
        `reconcile bundle before restart`,
      writeOutcome: 'unknown',
      conceptId: halted.conceptId,
      ...(halted.operationId ? { operationId: halted.operationId } : {}),
    };
  }

  const dna = coordinator.refreshAndVerifyDna();
  if (!dna.ok) {
    return {
      ok: false,
      ...(options.native ? { nativeFailureCode: 'dna-unavailable' as const, nativeFailureDetail: dnaUnavailableDetail(dna.code) } : {}),
      ...(options.late && !options.native ? { lateFailureCode: 'late-dna-unavailable' } : {}),
      reason: `Memory Review blocked: verified DNA unavailable (${dna.reason})`,
    };
  }

  if (options.late && (options.native || !coordinator.config.readBeforeWrite.enabled)) {
    return { ok: false, reason: 'A late Memory Review takes its own request and requires Read-Before-Write', revalidationCode: 'late-not-available' };
  }
  const anchor = options.anchor ?? 0;
  const offeredSpan = options.native?.offeredBoundary === true ? options.native.openedSpan : undefined;
  if (options.native?.offeredBoundary === true && !offeredSpan) {
    return {
      ok: false,
      nativeFailureCode: 'revalidation-refused',
      nativeFailureDetail: 'opening-span-missing',
      reason: 'Native Memory Review refused: the v1 window pass has no pinned opening span',
    };
  }
  const frontier: ReturnType<typeof computeReviewPrefixDigest> = options.late ? lateReviewSource(options)
    : options.native?.tidy ? { reviewableMessages: [], projectedContents: [], maxSafeSequence: options.reviewedThroughSequence, sourceDigest: '' }
    : computeReviewPrefixDigest(
    options.messages,
    anchor,
    options.reviewedThroughSequence,
    options.estimateTokens,
    options.uncertainSequences,
    offeredSpan?.throughSequence,
    options.native?.offeredBoundary === true,
  );
  // v1 window: the span this pass reviews is the version pinned before the
  // request was assembled. Every later revalidation (each read, write and
  // the credit) compares against this same digest, so a version the request
  // did not carry is never credited.
  if (
    offeredSpan &&
    (frontier.maxSafeSequence !== offeredSpan.throughSequence || frontier.sourceDigest !== offeredSpan.sourceDigest)
  ) {
    return {
      ok: false,
      nativeFailureCode: 'revalidation-refused',
      nativeFailureDetail: 'opening-span-changed',
      reason: 'Native Memory Review refused: the reviewed span changed after its request was assembled; nothing sent, written or credited',
    };
  }

  if (options.native) {
    if (!coordinator.config.readBeforeWrite.enabled) {
      return {
        ok: false,
        nativeFailureCode: 'revalidation-refused',
        nativeFailureDetail: 'rbw-disabled',
        reason: 'Native Memory Review requires Read-Before-Write',
      };
    }
    if (typeof options.native.prefix.assistantParticipant !== 'string' || !options.native.prefix.assistantParticipant) {
      return {
        ok: false,
        nativeFailureCode: 'revalidation-refused',
        nativeFailureDetail: 'assistant-participant-missing',
        reason: 'Native Memory Review refused: the assembled request names no assistant participant',
      };
    }
    // The computed frontier names the span in the suffix and is the only
    // span a native final answer can be credited for, and only when the
    // answering round proves all of it carried (proveNativeExposure).
  }
  const { reviewableMessages, projectedContents, maxSafeSequence, sourceDigest } = frontier;

  if (!options.native?.tidy &&
      (reviewableMessages.length === 0 || (!options.late && maxSafeSequence <= options.reviewedThroughSequence))) {
    return {
      ok: false,
      ...(options.native ? { nativeFailureCode: 'revalidation-refused' as const, nativeFailureDetail: 'no-reviewable-prefix' as const } : {}),
      reason: 'no complete, certain, renderable prefix available to review',
    };
  }

  let currentCore: CoreSnapshot;
  try {
    currentCore = coordinator.confirmedDiskCore();
  } catch (err) {
    if (options.native) {
      return {
        ok: false,
        nativeFailureCode: 'plan-write-preflight-failed',
        nativeFailureDetail: 'confirmed-core-unavailable',
        reason: String(err),
      };
    }
    throw err;
  }
  const currentGen = coordinator.getActiveGeneration();
  const pending = coordinator.getPendingGeneration();
  // Read only the last note version confirmed by receipt (legacy single-shot mode).
  const sharedNote = pending?.sharedNote ?? currentGen.sharedNote;

  const transcriptLines = (options.late ? [] : reviewableMessages).map((m, idx) => {
    const ts = m.timestamp instanceof Date ? m.timestamp.toJSON() ?? '' : String(m.timestamp ?? '');
    // Preserve the recorded channel as context, not as an authorization claim.
    const external = m.metadata?.external as {channelId?: unknown} | undefined;
    const channel = external?.channelId ?? m.metadata?.channelId;
    return JSON.stringify({sequence: m.sequence, id: m.id, channel: typeof channel === 'string' ? channel : 'unknown',
      participant: m.participant, timestamp: ts, content: projectedContents[idx]!});
  });

  if (coordinator.config.readBeforeWrite.enabled) {
    const progress: ReviewProgress = { round: 0, corrections: [] };
    const result = await runReadBeforeWriteReview({
      coordinator,
      options,
      rbw: coordinator.config.readBeforeWrite,
      dnaText: dna.text,
      currentCore,
      currentGen,
      pending,
      sharedNote,
      reviewableMessages,
      projectedContents,
      maxSafeSequence,
      sourceDigest,
      transcriptLines,
      progress,
    });
    // Late: every failure leaves with a fixed label, and the correction the pass used is named.
    const corrections = progress.corrections.join(',');
    if (progress.taken) {
      const figures: ReviewFigures = { ...progress.taken, corrections: progress.corrections.length, folds: progress.compactions?.length ?? 0 };
      Object.assign(result, { figures });
    }
    if (options.late && !options.native) return lateStage(result, corrections || null);
    // Native: the stage of the pass, as bounded figures and fixed codes only.
    if (!options.native || progress.round === 0) return result;
    const stage = {
      ...(corrections ? { nativeCorrection: corrections } : {}),
      ...(progress.compactions?.length ? { nativeCompactions: progress.compactions } : {}),
    };
    if (!result.ok) return { ...result, nativeFailureRound: progress.round, ...stage };
    if (progress.idleFolds) {
      // Only a successful pass has verified paths. Neither the requested list nor the model's plan is a receipt.
      const settled = settleIdleFolds(progress.idleFolds, (result.confirmedPaths ?? [])
        .filter((write) => write.mode === 'fold')
        .map((write) => ({ id: write.path, status: 'confirmed' as const })));
      return { ...result, ...stage, idleFolds: {
        knownOpen: progress.idleFolds.openIds.length, confirmed: settled.foldedIds.length, remaining: settled.remaining,
      } };
    }
    return { ...result, ...stage };
  }

  // The one-shot Review (readBeforeWrite disabled) was removed: every Review reads before it writes.
  return { ok: false, reason: 'Memory Review requires Read-Before-Write (readBeforeWrite.enabled: true)' };
}
