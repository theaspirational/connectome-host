// Default-held signed-thinking wire witness (native-review.ts
// signedThinkingWitness, private-provider-attempt.ts
// witnessSerializedMessagesBody). Synthetic placeholders only: no provider,
// network, credential or private history; no signature is decoded.
import { describe, expect, test } from 'bun:test';
import type { ContentBlock, NormalizedMessage } from '@animalabs/membrane';
import {
  nativeOpeningFingerprint,
  signedThinkingWitness,
  type CompiledForBase,
  type RoundCarrierEvidence,
  type RoundFidelity,
} from '../extensions/bundle-memory/native-review.js';
import { witnessSerializedMessagesBody, type SignedThinkingWireWitness } from '../src/private-provider-attempt.js';

const SIG_A = 'synthetic-signature-placeholder-a';
const SIG_B = 'synthetic-signature-placeholder-b';
const AGENT = 'PilotAgent';

const carrier = (signature: string, thinking = ''): ContentBlock => ({ type: 'thinking', thinking, signature } as ContentBlock);
const text = (t: string): ContentBlock => ({ type: 'text', text: t } as ContentBlock);

interface Row { id: string; sequence: number; participant: string; content: ContentBlock[] }

/** Stored rows, a compile of them (raw, one body each), and a base carrying the compiled blocks by identity. */
function fixture(rows: Row[], opts: { stamp?: boolean } = {}) {
  const compiledMessages: NormalizedMessage[] = rows.map((r) => ({
    participant: r.participant,
    content: r.content.map((b) => (opts.stamp && b.type === 'thinking' ? { ...b, tokenEstimate: 3 } as ContentBlock : b)),
  }));
  // The stored content is what the compile was taken from (a stamped compile compares against stamped rows).
  const stored = rows.map((r, i) => ({ id: r.id, sequence: r.sequence, content: compiledMessages[i]!.content }));
  const compiled: CompiledForBase = {
    messages: compiledMessages,
    provenance: {
      compileId: 'c1', namespace: 'n', branch: { name: 'main', id: 'b1' }, layout: null, strategy: 's',
      messages: rows.map((r) => ({ kind: 'raw', bodies: [{ messageId: r.id, sequence: r.sequence, complete: true }] })),
    } as unknown as CompiledForBase['provenance'],
  };
  const base: NormalizedMessage[] = compiledMessages.map((m) => ({
    participant: m.participant,
    content: m.content.map((b) => {
      if (!opts.stamp || b.type !== 'thinking') return b;
      const { tokenEstimate: _t, ...rest } = b as ContentBlock & { tokenEstimate?: unknown };
      return rest as ContentBlock;
    }),
    metadata: m.metadata,
  }));
  return { base, compiled, stored, openedFingerprint: nativeOpeningFingerprint(base, compiled) };
}

/** The serialized body a Messages call would hand to transport for `base` (Anthropic wire form). */
function serialized(base: readonly NormalizedMessage[], opts: { control?: boolean; edit?: (body: { messages: Array<{ role: string; content: unknown[] }> }) => void } = {}): string {
  const body = {
    model: 'claude-opus-5-5',
    thinking: { type: 'adaptive', display: 'omitted', ...(opts.control === false ? {} : { block_binding: { prefix_mismatch_behavior: 'drop_block' } }) },
    messages: base.map((m) => ({
      role: m.participant === AGENT ? 'assistant' : 'user',
      content: m.content.map((b) => (b.type === 'thinking'
        ? { type: 'thinking', thinking: (b as { thinking: string }).thinking, signature: (b as { signature: string }).signature }
        : { type: 'text', text: (b as { text: string }).text })),
    })),
  };
  opts.edit?.(body);
  return JSON.stringify(body);
}

const round = (wire: SignedThinkingWireWitness | undefined, more: Partial<RoundCarrierEvidence> = {}): RoundCarrierEvidence => ({
  wire, calls: 1, untransformed: true, ...more,
});
const established: RoundFidelity = { established: true, altered: [] };

function witness(f: ReturnType<typeof fixture>, rounds: Array<RoundCarrierEvidence | undefined>, more: { fidelity?: RoundFidelity; openedFingerprint?: string } = {}) {
  return signedThinkingWitness({
    base: f.base,
    compiled: f.compiled,
    fidelity: more.fidelity ?? established,
    rounds,
    stored: f.stored,
    branch: { name: 'main', id: 'b1' },
    ...(('openedFingerprint' in more ? more.openedFingerprint : f.openedFingerprint) !== undefined
      ? { openedFingerprint: ('openedFingerprint' in more ? more.openedFingerprint : f.openedFingerprint)! }
      : {}),
  });
}

const rowsOne = (): Row[] => [
  { id: 'm1', sequence: 1, participant: 'User', content: [text('We meet on Thursdays.')] },
  { id: 'm2', sequence: 2, participant: AGENT, content: [carrier(SIG_A), text('Noted.')] },
  { id: 'm3', sequence: 3, participant: 'User', content: [text('Thanks.')] },
];

