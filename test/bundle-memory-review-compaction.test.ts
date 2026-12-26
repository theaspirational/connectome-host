/**
 * nativeReview.compaction: a native Review pass folds its older private rounds into one note instead of
 * ending at the ceiling, re-reads what a fold removed before updating it, and sends a round the provider
 * refused as too long again once. The fold itself (AF compactPrivateTail with context-manager's chain) is
 * stood in for here by a fold with the same contract; the Host-side rules are what is tested.
 */
import './bundle-memory-host.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compactPrivateTail } from '@animalabs/agent-framework';
import type { StoredMessage } from '@animalabs/context-manager';
import { Membrane, type ContentBlock, type NormalizedMessage, type NormalizedRequest, type ProviderAdapter } from '@animalabs/membrane';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/index.js';
import { NATIVE_REVIEW_HOST_PARTICIPANT, nativeOpeningFingerprint, type PrivateRoundSend, type RequestTokenEstimator } from '../extensions/bundle-memory/native-review.js';
import { digest, type ReviewMemory, type ReviewQueryResult, type ReviewShowResult } from '../extensions/bundle-memory/okfy.js';
import {
  COMPACTION_NOTE_LEAD,
  compactionWindowTokens,
  detectPrivateTailCompactor,
  foldKeepCounts,
  joinHostRuns,
  MAX_FOLD_ATTEMPTS,
  passJournalSummary,
  renderCompactionNote,
  type CompactedTail,
  type FoldPrivateTail,
  type NativeReviewCompaction,
} from '../extensions/bundle-memory/review-compaction.js';
import { COMPACTION_NOTE_RESERVE_TOKENS, summaryRoomTokens, defaultLookupReserveTokens, DEFAULT_READ_BEFORE_WRITE_LIMITS } from '../extensions/bundle-memory/review-room.js';
import { runMemoryReview, type NativeReviewPassOptions } from '../extensions/bundle-memory/review-runner.js';

const AGENT = 'PilotAgent';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const noteText = (id: string, size = 370) => `Synthetic note ${id}. ${'x'.repeat(size)}`;

function fakeMemory(size = 370) {
  const calls: Array<{ op: string; arg: string }> = [];
  const memory: ReviewMemory = {
    async readNote() { return ''; },
    async query(text): Promise<ReviewQueryResult> {
      calls.push({ op: 'query', arg: text });
      return { query: text, results: [{ id: 'notes/meetings', type: 'Memory', title: 'Meetings', description: 'Synthetic', score: 1 }], omitted: [] };
    },
    async show(id): Promise<ReviewShowResult> {
      calls.push({ op: 'show', arg: id });
      const content = noteText(id, size);
      return { id, exists: true, content, sha256: digest(content), truncated: false };
    },
    async takesOrigin() { return false; },
    async write(id) {
      calls.push({ op: 'write', arg: id });
      return { commit: 'c'.repeat(40), sha256: 'd'.repeat(64) };
    },
    async close() {},
  };
  return { memory, calls };
}

function setup(size = 370) {
  const dir = mkdtempSync(join(tmpdir(), 'bm-compaction-'));
  dirs.push(dir);
  const bundlePath = join(dir, 'bundle');
  for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
  writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Synthetic native Review DNA.\n');
  writeFileSync(join(bundlePath, 'core/standing.md'),
    '---\ntype: Memory\ntitle: Standing context\ndescription: Synthetic core.\n---\nSynthetic core: a fictional test team.\n');
  const config = resolveBundleMemoryConfig({
    bundlePath,
    dnaSha256: readDnaManifest(bundlePath).sha256,
    readBeforeWrite: { enabled: true },
    nativeReview: { enabled: true },
  });
  const coordinator = new BundleMemoryCoordinator(config);
  const fake = fakeMemory(size);
  coordinator.reviewMemory = fake.memory;
  // The disk core is the confirmed generation's.
  const dna = coordinator.refreshAndVerifyDna();
  if (!dna.ok) throw new Error('fixture DNA unverified');
  const core = coordinator.loadDiskCore(dna.text);
  coordinator.installActiveCore(core, dna.sha256);
  coordinator.setActiveGeneration({ ...coordinator.getActiveGeneration(), coreSha256: core.sha256 });
  const messages: StoredMessage[] = [
    { id: 'm1', sequence: 1, participant: 'Owner', content: [{ type: 'text', text: 'Our team meets on Thursdays now.' }], timestamp: new Date(0) },
    { id: 'm2', sequence: 2, participant: AGENT, content: [{ type: 'text', text: 'Noted: Thursdays.' }], timestamp: new Date(0) },
  ] as unknown as StoredMessage[];
  return { coordinator, fake, messages };
}

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const lookup = (...shows: string[]) => JSON.stringify({ action: 'lookup', candidates: ['meetings'], queries: [{ text: 'meetings' }], shows });
const noChange = JSON.stringify({ action: 'no_change', summary: 'covered', candidates: ['meetings'] });
const update = (path: string) => JSON.stringify({
  action: 'plan', summary: 'update', candidates: ['meetings'],
  updates: [{ path, mode: 'update', content: 'Meetings are on Thursdays.' }],
});

/** Private rounds answered from a script; each round's tail is recorded as sent. */
function scripted(replies: Array<string | Error>) {
  const sent: NormalizedMessage[][] = [];
  const send = (async (tail: readonly NormalizedMessage[]) => {
    sent.push([...tail]);
    const next = replies.shift();
    if (next === undefined) throw new Error('no scripted reply');
    if (next instanceof Error) throw next;
    return { kind: 'response', content: text(next), fidelity: { established: true, altered: [] } };
  }) as unknown as PrivateRoundSend;
  return { send, sent };
}

/** A fold with compactPrivateTail's contract: head kept, the last rounds kept, the rounds between (and an earlier note) become one note. */
function standInFold(calls: Array<{ previous?: string }>): FoldPrivateTail {
  return async (tail, { keepRecentRounds, previous, journal }) => {
    calls.push(previous ? { previous: previous.summary } : {});
    let from = 1;
    if (previous) {
      const at = tail.indexOf(previous.note);
      if (at >= from) from = at;
    }
    const starts: number[] = [];
    for (let i = from; i < tail.length; i++) if (tail[i]!.participant === AGENT) starts.push(i);
    const kept = keepRecentRounds === 0 ? [] : starts.slice(-keepRecentRounds);
    const to = kept.length > 0 ? kept[0]! : tail.length;
    const span = tail.slice(from, to).filter((m) => m !== previous?.note);
    if (span.length === 0 || starts.length <= kept.length) return null;
    const summary = journal(span, previous?.summary);
    const note: NormalizedMessage = { participant: NATIVE_REVIEW_HOST_PARTICIPANT, content: renderCompactionNote(summary) };
    const folded: CompactedTail = {
      tail: [...tail.slice(0, from), note, ...tail.slice(to)],
      compaction: { note, summary },
      replaced: { from, to },
      outcome: { summary, method: 'journal', model: null },
    };
    return folded;
  };
}

