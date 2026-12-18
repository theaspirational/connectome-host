/**
 * nativeReview.compaction: a native Review pass folds its older private rounds into one note instead of
 * ending at the ceiling, re-reads what a fold removed before updating it, and sends a round the provider
 * refused as too long again once. The fold itself (AF compactPrivateTail with context-manager's chain) is
 * stood in for here by a fold with the same contract; the Host-side rules are what is tested.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoredMessage } from '@animalabs/context-manager';
import { Membrane, type ContentBlock, type NormalizedMessage, type NormalizedRequest, type ProviderAdapter } from '@animalabs/membrane';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/index.js';
import { NATIVE_REVIEW_HOST_PARTICIPANT, type PrivateRoundSend } from '../extensions/bundle-memory/native-review.js';
import { digest, type ReviewMemory, type ReviewQueryResult, type ReviewShowResult } from '../extensions/bundle-memory/okfy.js';
import {
  COMPACTION_NOTE_LEAD,
  compactionWindowTokens,
  detectPrivateTailCompactor,
  joinHostRuns,
  passJournalSummary,
  renderCompactionNote,
  type CompactedTail,
  type FoldPrivateTail,
  type NativeReviewCompaction,
} from '../extensions/bundle-memory/review-compaction.js';
import { runMemoryReview, type NativeReviewPassOptions } from '../extensions/bundle-memory/review-runner.js';

const AGENT = 'PilotAgent';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeMemory() {
  const calls: Array<{ op: string; arg: string }> = [];
  const memory: ReviewMemory = {
    async readNote() { return ''; },
    async query(text): Promise<ReviewQueryResult> {
      calls.push({ op: 'query', arg: text });
      return { query: text, results: [{ id: 'notes/meetings', type: 'Memory', title: 'Meetings', description: 'Synthetic', score: 1 }], omitted: [] };
    },
    async show(id): Promise<ReviewShowResult> {
      calls.push({ op: 'show', arg: id });
      const content = `Synthetic note ${id}. ${'x'.repeat(370)}`;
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

function setup(readBeforeWrite: Record<string, unknown> = {}) {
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
    autoReviewOnBlockedRollover: false,
    readBeforeWrite: { enabled: true, maxRounds: 12, maxReadCalls: 3, ...readBeforeWrite },
    nativeReview: { enabled: true },
  });
  const coordinator = new BundleMemoryCoordinator(config);
  const fake = fakeMemory();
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

const estimate = (r: Pick<NormalizedRequest, 'messages'>) => Math.ceil(JSON.stringify(r.messages).length / 4);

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
    // Five shows on a read-call cap of 3: a pass that can fold has no read-call cap.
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
    // No read-call count is offered once the cap is gone.
    expect(JSON.stringify(lastTail)).not.toContain('remainingReadCalls');
    expect(JSON.stringify(sent[0])).toContain('Budget: 12 rounds, 5 hits per search,');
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
    expect(refusal).toContain('Your last reply could not be used: the plan updates 1 pages whose text you read only in rounds');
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

describe('review-compaction helpers', () => {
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
