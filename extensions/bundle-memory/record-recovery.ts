/**
 * nativeReview.v1Handoff: the Timeline record of a stretch whose Review was credited and left none.
 *
 * The stretch's memory work is done, so this pass can only write text: it has no memory client, no tool and no write
 * path, and what it returns is the record or a fixed code. Its request is the memory pack and the whole stretch
 * (late-transcript.ts), after the complete record of the stretch before it. A cut part of what was said must be read to
 * its end first, by the same reader a Gap Review has; otherwise there is no record.
 *
 * No request over the ceiling is sent (`fits`), in any round. Each round holds everything before it, so where the cut
 * parts that must be read do not fit beside the first request, not even that one is sent.
 */
import type { Membrane, NormalizedMessage, NormalizedRequest } from '@animalabs/membrane';
import type { LateSourceReader } from './late-transcript.js';
import type { ReviewPrompts } from './review-prompts.js';
import { locateDecisionObject, MAX_RBW_HANDOFF_CHARS, MAX_RBW_SOURCE_REFS, parseRbwHandoff } from './review-runner.js';
import type { Sequence } from '@animalabs/context-manager';

/** Model rounds of one pass: the reading of cut parts, one correction, the record. */
export const RECORD_ONLY_MAX_ROUNDS = 10;
/** The stretch does not fit the ceiling, whatever the replies are: nothing was sent, and another try ends the same way. */
export const RECORD_OVER_CEILING = 'record-over-ceiling';
const RECORD_ONLY_KEYS = new Set(['handoff', 'incomplete', 'source']);

export type RecordOnlyOutcome =
  | { ok: true; record: string; pages: number }
  /** `withdrawn`: the resident has priority, or the Host stopped; nothing was decided. */
  | { ok: false; code: string; withdrawn?: true };

/** The opening message of the pass. */
export function recordOnlyPrompt(input: {
  transcript: string; done?: { summary: string; writes: readonly string[] }; instructions?: string; prompts: ReviewPrompts;
}): string {
  const p = input.prompts;
  const { done, instructions } = input;
  return [
    p.text('recordOnly.intro'),
    ...(done ? [p.text('recordOnly.done', {
      summary: done.summary || '(no summary)',
      writes: done.writes.length > 0 ? p.text('recordOnly.wrote', { pages: done.writes.join(', ') }) : '',
    })] : []),
    p.text('recordOnly.reply', { maxChars: MAX_RBW_HANDOFF_CHARS }),
    instructions === undefined ? p.text('handoffRecord.arrangement').trim()
      : `${p.text('handoffRecord.guidanceHeader')}\n${instructions}`,
    p.text('handoffRecord.rules').trim(),
    p.text('handoffRecord.closing'),
    p.text('recordOnly.end'),
    p.text('recordOnly.source', { maxRefs: MAX_RBW_SOURCE_REFS }),
    input.transcript,
  ].join('\n\n');
}