const estimate: RequestTokenEstimator = (r) => {
  if (!r.messages) throw new Error('Expected messages in the review request');
  return Math.ceil(JSON.stringify(r.messages).length / 4);
};

function native(send: PrivateRoundSend, ceilingTokens: number, compaction?: NativeReviewCompaction): NativeReviewPassOptions {
  return {
    prefix: { messages: [], system: '', assistantParticipant: AGENT, config: { model: 'mock', maxTokens: 64 } },
    sendRound: send,
    ceiling: { ok: true, ceilingTokens, configuredLimitTokens: ceilingTokens, overrideActive: false },
    outputReserveTokens: 0,
    estimateRequestTokens: estimate,
    branch: { name: 'main' },
    fence: 'f',
    ...(compaction ? { compaction } : {}),
  };
}

const membrane = new Membrane({ name: 'unused', supportsModel: () => true } as unknown as ProviderAdapter);

async function run(s: ReturnType<typeof setup>, nativeOptions: NativeReviewPassOptions) {
  return runMemoryReview(s.coordinator, {
    messages: s.messages, reviewedThroughSequence: 0, membrane, model: 'mock', estimateTokens: () => 10,
    revalidateBeforeWrite: () => ({ ok: true }),
    native: nativeOptions,
  });
}

/** The size of the pass's first request (its opening prompt), to size a ceiling a few rounds above it. */
async function firstRequestTokens(): Promise<number> {
  const s = setup();
  const { send, sent } = scripted([noChange]);
  await run(s, native(send, 10_000_000));
  return estimate({ messages: [...sent[0]!] } as NormalizedRequest);
}

/**
 * How the pass ended: 'no_change' once it reached that final decision. Without the ordinary compile this
 * fixture has no exposure proof, so a final no_change is withheld from credit; that is the decision reached.
 */
function decision(result: unknown): string | undefined {
  const r = result as { ok: boolean; nativeCreditWithheld?: { finalAction?: string } };
  return r.ok ? 'credited' : r.nativeCreditWithheld?.finalAction;
}

function compactionOf(fold: FoldPrivateTail, over: Partial<NativeReviewCompaction> = {}): NativeReviewCompaction {
  return { triggerFraction: 1, keepRecentRounds: 1, fold, isContextLengthRefusal: (e) => String(e).includes('too long'), ...over };
}

describe('nativeReview.compaction', () => {
  test('a pass past its ceiling folds older rounds and reads on; without a fold it is told what had no room, and decides with what it has', async () => {
    // Room for the note of a fold and one read of about 900 tokens, with a little to spare: three to four such rounds.
    const ceiling = await firstRequestTokens() + COMPACTION_NOTE_RESERVE_TOKENS + 1_200;
    const pages = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((n) => `notes/${n}`);
    const script = () => [...pages.map((id) => lookup(id)), noChange];

    const plain = setup(3_000);
    const before = scripted([...pages.slice(0, 6).map((id) => lookup(id)), noChange]);
    expect(decision(await run(plain, native(before.send, ceiling)))).toBe('no_change');
    const told = JSON.stringify(before.sent.at(-1));
    expect(told).toContain(noteText('notes/a', 3_000));
    expect(told).not.toContain(noteText('notes/f', 3_000));
    expect(told).toMatch(/notRead[^}]*notes\/f/);
    expect(told).toContain('There was no room for these in this answer.');
    for (const tail of before.sent) expect(estimate({ messages: tail } as NormalizedRequest)).toBeLessThanOrEqual(ceiling);

    const s = setup(3_000);
    const folds: Array<{ previous?: string }> = [];
    const { send, sent } = scripted(script());
    const result = await run(s, native(send, ceiling, compactionOf(standInFold(folds))));
    expect(decision(result)).toBe('no_change');
    const records = (result as { nativeCompactions?: Array<Record<string, unknown>> }).nativeCompactions ?? [];
    expect(records.length > 0).toBe(true);
    for (const r of records) {
      expect(r).toMatchObject({ reason: 'ceiling', method: 'journal', summarySha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(r.tokensAfter as number).toBeLessThan(r.tokensBefore as number);
    }
    // Every page is read, once.
    expect(s.fake.calls.filter((c) => c.op === 'show').map((c) => c.arg)).toEqual(pages);
    expect(JSON.stringify(sent)).not.toContain('notRead\\":{');
    // Every round as sent: the opening prompt first, never two Host messages in a row, and no request over the ceiling.
    for (const tail of sent) {
      expect(tail[0]!.participant).toBe(NATIVE_REVIEW_HOST_PARTICIPANT);
      for (let i = 1; i < tail.length; i++) {
        expect(tail[i]!.participant === NATIVE_REVIEW_HOST_PARTICIPANT && tail[i - 1]!.participant === NATIVE_REVIEW_HOST_PARTICIPANT).toBe(false);
      }
      expect(estimate({ messages: tail } as NormalizedRequest)).toBeLessThanOrEqual(ceiling);
    }
    // The note joins the opening prompt, and a later fold carries the earlier summary forward.
    const lastTail = sent.at(-1)!;
    expect(JSON.stringify(lastTail[0])).toContain(COMPACTION_NOTE_LEAD.slice(0, 40));
    if (folds.length > 1) expect(folds[1]!.previous).toContain('Pass journal');
    // No limit is stated, and no count of what is left.
    expect(JSON.stringify(sent)).not.toMatch(/remaining(?:ReadCalls|Rounds)|rounds left|Budget:/);
    expect(JSON.stringify(sent[0])).toContain('Read as much as you need. A search returns at most 15 hits,');
  }, 30_000);

  test('a plan that replaces a page read only in a folded round is refused until the page is read again', async () => {
    const ceiling = await firstRequestTokens() + COMPACTION_NOTE_RESERVE_TOKENS + 1_200;
    const reads = ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => lookup(`notes/${n}`));
    // notes/a is read in round 1 and folded away; the plan on it is corrected, it is read again, and the pass goes on.
    const s = setup(3_000);
    const { send, sent } = scripted([...reads, update('notes/a'), lookup('notes/a'), noChange]);
    const result = await run(s, native(send, ceiling, compactionOf(standInFold([]))));
    expect(decision(result)).toBe('no_change');
    expect(result).toMatchObject({ nativeCorrection: 'plan-read-evicted' });
    expect(JSON.stringify(sent.at(-2))).toContain('Your last reply could not be used: the plan replaces notes/a whole, and the text it was read in is no ' +
      'longer in this pass: send the change as a \\"patch\\" instead of \\"content\\", or ask for the page again');
    expect((result as { nativeCompactions: Array<{ evicted: string[] }> }).nativeCompactions.flatMap((r) => r.evicted)).toContain('notes/a');
    expect(JSON.stringify(sent.at(-1))).toContain(noteText('notes/a', 3_000));

    // Asked twice without the read: the refusal stands and nothing is written.
    const t = setup(3_000);
    const again = scripted([...reads, update('notes/a'), update('notes/a')]);
    const refused = await run(t, native(again.send, ceiling, compactionOf(standInFold([]))));
    expect(refused).toMatchObject({ ok: false, nativeFailureCode: 'plan-read-evicted' });
    expect(t.fake.calls.some((c) => c.op === 'write')).toBe(false);
  }, 30_000);

  test('a round refused as too long is folded and sent again exactly once', async () => {
    const big = 10_000_000;
    const s = setup();
    const folds: Array<{ previous?: string }> = [];
    const { send, sent } = scripted([lookup('notes/a'), lookup('notes/b'), new Error('prompt is too long'), noChange]);
    const result = await run(s, native(send, big, compactionOf(standInFold(folds))));
    expect(decision(result)).toBe('no_change');
    expect(folds).toHaveLength(1);
    expect((result as { nativeCompactions: Array<{ reason: string }> }).nativeCompactions.map((r) => r.reason)).toEqual(['context-length']);
    expect(sent).toHaveLength(4);
    expect(sent[3]!.length).toBeLessThan(sent[2]!.length);

    const t = setup();
    const twice = scripted([lookup('notes/a'), lookup('notes/b'), new Error('prompt is too long'), new Error('prompt is too long')]);
    const failed = await run(t, native(twice.send, big, compactionOf(standInFold([]))));
    expect(failed).toMatchObject({ ok: false, nativeFailureCode: 'round-failed' });
    expect(twice.sent).toHaveLength(4);
  }, 30_000);

  test('folds are not counted: a pass reads as many pages as it asks for', async () => {
    const ceiling = await firstRequestTokens() + COMPACTION_NOTE_RESERVE_TOKENS + 1_200;
    const s = setup(3_000);
    const folds: Array<{ previous?: string }> = [];
    const { send } = scripted([...Array.from({ length: 24 }, (_, i) => lookup(`notes/n${i}`)), noChange]);
    const result = await run(s, native(send, ceiling, compactionOf(standInFold(folds))));
    expect(decision(result)).toBe('no_change');
    expect(folds.length).toBeGreaterThan(4);
    expect(s.fake.calls.filter((c) => c.op === 'show')).toHaveLength(24);
  }, 30_000);

  test('a model that asks for the same again and again is told once, then the pass ends', async () => {
    const roomy = await firstRequestTokens() + 100_000;
    const s = setup();
    const { send, sent } = scripted([lookup('notes/a'), lookup('notes/a'), lookup('notes/a'), noChange]);
    const result = await run(s, native(send, roomy, compactionOf(standInFold([]))));
    expect(result).toMatchObject({ ok: false, nativeFailureCode: 'lookup-repeated', nativeCorrection: 'lookup-repeated' });
    expect(sent).toHaveLength(3);
    expect(JSON.stringify(sent[2])).toContain('the lookup asks only for what this pass was answered already, and nothing has changed since');
    // Nothing is read for a repeated lookup; one that asks for one more page is no repetition.
    expect(s.fake.calls).toHaveLength(2);
    const more = scripted([lookup('notes/a'), lookup('notes/a', 'notes/b'), noChange]);
    const went = await run(setup(), native(more.send, roomy));
    expect(decision(went)).toBe('no_change');
    expect(went).not.toHaveProperty('nativeCorrection');
  });

  test('the circle ends also where every answer is folded away, or never had room', async () => {
    // Two pages that push each other out: each is read again once more is known, and then no more.
    const ceiling = await firstRequestTokens() + COMPACTION_NOTE_RESERVE_TOKENS + 5_000;
    const s = setup(18_000);
    const ring = Array.from({ length: 50 }, (_, i) => lookup(i % 2 === 0 ? 'notes/a' : 'notes/b'));
    const { send, sent } = scripted(ring);
    expect(await run(s, native(send, ceiling, compactionOf(standInFold([]))))).toMatchObject({ ok: false, nativeFailureCode: 'lookup-repeated' });
    expect(sent.length).toBeLessThan(10);

    // A page longer than the room: named, with no advice to ask again for it; asked for again, the pass ends.
    for (const fold of [compactionOf(standInFold([])), undefined]) {
      const t = setup(60_000);
      const asked = scripted(Array.from({ length: 50 }, () => JSON.stringify({ action: 'lookup', candidates: ['m'], shows: ['notes/a'] })));
      expect(await run(t, native(asked.send, ceiling, fold))).toMatchObject({ ok: false, nativeFailureCode: 'lookup-repeated' });
      expect(asked.sent).toHaveLength(3);
      expect(JSON.stringify(asked.sent[1])).toContain('This pass has no room to read these.');
    }
  }, 30_000);

});

