/**
 * nativeReview.compaction: a native Review pass that keeps its whole private
 * tail until the Review ceiling has no room left can fold its older rounds
 * into one note instead of ending at round-exceeds-ceiling.
 *
 * The fold itself is not the Host's: agent-framework's `compactPrivateTail`
 * cuts the tail between rounds (never between a lookup and its results) and
 * context-manager's `compactTranscript` writes the summary, through the
 * pass's own `complete` (the same admission and hold as its rounds). Both
 * are feature-detected: on packages without them the option stays off and
 * the pass runs exactly as before.
 *
 * What the Host adds is its own account of the folded rounds (the pass
 * journal: searches run, notes read, which reads were folded away), used as
 * the model-free summary and as the fallback when the summary model fails.
 */

import { DEFAULT_REVIEW_PROMPTS, type ReviewPrompts } from './review-prompts.js';
import * as agentFramework from '@animalabs/agent-framework';
import * as contextManager from '@animalabs/context-manager';
import type { ContentBlock, NormalizedMessage, NormalizedRequest, NormalizedResponse } from '@animalabs/membrane';
import type { ReviewQueryResult, ReviewShowResult } from './okfy.js';
import type { LateSourcePage } from './late-transcript.js';
import type { ResolvedNativeReviewCompactionConfig } from './types.js';

/** A message of the folded span, as the compaction chain sees it. */
export interface CompactionSpanMessage {
  participant: string;
  content: ContentBlock[];
}

/** The summary the chain wrote, and how. */
export interface PrivateTailOutcome {
  summary: string;
  method: string;
  model: string | null;
}

/** The note an earlier fold left in the tail (AF PrivateTailCompaction). */
export interface PrivateTailNote {
  note: NormalizedMessage;
  summary: string;
}

/** AF `compactPrivateTail`'s result. */
export interface CompactedTail {
  tail: NormalizedMessage[];
  compaction: PrivateTailNote;
  replaced: { from: number; to: number };
  outcome: PrivateTailOutcome;
}

type DeterministicSummary = (span: readonly CompactionSpanMessage[], previous: string | undefined) => string;

/** AF `compactPrivateTail`, as far as the Host calls it. */
export type CompactPrivateTailFn = (
  pass: { base: NormalizedRequest; complete(request: NormalizedRequest, options?: { signal?: AbortSignal }): Promise<NormalizedResponse> },
  tail: readonly NormalizedMessage[],
  options: {
    compact: unknown;
    keepHead?: number;
    keepRecentRounds?: number;
    roundParticipant?: string;
    noteParticipant?: string;
    renderNote?: (summary: string) => ContentBlock[];
    previous?: PrivateTailNote;
    summarizerContextTokens?: number;
    summaryMaxTokens?: number;
    deterministicSummary?: DeterministicSummary;
    deterministicFallback?: boolean;
    /** What the summary has to hold, in place of context-manager's own prompts for a coding agent. */
    instructions?: { summary: string; update: string };
    signal?: AbortSignal;
    warn?: (message: string) => void;
  },
) => Promise<CompactedTail | null>;

/** The two package functions a fold needs; null when either package lacks its own. */
export interface PrivateTailCompactor {
  compactPrivateTail: CompactPrivateTailFn;
  /** context-manager `compactTranscript`, handed to AF as the chain. */
  compactTranscript: unknown;
  /** AF `isContextLengthRefusal`, when AF has it. */
  isContextLengthRefusal?: (error: unknown) => boolean;
  /** context-manager `knownContextTokens`: the window the provider declares for a model, when known. */
  knownContextTokens?: (model: string) => number | undefined;
}

/** The compactor of the installed packages, or null (an older AF or context-manager). */
export function detectPrivateTailCompactor(
  af: Record<string, unknown> = agentFramework as unknown as Record<string, unknown>,
  cm: Record<string, unknown> = contextManager as unknown as Record<string, unknown>,
): PrivateTailCompactor | null {
  const compactPrivateTail = af.compactPrivateTail;
  const compactTranscript = cm.compactTranscript;
  if (typeof compactPrivateTail !== 'function' || typeof compactTranscript !== 'function') return null;
  const isContextLengthRefusal = af.isContextLengthRefusal;
  const knownContextTokens = cm.knownContextTokens;
  return {
    compactPrivateTail: compactPrivateTail as CompactPrivateTailFn,
    compactTranscript,
    ...(typeof knownContextTokens === 'function'
      ? { knownContextTokens: knownContextTokens as (model: string) => number | undefined }
      : {}),
    ...(typeof isContextLengthRefusal === 'function'
      ? { isContextLengthRefusal: isContextLengthRefusal as (error: unknown) => boolean }
      : {}),
  };
}

/** One fold of the pass's tail, as the runner asks for it (the strategy binds the pass and the packages). */
export type FoldPrivateTail = (
  tail: readonly NormalizedMessage[],
  options: {
    keepRecentRounds: number;
    previous?: PrivateTailNote;
    /** The Host's own summary of a span (the pass journal), used without a model or when the model fails. */
    journal: DeterministicSummary;
    signal?: AbortSignal;
  },
) => Promise<CompactedTail | null>;

