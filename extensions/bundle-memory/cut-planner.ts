import type { Sequence, StoredMessage } from '@animalabs/context-manager';
import type { SafeCutResult } from './types.js';

export interface SafeCutOptions {
  /** Highest Chronicle sequence that Memory Review has durably reviewed. */
  reviewedThroughSequence: Sequence;
  /** Usable input token budget (maxTokens - reserveForResponse). */
  usableBudgetTokens: number;
  /** Target token size for the retained post-cut suffix (default: 50% of usableBudgetTokens). */
  targetKeepTokens?: number;
  /** Token estimator for a single stored message. */
  estimateTokens: (msg: StoredMessage) => number;
  /** Sequences whose effects are uncertain / in-flight and MUST NOT be treated as reviewed. */
  uncertainSequences?: ReadonlySet<Sequence>;
}

interface AtomicUnit {
  startIdx: number;
  endIdx: number;
  startSeq: Sequence;
  endSeq: Sequence;
  tokens: number;
  hasIncompleteToolExchange: boolean;
  hasUncertainEffect: boolean;
  /** A call with no stored result that was closed as dead (AtomicUnitOptions.closeUnanswered). */
  hasUnansweredCall: boolean;
  /**
   * A row of the unit is named by the caller's `uncertainSequences`: a mark
   * or a compression hold that something in this process keeps now. A flag
   * stored in a row's metadata sets `hasUncertainEffect` alone.
   */
  hasUncertainMark: boolean;
}

export interface AtomicUnitOptions {
  /**
   * No turn is alive that could still store a result: a tool call with no
   * stored result can get none any more. It then ends at its own row (and at
   * the results of the calls beside it that were answered) instead of taking
   * every later row into one unit, and is marked `hasUnansweredCall`, never
   * complete or answered. The caller alone knows whether a turn is alive.
   */
  closeUnanswered?: boolean;
}

/** Why an exact boundary cannot start a window (checkCutAt). Fixed labels. */
export type CutAtBlocker =
  | 'no-messages' | 'not-a-unit-start' | 'tool-exchange' | 'uncertain-effect' | 'unreviewed' | 'kept-over-budget';

export function getToolUseIds(msg: StoredMessage): string[] {
  const ids: string[] = [];
  for (const block of msg.content) {
    if (block.type === 'tool_use' && typeof (block as { id?: unknown }).id === 'string') {
      ids.push((block as { id: string }).id);
    }
  }
  return ids;
}

export function getToolResultIds(msg: StoredMessage): string[] {
  const ids: string[] = [];
  for (const block of msg.content) {
    if (block.type === 'tool_result' && typeof (block as { toolUseId?: unknown }).toolUseId === 'string') {
      ids.push((block as { toolUseId: string }).toolUseId);
    }
  }
  return ids;
}

function isMessageUncertain(msg: StoredMessage, uncertainSequences?: ReadonlySet<Sequence>): boolean {
  if (uncertainSequences?.has(msg.sequence)) return true;
  const meta = msg.metadata as Record<string, unknown> | undefined;
  if (!meta) return false;
  if (meta.uncertainEffect === true || meta.effectStatus === 'uncertain' || meta.inFlight === true) {
    return true;
  }
  return false;
}

/**
 * Group messages into atomic units that NEVER split a tool exchange
 * (`tool_use` -> matching `tool_result`s). Also marks units with incomplete
 * (in-flight / unanswered) tool exchanges or uncertain effects.
 */