/** Agent-framework's own fold as the strategy binds it, with the Host's journal for its summary. */
function frameworkFold(calls: number[] = [], summary?: (keep: number) => string): FoldPrivateTail {
  return async (tail, { keepRecentRounds, previous, journal }) => {
    calls.push(keepRecentRounds);
    return await compactPrivateTail(
      { base: { messages: [], config: { model: 'mock', maxTokens: 64 } } as unknown as NormalizedRequest, complete: async () => { throw new Error('no model call'); } },
      tail,
      {
        compact: async (span, before) => ({ summary: summary?.(keepRecentRounds) ?? journal(span, before), method: 'journal', model: null }),
        keepHead: 1, keepRecentRounds, roundParticipant: AGENT, noteParticipant: NATIVE_REVIEW_HOST_PARTICIPANT,
        renderNote: (text) => renderCompactionNote(text),
        ...(previous ? { previous } : {}),
      },
    ) as CompactedTail | null;
  };
}

describe('nativeReview.compaction: an early crossing', () => {
  /** Notes of about 4500 tokens and room for one such round and the note of a fold, or for two rounds less a little. */
  const SIZE = 18_000;
  const ROOM = COMPACTION_NOTE_RESERVE_TOKENS + 5_100;
  const OUTPUT = 500;
  const UNSEEN = 'there was no room for the results of your last lookup, and you have not seen them';
  const show = (id: string) => lookup(id);
  const early = (send: PrivateRoundSend, ceiling: number, compaction?: NativeReviewCompaction): NativeReviewPassOptions =>
    ({ ...native(send, ceiling, compaction), outputReserveTokens: OUTPUT });
  const compactionsOf = (result: unknown) =>
    (result as { nativeCompactions?: Array<{ round: number; reason: string; tokensBefore: number; tokensAfter: number; roundsFolded: number; evicted: string[] }> }).nativeCompactions;
  const sentTokens = (tail: NormalizedMessage[]) => estimate({ messages: tail } as NormalizedRequest) + OUTPUT;
  const keep2 = (fold: FoldPrivateTail, over: Partial<NativeReviewCompaction> = {}) => compactionOf(fold, { keepRecentRounds: 2, ...over });

  test('two rounds already over the ceiling: fewer rounds are kept, the pass reads on and decides, and no request passes the ceiling with its output reserve', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + ROOM;
    const script = () => [show('notes/a'), show('notes/b'), show('notes/c'), show('notes/d'), noChange];
    // Without a fold only the first page has room.
    const plain = scripted(script());
    expect(decision(await run(setup(SIZE), early(plain.send, ceiling)))).toBe('no_change');
    expect(JSON.stringify(plain.sent.at(-1))).not.toContain(noteText('notes/b', SIZE));

    const s = setup(SIZE);
    const keeps: number[] = [];
    const { send, sent } = scripted(script());
    const result = await run(s, early(send, ceiling, keep2(frameworkFold(keeps))));
    expect(decision(result)).toBe('no_change');
    expect(s.fake.calls.filter((c) => c.op === 'show').map((c) => c.arg)).toEqual(['notes/a', 'notes/b', 'notes/c', 'notes/d']);
    // Rounds 3, 4 and 5 fold once each, one round kept; the two configured rounds are never tried, as they cannot fit.
    expect(keeps).toEqual([1, 1, 1]);
    expect(compactionsOf(result)!.map((c) => [c.round, c.roundsFolded])).toEqual([[3, 1], [4, 1], [5, 1]]);
    for (const c of compactionsOf(result)!) {
      expect(c.tokensBefore).toBeGreaterThan(ceiling);
      expect(c.tokensAfter).toBe(sentTokens(sent[c.round - 1]!));
    }
    for (const tail of sent) expect(sentTokens(tail)).toBeLessThanOrEqual(ceiling);
    // The newest results reached the model whole, and the opening prompt stands first and unchanged.
    expect(JSON.stringify(sent[4])).toContain(noteText('notes/d', SIZE));
    expect(JSON.stringify(sent)).not.toContain(UNSEEN);
    for (const tail of sent) expect(tail[0]!.content[0]).toEqual(sent[0]![0]!.content[0]!);
  }, 30_000);

  test('the assembled conversation before the private rounds is sent and left as it was', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + ROOM;
    const s = setup(SIZE);
    const { send } = scripted([show('notes/a'), show('notes/b'), show('notes/c'), noChange]);
    const options = early(send, ceiling, keep2(frameworkFold()));
    const frozen: NormalizedMessage[] = [{ participant: 'Owner', content: text('TIMELINE-ENTRY: Thursdays.') }];
    Object.freeze(frozen[0]!.content); Object.freeze(frozen[0]); Object.freeze(frozen);
    options.prefix = { ...options.prefix, messages: frozen };
    const estimated: NormalizedMessage[] = [];
    options.estimateRequestTokens = (r) => {
      if (!r.messages?.[0]) throw new Error('Expected the frozen prefix in the review request');
      estimated.push(r.messages[0]);
      return estimate(r);
    };
    expect((compactionsOf(await run(s, options)) ?? []).length).toBeGreaterThan(0);
    expect(estimated.every((m) => m === frozen[0])).toBe(true);
    expect(frozen).toEqual([{ participant: 'Owner', content: text('TIMELINE-ENTRY: Thursdays.') }]);
  }, 30_000);

  test('a lookup of more than there is room for is answered as far as the room goes; the rest is named, and read when asked for alone', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + ROOM;
    const s = setup(SIZE);
    const { send, sent } = scripted([lookup('notes/a', 'notes/b', 'notes/c'), show('notes/b'), noChange]);
    const result = await run(s, early(send, ceiling, keep2(frameworkFold())));
    expect(decision(result)).toBe('no_change');
    const second = JSON.stringify(sent[1]);
    expect(second).toContain(noteText('notes/a', SIZE));
    expect(second).not.toContain(noteText('notes/b', SIZE));
    expect(second).toContain('\\"notRead\\":{\\"shows\\":[\\"notes/b\\",\\"notes/c\\"]}');
    expect(JSON.stringify(sent[2])).toContain(noteText('notes/b', SIZE));
    expect(JSON.stringify(sent)).not.toContain(UNSEEN);
    // What follows the first page without room is not read at all.
    expect(s.fake.calls.filter((c) => c.op === 'show').map((c) => c.arg)).toEqual(['notes/a', 'notes/b', 'notes/b']);
    for (const tail of sent) expect(sentTokens(tail)).toBeLessThanOrEqual(ceiling);
  }, 30_000);

  test('a longer summary keeps its own room, and never more than a quarter of what the ceiling leaves: the reads go on under a small one', async () => {
    const first = await firstRequestTokens() + OUTPUT;
    const reads = async (room: number, over: Partial<NativeReviewCompaction> = {}) => {
      const allowed: Array<number | undefined> = [];
      const fold = frameworkFold();
      const { send, sent } = scripted([show('notes/a'), show('notes/b'), show('notes/c'), noChange]);
      const result = await run(setup(SIZE), early(send, first + room, keep2((tail, o) => { allowed.push(o.summaryMaxTokens); return fold(tail, o); }, over)));
      expect(decision(result)).toBe('no_change');
      for (const tail of sent) expect(sentTokens(tail)).toBeLessThanOrEqual(first + room);
      return { allowed, third: JSON.stringify(sent[3]) };
    };
    // A small ceiling: the same reads whatever the recipe lets a summary take, and the summary is asked for no longer than its room.
    for (const summaryMaxTokens of [2_000, 16_000]) {
      const small = await reads(11_000, { summaryMaxTokens });
      expect(small.third).toContain(noteText('notes/c', SIZE));
      expect(small.allowed.every((most) => most === COMPACTION_NOTE_RESERVE_TOKENS)).toBe(true);
    }
    expect(summaryRoomTokens(2_000, 1_000_000)).toBe(COMPACTION_NOTE_RESERVE_TOKENS);
    expect(summaryRoomTokens(16_000, 40_000)).toBe(10_000);
    // What is left beside a conversation of 135_616 tokens and a reply of 16_384 in a window of 272_000.
    expect(summaryRoomTokens(16_000, 272_000 - 135_616 - 16_384)).toBe(16_000);
  });

  test('where a page has no room beside the rounds so far, the next round folds them, and the page is read when it is asked for again', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + 8_200;
    const { send, sent } = scripted([show('notes/a'), show('notes/b'), show('notes/c'), show('notes/c'), show('notes/d'), noChange]);
    const s = setup(SIZE);
    // Two short pages, then long ones: beside a, b and the room of their summary there is none for c.
    const long = s.fake.memory.show!;
    s.fake.memory.show = async (id, o) => /[ab]$/.test(id)
      ? { id, exists: true, content: noteText(id, 7_000), sha256: digest(noteText(id, 7_000)), truncated: false } : long(id, o);
    const result = await run(s, early(send, ceiling, keep2(frameworkFold())));
    expect(decision(result)).toBe('no_change');
    expect(result).not.toHaveProperty('nativeCorrection');
    // Round 4 is told that page c had no room, over a tail that held a and b and is folded under its trigger.
    expect(JSON.stringify(sent[3])).toContain('Ask for them in your next lookup if you still need them.');
    expect(JSON.stringify(sent[3])).not.toContain(noteText('notes/b', 7_000));
    expect(compactionsOf(result)![0]).toMatchObject({ round: 4, evicted: ['notes/a', 'notes/b'] });
    expect(JSON.stringify(sent[4])).toContain(noteText('notes/c', SIZE));
    for (const tail of sent) expect(sentTokens(tail)).toBeLessThanOrEqual(ceiling);
  });

  test('a page that has no room beside a fold either is not promised for later', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + 3_000;
    const { send, sent } = scripted([show('notes/a'), show('notes/a'), noChange]);
    const s = setup(SIZE);
    await run(s, early(send, ceiling, keep2(frameworkFold())));
    expect(JSON.stringify(sent[1])).toMatch(/There was no room for these|This pass has no room to read these/);
    expect(JSON.stringify(sent)).not.toContain(noteText('notes/a', SIZE));
    for (const tail of sent) expect(sentTokens(tail)).toBeLessThanOrEqual(ceiling);
  });

  test('a request that still fits is folded only as configured, and a pass under its trigger is sent as without the option', async () => {
    const roomy = await firstRequestTokens() + OUTPUT + 40_000;
    const script = () => [show('notes/a'), show('notes/b'), noChange];
    const without = scripted(script());
    await run(setup(SIZE), early(without.send, roomy));
    // Past the trigger from the first round on, under the ceiling, with no more than the two kept rounds: nothing to fold.
    const keeps: number[] = [];
    const past = scripted(script());
    const result = await run(setup(SIZE), early(past.send, roomy, keep2(frameworkFold(keeps), { triggerFraction: 0.01 })));
    expect(decision(result)).toBe('no_change');
    expect(keeps).toEqual([]);
    expect(compactionsOf(result)).toBeUndefined();
    expect(past.sent.map((t) => t.length)).toEqual(without.sent.map((t) => t.length));
    expect(JSON.stringify(past.sent)).toContain(noteText('notes/a', SIZE));
  }, 30_000);

  test('a fold is measured as assembled: a summary that leaves the request over the ceiling is not used, the tries are bounded, and the pass stops with nothing written', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + 15_500;
    const script = () => [show('notes/a'), show('notes/b'), show('notes/c'), show('notes/d'), noChange];
    // Too long a summary beside three kept rounds, a short one beside two.
    const keeps: number[] = [];
    const { send, sent } = scripted(script());
    const s = setup(SIZE);
    const result = await run(s, early(send, ceiling, keep2(frameworkFold(keeps, (keep) => (keep === 3 ? 'y'.repeat(9_000) : 'short')), { keepRecentRounds: 3 })));
    expect(decision(result)).toBe('no_change');
    expect(keeps).toEqual([3, 2]);
    expect(compactionsOf(result)).toHaveLength(1);
    expect(compactionsOf(result)![0]!.roundsFolded).toBe(2);
    expect(JSON.stringify(sent)).not.toContain('yyyy');

    // Never short enough: at most MAX_FOLD_ATTEMPTS tries for the round, none applied, the ceiling stop as before.
    const all: number[] = [];
    const stopped = scripted(script());
    const t = setup(SIZE);
    const refused = await run(t, early(stopped.send, ceiling, keep2(frameworkFold(all, () => 'y'.repeat(70_000)), { keepRecentRounds: 8 })));
    expect(refused).toMatchObject({ ok: false, nativeBudgetStop: true });
    expect(compactionsOf(refused)).toBeUndefined();
    expect(all).toEqual([3, 2, 0]);
    expect(all).toHaveLength(MAX_FOLD_ATTEMPTS);
    expect(t.fake.calls.some((c) => c.op === 'write')).toBe(false);
  }, 30_000);

  test('an opening request over the ceiling is refused with no fold tried', async () => {
    const first = await firstRequestTokens() + OUTPUT;
    const keeps: number[] = [];
    const over = scripted([noChange]);
    expect(await run(setup(SIZE), early(over.send, first - 1, keep2(frameworkFold(keeps))))).toMatchObject({ ok: false, nativeBudgetStop: true });
    expect(keeps).toEqual([]);
    expect(over.sent).toEqual([]);
  }, 30_000);

  test('every check of the round is made again after a fold, used or not: a pass refused meanwhile sends nothing more', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + ROOM;
    for (const summary of ['short', 'y'.repeat(60_000)]) {
      const s = setup(SIZE);
      let folding = false;
      const fold = frameworkFold([], () => { folding = true; return summary; });
      const { send, sent } = scripted([show('notes/a'), show('notes/b'), noChange]);
      const result = await runMemoryReview(s.coordinator, {
        messages: s.messages, reviewedThroughSequence: 0, membrane, model: 'mock', estimateTokens: () => 10,
        revalidateBeforeRead: () => (folding ? { ok: false, reason: 'an ordinary turn waits', withdrawn: true } : { ok: true }),
        revalidateBeforeWrite: () => ({ ok: true }),
        native: early(send, ceiling, keep2(fold)),
      });
      expect(result).toMatchObject({ ok: false, withdrawn: true, nativeFailureCode: 'revalidation-refused' });
      expect(sent).toHaveLength(2);
      expect(s.fake.calls.filter((c) => c.op === 'show')).toHaveLength(2);
    }
  }, 30_000);

  test('a second round the provider refuses as too long keeps fewer rounds and is sent again once', async () => {
    const s = setup(SIZE);
    const { send, sent } = scripted([show('notes/a'), new Error('prompt is too long'), noChange]);
    const result = await run(s, early(send, 10_000_000, keep2(frameworkFold())));
    expect(decision(result)).toBe('no_change');
    expect(compactionsOf(result)).toMatchObject([{ round: 2, reason: 'context-length', roundsFolded: 1 }]);
    expect(sent).toHaveLength(3);
    expect(JSON.stringify(sent[2])).toContain(UNSEEN);

    const again = scripted([show('notes/a'), new Error('prompt is too long'), new Error('prompt is too long'), noChange]);
    expect(await run(setup(SIZE), early(again.send, 10_000_000, keep2(frameworkFold())))).toMatchObject({ ok: false, nativeFailureCode: 'round-failed' });
    expect(again.sent).toHaveLength(3);
  }, 30_000);

  test('a correction folded away before it was sent is sent all the same', async () => {
    const first = await firstRequestTokens() + OUTPUT;
    const s = setup(SIZE);
    // A long reply with no decision in it: its own text is what passes the ceiling.
    const bad = `Here is what I think. ${'z'.repeat(40_000)}`;
    const { send, sent } = scripted([show('notes/a'), bad, noChange]);
    const result = await run(s, early(send, first + ROOM, keep2(frameworkFold())));
    expect(decision(result)).toBe('no_change');
    expect((result as { nativeCorrection?: string }).nativeCorrection).toBeString();
    expect(compactionsOf(result)).toMatchObject([{ round: 3, roundsFolded: 2 }]);
    const last = JSON.stringify(sent[2]);
    expect(last).toContain('Your last reply could not be used');
    expect(last).not.toContain('zzzz');
    // The lookup's own results were seen in round 2.
    expect(last).not.toContain(UNSEEN);
    expect(s.fake.calls.some((c) => c.op === 'write')).toBe(false);
  }, 30_000);


  test('a page read in a round that also carries a correction is still known as removed when that round is folded', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + ROOM;
    const s = setup(SIZE);
    const toolUse = { type: 'tool_use', id: 't1', name: 'memory--okfy_show', input: {} } as unknown as ContentBlock;
    const inner = scripted([show('notes/a'), show('notes/b'), show('notes/c'), update('notes/a'), update('notes/a')]);
    let rounds = 0;
    const send = (async (tail: readonly NormalizedMessage[], consume: never) => {
      // Round 2 answers the results of notes/a with a tool call: its correction joins those results.
      if (++rounds === 2) return { kind: 'response', content: [toolUse], fidelity: { established: true, altered: [] } };
      return inner.send(tail, consume);
    }) as unknown as PrivateRoundSend;
    const result = await run(s, early(send, ceiling, keep2(frameworkFold())));
    expect(result).toMatchObject({ ok: false, nativeCorrection: 'tool-call-refused,plan-read-evicted', nativeFailureCode: 'plan-read-evicted' });
    expect(compactionsOf(result)!.flatMap((c) => c.evicted)).toContain('notes/a');
    expect(s.fake.calls.some((c) => c.op === 'write')).toBe(false);
  }, 30_000);

  test('an idle delete of a page the model never saw is refused, naming the page', async () => {
    const s = setup(SIZE);
    const removed: string[] = [];
    Object.assign(s.fake.memory, {
      takesDelete: async () => true, deleteBases: async () => ({}),
      remove: async (id: string) => { removed.push(id); return { commit: 'c'.repeat(40) }; },
    });
    const plan = JSON.stringify({ action: 'plan', summary: 'merge', candidates: ['meetings'],
      updates: [{ path: 'notes/d', mode: 'delete', baseSha256: digest(noteText('notes/d', SIZE)), replacedBy: 'notes/a' }] });
    const { send, sent } = scripted([lookup('notes/a', 'notes/d'), new Error('prompt is too long'), plan, plan]);
    const result = await run(s, { ...early(send, 10_000_000, keep2(frameworkFold())), idleReview: { maxPlanUpdates: 4 } });
    expect(result).toMatchObject({ ok: false, nativeCorrection: 'plan-read-evicted', nativeFailureCode: 'plan-read-evicted' });
    expect(JSON.stringify(sent[3])).toContain('the plan needs notes/d read in this pass, and it is not');
    expect(removed).toEqual([]);
  }, 30_000);

  /** A pass whose exposure is proven, so that a plan reaches its writes; `pages` gives each read (undefined: no such page). */
  async function writingPass(replies: Array<string | Error>, page: (id: string, nth: number) => string | undefined,
    over: Partial<NativeReviewPassOptions> = {}, room = 1_000_000) {
    const s = setup(SIZE);
    const reads = new Map<string, number>();
    const evidence: Array<{ id: string; notes: string[] }> = [];
    const contents: string[] = [];
    const moved: string[] = [];
    Object.assign(s.fake.memory, {
      show: async (id: string): Promise<ReviewShowResult> => {
        const nth = (reads.get(id) ?? 0) + 1;
        reads.set(id, nth);
        const content = page(id, nth);
        return content === undefined ? { id, exists: false, truncated: false } : { id, exists: true, content, sha256: digest(content), truncated: false };
      },
      write: async (id: string, content: string, _base: string, sources: Array<{ sourceType: string; id: string }>) => {
        contents.push(content);
        evidence.push({ id, notes: sources.filter((e) => e.sourceType === 'bundle-note').map((e) => e.id) });
        return { commit: 'c'.repeat(40), sha256: 'd'.repeat(64) };
      },
      takesMove: async () => true, moveBases: async () => ({}),
      move: async (id: string) => { moved.push(id); return { commit: 'c'.repeat(40), sha256: 'd'.repeat(64) }; },
    });
    const prefix = s.messages.map((m) => ({ participant: m.participant, content: m.content })) as NormalizedMessage[];
    const compiled = {
      messages: prefix,
      provenance: { branch: { name: 'main' }, messages: s.messages.map((m) => ({ kind: 'raw', bodies: [{ messageId: m.id, sequence: m.sequence, complete: true }] })) },
    } as unknown as NonNullable<NativeReviewPassOptions['compiled']>;
    const { send, sent } = scripted(replies);
    const ceiling = await firstRequestTokens() + estimate({ messages: prefix } as NormalizedRequest) + OUTPUT + room;
    const options = early(send, ceiling, keep2(frameworkFold()));
    const result = await runMemoryReview(s.coordinator, {
      messages: s.messages, reviewedThroughSequence: 0, membrane, model: 'mock', estimateTokens: () => 10,
      revalidateBeforeWrite: () => ({ ok: true }), writeJournal: { save: () => {} },
      native: { ...options, prefix: { ...options.prefix, messages: prefix }, compiled, openedFingerprint: nativeOpeningFingerprint(prefix, compiled), ...over },
    });
    return { result, sent, evidence, moved, contents };
  }
  const create = (path: string) => JSON.stringify({ action: 'plan', summary: 'new page', candidates: ['meetings'],
    updates: [{ path, mode: 'create', baseSha256: 'absent', content: '---\ntype: Memory\ntitle: Venue\ndescription: Synthetic.\n---\nThe hall.\n' }] });
  const BIG = 'x'.repeat(20_000);

  /** The provider refuses the request that carries the last results: they are folded away before the model saw them. */
  const TOO_LONG = new Error('prompt is too long');

  test('a page folded away before it was sent is no evidence of a write; one that was seen is', async () => {
    const { sent, evidence } = await writingPass([show('notes/big'), TOO_LONG, show('notes/meetings'), create('notes/venue')],
      (id) => (id === 'notes/big' ? BIG : 'Meetings are on Tuesdays.'));
    expect(JSON.stringify(sent.slice(2))).not.toContain(BIG);
    expect(JSON.stringify(sent[2])).toContain(UNSEEN);
    expect(evidence).toEqual([{ id: 'notes/venue', notes: [`notes/meetings@${digest('Meetings are on Tuesdays.')}`] }]);
  }, 30_000);

  test('results never seen may be asked for again', async () => {
    const { result, sent } = await writingPass([show('notes/a'), TOO_LONG, show('notes/a'), create('notes/venue')], () => 'Short.');
    expect(result).toMatchObject({ ok: true });
    expect(result).not.toHaveProperty('nativeCorrection');
    expect(JSON.stringify(sent[3])).toContain('Short.');
  }, 30_000);

  test('a version the model saw stays the evidence when it is folded later, and when a newer read of the page is folded unseen', async () => {
    const { result, sent, evidence } = await writingPass([lookup('notes/a', 'notes/b'), lookup('notes/a', 'notes/big'), TOO_LONG, create('notes/venue')],
      (id, nth) => (id === 'notes/big' ? BIG : `Text ${nth} of ${id}.`), { compaction: compactionOf(frameworkFold(), { keepRecentRounds: 0 }) });
    expect(compactionsOf(result)).toMatchObject([{ round: 3, roundsFolded: 2, evicted: ['notes/a', 'notes/b', 'notes/big'] }]);
    expect(JSON.stringify(sent[1])).toContain('Text 1 of notes/a.');
    expect(JSON.stringify(sent[3])).not.toContain('Text 2 of notes/a.');
    expect(evidence).toEqual([{ id: 'notes/venue',
      notes: [`notes/a@${digest('Text 1 of notes/a.')}`, `notes/b@${digest('Text 1 of notes/b.')}`] }]);
  }, 30_000);

  test('an absence the Host read stands for a create, whether or not the model saw the answer; without the read a core create is refused', async () => {
    const page = (id: string) => (id === 'core/venue' || id === 'notes/venue' ? undefined : BIG);
    for (const id of ['core/venue', 'notes/venue']) {
      const { result, sent, evidence } = await writingPass([lookup(id, 'notes/big'), TOO_LONG, create(id)], page);
      expect(JSON.stringify(sent[2])).toContain(`${id}: does not exist; you have not seen this answer`);
      expect(result).not.toHaveProperty('nativeCorrection');
      expect(evidence).toEqual([{ id, notes: [] }]);
    }
    const unread = await writingPass([lookup('notes/big'), create('core/venue'), show('core/venue'), create('core/venue')], page);
    expect(unread.result).toMatchObject({ nativeCorrection: 'plan-target-unread' });
    expect(unread.evidence).toHaveLength(1);
    expect(JSON.stringify(unread.sent[2])).toContain('the plan needs core/venue read in this pass, and it is not');
  }, 30_000);

  test('a move of a page the model never saw is refused until it is read again', async () => {
    const move = JSON.stringify({ action: 'plan', summary: 'move', candidates: ['meetings'],
      updates: [{ path: 'notes/a', mode: 'move', baseSha256: digest('Short.'), destination: 'notes/team/a' }] });
    const page = (id: string) => (id === 'notes/team/a' ? undefined : 'Short.');
    const idle = { idleReview: { maxPlanUpdates: 4 } };
    const unseen = [lookup('notes/team/a', 'notes/a'), TOO_LONG, move];
    const refused = await writingPass([...unseen, move], page, idle);
    expect(refused.result).toMatchObject({ ok: false, nativeCorrection: 'plan-read-evicted', nativeFailureCode: 'plan-read-evicted' });
    expect(refused.moved).toEqual([]);
    const again = await writingPass([...unseen, show('notes/a'), move], page, idle);
    expect(again.moved).toEqual(['notes/a']);
  }, 30_000);

  test('a patch of a page folded away is applied to the page itself; its whole replacement is refused', async () => {
    const text = `# Meetings\n\nMeetings are on Tuesdays.\n${'x'.repeat(SIZE)}\n`;
    const plan = (over: object) => JSON.stringify({ action: 'plan', summary: 'day', candidates: ['meetings'],
      updates: [{ path: 'notes/a', mode: 'update', ...over }] });
    const reads = [show('notes/a'), show('notes/b'), show('notes/c')];
    const patched = await writingPass([...reads, plan({ patch: [{ old: 'on Tuesdays', new: 'on Fridays' }] })], (id) => (id === 'notes/a' ? text : noteText(id, SIZE)), {}, ROOM);
    expect(compactionsOf(patched.result)!.flatMap((c) => c.evicted)).toContain('notes/a');
    expect(JSON.stringify(patched.sent.at(-1))).not.toContain('Meetings are on Tuesdays');
    expect(patched.result).not.toHaveProperty('nativeCorrection');
    expect(patched.contents).toEqual([text.replace('Tuesdays', 'Fridays')]);
    const whole = await writingPass([...reads, plan({ content: 'Meetings are on Fridays.' }), plan({ content: 'Meetings are on Fridays.' })],
      (id) => (id === 'notes/a' ? text : noteText(id, SIZE)), {}, ROOM);
    expect(whole.result).toMatchObject({ ok: false, nativeFailureCode: 'plan-read-evicted' });
    expect(whole.contents).toEqual([]);
  }, 30_000);

  test('results the model answered with a refused tool call were seen: a fold of them does not say otherwise, and they stay evidence', async () => {
    const toolUse = { type: 'tool_use', id: 't1', name: 'memory--okfy_show', input: {} } as unknown as ContentBlock;
    const tails: NormalizedMessage[][] = [];
    const replies = [show('notes/a'), toolUse, TOO_LONG, create('notes/venue')];
    const send = (async (tail: readonly NormalizedMessage[]) => {
      tails.push([...tail]);
      const next = replies[tails.length - 1]!;
      if (next instanceof Error) throw next;
      return { kind: 'response', content: typeof next === 'string' ? text(next) : [next], fidelity: { established: true, altered: [] } };
    }) as unknown as PrivateRoundSend;
    const { result, evidence } = await writingPass([], () => noteText('notes/a', SIZE), { sendRound: send });
    expect(compactionsOf(result)).toMatchObject([{ round: 3, roundsFolded: 1, evicted: ['notes/a'] }]);
    expect(JSON.stringify(tails[1])).toContain(noteText('notes/a', SIZE));
    expect(JSON.stringify(tails[3])).toContain('Your last reply could not be used');
    expect(JSON.stringify(tails[3])).not.toContain(UNSEEN);
    expect(evidence).toEqual([{ id: 'notes/venue', notes: [`notes/a@${digest(noteText('notes/a', SIZE))}`] }]);
  }, 30_000);

  test('after a refusal the first smaller request is sent once: still too long for the provider, the pass ends with no lower count tried', async () => {
    const s = setup(SIZE);
    Object.assign(s.fake.memory, { show: async (id: string) => {
      const content = id === 'notes/small' ? 'Short. '.repeat(100) : noteText(id, SIZE);
      return { id, exists: true, content, sha256: digest(content), truncated: false };
    } });
    const keeps: number[] = [];
    const { send, sent } = scripted([show('notes/small'), show('notes/large'), new Error('prompt is too long'), new Error('prompt is too long'), noChange]);
    const result = await run(s, early(send, 10_000_000, keep2(frameworkFold(keeps))));
    expect(result).toMatchObject({ ok: false, nativeFailureCode: 'round-failed' });
    expect(keeps).toEqual([1]);
    expect(sent).toHaveLength(4);
    expect(sentTokens(sent[3]!)).toBeLessThan(sentTokens(sent[2]!));
    expect(JSON.stringify(sent[3])).toContain(noteText('notes/large', SIZE));
    expect(compactionsOf(result)).toMatchObject([{ round: 3, reason: 'context-length', roundsFolded: 1 }]);
  }, 30_000);
});