/** nativeReview.compaction as the runner uses it for one pass. */
export interface NativeReviewCompaction {
  /** Fold when the next round's request plus output reserve passes this share of the room above the pass's opening message. */
  triggerFraction: number;
  /**
   * Rounds kept verbatim at the end of the tail; fewer when the request does not fit the ceiling with them, or when
   * a fold that keeps them leaves a request the provider refused no smaller.
   */
  keepRecentRounds: number;
  /** The most tokens a summary may take: the pass leaves room for it (COMPACTION_NOTE_RESERVE_TOKENS at least). */
  summaryMaxTokens?: number;
  fold: FoldPrivateTail;
  /** Whether a failed round was the provider refusing the request as too long. */
  isContextLengthRefusal: (error: unknown) => boolean;
}

/**
 * Most folds tried at one crossing or refusal (each may be a model call) before the pass goes on to its ceiling check
 * or ends. Tries of a fold, not sends: a refused request is sent again once, whatever the first usable fold saved.
 */
export const MAX_FOLD_ATTEMPTS = 3;

/**
 * The kept-round counts to try for a request over the ceiling or refused as too long, most rounds first: `keepRecentRounds`, then fewer
 * down to none, at most MAX_FOLD_ATTEMPTS of them and the fewest always among them. A count that would fold
 * nothing (no more rounds than that) is left out, and so is one whose kept rounds alone are over the ceiling
 * (`fits`), which no summary could mend.
 */
export function foldKeepCounts(rounds: number, keepRecentRounds: number, fits: (keep: number) => boolean): number[] {
  const counts: number[] = [];
  for (let keep = Math.min(keepRecentRounds, rounds - 1); keep >= 0; keep--) if (fits(keep)) counts.push(keep);
  return counts.length <= MAX_FOLD_ATTEMPTS ? counts : [...counts.slice(0, MAX_FOLD_ATTEMPTS - 1), counts[counts.length - 1]!];
}

/** The window context-manager knows for a model (membrane's limits table), whether or not a pass can fold. */
export function knownModelWindowTokens(model: string): number | undefined {
  const known = (contextManager as unknown as Record<string, unknown>).knownContextTokens;
  return typeof known === 'function' ? (known as (model: string) => number | undefined)(model) : undefined;
}

/** The fold of one pass, native or late: AF compactPrivateTail over the pass's own `complete`, as the recipe set it. */
export function privateTailFold(input: {
  settings: ResolvedNativeReviewCompactionConfig;
  compactor: PrivateTailCompactor;
  pass: Parameters<CompactPrivateTailFn>[0];
  /** The participant of the pass's own replies, and of the Host. */
  roundParticipant?: string;
  noteParticipant: string;
  windowTokens?: number;
  prompts: ReviewPrompts;
}): NativeReviewCompaction {
  const { settings, compactor, pass, roundParticipant, noteParticipant, windowTokens, prompts } = input;
  const ledger = async (span: readonly CompactionSpanMessage[], previous: string | undefined, options: {
    deterministicSummary?: DeterministicSummary;
  }) => ({ summary: options.deterministicSummary?.(span, previous) ?? '', method: 'journal', model: null });
  return {
    triggerFraction: settings.triggerFraction,
    keepRecentRounds: settings.keepRecentRounds,
    summaryMaxTokens: settings.summaryMaxTokens,
    isContextLengthRefusal: (error) => compactor.isContextLengthRefusal?.(error) ?? false,
    fold: (tail, { keepRecentRounds, previous, journal, signal }) => compactor.compactPrivateTail(pass, tail, {
      compact: settings.mode === 'ledger' ? ledger : compactor.compactTranscript,
      keepHead: 1,
      keepRecentRounds,
      ...(roundParticipant ? { roundParticipant } : {}),
      noteParticipant,
      renderNote: (summary) => renderCompactionNote(summary, prompts),
      ...(previous ? { previous } : {}),
      ...(windowTokens !== undefined ? { summarizerContextTokens: windowTokens } : {}),
      summaryMaxTokens: settings.summaryMaxTokens,
      deterministicSummary: journal,
      deterministicFallback: true,
      // The placeholders of both texts are context-manager's ({transcript}, {previous}): text() leaves them in place.
      instructions: { summary: prompts.text('compaction.summary'), update: prompts.text('compaction.update') },
      ...(signal ? { signal } : {}),
    }),
  };
}

/** The lead of the note, as the Host words it (prompts.compaction.note, without its summary). */
export const COMPACTION_NOTE_LEAD = DEFAULT_REVIEW_PROMPTS.text('compaction.note', { summary: '' }).trimEnd();

/** How the runner wraps a summary into the note (one text block). */
export function renderCompactionNote(summary: string, p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS): ContentBlock[] {
  return [{ type: 'text', text: p.text('compaction.note', { summary }) }];
}

/** The most characters the Host's own journal summary carries. */
export const JOURNAL_MAX_CHARS = 8_000;