export function buildAtomicUnits(
  messages: readonly StoredMessage[],
  estimateTokens: (msg: StoredMessage) => number,
  uncertainSequences?: ReadonlySet<Sequence>,
  options: AtomicUnitOptions = {},
): AtomicUnit[] {
  if (messages.length === 0) return [];

  // Map each tool_use id to the last message index containing its tool_result.
  const lastResultIndexById = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    for (const resId of getToolResultIds(messages[i]!)) {
      const prev = lastResultIndexById.get(resId) ?? -1;
      if (i > prev) lastResultIndexById.set(resId, i);
    }
  }

  const units: AtomicUnit[] = [];
  let i = 0;
  while (i < messages.length) {
    let endIdx = i;
    let hasIncompleteToolExchange = false;
    let hasUnansweredCall = false;

    // Expand endIdx transitively across any tool_use -> tool_result spans.
    let scan = i;
    while (scan <= endIdx) {
      const useIds = getToolUseIds(messages[scan]!);
      for (const uid of useIds) {
        const resIdx = lastResultIndexById.get(uid);
        if (resIdx === undefined) {
          if (options.closeUnanswered) {
            // No result can come any more: the call does not hold the rows after it.
            hasUnansweredCall = true;
            continue;
          }
          // Tool call has no result yet — exchange is incomplete / uncertain!
          hasIncompleteToolExchange = true;
          endIdx = messages.length - 1;
        } else if (resIdx > endIdx) {
          endIdx = resIdx;
        }
      }
      scan++;
    }

    let tokens = 0;
    let hasUncertainEffect = false;
    let hasUncertainMark = false;
    for (let j = i; j <= endIdx; j++) {
      tokens += estimateTokens(messages[j]!);
      if (isMessageUncertain(messages[j]!, uncertainSequences)) {
        hasUncertainEffect = true;
      }
      if (uncertainSequences?.has(messages[j]!.sequence)) hasUncertainMark = true;
    }

    units.push({
      startIdx: i,
      endIdx,
      startSeq: messages[i]!.sequence,
      endSeq: messages[endIdx]!.sequence,
      tokens,
      hasIncompleteToolExchange,
      hasUncertainEffect,
      hasUnansweredCall,
      hasUncertainMark,
    });
    i = endIdx + 1;
  }

  return units;
}

/**
 * Whether a window can start at exactly `startSequence`: it is the first row
 * of an atomic unit that is not the first unit, every unit before it is
 * reviewed (ends at or before `reviewedThroughSequence`), complete and
 * certain, and the rows kept from it fit `usableBudgetTokens`. The same
 * invariants as findSafeCoherentCut, asked of one boundary directly: a unit
 * of no tokens next to the boundary cannot make another boundary answer for
 * it.
 *
 * `relaxed` is for a caller that knows no turn is alive: an unanswered call
 * is closed (AtomicUnitOptions.closeUnanswered) and neither it nor a unit
 * whose uncertain effect is a flag stored with a row blocks: no turn is left
 * to settle either. A unit named by `uncertainSequences` (a mark or a
 * compression hold kept now, by something that is not a turn) blocks as
 * ever. Such units are still dropped only as what `reviewedThroughSequence`
 * already accounts for (credit, or a recorded gap), and this function marks
 * nothing answered.
 */
export function checkCutAt(
  messages: readonly StoredMessage[],
  startSequence: Sequence,
  options: SafeCutOptions & { relaxed?: boolean },
): { ok: true; keptTokens: number } | { ok: false; blocker: CutAtBlocker } {
  if (messages.length === 0) return { ok: false, blocker: 'no-messages' };
  const units = buildAtomicUnits(messages, options.estimateTokens, options.uncertainSequences,
    { closeUnanswered: options.relaxed === true });
  const start = units.findIndex((unit) => unit.startSeq === startSequence);
  if (start <= 0) return { ok: false, blocker: 'not-a-unit-start' };
  for (let u = 0; u < start; u++) {
    const unit = units[u]!;
    if (unit.hasIncompleteToolExchange) return { ok: false, blocker: 'tool-exchange' };
    if (unit.hasUncertainEffect && (options.relaxed !== true || unit.hasUncertainMark)) {
      return { ok: false, blocker: 'uncertain-effect' };
    }
    if (unit.endSeq > options.reviewedThroughSequence) return { ok: false, blocker: 'unreviewed' };
  }
  let keptTokens = 0;
  for (let u = start; u < units.length; u++) keptTokens += units[u]!.tokens;
  if (keptTokens > options.usableBudgetTokens) return { ok: false, blocker: 'kept-over-budget' };
  return { ok: true, keptTokens };
}

/**
 * Find a safe, coherent rollover cut point for `messages` (ordered oldest to newest).
 *
 * Invariants:
 * 1. NEVER cut unreviewed material: cutThroughSequence <= reviewedThroughSequence.
 * 2. NEVER cross a tool exchange: cuts occur ONLY between atomic units.
 * 3. NEVER treat uncertain effects or incomplete tool exchanges as reviewed:
 *    effective reviewed frontier stops strictly before any such unit.
 * 4. The retained suffix after the cut MUST fit within `usableBudgetTokens`.
 */