describe('review-compaction helpers', () => {
  test('foldKeepCounts: the configured rounds, then fewer, bounded, the fewest always tried', () => {
    const all = () => true;
    expect(foldKeepCounts(5, 2, all)).toEqual([2, 1, 0]);
    expect(foldKeepCounts(2, 2, all)).toEqual([1, 0]);
    expect(foldKeepCounts(1, 2, all)).toEqual([0]);
    expect(foldKeepCounts(0, 2, all)).toEqual([]);
    expect(foldKeepCounts(20, 8, all)).toEqual([8, 7, 0]);
    expect(foldKeepCounts(5, 3, (keep) => keep < 2)).toEqual([1, 0]);
    expect(foldKeepCounts(5, 3, () => false)).toEqual([]);
  });

  test('defaultLookupReserveTokens: one search, one page, the step that asks and the note of a fold', () => {
    expect(defaultLookupReserveTokens(DEFAULT_READ_BEFORE_WRITE_LIMITS)).toBe(2000 + 16_000 + 1024 + COMPACTION_NOTE_RESERVE_TOKENS);
    expect(defaultLookupReserveTokens({ maxQueryTokens: 200, maxShowChars: 32_000 })).toBe(200 + 16_000 + 1024 + COMPACTION_NOTE_RESERVE_TOKENS);
  });

  test('detectPrivateTailCompactor needs both package functions', () => {
    const fn = () => null;
    expect(detectPrivateTailCompactor({}, {})).toBeNull();
    expect(detectPrivateTailCompactor({ compactPrivateTail: fn }, {})).toBeNull();
    expect(detectPrivateTailCompactor({}, { compactTranscript: fn })).toBeNull();
    const found = detectPrivateTailCompactor({ compactPrivateTail: fn, isContextLengthRefusal: fn }, { compactTranscript: fn });
    expect(found).not.toBeNull();
    expect(typeof found!.isContextLengthRefusal).toBe('function');
    expect(found!.knownContextTokens).toBeUndefined();
    const known = (model: string) => (model === 'm' ? 1_000_000 : undefined);
    expect(detectPrivateTailCompactor({ compactPrivateTail: fn }, { compactTranscript: fn, knownContextTokens: known })!.knownContextTokens)
      .toBe(known);
  });

  test('compactionWindowTokens: the window the provider declares for the model, else the Review ceiling', () => {
    const known = (model: string) => (model === 'big' ? 1_000_000 : undefined);
    expect(compactionWindowTokens('big', known, 300_000)).toBe(1_000_000);
    expect(compactionWindowTokens('unlisted', known, 300_000)).toBe(300_000);
    expect(compactionWindowTokens(undefined, known, 300_000)).toBe(300_000);
    expect(compactionWindowTokens('big', undefined, 300_000)).toBe(300_000);
    expect(compactionWindowTokens('unlisted', known, undefined)).toBeUndefined();
    expect(compactionWindowTokens('x', () => { throw new Error('no table'); }, 200_000)).toBe(200_000);
    expect(compactionWindowTokens('x', () => 0, 200_000)).toBe(200_000);
  });

  test('joinHostRuns joins only Host neighbours and leaves an ordinary tail as it is', () => {
    const host = (t: string): NormalizedMessage => ({ participant: NATIVE_REVIEW_HOST_PARTICIPANT, content: text(t) });
    const agent = (t: string): NormalizedMessage => ({ participant: AGENT, content: text(t) });
    const ordinary = [host('a'), agent('b'), host('c')];
    expect(joinHostRuns(ordinary, NATIVE_REVIEW_HOST_PARTICIPANT)).toEqual(ordinary);
    const joined = joinHostRuns([host('a'), host('note'), agent('b'), host('c')], NATIVE_REVIEW_HOST_PARTICIPANT);
    expect(joined).toHaveLength(3);
    expect(joined[0]!.content).toEqual([...text('a'), ...text('note')]);
  });

  test('the pass journal names searches, reads and removed reads, and stays bounded', () => {
    const journal = passJournalSummary({
      queries: [{ query: 'meetings', results: [{ id: 'notes/meetings', type: null, title: 'Meetings', description: '', score: 1 }], omitted: ['notes/old'] }],
      shows: [{ id: 'notes/meetings', exists: true, truncated: false, sha256: 'a'.repeat(64) }, { id: 'notes/gone', exists: false, truncated: false }],
      evicted: new Set(['notes/meetings']),
      previous: 'Earlier summary.',
    });
    expect(journal.startsWith('Earlier summary.')).toBe(true);
    expect(journal).toContain('searched "meetings": notes/meetings "Meetings"; also matched: notes/old');
    expect(journal).toContain('notes/meetings: read in full sha256 aaaaaaaaaaaa; its text is no longer in this pass');
    expect(journal).toContain('notes/gone: does not exist');
    expect(passJournalSummary({ queries: [], shows: [], evicted: new Set(), previous: 'y'.repeat(20_000), maxChars: 100 })).toHaveLength(100);
    // Folds are not counted: neither a long earlier summary nor many new entries push the other out.
    const shows = Array.from({ length: 200 }, (_, i) => ({ id: `notes/page-${i}`, exists: true, truncated: false }));
    const both = passJournalSummary({ queries: [], shows, evicted: new Set(), previous: `Decided. ${'y'.repeat(20_000)}`, maxChars: 4_000 });
    expect(both.length).toBeLessThanOrEqual(4_000);
    expect(both).toStartWith('Decided.');
    expect(both).toContain('notes/page-0: read in full');
    // Nothing in it tells the model to read again.
    expect(journal).not.toMatch(/read it again|ask for it again|make it again|before updating/i);
  });
});

