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
import { defaultLookupReserveTokens, DEFAULT_READ_BEFORE_WRITE_LIMITS, oneRoundLookupReserveTokens } from '../extensions/bundle-memory/review-room.js';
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

function setup(readBeforeWrite: Record<string, unknown> = {}, size = 370) {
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
    readBeforeWrite: { enabled: true, maxRounds: 12, maxReadCalls: 3, ...readBeforeWrite },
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
  updates: [{ path, mode: 'update', baseSha256: digest(`Synthetic note ${path}. ${'x'.repeat(370)}`), content: 'Meetings are on Thursdays.' }],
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
  return { triggerFraction: 1, keepRecentRounds: 1, maxCompactions: 3, fold, isContextLengthRefusal: (e) => String(e).includes('too long'), ...over };
}

describe('nativeReview.compaction', () => {
  test('a pass past its ceiling folds older rounds and reaches its decision; without it the same pass stops at the ceiling', async () => {
    const ceiling = await firstRequestTokens() + 700;
    const script = () => [lookup('notes/a'), lookup('notes/b'), lookup('notes/c'), lookup('notes/d'), lookup('notes/e'), noChange];

    const plain = setup({ maxReadCalls: 16 });
    const before = scripted(script());
    const stopped = await run(plain, native(before.send, ceiling));
    expect(stopped).toMatchObject({ ok: false, nativeBudgetStop: true });

    const s = setup();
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
    // Five shows on a read-call cap of 3: for a pass that can fold the cap counts each lookup.
    expect(s.fake.calls.filter((c) => c.op === 'show')).toHaveLength(5);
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
    // The cap counts each lookup, and no count of reads left in the pass is offered.
    expect(JSON.stringify(lastTail)).not.toContain('remainingReadCalls');
    expect(JSON.stringify(sent[0])).toContain('Budget: 12 rounds, 3 reads per lookup, 5 hits per search,');
    expect(JSON.stringify(sent[0])).not.toContain(' reads, ');
  }, 30_000);

  test('a plan that updates a note read only in a folded round is refused until the note is read again', async () => {
    const ceiling = await firstRequestTokens() + 700;
    // notes/a is read in round 1 and folded away; the plan on it is corrected, it is read again, and the plan goes on.
    const s = setup();
    const { send, sent } = scripted([
      lookup('notes/a'), lookup('notes/b'), lookup('notes/c'), lookup('notes/d'),
      update('notes/a'), lookup('notes/a'), noChange,
    ]);
    const result = await run(s, native(send, ceiling, compactionOf(standInFold([]), { maxCompactions: 8 })));
    expect(decision(result)).toBe('no_change');
    expect(result).toMatchObject({ nativeCorrection: 'plan-read-evicted' });
    const refusal = JSON.stringify(sent.at(-2));
    expect(refusal).toContain('Your last reply could not be used: the plan rests on reads of 1 pages that the host has since removed to save room: notes/a. Nothing was written.');
    expect(refusal).toContain('notes/a');
    expect((result as { nativeCompactions: Array<{ evicted: string[] }> }).nativeCompactions.flatMap((r) => r.evicted)).toContain('notes/a');

    // Asked twice without the read: the refusal stands and nothing is written.
    const t = setup();
    const again = scripted([
      lookup('notes/a'), lookup('notes/b'), lookup('notes/c'), lookup('notes/d'),
      update('notes/a'), update('notes/a'),
    ]);
    const refused = await run(t, native(again.send, ceiling, compactionOf(standInFold([]), { maxCompactions: 8 })));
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

  test('maxCompactions bounds the folds of a pass', async () => {
    const ceiling = await firstRequestTokens() + 700;
    const s = setup();
    const folds: Array<{ previous?: string }> = [];
    const replies = Array.from({ length: 11 }, (_, i) => lookup(`notes/n${i}`));
    const { send } = scripted([...replies, noChange]);
    const result = await run(s, native(send, ceiling, compactionOf(standInFold(folds), { maxCompactions: 1 })));
    expect(folds).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, nativeBudgetStop: true });
  }, 30_000);

  test('without compaction the pass keeps its read-call cap and its figures', async () => {
    const s = setup({ maxReadCalls: 5 });
    const { send, sent } = scripted([lookup('notes/a'), noChange]);
    const result = await run(s, native(send, 10_000_000));
    expect(decision(result)).toBe('no_change');
    expect(JSON.stringify(sent[0])).toContain('Budget: 12 rounds, 5 reads,');
    expect(JSON.stringify(sent[1])).toContain('remainingReadCalls');
    expect(result).not.toHaveProperty('nativeCompactions');
  });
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
  /** Notes of about 1500 tokens: one lookup round is most of what these ceilings hold beside the opening prompt. */
  const SIZE = 6_000;
  const OUTPUT = 500;
  const UNSEEN = 'were removed before you saw them';
  const show = (id: string) => lookup(id);
  const early = (send: PrivateRoundSend, ceiling: number, compaction?: NativeReviewCompaction): NativeReviewPassOptions =>
    ({ ...native(send, ceiling, compaction), outputReserveTokens: OUTPUT });
  const compactionsOf = (result: unknown) =>
    (result as { nativeCompactions?: Array<{ round: number; reason: string; tokensBefore: number; tokensAfter: number; roundsFolded: number; evicted: string[] }> }).nativeCompactions;
  const sentTokens = (tail: NormalizedMessage[]) => estimate({ messages: tail } as NormalizedRequest) + OUTPUT;
  const keep2 = (fold: FoldPrivateTail, over: Partial<NativeReviewCompaction> = {}) => compactionOf(fold, { keepRecentRounds: 2, ...over });

  test('two rounds already over the ceiling: fewer rounds are kept, the pass reads on and decides, and no request passes the ceiling with its output reserve', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + 2_900;
    const script = () => [show('notes/a'), show('notes/b'), show('notes/c'), show('notes/d'), noChange];
    // Without a fold the same script ends at the third request.
    const plain = scripted(script());
    expect(await run(setup({ maxReadCalls: 16 }, SIZE), early(plain.send, ceiling))).toMatchObject({ ok: false, nativeBudgetStop: true });
    expect(plain.sent).toHaveLength(2);

    const s = setup({}, SIZE);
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
    const ceiling = await firstRequestTokens() + OUTPUT + 2_950;
    const s = setup({}, SIZE);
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

  test('one round already over the ceiling: it is folded, the next request says its results were not seen, and a plan on them is refused until they are read', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + 1_900;
    const s = setup({}, SIZE);
    const keeps: number[] = [];
    // The first lookup reads two notes, more than fits; read alone, each does.
    const { send, sent } = scripted([lookup('notes/a', 'notes/b'), update('notes/a'), show('notes/a'), noChange]);
    const result = await run(s, early(send, ceiling, keep2(frameworkFold(keeps))));
    expect(keeps[0]).toBe(0);
    expect(compactionsOf(result)![0]).toMatchObject({ round: 2, reason: 'ceiling', roundsFolded: 1, evicted: ['notes/a', 'notes/b'] });
    const second = JSON.stringify(sent[1]);
    expect(sent[1]).toHaveLength(1);
    expect(second).toContain(UNSEEN);
    expect(second).toContain('Rounds left, this one included: 11;');
    expect(second).not.toContain('x'.repeat(100));
    // Never shown to the model: no write rests on it.
    expect(result).toMatchObject({ nativeCorrection: 'plan-read-evicted' });
    expect(s.fake.calls.some((c) => c.op === 'write')).toBe(false);
    expect(decision(result)).toBe('no_change');
    for (const tail of sent) expect(sentTokens(tail)).toBeLessThanOrEqual(ceiling);
  }, 30_000);

  test('a request that still fits is folded only as configured, and a pass under its trigger is sent as without the option', async () => {
    const roomy = await firstRequestTokens() + OUTPUT + 20_000;
    const script = () => [show('notes/a'), show('notes/b'), noChange];
    const without = scripted(script());
    await run(setup({ maxReadCalls: 16 }, SIZE), early(without.send, roomy));
    // Past the trigger from the first round on, under the ceiling, with no more than the two kept rounds: nothing to fold.
    const keeps: number[] = [];
    const past = scripted(script());
    const result = await run(setup({}, SIZE), early(past.send, roomy, keep2(frameworkFold(keeps), { triggerFraction: 0.01 })));
    expect(decision(result)).toBe('no_change');
    expect(keeps).toEqual([]);
    expect(compactionsOf(result)).toBeUndefined();
    expect(past.sent.map((t) => t.length)).toEqual(without.sent.map((t) => t.length));
    expect(JSON.stringify(past.sent)).toContain(noteText('notes/a', SIZE));
  }, 30_000);

  test('a fold is measured as assembled: a summary that leaves the request over the ceiling is not used, the tries are bounded, and the pass stops with nothing written', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + 5_500;
    const script = () => [show('notes/a'), show('notes/b'), show('notes/c'), show('notes/d'), noChange];
    // Too long a summary beside three kept rounds, a short one beside two.
    const keeps: number[] = [];
    const { send, sent } = scripted(script());
    const s = setup({}, SIZE);
    const result = await run(s, early(send, ceiling, keep2(frameworkFold(keeps, (keep) => (keep === 3 ? 'y'.repeat(9_000) : 'short')), { keepRecentRounds: 3 })));
    expect(decision(result)).toBe('no_change');
    expect(keeps).toEqual([3, 2]);
    expect(compactionsOf(result)).toHaveLength(1);
    expect(compactionsOf(result)![0]!.roundsFolded).toBe(2);
    expect(JSON.stringify(sent)).not.toContain('yyyy');

    // Never short enough: at most MAX_FOLD_ATTEMPTS tries for the round, none applied, the ceiling stop as before.
    const all: number[] = [];
    const stopped = scripted(script());
    const t = setup({}, SIZE);
    const refused = await run(t, early(stopped.send, ceiling, keep2(frameworkFold(all, () => 'y'.repeat(60_000)), { keepRecentRounds: 8 })));
    expect(refused).toMatchObject({ ok: false, nativeBudgetStop: true });
    expect(compactionsOf(refused)).toBeUndefined();
    expect(all).toEqual([3, 2, 0]);
    expect(all).toHaveLength(MAX_FOLD_ATTEMPTS);
    expect(t.fake.calls.some((c) => c.op === 'write')).toBe(false);
  }, 30_000);

  test('an opening request over the ceiling is refused with no fold tried, and maxCompactions still ends the pass', async () => {
    const first = await firstRequestTokens() + OUTPUT;
    const keeps: number[] = [];
    const over = scripted([noChange]);
    expect(await run(setup({}, SIZE), early(over.send, first - 1, keep2(frameworkFold(keeps))))).toMatchObject({ ok: false, nativeBudgetStop: true });
    expect(keeps).toEqual([]);
    expect(over.sent).toEqual([]);

    const s = setup({}, SIZE);
    const { send, sent } = scripted([...['a', 'b', 'c', 'd', 'e', 'f'].map((n) => show(`notes/${n}`)), noChange]);
    const result = await run(s, early(send, first + 2_900, keep2(frameworkFold(keeps))));
    expect(result).toMatchObject({ ok: false, nativeBudgetStop: true });
    expect(compactionsOf(result)).toHaveLength(3);
    expect(sent).toHaveLength(5);
    expect(s.fake.calls.some((c) => c.op === 'write')).toBe(false);
  }, 30_000);

  test('every check of the round is made again after a fold, used or not: a pass refused meanwhile sends nothing more', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + 2_900;
    for (const summary of ['short', 'y'.repeat(60_000)]) {
      const s = setup({}, SIZE);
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
    const s = setup({}, SIZE);
    const { send, sent } = scripted([show('notes/a'), new Error('prompt is too long'), noChange]);
    const result = await run(s, early(send, 10_000_000, keep2(frameworkFold())));
    expect(decision(result)).toBe('no_change');
    expect(compactionsOf(result)).toMatchObject([{ round: 2, reason: 'context-length', roundsFolded: 1 }]);
    expect(sent).toHaveLength(3);
    expect(JSON.stringify(sent[2])).toContain(UNSEEN);

    const again = scripted([show('notes/a'), new Error('prompt is too long'), new Error('prompt is too long'), noChange]);
    expect(await run(setup({}, SIZE), early(again.send, 10_000_000, keep2(frameworkFold())))).toMatchObject({ ok: false, nativeFailureCode: 'round-failed' });
    expect(again.sent).toHaveLength(3);
  }, 30_000);

  test('a correction folded away before it was sent is sent all the same', async () => {
    const first = await firstRequestTokens() + OUTPUT;
    const s = setup({}, SIZE);
    // A long reply with no decision in it: its own text is what passes the ceiling.
    const bad = `Here is what I think. ${'z'.repeat(9_000)}`;
    const { send, sent } = scripted([show('notes/a'), bad, noChange]);
    const result = await run(s, early(send, first + 2_400, keep2(frameworkFold())));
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

  test('a lookup asks for at most the reads its room was held for: refused before any read and corrected once', async () => {
    const wide = lookup('notes/a', 'notes/b', 'notes/c');
    const s = setup();
    const { send, sent } = scripted([wide, lookup('notes/a', 'notes/b'), lookup('notes/c', 'notes/d'), noChange]);
    const result = await run(s, native(send, 10_000_000, keep2(frameworkFold())));
    expect(decision(result)).toBe('no_change');
    expect(result).toMatchObject({ nativeCorrection: 'lookup-over-allowance' });
    expect(JSON.stringify(sent[1])).toContain('the lookup asked for 4 reads, but one lookup may make at most 3 in this pass');
    // Two lookups of three reads each on a cap of 3.
    expect(s.fake.calls).toHaveLength(6);

    const t = setup();
    const twice = scripted([wide, wide]);
    expect(await run(t, native(twice.send, 10_000_000, keep2(frameworkFold())))).toMatchObject({
      ok: false, nativeFailureCode: 'lookup-limit', nativeFailureDetail: 'max-reads-per-lookup',
      nativeLookupLimit: { readCallsUsed: 0, readCallsRequested: 4, maxReadCalls: 3 },
    });
    expect(t.fake.calls).toEqual([]);
  }, 30_000);

  test('a page read in a round that also carries a correction is still known as removed when that round is folded', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + 3_100;
    const s = setup({}, SIZE);
    const toolUse = { type: 'tool_use', id: 't1', name: 'memory--okfy_show', input: {} } as unknown as ContentBlock;
    const inner = scripted([show('notes/a'), show('notes/b'), show('notes/c'), update('notes/a'), update('notes/a')]);
    let rounds = 0;
    const send = (async (tail: readonly NormalizedMessage[], consume: never) => {
      // Round 2 answers the results of notes/a with a tool call: its correction joins those results.
      if (++rounds === 2) return { kind: 'response', content: [toolUse], fidelity: { established: true, altered: [] } };
      return inner.send(tail, consume);
    }) as unknown as PrivateRoundSend;
    const result = await run(s, early(send, ceiling, keep2(frameworkFold(), { maxCompactions: 8 })));
    expect(result).toMatchObject({ ok: false, nativeCorrection: 'tool-call-refused,plan-read-evicted', nativeFailureCode: 'plan-read-evicted' });
    expect(compactionsOf(result)!.flatMap((c) => c.evicted)).toContain('notes/a');
    expect(s.fake.calls.some((c) => c.op === 'write')).toBe(false);
  }, 30_000);

  test('an idle delete in favour of a page whose text was folded away is refused', async () => {
    const ceiling = await firstRequestTokens() + OUTPUT + 6_000;
    const s = setup({}, SIZE);
    const removed: string[] = [];
    Object.assign(s.fake.memory, {
      takesDelete: async () => true, deleteBases: async () => ({}),
      remove: async (id: string) => { removed.push(id); return { commit: 'c'.repeat(40) }; },
    });
    const plan = JSON.stringify({ action: 'plan', summary: 'merge', candidates: ['meetings'],
      updates: [{ path: 'notes/d', mode: 'delete', baseSha256: digest(noteText('notes/d', SIZE)), replacedBy: 'notes/a' }] });
    const { send } = scripted([show('notes/a'), show('notes/b'), show('notes/c'), show('notes/d'), plan, plan]);
    const result = await run(s, { ...early(send, ceiling, keep2(frameworkFold(), { maxCompactions: 8 })),
      idleReview: { maxRounds: 12, maxReadCalls: 3, maxPlanUpdates: 4 } });
    expect(result).toMatchObject({ ok: false, nativeCorrection: 'plan-read-evicted', nativeFailureCode: 'plan-read-evicted' });
    expect(removed).toEqual([]);
  }, 30_000);

  /** A pass whose exposure is proven, so that a plan reaches its writes; `pages` gives each read (undefined: no such page). */
  async function writingPass(replies: Array<string | Error>, room: number, page: (id: string, nth: number) => string | undefined,
    over: Partial<NativeReviewPassOptions> = {}) {
    const s = setup({}, SIZE);
    const reads = new Map<string, number>();
    const evidence: Array<{ id: string; notes: string[] }> = [];
    const moved: string[] = [];
    Object.assign(s.fake.memory, {
      show: async (id: string): Promise<ReviewShowResult> => {
        const nth = (reads.get(id) ?? 0) + 1;
        reads.set(id, nth);
        const content = page(id, nth);
        return content === undefined ? { id, exists: false, truncated: false } : { id, exists: true, content, sha256: digest(content), truncated: false };
      },
      write: async (id: string, _content: string, _base: string, sources: Array<{ sourceType: string; id: string }>) => {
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
    const options = early(send, ceiling, keep2(frameworkFold(), { maxCompactions: 8 }));
    const result = await runMemoryReview(s.coordinator, {
      messages: s.messages, reviewedThroughSequence: 0, membrane, model: 'mock', estimateTokens: () => 10,
      revalidateBeforeWrite: () => ({ ok: true }), writeJournal: { save: () => {} },
      native: { ...options, prefix: { ...options.prefix, messages: prefix }, compiled, openedFingerprint: nativeOpeningFingerprint(prefix, compiled), ...over },
    });
    return { result, sent, evidence, moved };
  }
  const create = (path: string) => JSON.stringify({ action: 'plan', summary: 'new page', candidates: ['meetings'],
    updates: [{ path, mode: 'create', baseSha256: 'absent', content: '---\ntype: Memory\ntitle: Venue\ndescription: Synthetic.\n---\nThe hall.\n' }] });
  const BIG = 'x'.repeat(20_000);

  test('a page folded away before it was sent is no evidence of a write; one that was seen is', async () => {
    const { sent, evidence } = await writingPass([show('notes/big'), show('notes/meetings'), create('notes/venue')], 1_900,
      (id) => (id === 'notes/big' ? BIG : 'Meetings are on Tuesdays.'));
    expect(JSON.stringify(sent)).not.toContain(BIG);
    expect(JSON.stringify(sent[1])).toContain(UNSEEN);
    expect(evidence).toEqual([{ id: 'notes/venue', notes: [`notes/meetings@${digest('Meetings are on Tuesdays.')}`] }]);
  }, 30_000);

  test('a version the model saw stays the evidence when it is folded later, and when a newer read of the page is folded unseen', async () => {
    const { result, sent, evidence } = await writingPass([lookup('notes/a', 'notes/b'), lookup('notes/a', 'notes/big'), create('notes/venue')], 1_900,
      (id, nth) => (id === 'notes/big' ? BIG : `Text ${nth} of ${id}.`));
    expect(compactionsOf(result)).toMatchObject([{ round: 3, roundsFolded: 2, evicted: ['notes/a', 'notes/b', 'notes/big'] }]);
    expect(JSON.stringify(sent[1])).toContain('Text 1 of notes/a.');
    expect(JSON.stringify(sent)).not.toContain('Text 2 of notes/a.');
    expect(evidence).toEqual([{ id: 'notes/venue',
      notes: [`notes/a@${digest('Text 1 of notes/a.')}`, `notes/b@${digest('Text 1 of notes/b.')}`] }]);
  }, 30_000);

  test('a read that found no page counts for a core create only once the model saw it, also when that read is folded later', async () => {
    const page = (id: string) => (id === 'core/venue' ? undefined : BIG);
    const wide = lookup('core/venue', 'notes/big');
    // Unseen: corrected, read again and seen, then written. Asked twice without the read: refused, nothing written.
    const again = await writingPass([wide, create('core/venue'), show('core/venue'), create('core/venue')], 1_900, page);
    expect(again.result).toMatchObject({ nativeCorrection: 'plan-read-evicted' });
    expect(JSON.stringify(again.sent[1])).toContain('core/venue: does not exist; you did not see this read: make it again before a plan that needs it');
    expect(JSON.stringify(again.sent[2])).toContain('the plan rests on reads of 1 pages that the host has since removed to save room: core/venue.');
    expect(again.evidence).toEqual([{ id: 'core/venue', notes: [] }]);
    const refused = await writingPass([wide, create('core/venue'), create('core/venue')], 1_900, page);
    expect(refused.result).toMatchObject({ ok: false, nativeFailureCode: 'plan-read-evicted' });
    expect(refused.evidence).toEqual([]);
    // Seen first, folded with the next lookup: the absence stands. A notes create needs no such read.
    const seen = await writingPass([show('core/venue'), show('notes/big'), create('core/venue')], 1_900, page);
    expect(compactionsOf(seen.result)).toMatchObject([{ round: 3, roundsFolded: 2 }]);
    expect(seen.result).not.toHaveProperty('nativeCorrection');
    expect(seen.evidence.map((e) => e.id)).toEqual(['core/venue']);
    const note = await writingPass([lookup('notes/venue', 'notes/big'), create('notes/venue')], 1_900, (id) => (id === 'notes/venue' ? undefined : BIG));
    expect(note.evidence).toEqual([{ id: 'notes/venue', notes: [] }]);
  }, 30_000);

  test('a move to an ID whose absence the model did not see is refused until it is read again', async () => {
    const move = JSON.stringify({ action: 'plan', summary: 'move', candidates: ['meetings'],
      updates: [{ path: 'notes/a', mode: 'move', baseSha256: digest('Short.'), destination: 'notes/team/a' }] });
    const page = (id: string) => (id === 'notes/team/a' ? undefined : id === 'notes/a' ? 'Short.' : BIG);
    const idle = { idleReview: { maxRounds: 12, maxReadCalls: 3, maxPlanUpdates: 4 } };
    const unseen = [lookup('notes/team/a', 'notes/big'), show('notes/a'), move];
    const refused = await writingPass([...unseen, move], 1_900, page, idle);
    expect(refused.result).toMatchObject({ ok: false, nativeCorrection: 'plan-read-evicted', nativeFailureCode: 'plan-read-evicted' });
    expect(JSON.stringify(refused.sent[3])).toContain('removed to save room: notes/team/a.');
    expect(refused.moved).toEqual([]);
    const again = await writingPass([...unseen, show('notes/team/a'), move], 1_900, page, idle);
    expect(again.moved).toEqual(['notes/a']);
  }, 30_000);

  test('results the model answered with a refused tool call were seen: a fold of them does not say otherwise, and they stay evidence', async () => {
    const toolUse = { type: 'tool_use', id: 't1', name: 'memory--okfy_show', input: {} } as unknown as ContentBlock;
    const script = async (room: number) => {
      const tails: NormalizedMessage[][] = [];
      const inner = [show('notes/a'), '', create('notes/venue')];
      const send = (async (tail: readonly NormalizedMessage[]) => {
        tails.push([...tail]);
        return { kind: 'response', content: tails.length === 2 ? [toolUse] : text(inner[tails.length - 1]!), fidelity: { established: true, altered: [] } };
      }) as unknown as PrivateRoundSend;
      return { tails, ...await writingPass([], room, () => noteText('notes/a', SIZE), { sendRound: send }) };
    };
    // A ceiling the results fit and the results with the correction do not.
    const roomy = await script(20_000);
    const first = sentTokens(roomy.tails[0]!);
    const { result, tails, evidence } = await script(sentTokens(roomy.tails[1]!) - first + 20);
    expect(compactionsOf(result)).toMatchObject([{ round: 3, roundsFolded: 1, evicted: ['notes/a'] }]);
    expect(JSON.stringify(tails[1])).toContain(noteText('notes/a', SIZE));
    expect(JSON.stringify(tails[2])).toContain('Your last reply could not be used');
    expect(JSON.stringify(tails[2])).not.toContain(UNSEEN);
    expect(evidence).toEqual([{ id: 'notes/venue', notes: [`notes/a@${digest(noteText('notes/a', SIZE))}`] }]);
  }, 30_000);

  test('after a refusal the first smaller request is sent once: still too long for the provider, the pass ends with no lower count tried', async () => {
    const s = setup({}, SIZE);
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

  test('oneRoundLookupReserveTokens: one lookup at its read cap, never more than the reserve the recipe check asks for', () => {
    const rbw = DEFAULT_READ_BEFORE_WRITE_LIMITS;
    const whole = defaultLookupReserveTokens(rbw);
    expect(whole).toBe(37_120);
    expect(oneRoundLookupReserveTokens(rbw, whole)).toBe(8 * 4000 + 1024);
    expect(oneRoundLookupReserveTokens(rbw, 5_000)).toBe(5_000);
    expect(oneRoundLookupReserveTokens(rbw, 0)).toBe(0);
    for (const maxRounds of [1, 2, 6, 32]) {
      const reserve = defaultLookupReserveTokens({ ...rbw, maxRounds });
      expect(oneRoundLookupReserveTokens(rbw, reserve)).toBeLessThanOrEqual(reserve);
    }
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
    expect(journal).toContain('notes/meetings: read in full sha256 aaaaaaaaaaaa; its text was removed');
    expect(journal).toContain('notes/gone: does not exist');
    expect(passJournalSummary({ queries: [], shows: [], evicted: new Set(), previous: 'y'.repeat(20_000), maxChars: 100 })).toHaveLength(100);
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
  test('defaults, off unless enabled, and bounded fields', () => {
    expect(resolve(undefined)).toBeUndefined();
    expect(resolve({ triggerFraction: 0.5 })).toBeUndefined();
    expect(resolve({ enabled: false })).toBeUndefined();
    expect(resolve({ enabled: true })).toEqual({ triggerFraction: 0.85, keepRecentRounds: 2, maxCompactions: 3, summaryMaxTokens: 2000, mode: 'model' });
    expect(resolve({ enabled: true, mode: 'ledger', keepRecentRounds: 0 })).toMatchObject({ mode: 'ledger', keepRecentRounds: 0 });
    expect(() => resolve({ enabled: true, triggerFraction: 1.5 })).toThrow('triggerFraction');
    expect(() => resolve({ enabled: true, maxCompactions: 0 })).toThrow('maxCompactions');
    expect(() => resolve({ enabled: true, mode: 'other' })).toThrow('mode');
    expect(() => resolve({ enabled: true, extra: 1 })).toThrow('unknown option "extra"');
  });
});