describe('serialized Messages body witness', () => {
  test('reads only form, position, role, control and a signature digest from the serialized body', () => {
    const f = fixture(rowsOne());
    const w = witnessSerializedMessagesBody(serialized(f.base))!;
    expect(w.bindingControl).toBe(true);
    expect(w.occurrences).toHaveLength(1);
    expect(w.occurrences[0]).toMatchObject({ message: 1, block: 0, assistant: true, exactForm: true, emptyDisplay: true });
    expect(w.occurrences[0]!.signatureDigest).toMatch(/^[0-9a-f]{64}$/);
    // Nothing of the carrier itself is kept.
    expect(JSON.stringify(w)).not.toContain(SIG_A);
  });

  test('a body that is not a serialized string (an SDK params object, a stream) or not JSON witnesses nothing', () => {
    const f = fixture(rowsOne());
    expect(witnessSerializedMessagesBody(JSON.parse(serialized(f.base)))).toBeUndefined();
    expect(witnessSerializedMessagesBody(new ReadableStream())).toBeUndefined();
    expect(witnessSerializedMessagesBody('{not json')).toBeUndefined();
    expect(witnessSerializedMessagesBody(JSON.stringify({ model: 'x' }))).toBeUndefined();
  });

  test('over a limit witnesses nothing: a body longer than the cap is not parsed, more thinking blocks than the cap are abandoned', () => {
    const f = fixture(rowsOne());
    const body = serialized(f.base);
    expect(witnessSerializedMessagesBody(body, { maxBodyChars: body.length, maxOccurrences: 1 })).toBeDefined();
    expect(witnessSerializedMessagesBody(body, { maxBodyChars: body.length - 1, maxOccurrences: 1 })).toBeUndefined();
    expect(witnessSerializedMessagesBody(body, { maxBodyChars: body.length, maxOccurrences: 0 })).toBeUndefined();
    // An over-limit round is a round with no wire witness: held, nothing else changes.
    expect(witness(f, [round(witnessSerializedMessagesBody(body, { maxBodyChars: 1, maxOccurrences: 1 }))]))
      .toEqual({ credit: 'held', rounds: 1, occurrences: 1, witnessed: 0, firstHeld: { sequence: null, code: 'no-wire-witness' } });
  });

  test('no control, an extra member or an unsigned block are recorded as such', () => {
    const f = fixture(rowsOne());
    expect(witnessSerializedMessagesBody(serialized(f.base, { control: false }))!.bindingControl).toBe(false);
    const extra = witnessSerializedMessagesBody(serialized(f.base, { edit: (b) => { (b.messages[1]!.content[0] as Record<string, unknown>).cache_control = { type: 'ephemeral' }; } }))!;
    expect(extra.occurrences[0]!.exactForm).toBe(false);
    const unsigned = witnessSerializedMessagesBody(serialized(f.base, { edit: (b) => { (b.messages[1]!.content[0] as Record<string, unknown>).signature = ''; } }))!;
    expect(unsigned.occurrences[0]!.signatureDigest).toBeUndefined();
  });
});

