import type { Sequence, StoredMessage } from '@animalabs/context-manager';

export interface SafeCutOptions {
  /** Highest Chronicle sequence that Memory Review has durably reviewed. */
  reviewedThroughSequence: Sequence;
  /** Usable input token budget (maxTokens - reserveForResponse). */
  usableBudgetTokens: number;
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
 * certain, and the rows kept from it fit `usableBudgetTokens`. Asked of one
 * boundary directly: a unit of no tokens next to the boundary cannot make
 * another boundary answer for it.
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