export function findSafeCoherentCut(
  messages: readonly StoredMessage[],
  options: SafeCutOptions,
): SafeCutResult {
  if (messages.length === 0) {
    return {
      ok: false,
      blocker: 'no-messages',
      reason: 'no messages in active window to cut',
      requiredReviewUpToSequence: null,
    };
  }

  const units = buildAtomicUnits(messages, options.estimateTokens, options.uncertainSequences);
  const targetKeep = Math.min(
    options.usableBudgetTokens,
    Math.max(1, Math.floor(options.targetKeepTokens ?? options.usableBudgetTokens * 0.5)),
  );

  // Suffix token sums: suffixTokens[k] = tokens of units[k..units.length-1].
  const suffixTokens = new Array<number>(units.length + 1).fill(0);
  for (let k = units.length - 1; k >= 0; k--) {
    suffixTokens[k] = suffixTokens[k + 1]! + units[k]!.tokens;
  }

  // Determine the highest unit index `maxCuttableUnitIdx` that can safely be
  // dropped (0..maxCuttableUnitIdx dropped, keeping maxCuttableUnitIdx+1..end).
  // We must keep at least the newest unit (so maxCuttableUnitIdx <= units.length - 2),
  // every dropped unit must be fully reviewed, complete, and certain.
  let maxCuttableUnitIdx = -1;
  let firstBlocker: 'unreviewed' | 'tool-exchange' | 'uncertain-effect' | null = null;
  let blockerReason = '';

  for (let u = 0; u < units.length - 1; u++) {
    const unit = units[u]!;
    if (unit.hasIncompleteToolExchange) {
      firstBlocker = 'tool-exchange';
      blockerReason = `incomplete tool exchange spanning sequences ${unit.startSeq}..${unit.endSeq} cannot be cut or treated as reviewed`;
      break;
    }
    if (unit.hasUncertainEffect) {
      firstBlocker = 'uncertain-effect';
      blockerReason = `uncertain effect in sequences ${unit.startSeq}..${unit.endSeq} cannot be treated as reviewed`;
      break;
    }
    if (unit.endSeq > options.reviewedThroughSequence) {
      firstBlocker = 'unreviewed';
      blockerReason = `messages through sequence ${unit.endSeq} are not yet reviewed (reviewedThrough=${options.reviewedThroughSequence})`;
      break;
    }
    maxCuttableUnitIdx = u;
  }

  // If even the newest unit alone exceeds usableBudgetTokens, no cut can fit.
  if (suffixTokens[units.length - 1]! > options.usableBudgetTokens) {
    const newest = units[units.length - 1]!;
    return {
      ok: false,
      blocker: newest.hasIncompleteToolExchange ? 'tool-exchange' : 'single-unit-oversized',
      reason: newest.hasIncompleteToolExchange
        ? `active incomplete tool exchange (${newest.tokens} tokens) exceeds usable budget (${options.usableBudgetTokens})`
        : `newest atomic unit (${newest.tokens} tokens) exceeds usable budget (${options.usableBudgetTokens})`,
      requiredReviewUpToSequence: newest.endSeq,
    };
  }

  // Among cuttable boundaries k in [0..maxCuttableUnitIdx], find one where
  // keeping units[k+1..end] fits within usableBudgetTokens.
  // Prefer the earliest cut that gets keptTokens <= targetKeep (minimal drop
  // that restores headroom), else the deepest cuttable boundary that still fits
  // within usableBudgetTokens.
  let bestCutUnitIdx = -1;
  for (let u = 0; u <= maxCuttableUnitIdx; u++) {
    const kept = suffixTokens[u + 1]!;
    if (kept <= options.usableBudgetTokens) {
      bestCutUnitIdx = u;
      if (kept <= targetKeep) {
        break;
      }
    }
  }

  if (bestCutUnitIdx >= 0) {
    const cutUnit = units[bestCutUnitIdx]!;
    const nextUnit = units[bestCutUnitIdx + 1]!;
    return {
      ok: true,
      cutThroughSequence: cutUnit.endSeq,
      nextAnchorSequence: nextUnit.startSeq,
      droppedCount: cutUnit.endIdx + 1,
      keptCount: messages.length - (cutUnit.endIdx + 1),
      keptTokens: suffixTokens[bestCutUnitIdx + 1]!,
    };
  }

  // Find the minimal unit index `neededUnitIdx` whose drop would make the suffix fit.
  let requiredReviewUpToSequence: Sequence | null = null;
  for (let u = 0; u < units.length - 1; u++) {
    if (suffixTokens[u + 1]! <= options.usableBudgetTokens) {
      requiredReviewUpToSequence = units[u]!.endSeq;
      break;
    }
  }

  return {
    ok: false,
    blocker: firstBlocker ?? 'unreviewed',
    reason:
      blockerReason ||
      `no safe reviewed cut fits usable budget (${options.usableBudgetTokens} tokens; reviewedThrough=${options.reviewedThroughSequence})`,
    requiredReviewUpToSequence,
  };
}