describe('signed-thinking witness: default-held, every round, ordered identity', () => {
  test('an exact empty-display carrier on every round\'s serialized body is witnessed, and credit stays held', () => {
    const f = fixture(rowsOne());
    const wire = witnessSerializedMessagesBody(serialized(f.base));
    const w = witness(f, [round(wire), round(wire)]);
    expect(w).toEqual({ credit: 'held', rounds: 2, occurrences: 1, witnessed: 1 });
    expect(JSON.stringify(w)).not.toContain(SIG_A);
  });

  test('a base with no thinking blocks examines none, and counts every base thinking block whatever its origin', () => {
    const f = fixture([{ id: 'm1', sequence: 1, participant: 'User', content: [text('a')] }]);
    expect(witness(f, [])).toEqual({ credit: 'held', rounds: 0, occurrences: 0, witnessed: 0 });
  });

  test('AF\'s pricing stamp on the compiled block (base holds the unstamped copy) still links', () => {
    const f = fixture(rowsOne(), { stamp: true });
    expect(witness(f, [round(witnessSerializedMessagesBody(serialized(f.base)))])).toMatchObject({ witnessed: 1 });
  });

  test('visible thinking is held, never exempt', () => {
    const rows = rowsOne();
    rows[1]!.content[0] = carrier(SIG_A, 'synthetic-visible-placeholder');
    const f = fixture(rows);
    const w = witness(f, [round(witnessSerializedMessagesBody(serialized(f.base)))]);
    expect(w).toEqual({ credit: 'held', rounds: 1, occurrences: 1, witnessed: 0, firstHeld: { sequence: 2, code: 'visible-thinking' } });
  });

  const held = (f: ReturnType<typeof fixture>, rounds: Array<RoundCarrierEvidence | undefined>, more?: Parameters<typeof witness>[2]) => {
    const w = witness(f, rounds, more);
    expect(w.witnessed).toBe(0);
    expect(w.credit).toBe('held');
    return w.firstHeld?.code;
  };

  test('fail closed: absent control, a reported transformation, a retry, or a round with no wire witness (Codex, unread body)', () => {
    const f = fixture(rowsOne());
    const ok = witnessSerializedMessagesBody(serialized(f.base));
    const noControl = witnessSerializedMessagesBody(serialized(f.base, { control: false }));
    expect(held(f, [round(ok), round(noControl)])).toBe('binding-control-absent');
    expect(held(f, [round(ok, { untransformed: false })])).toBe('transformed');
    expect(held(f, [round(ok, { calls: 2 })])).toBe('retried');
    expect(held(f, [round(ok), undefined])).toBe('no-wire-witness');
    expect(held(f, [round(undefined)])).toBe('no-wire-witness');
    expect(held(f, [])).toBe('no-wire-witness');
  });

  test('fail closed: count, order, duplicate and grouping mismatches between base and wire', () => {
    const two = (): Row[] => [
      { id: 'm1', sequence: 1, participant: 'User', content: [text('a')] },
      { id: 'm2', sequence: 2, participant: AGENT, content: [carrier(SIG_A), text('b')] },
      { id: 'm3', sequence: 3, participant: AGENT, content: [carrier(SIG_B), text('c')] },
    ];
    const f = fixture(two());
    expect(witness(f, [round(witnessSerializedMessagesBody(serialized(f.base)))])).toMatchObject({ occurrences: 2, witnessed: 2 });
    // A carrier dropped from the body.
    expect(held(f, [round(witnessSerializedMessagesBody(serialized(f.base, { edit: (b) => { b.messages[2]!.content.shift(); } })))])).toBe('count-mismatch');
    // The two carriers swapped.
    expect(held(f, [round(witnessSerializedMessagesBody(serialized(f.base, { edit: (b) => {
      const x = b.messages[1]!.content[0]; b.messages[1]!.content[0] = b.messages[2]!.content[0]!; b.messages[2]!.content[0] = x!;
    } })))])).toBe('order-mismatch');
    // The two assistant messages merged into one wire message.
    expect(held(f, [round(witnessSerializedMessagesBody(serialized(f.base, { edit: (b) => {
      b.messages[1]!.content.push(...b.messages[2]!.content); b.messages.splice(2, 1);
    } })))])).toBe('ambiguous');
    // A carrier moved into a user message: that occurrence alone is held.
    expect(witness(f, [round(witnessSerializedMessagesBody(serialized(f.base, { edit: (b) => { b.messages[2]!.role = 'user'; } })))]))
      .toEqual({ credit: 'held', rounds: 1, occurrences: 2, witnessed: 1, firstHeld: { sequence: 3, code: 'ambiguous' } });
    // An extra member on the wire.
    expect(witness(f, [round(witnessSerializedMessagesBody(serialized(f.base, { edit: (b) => { (b.messages[1]!.content[0] as Record<string, unknown>).extra = 1; } })))]))
      .toEqual({ credit: 'held', rounds: 1, occurrences: 2, witnessed: 1, firstHeld: { sequence: 2, code: 'inexact-form' } });
    // The same signature twice in the base.
    const dup = two();
    dup[2]!.content[0] = carrier(SIG_A);
    const fd = fixture(dup);
    expect(held(fd, [round(witnessSerializedMessagesBody(serialized(fd.base)))])).toBe('duplicate');
  });

  test('fail closed: pass fidelity, altered, mutated, unsigned, or a carrier with no stored origin', () => {
    const f = fixture(rowsOne());
    const ok = witnessSerializedMessagesBody(serialized(f.base));
    expect(held(f, [round(ok)], { fidelity: { established: false, altered: [] } })).toBe('fidelity-unknown');
    expect(held(f, [round(ok)], { fidelity: { established: true, altered: [1] } })).toBe('altered');
    expect(held(f, [round(ok)], { openedFingerprint: 'other' })).toBe('mutated');
    const rows = rowsOne();
    rows[1]!.content[0] = carrier('');
    const fu = fixture(rows);
    expect(held(fu, [round(witnessSerializedMessagesBody(serialized(fu.base)))])).toBe('unsigned');
    // A base message that is not a stored row (a copy with no compiled origin).
    const copy = fixture(rowsOne());
    const base = copy.base.map((m, j) => (j === 1 ? { ...m, content: m.content.map((b) => ({ ...b }) as ContentBlock) } : m));
    const w = signedThinkingWitness({
      base, compiled: copy.compiled, fidelity: established, rounds: [round(witnessSerializedMessagesBody(serialized(base)))],
      stored: copy.stored, branch: { name: 'main', id: 'b1' }, openedFingerprint: nativeOpeningFingerprint(base, copy.compiled)!,
    });
    expect(w).toMatchObject({ witnessed: 0, firstHeld: { sequence: null, code: 'not-stored' } });
  });
});