describe('nativeReview.compaction recipe option', () => {
  const resolve = (compaction: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), 'bm-compaction-cfg-'));
    dirs.push(dir);
    const bundlePath = join(dir, 'bundle');
    mkdirSync(join(bundlePath, 'dna'), { recursive: true });
    writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'DNA.\n');
    return resolveBundleMemoryConfig({
      bundlePath, dnaSha256: readDnaManifest(bundlePath).sha256,
      readBeforeWrite: { enabled: true }, nativeReview: { enabled: true, compaction },
    }).nativeReview.compaction;
  };
  test('on by default, off only with enabled: false, and bounded fields', () => {
    const defaults = { triggerFraction: 0.85, keepRecentRounds: 2, summaryMaxTokens: 16_000, mode: 'model' };
    expect(resolve(undefined)).toEqual(defaults as never);
    expect(resolve({ enabled: true })).toEqual(defaults as never);
    expect(resolve({ triggerFraction: 0.5 })).toEqual({ ...defaults, triggerFraction: 0.5 } as never);
    expect(resolve({ enabled: false })).toBeUndefined();
    expect(resolve({ enabled: true, mode: 'ledger', keepRecentRounds: 0 })).toMatchObject({ mode: 'ledger', keepRecentRounds: 0 });
    expect(() => resolve({ enabled: true, triggerFraction: 1.5 })).toThrow('triggerFraction');
    expect(() => resolve({ enabled: false, summaryMaxTokens: 10 })).toThrow('summaryMaxTokens');
    expect(() => resolve({ enabled: true, mode: 'other' })).toThrow('mode');
    expect(() => resolve({ enabled: true, extra: 1 })).toThrow('unknown option "extra"');
  });
});