/**
 * The pass journal: what the folded rounds searched and read, from the
 * Host's own records of them (not the model's words). `previous` is the
 * summary of an earlier fold, kept ahead of the new entries.
 */
export function passJournalSummary(entries: {
  queries: readonly ReviewQueryResult[];
  shows: readonly ReviewShowResult[];
  evicted: ReadonlySet<string>;
  /** Pages whose latest read found nothing and was removed before the model saw it. */
  unseenAbsent?: ReadonlySet<string>;
  /**
   * Late pass: the parts of its source read on in the removed rounds; `seen`: a request the model answered carried it;
   * `held`: the Host has read on for a plan in this pass, so a plan may rest on it only while the request holds it.
   */
  source?: ReadonlyArray<{ page: LateSourcePage; seen: boolean; held?: boolean }>;
  previous?: string;
  maxChars?: number;
}): string {
  const maxChars = entries.maxChars ?? JOURNAL_MAX_CHARS;
  const lines: string[] = [];
  lines.push('Pass journal of the removed rounds (Host records):');
  for (const q of entries.queries) {
    const hits = q.results.map((h) => `${h.id}${h.title ? ` "${clip(h.title, 80)}"` : ''}`);
    lines.push(`- searched "${clip(q.query, 120)}": ${hits.length > 0 ? hits.join(', ') : 'no hits'}` +
      `${q.omitted.length > 0 ? `; also matched: ${q.omitted.join(', ')}` : ''}`);
  }
  for (const s of entries.shows) {
    const state = !s.exists ? 'does not exist' : s.truncated ? 'read (truncated)' : 'read in full';
    lines.push(`- ${s.id}: ${state}${s.sha256 ? ` sha256 ${s.sha256.slice(0, 12)}` : ''}` +
      `${s.exists && entries.evicted.has(s.id) ? '; its text is no longer in this pass' : ''}` +
      `${!s.exists && entries.unseenAbsent?.has(s.id) ? '; you have not seen this answer' : ''}`);
  }
  for (const { page, seen, held } of entries.source ?? []) {
    lines.push(`- source ${page.ref}: characters ${page.from} to ${page.through} of ${page.characters}` +
      `${seen && held ? '; its text is no longer in this pass and counts as unread'
        : seen ? ' read' : '; you have not seen it'}${page.next ? `; the rest: ${page.next}` : ''}`);
  }
  if (entries.queries.length === 0 && entries.shows.length === 0 && !entries.source?.length) lines.push('- no searches or reads');
  // Folds are not counted, so earlier summaries add up: neither they nor the new entries push the other out.
  const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
  const entriesText = lines.join('\n');
  const previous = entries.previous?.trim();
  if (!previous) return cut(entriesText, maxChars);
  const kept = cut(previous, Math.max(maxChars - entriesText.length - 2, Math.floor(maxChars / 2)));
  return `${kept}\n\n${cut(entriesText, maxChars - kept.length - 2)}`;
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

/**
 * The tail as sent: a Host message right after another Host message (the
 * pass's opening prompt and a compaction note) joins it, so the request never
 * holds two Host turns in a row for a serializer to merge. Without a fold
 * there are no such neighbours, and the tail is returned unchanged.
 */
export function joinHostRuns(tail: readonly NormalizedMessage[], hostParticipant: string): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  for (const message of tail) {
    const last = out[out.length - 1];
    if (last && last.participant === hostParticipant && message.participant === hostParticipant) {
      out[out.length - 1] = { ...last, content: [...last.content, ...message.content] };
    } else {
      out.push(message);
    }
  }
  return out.length === tail.length ? [...tail] : out;
}

/** A fold's record for the pass outcome (figures and fixed words only). */
export interface CompactionRecord {
  round: number;
  /** 'ceiling': the next round would pass the trigger; 'context-length': the provider refused the round as too long. */
  reason: 'ceiling' | 'context-length';
  tokensBefore: number;
  tokensAfter: number;
  method: string;
  summarySha256: string;
  roundsFolded: number;
  /** Notes whose read text the fold removed (a full replacement of one is refused until it is read again; a patch is not). */
  evicted: string[];
}

/**
 * The summarizer window of a fold: the window the provider declares for the
 * pass's model (context-manager `knownContextTokens`, from membrane's limits
 * table), else the Review ceiling (nativeReview.reviewCeilingTokens, else the
 * configured context limit). The same model writes the summary as runs the
 * pass, so the fold reuses the pass's prompt cache.
 */
export function compactionWindowTokens(
  model: string | undefined,
  known: ((model: string) => number | undefined) | undefined,
  ceilingTokens: number | undefined,
): number | undefined {
  let declared: number | undefined;
  try {
    declared = model !== undefined ? known?.(model) : undefined;
  } catch {
    declared = undefined;
  }
  if (declared !== undefined && Number.isFinite(declared) && declared > 0) return declared;
  return ceilingTokens !== undefined && Number.isFinite(ceilingTokens) && ceilingTokens > 0 ? ceilingTokens : undefined;
}