export async function writeMissingRecord(options: {
  membrane: Membrane;
  model: string;
  system: string;
  prompt: string;
  reader: LateSourceReader;
  /** The stored rows of the stretch: a cut part of what was said in them must be read. */
  rows: readonly Sequence[];
  maxTokens: number;
  signal: AbortSignal;
  prompts: ReviewPrompts;
  /** Whether a request, with the whole output it may ask for, stays within the ceiling. Asked of every request before it is sent. */
  fits: (request: Pick<NormalizedRequest, 'system' | 'messages'>) => boolean;
  /** Asked before every request and once after the last: a code ends the pass. */
  gate: () => { code: string; withdrawn: boolean } | null;
}): Promise<RecordOnlyOutcome> {
  const { reader, prompts: p } = options;
  const conversation: NormalizedMessage[] = [{ participant: 'MemoryReview', content: [{ type: 'text', text: options.prompt }] }];
  const stopped = (): RecordOnlyOutcome | null => {
    const stop = options.gate();
    return stop && { ok: false, code: stop.code, ...(stop.withdrawn ? { withdrawn: true as const } : {}) };
  };
  const unread = reader.unreadSaid();
  const least: NormalizedMessage[] = unread.length === 0 ? conversation
    : [...conversation, { participant: 'MemoryReview', content: [{ type: 'text', text: unread.join('\n') }] }];
  if (!options.fits({ messages: least, system: options.system })) return stopped() ?? { ok: false, code: RECORD_OVER_CEILING };
  let corrected = false;
  for (let round = 1; round <= RECORD_ONLY_MAX_ROUNDS; round++) {
    const stop = stopped();
    if (stop) return stop;
    if (!options.fits({ messages: conversation, system: options.system })) return { ok: false, code: 'record-reading-over-ceiling' };
    let text: string;
    try {
      const reply = await options.membrane.complete({
        messages: conversation, system: options.system, assistantParticipant: 'MemoryReviewAssistant',
        config: { model: options.model, maxTokens: options.maxTokens },
      }, { signal: options.signal });
      text = reply.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n').trim();
    } catch {
      return stopped() ?? (options.signal.aborted ? { ok: false, code: 'ordinary-priority', withdrawn: true } : { ok: false, code: 'request-failed' });
    }
    const ended = stopped();
    if (ended) return ended;
    const answer = (said: string): void => {
      conversation.push({ participant: 'MemoryReviewAssistant', content: [{ type: 'text', text: text || '(no text)' }] },
        { participant: 'MemoryReview', content: [{ type: 'text', text: said }] });
    };
    const reply = parseRecordOnly(text);
    if (reply.kind === 'refused') {
      if (corrected) return { ok: false, code: 'record-reply-invalid' };
      corrected = true;
      answer(p.text('recordOnly.refused'));
      continue;
    }
    if (reply.kind === 'source') {
      const pages = reply.refs.map((ref) => {
        const read = reader.page(ref);
        return JSON.stringify(read.ok ? read.page : { ref: String(ref).slice(0, 80), refused: p.text(`corrections.sourceRefused.${read.why}`) });
      });
      answer(p.text('recordOnly.read', { pages: pages.join('\n') }));
      continue;
    }
    if (reply.incomplete) return { ok: false, code: 'record-incomplete' };
    // The Host's own fact, whatever the reply says: a record is of the whole stretch or it is none.
    const left = reader.unread();
    if (left.texts + left.inputs > 0) {
      if (reader.remainingChars === 0) return { ok: false, code: 'record-source-unread' };
      answer(p.text('recordOnly.unread', { refs: reader.unreadIn(options.rows, true).slice(0, MAX_RBW_SOURCE_REFS).join(', ') }));
      continue;
    }
    return { ok: true, record: reply.record, pages: reader.pages };
  }
  return { ok: false, code: 'record-rounds-exhausted' };
}

type RecordOnlyReply = { kind: 'refused' } | { kind: 'source'; refs: unknown[] } | { kind: 'record'; record: string; incomplete: boolean };

/** Only a record or a request to read on. Any other field (an action, an update, a query) refuses the whole reply. */
export function parseRecordOnly(text: string): RecordOnlyReply {
  let parsed: Record<string, unknown>;
  try {
    parsed = locateDecisionObject(text, false);
  } catch {
    return { kind: 'refused' };
  }
  if (Object.keys(parsed).some((key) => !RECORD_ONLY_KEYS.has(key))) return { kind: 'refused' };
  if (parsed.source !== undefined) {
    const refs = parsed.source;
    if (parsed.handoff !== undefined || !Array.isArray(refs) || refs.length === 0 || refs.length > MAX_RBW_SOURCE_REFS) return { kind: 'refused' };
    return { kind: 'source', refs };
  }
  const record = parseRbwHandoff(parsed.handoff);
  if (record === undefined || (parsed.incomplete !== undefined && typeof parsed.incomplete !== 'boolean')) return { kind: 'refused' };
  return { kind: 'record', record, incomplete: parsed.incomplete === true };
}
