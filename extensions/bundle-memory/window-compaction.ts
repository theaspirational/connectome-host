/**
 * nativeReview.compaction, for the conversation itself: a window whose Review does not fit one request, whole.
 *
 * A Review is sent the whole window. Only where that request is over the Review ceiling, its oldest part is replaced by a
 * note the Review's own model writes from it; where that is not enough, the next part too, by a model that has the first
 * note before it. The newest part always stays word for word, and so does the Timeline record before the window. Nothing
 * is cut inside a part: the model is given its messages as they are stored, and a part that does not fit a request of its
 * own is not asked for. Parts live only in the pass: nothing here is stored, and a restart begins the pass anew.
 *
 * The note stands for its messages only where it can be shown that the model was given all of them (each kind of Review
 * brings its own proof) and that the final request held the note. No model-free summary stands in for one.
 */
import type { NormalizedMessage } from '@animalabs/membrane';
import type { Sequence } from '@animalabs/context-manager';
import { proveOfferedBoundary, type NativeExposureProof } from './native-review.js';
import { DEFAULT_REVIEW_PROMPTS, type ReviewPrompts } from './review-prompts.js';

/** How many parts of a window may become notes. */
export const MAX_COMPACTED_PARTS = 2;
/** No plan of parts fits, or the notes came out too long for one. */
export const WINDOW_OVER_CEILING = 'over-ceiling';

/** A stretch of whole exchanges (buildAtomicUnits): a part ends only where one ends. */
export interface WindowUnit { startSeq: Sequence; endSeq: Sequence; tokens: number }

export interface CompactedPart { fromSequence: Sequence; throughSequence: Sequence; note: string }

/** The room of a window, in tokens, as measured. */
export interface WindowRoom {
  units: readonly WindowUnit[];
  ceilingTokens: number;
  /** The Review's first request over the whole window, with the reserves it cannot start without. */
  startTokens: number;
  /** Room to leave free beside that where the parts allow it. */
  spareTokens: number;
  /** What a request for a note holds beside the messages of its part, the reply included. */
  besideTokens: number;
  /** Planned size of a note that is not written yet. */
  noteTokens: number;
}

const sum = (units: readonly WindowUnit[], from: number, to: number): number => {
  let tokens = 0;
  for (let i = from; i < to; i++) tokens += units[i]!.tokens;
  return tokens;
};

/**
 * Where the next parts end (unit indexes, exclusive), from unit `from` on: the smallest part that makes the Review fit,
 * where one request can hold it; else the most one request holds, and a second part that does. Null: no such parts. The
 * last unit is never in one.
 */
export function planWindowParts(room: WindowRoom, from = 0, parts = MAX_COMPACTED_PARTS): number[] | null {
  const { units, ceilingTokens, besideTokens, noteTokens } = room;
  const over = room.startTokens + room.spareTokens - ceilingTokens;
  const endOf = (free: number): number | null => {
    for (let to = from + 1; to < units.length; to++) if (sum(units, from, to) >= free) return to;
    return null;
  };
  const one = endOf(over + noteTokens);
  if (one === null) return null;
  if (besideTokens + sum(units, from, one) <= ceilingTokens) return [one];
  if (parts < 2) return null;
  let first = from;
  while (first < one && besideTokens + sum(units, from, first + 1) <= ceilingTokens) first++;
  const two = endOf(over + 2 * noteTokens);
  if (first === from || two === null || besideTokens + noteTokens + sum(units, first, two) > ceilingTokens) return null;
  return [first, two];
}

/** The room with as much of its spare as the parts can leave free, or null where no parts make the Review fit. */
export function windowRoomFor(room: WindowRoom): WindowRoom | null {
  return [room, { ...room, spareTokens: 0 }].find((one) => planWindowParts(one) !== null) ?? null;
}

type Step<T, F> = ({ ok: true } & T) | { ok: false; failure: F };

/**
 * The two steps: the note of the first part, then, where the Review measured over it is still too long, of the second.
 * `compact` asks for one note, given the parts before it; `assemble` builds the Review's request over the parts and the
 * messages from unit `from` on, and measures it with the reserves it cannot start without.
 */
export async function compactWindow<A, F>(room: WindowRoom, io: {
  compact(parts: readonly CompactedPart[], from: number, to: number): Promise<Step<{ part: CompactedPart; tokens: number }, F>>;
  assemble(parts: readonly CompactedPart[], from: number): Promise<Step<{ review: A; startTokens: number }, F>>;
  tooLong: () => F;
}): Promise<Step<{ review: A; parts: readonly CompactedPart[] }, F>> {
  const parts: CompactedPart[] = [];
  let now = room;
  let from = 0;
  while (parts.length < MAX_COMPACTED_PARTS) {
    const plan = planWindowParts(now, from, MAX_COMPACTED_PARTS - parts.length);
    if (!plan) break;
    const to = plan[0]!;
    const written = await io.compact(parts, from, to);
    if (!written.ok) return written;
    parts.push(written.part);
    now = { ...now, besideTokens: now.besideTokens + written.tokens, startTokens: now.startTokens - sum(room.units, from, to) + written.tokens };
    from = to;
    // Known to be too long yet: no request is assembled for it.
    if (plan.length > 1) continue;
    const assembled = await io.assemble(parts, from);
    if (!assembled.ok) return assembled;
    if (assembled.startTokens <= room.ceilingTokens) return { ok: true, review: assembled.review, parts };
    now = { ...now, startTokens: assembled.startTokens };
  }
  return { ok: false, failure: io.tooLong() };
}

/** What asks for the note of a part, after its messages. `context`: what precedes the window (timelineContextText). */
export function windowCompactionAsk(input: {
  fromSequence: Sequence; throughSequence: Sequence; later: boolean; noteTokens: number; context?: string;
}, p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS): string {
  return [
    ...(input.context !== undefined ? [input.context] : []),
    p.text('windowCompaction.ask', {
      fromSequence: input.fromSequence, throughSequence: input.throughSequence,
      earlier: input.later ? p.text('windowCompaction.earlier') : '',
      // About two tokens a word, in any language.
      words: Math.floor(input.noteTokens / 2),
    }),
  ].join('\n\n');
}

/** The note as every later request holds it. */
export function windowCompactionNote(fromSequence: Sequence, throughSequence: Sequence, summary: string, p: ReviewPrompts = DEFAULT_REVIEW_PROMPTS): string {
  return p.text('windowCompaction.note', { fromSequence, throughSequence, summary });
}

/** Whether `base` holds each note, whole, once and in order. */
export function carriesNotes(base: readonly NormalizedMessage[], notes: readonly string[]): boolean {
  let after = -1;
  return notes.every((note) => {
    const at = base.flatMap((message, i) => message.content.flatMap((block) => (block.type === 'text' && block.text === note ? [i] : [])));
    const ok = at.length === 1 && at[0]! >= after;
    after = at[0] ?? after;
    return ok;
  });
}

/**
 * proveOfferedBoundary for a request that opens with `notes`: they stand in it whole, and every eligible row is proven by
 * the request itself. The rows behind a note were proven by the request that asked for it.
 */
export function proveCompactedBoundary(params: Parameters<typeof proveOfferedBoundary>[0], notes: readonly string[]): NativeExposureProof {
  if (!carriesNotes(params.base, notes)) {
    return { provedCount: 0, eligibleCount: params.eligible.length, stop: { sequence: params.eligible[0]?.sequence ?? null, code: 'not-carried' } };
  }
  return proveOfferedBoundary(params);
}
