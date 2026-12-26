/**
 * nativeReview.v1GapReview under its own request ceiling: every request of a late pass, summary calls of a fold
 * included, is measured as assembled with its output reserve before it is sent; its later rounds are folded by the
 * installed agent-framework and context-manager, its opening message never; what a fold removes unseen is unread.
 * Requests are recorded as the provider adapter is handed them. Mock transport only.
 */
import { scratchPricer } from './bundle-memory-host.js';
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoredMessage } from '@animalabs/context-manager';
import {
  Membrane, NativeFormatter, type NormalizedRequest, type ProviderAdapter, type ProviderRequest, type ProviderResponse,
} from '@animalabs/membrane';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/index.js';
import {
  LATE_REVIEW_ASSISTANT_PARTICIPANT, lateFoldComplete, lateRouteWindowTokens, resolveLateCeiling,
} from '../extensions/bundle-memory/late-budget.js';
import { buildLateTranscript, LateSourceReader, type LateSourcePage } from '../extensions/bundle-memory/late-transcript.js';
import { NATIVE_REVIEW_HOST_PARTICIPANT, resolveNativeCeiling } from '../extensions/bundle-memory/native-review.js';
import { digest, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import { DEFAULT_REVIEW_PROMPTS } from '../extensions/bundle-memory/review-prompts.js';
import {
  COMPACTION_NOTE_LEAD, detectPrivateTailCompactor, privateTailFold, type NativeReviewCompaction,
} from '../extensions/bundle-memory/review-compaction.js';
import { runMemoryReview, type MemoryReviewFailure, type MemoryReviewOutcome } from '../extensions/bundle-memory/review-runner.js';

// These passes have no Host: the price is that of a context-manager store of their own.
const { estimate: estimateRequest, close } = scratchPricer();
afterAll(close);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const SUMMARY_MARK = 'are about to be removed';
const PREDECESSOR = 'PREDECESSOR-RECORD: Bo closed the budget question.';
const RESERVE = 1_000;
const filler = (n: number, unit = 'The team compared the options one by one. ') => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
const noteBody = (id: string, size: number) => `Synthetic note ${id}. ${filler(size)}`;

type Reply = string | Error | ((sentText: string) => string | Promise<string>);

interface Scene {
  /** Tokens above the first request (with its reserve) that the ceiling leaves. */
  room: number;
  replies: Reply[];
  summaries?: Reply[];
  noteChars?: number;
  /** Characters of the one search hit's description (default 1). */
  hitChars?: number;
  /** Characters of the one long message of the stretch. */
  longText?: string;
  /** What the pass may read on of its source (default 200 000 characters). */
  sourceChars?: number;
  /** The text of the message after the long one (default short). */
  nextText?: string;
  mode?: 'ledger' | 'model' | 'off';
  keepRecentRounds?: number;
  /** Wraps the installed fold. */
  wrapFold?: (fold: NativeReviewCompaction['fold']) => NativeReviewCompaction['fold'];
  abort?: AbortController;
}

async function late(scene: Scene) {
  const dir = mkdtempSync(join(tmpdir(), 'bm-gap-budget-'));
  dirs.push(dir);
  const bundlePath = join(dir, 'bundle');
  for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
  writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Synthetic DNA.\n');
  writeFileSync(join(bundlePath, 'core/standing.md'), '---\ntype: Memory\ntitle: Standing\ndescription: Synthetic core.\n---\nSynthetic core.\n');
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath, dnaSha256: readDnaManifest(bundlePath).sha256,
    readBeforeWrite: { enabled: true }, nativeReview: { enabled: true },
  }));
  const dna = coordinator.refreshAndVerifyDna();
  if (!dna.ok) throw new Error('fixture DNA unverified');
  const core = coordinator.loadDiskCore(dna.text);
  coordinator.installActiveCore(core, dna.sha256);
  coordinator.setActiveGeneration({ ...coordinator.getActiveGeneration(), coreSha256: core.sha256 });
  const calls: string[] = [];
  const size = scene.noteChars ?? 300;
  coordinator.reviewMemory = {
    async readNote() { return ''; },
    async query(q) { calls.push('query'); return { query: q, results: [{ id: 'notes/meetings', type: 'Memory', title: 'Meetings', description: 'd'.repeat(scene.hitChars ?? 1), score: 1 }], omitted: [] }; },
    async show(id) { calls.push(`show ${id}`); const content = noteBody(id, size); return { id, exists: true, content, sha256: digest(content), truncated: false }; },
    async takesOrigin() { return false; },
    async write(id) { calls.push(`write ${id}`); return { commit: 'c'.repeat(40), sha256: 'd'.repeat(64) }; },
    async close() {},
  } as ReviewMemory;

  const row = (sequence: number, participant: string, text: string) =>
    ({ id: `m${sequence}`, sequence, participant, content: [{ type: 'text', text }], timestamp: new Date(sequence * 60_000), metadata: {} }) as unknown as StoredMessage;
  const rows = [row(10, 'Ada', 'We meet on Thursdays.'), row(11, 'Ada', scene.longText ?? filler(60_000)), row(12, 'Bo', scene.nextText ?? 'Agreed.')];
  const source = buildLateTranscript({
    ordinal: 1, fromSequence: 10, throughSequence: 12, fromAt: null, throughAt: null, rows, before: [row(9, 'Bo', PREDECESSOR)], after: [], later: [],
    estimateTokens: () => 10,
  });
  if (!source.ok) throw new Error('fixture source refused');
  const reader = new LateSourceReader(source.cuts, { pageChars: scene.sourceChars ?? 200_000, totalChars: scene.sourceChars ?? 200_000 });

  // As the provider adapter is handed them, and as measured: the normalized request of the same send.
  const wire: Array<{ kind: 'round' | 'summary'; text: string; model: string }> = [];
  const measured: number[] = [];
  const replies = [...scene.replies];
  const summaries = [...(scene.summaries ?? [])];
  const adapter = {
    name: 'mock', supportsModel: () => true,
    async complete(request: ProviderRequest): Promise<ProviderResponse> {
      const text = JSON.stringify([request.system, request.messages]);
      const kind = text.includes(SUMMARY_MARK) ? 'summary' as const : 'round' as const;
      wire.push({ kind, text, model: request.model });
      const next = (kind === 'summary' ? summaries : replies).shift();
      if (next === undefined) throw new Error(`no scripted ${kind} reply`);
      if (next instanceof Error) throw next;
      const content = [{ type: 'text' as const, text: typeof next === 'string' ? next : await next(text) }];
      return { content, stopReason: 'end_turn', providerStopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, model: request.model, rawRequest: request, raw: {} } as ProviderResponse;
    },
    async stream() { throw new Error('a late pass does not stream'); },
  } as unknown as ProviderAdapter;
  const inner = new Membrane(adapter, { formatter: new NativeFormatter(), retry: { maxRetries: 0 } } as ConstructorParameters<typeof Membrane>[1]);
  const membrane = {
    complete(request: NormalizedRequest, options?: { signal?: AbortSignal }) {
      measured.push(estimateRequest(request) + (request.config.maxTokens ?? 0));
      return inner.complete(request, options);
    },
  } as unknown as Membrane;

  // The first request's own size, to place the ceiling.
  let first = 0;
  const abort = scene.abort ?? new AbortController();
  const pass = (ceilingTokens: number, compaction?: NativeReviewCompaction, probe = false) => runMemoryReview(coordinator, {
    messages: rows, reviewedThroughSequence: 0, model: 'late-model', estimateTokens: () => 10,
    membrane: probe ? { complete: async (r: NormalizedRequest) => { first = estimateRequest(r) + RESERVE; throw new Error('probe'); } } as unknown as Membrane : membrane,
    revalidateBeforeRead: () => (abort.signal.aborted ? { ok: false, withdrawn: true, code: 'ordinary-priority' } : { ok: true }),
    revalidateBeforeWrite: () => ({ ok: true }),
    writeJournal: { save() {} },
    lateSource: reader,
    late: { transcript: source.text, maxTokens: RESERVE, signal: abort.signal, ceilingTokens, outputReserveTokens: RESERVE,
      estimateRequestTokens: estimateRequest, ...(compaction ? { compaction } : {}) },
  });
  await pass(10_000_000, undefined, true);
  const ceiling = first + scene.room;
  const compactor = detectPrivateTailCompactor();
  if (!compactor) throw new Error('the installed packages cannot fold');
  const mode = scene.mode ?? 'ledger';
  const fold = mode === 'off' ? undefined : privateTailFold({
    settings: { triggerFraction: 1, keepRecentRounds: scene.keepRecentRounds ?? 1, summaryMaxTokens: 400, mode },
    compactor,
    pass: {
      base: { messages: [], assistantParticipant: LATE_REVIEW_ASSISTANT_PARTICIPANT, config: { model: 'late-model', maxTokens: RESERVE } },
      complete: lateFoldComplete({ membrane, signal: abort.signal, ceilingTokens: ceiling, estimateRequestTokens: estimateRequest, proceed: () => true }),
    },
    roundParticipant: LATE_REVIEW_ASSISTANT_PARTICIPANT, noteParticipant: NATIVE_REVIEW_HOST_PARTICIPANT, windowTokens: ceiling, prompts: DEFAULT_REVIEW_PROMPTS,
  });
  const result: MemoryReviewOutcome | MemoryReviewFailure =
    await pass(ceiling, fold && scene.wrapFold ? { ...fold, fold: scene.wrapFold(fold.fold) } : fold);

  // Always: no send over the ceiling, by the late model only, and every round carries the whole source and what came before it.
  const opening = JSON.stringify(source.text).slice(1, -1);
  expect(measured).toHaveLength(wire.length);
  for (const tokens of measured) expect(tokens).toBeLessThanOrEqual(ceiling);
  for (const sent of wire) expect(sent.model).toBe('late-model');
  for (const sent of wire.filter((w) => w.kind === 'round')) {
    expect(sent.text).toContain(opening);
    expect(sent.text).toContain(PREDECESSOR);
  }
  return { result, wire, calls, reader, ceiling, cut: source.cuts[0]!, writes: calls.filter((c) => c.startsWith('write')) };
}

const lookup = (shows: string[], source: string[] = []) =>
  JSON.stringify({ action: 'lookup', summary: 's', candidates: ['meetings'], queries: [{ text: 'meetings' }], shows, ...(source.length ? { source } : {}) });
const noChange = JSON.stringify({ action: 'no_change', summary: 'covered', candidates: [] });
const add = (id: string, size: number, evidence = [10]) => JSON.stringify({
  action: 'plan', summary: 'added', candidates: ['meetings'],
  updates: [{ path: id, mode: 'update', baseSha256: digest(noteBody(id, size)), content: `${noteBody(id, size)}\nEarlier: Thursdays.`, evidence }],
});
const create = JSON.stringify({ action: 'plan', summary: 'added', candidates: ['meetings'],
  updates: [{ path: 'notes/thursdays', mode: 'create', content: 'Thursdays.', evidence: [10] }] });
/** The rest of the long message, as the last results in the request name it. */
const nextRef = (sent: string): string | undefined => /next\W+(s\d+\.\d+@\d+)/.exec(sent.slice(sent.lastIndexOf('\\"round\\"')))?.[1];

describe('late Gap Review C5: two distinct zero-effect corrections a pass', () => {
  const candidates = JSON.stringify({ action: 'no_change', summary: 's', candidates: ['meetings'] });
  const run = (replies: Reply[]) => late({ room: 100_000, mode: 'off', replies });

  test('an empty reply is corrected once; a second one ends the pass', async () => {
    const once = await run(['', noChange]);
    expect(once.result).toMatchObject({ ok: true, lateCorrection: 'reply-empty' });
    const twice = await run(['', '', noChange]);
    expect(twice.result).toMatchObject({ ok: false, lateFailureCode: 'late-reply-empty', lateCorrection: 'reply-empty' });
    expect(twice.wire).toHaveLength(2);
  });

  test('candidates without a search, then an unread page: both corrected, then written once', async () => {
    const r = await run([candidates, lookup([]), add('notes/a', 300), lookup(['notes/a']), add('notes/a', 300)]);
    expect(r.result).toMatchObject({ ok: true, lateCorrection: 'candidate-search-required,plan-target-unread' });
    expect(r.writes).toEqual(['write notes/a']);
    expect(r.wire).toHaveLength(5);
  });

  test('the same cause again ends the pass: other fields, and the plan form of a missing search', async () => {
    const fields = await run([JSON.stringify({ action: 'lookup', queries: [{ text: 7 }] }),
      JSON.stringify({ action: 'lookup', candidates: [7], queries: [{ text: 'meetings' }] }), noChange]);
    expect(fields.result).toMatchObject({ ok: false, lateFailureCode: 'late-invalid-decision-field-invalid/candidates[0]:type' });
    expect(fields.wire).toHaveLength(2);
    const search = await run([candidates, add('notes/a', 300), noChange]);
    expect(search.result).toMatchObject({ ok: false, lateCorrection: 'candidate-search-required' });
    expect([search.wire.length, search.writes]).toEqual([2, []]);
    const unread = await run([lookup([]), add('notes/a', 300), add('notes/a', 300), noChange]);
    expect(unread.result).toMatchObject({ ok: false, lateFailureCode: 'late-plan-target-unread', lateCorrection: 'plan-target-unread' });
    expect([unread.wire.length, unread.writes]).toEqual([3, []]);
  });

  test('a third different cause is not corrected', async () => {
    const r = await run(['nothing', '', candidates, noChange]);
    expect(r.result).toMatchObject({ ok: false, lateFailureCode: 'late-candidate-search-required',
      lateCorrection: 'invalid-decision-no-json-object,reply-empty' });
    expect(r.wire).toHaveLength(3);
  });
});

describe('late Gap Review: the ceiling of its own route', () => {
  test('resolveLateCeiling: the smaller of the configured ceiling and the window known for that route; another route never gets the agent\'s limit for want of its own', () => {
    const own = { agentRoute: false, configuredLimitTokens: 70_000 };
    expect(resolveLateCeiling(own)).toBeNull();
    expect(resolveLateCeiling({ ...own, reviewCeilingTokens: 60_000 })).toBe(60_000);
    expect(resolveLateCeiling({ ...own, reviewCeilingTokens: 500_000, routeWindowTokens: 200_000 })).toBe(200_000);
    expect(resolveLateCeiling({ ...own, routeWindowTokens: 200_000 })).toBe(70_000);
    expect(resolveLateCeiling({ ...own, routeWindowTokens: 32_000 })).toBe(32_000);
    expect(resolveLateCeiling({ agentRoute: true, configuredLimitTokens: 70_000 })).toBe(70_000);
    expect(resolveLateCeiling({ agentRoute: true, configuredLimitTokens: null })).toBeNull();
    // The agent's own model: its window where it is known, else the agent's limit, under a larger Review ceiling too.
    expect(resolveLateCeiling({ agentRoute: true, configuredLimitTokens: 70_000, reviewCeilingTokens: 1_000_000 })).toBe(70_000);
    expect(resolveLateCeiling({ agentRoute: true, configuredLimitTokens: 70_000, reviewCeilingTokens: 1_000_000, routeWindowTokens: 200_000 })).toBe(200_000);
  });

  test('resolveLateCeiling: the late-only ceiling opens a route of unknown window by itself, and only ever lowers the ceiling', () => {
    const own = { agentRoute: false, configuredLimitTokens: 70_000, lateCeilingTokens: 32_000 };
    expect(resolveLateCeiling(own)).toBe(32_000);
    expect(resolveLateCeiling({ ...own, agentRoute: true })).toBe(32_000);
    expect(resolveLateCeiling({ ...own, reviewCeilingTokens: 128_000, routeWindowTokens: 200_000 })).toBe(32_000);
    // A lower limit that is known holds: the route's window, the shared Review ceiling, the agent's own limit.
    expect(resolveLateCeiling({ ...own, routeWindowTokens: 16_000 })).toBe(16_000);
    expect(resolveLateCeiling({ ...own, reviewCeilingTokens: 20_000 })).toBe(20_000);
    expect(resolveLateCeiling({ ...own, lateCeilingTokens: 500_000 })).toBe(70_000);
    expect(resolveLateCeiling({ ...own, configuredLimitTokens: null })).toBe(32_000);
  });

  test('v1GapReviewCeilingTokens: a positive integer that needs v1GapReview, and no ordinary Review ceiling', () => {
    const resolve = (nativeReview: Record<string, unknown>) => resolveBundleMemoryConfig({
      bundlePath: '/tmp/unused', dnaSha256: 'a'.repeat(64), readBeforeWrite: { enabled: true },
      nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, v1Timeline: true, ...nativeReview },
    }).nativeReview;
    const set = resolve({ v1GapReview: true, v1GapReviewCeilingTokens: 32_000 });
    expect(set.v1GapReviewCeilingTokens).toBe(32_000);
    expect(set).not.toHaveProperty('reviewCeilingTokens');
    expect(resolveNativeCeiling(set, 100_000)).toEqual(resolveNativeCeiling(resolve({ v1GapReview: true }), 100_000));
    expect(resolve({ v1GapReview: true })).not.toHaveProperty('v1GapReviewCeilingTokens');
    expect(() => resolve({ v1GapReviewCeilingTokens: 32_000 })).toThrow('v1GapReviewCeilingTokens requires v1GapReview: true');
    for (const bad of [0, -1, 1.5, '32000', null]) {
      expect(() => resolve({ v1GapReview: true, v1GapReviewCeilingTokens: bad })).toThrow('v1GapReviewCeilingTokens must be an integer of at least 1');
    }
  });

  test('lateRouteWindowTokens: the table is Anthropic\'s own API; the same ID at another provider is unknown', () => {
    const route = (provider: string) => ({ kind: 'own' as const, provider, model: 'm', membrane: null as unknown as Membrane });
    expect(lateRouteWindowTokens(route('anthropic'), 'm', () => 200_000)).toBe(200_000);
    expect(lateRouteWindowTokens(route('openrouter'), 'm', () => 200_000)).toBeUndefined();
    expect(lateRouteWindowTokens({ kind: 'agent' }, 'm', () => undefined)).toBeUndefined();
  });
});

describe('late Gap Review: every request is measured before it is sent', () => {
  test('initial overflow: the source is neither sent nor shortened, with or without a fold', async () => {
    for (const mode of ['off', 'ledger', 'model'] as const) {
      const r = await late({ room: -1, replies: [], mode });
      expect(r.result).toMatchObject({ ok: false, lateFailureCode: 'late-source-over-ceiling' });
      expect([r.wire, r.calls]).toEqual([[], []]);
    }
    expect((await late({ room: 0, replies: [noChange], mode: 'off' })).result.ok).toBe(true);
  });

  test('without compaction a note there is no room for is named, not sent, and the pass decides with what it has', async () => {
    const r = await late({ room: 4_000, noteChars: 7_000, mode: 'off', replies: [lookup(['notes/a']), lookup(['notes/b']), noChange] });
    expect(r.result.ok).toBe(true);
    expect(r.wire).toHaveLength(3);
    expect(r.wire[2]!.text).toContain('Synthetic note notes/a.');
    expect(r.wire[2]!.text).not.toContain('Synthetic note notes/b.');
    expect(r.wire[2]!.text).toContain('There was no room for these in this answer.');
  });

  test('a pass with no room for any search is not asked for one again: it may decide without', async () => {
    for (const mode of ['off', 'ledger'] as const) {
      const r = await late({ room: 700, hitChars: 4_000, mode, replies: [lookup(['notes/a']), JSON.stringify({ action: 'no_change', summary: 's', candidates: ['meetings'] })] });
      expect(r.wire[1]!.text).toContain('This pass has no room to read these.');
      expect(r.result.ok).toBe(true);
      expect(r.result).not.toHaveProperty('lateCorrection');
    }
  });

  test('a lookup of three notes is answered as far as the room goes, and what is named there is read when asked for next', async () => {
    const r = await late({ room: 8_000, noteChars: 9_000, replies: [
      lookup(['notes/a', 'notes/b', 'notes/c']), lookup(['notes/c']), add('notes/c', 9_000),
    ] });
    expect(r.wire[1]!.text).toContain('Synthetic note notes/a.');
    expect(r.wire[1]!.text).toContain('There was no room for these in this answer.');
    expect(r.result.ok).toBe(true);
    expect(r.result).not.toHaveProperty('lateCorrection');
    expect(r.writes).toEqual(['write notes/c']);
  });

  test('results folded away unseen are named so: a plan on a search it never saw is refused; after a new search and read it is written, once', async () => {
    const r = await late({ room: 50_000, noteChars: 6_000, replies: [
      lookup(['notes/a']), new Error('prompt is too long'), create, lookup(['notes/a']), add('notes/a', 6_000),
    ] });
    expect(r.wire[2]!.text).toContain('there was no room for the results of your last lookup, and you have not seen them');
    expect(r.result).toMatchObject({ ok: true, lateCorrection: 'plan-search-required' });
    expect(r.writes).toEqual(['write notes/a']);
    expect(r.wire).toHaveLength(5);
  });

  test('late crossing: a long message read on over several folded rounds stays read, is evidence for one write, and leaves nothing unread', async () => {
    // Reads on for as long as the results name a rest, then opens the note it writes to.
    let finalText = '';
    const step: Reply = (sent) => { finalText = sent; const next = nextRef(sent); return next ? lookup([], [next]) : lookup(['notes/a']); };
    const r = await late({ room: 9_000, longText: filler(40_000), replies: [
      (sent) => lookup([], [sent.match(/s\d+\.\d+@\d+/)![0]]), step, step, step, step, add('notes/a', 300, [11]),
    ] });
    expect(finalText).toContain(COMPACTION_NOTE_LEAD.slice(0, 60));
    expect(r.result).toMatchObject({ ok: true });
    expect(r.reader.pages).toBeGreaterThan(2);
    expect(r.reader.unread()).toEqual({ texts: 0, inputs: 0, results: 0 });
    expect(r.writes).toEqual(['write notes/a']);
  });

  const NO_ROOM = 'no room is left for it';
  const ALLOWANCE_USED = 'as much of its source as one pass may';
  const readFirst: Reply = (sent) => lookup([], [sent.match(/s\d+\.\d+@\d+/)![0]]);

  test('a source page with no room left for it is refused as that, not as a used-up allowance: the pass still ends, with the part unread', async () => {
    // Two parts in one lookup, without compaction: the first page takes the room that is left.
    const two: Reply = (sent) => {
      const [, block, at] = /(s\d+\.\d+)@(\d+)/.exec(sent)!;
      return lookup([], [`${block}@${at}`, `${block}@${Number(at) + 15_000}`]);
    };
    const r = await late({ room: 2_500, mode: 'off', longText: filler(40_000), replies: [two, noChange] });
    expect(r.wire[1]!.text).toContain(NO_ROOM);
    expect(r.wire[1]!.text).not.toContain(ALLOWANCE_USED);
    expect(r.result.ok).toBe(true);
    expect(r.reader.remainingChars).toBeGreaterThan(100_000);
    expect([r.reader.pages, r.reader.unread().texts]).toEqual([1, 1]);
  });

  test('a used-up source allowance is still refused as that, with room left', async () => {
    const r = await late({ room: 20_000, mode: 'off', longText: filler(40_000), sourceChars: 500, replies: [
      readFirst, (sent) => lookup([], [nextRef(sent)!]), noChange,
    ] });
    expect(r.wire[2]!.text).toContain(ALLOWANCE_USED);
    expect(r.wire[2]!.text).not.toContain(NO_ROOM);
    expect([r.result.ok, r.reader.pages, r.reader.remainingChars]).toEqual([true, 1, 0]);
  });

  test('with compaction the first page may take all the room there is; a later one leaves the room of the note that will stand for what came before it', async () => {
    const scene = { room: 8_000, noteChars: 6_000, longText: filler(80_000) };
    const off = await late({ ...scene, mode: 'off', replies: [readFirst, noChange] });
    const first = await late({ ...scene, replies: [readFirst, noChange] });
    const later = await late({ ...scene, replies: [lookup(['notes/a']), readFirst, noChange] });
    for (const r of [off, first, later]) expect([r.result.ok, r.reader.pages, r.reader.unread().texts]).toEqual([true, 1, 1]);
    expect(first.reader.chars).toBeGreaterThan(off.reader.chars);
    expect(later.reader.chars).toBeLessThan(first.reader.chars - 2_000);
  });

  // Without compaction a page leaves room for the note that is read after it. `none`: a page took all the room that was
  // left (822c05eb6). `fixed`: a page left 4 000 tokens, and none was served in less (e5ed418fb).
  const thenNote = (size: number, further = 0): Reply[] =>
    [readFirst, ...Array.from({ length: further }, (): Reply => (sent) => lookup([], [nextRef(sent)!])), lookup(['notes/a']), add('notes/a', size)];

  test('without compaction, page, note, write: the note still fits after the page and is written once, where a page that took all the room ended the pass', async () => {
    // [note characters, room]: each ended unwritten under `none`.
    for (const [size, room] of [[1_000, 1_750], [3_000, 3_000], [6_000, 5_000], [8_000, 5_000], [8_000, 8_000], [8_000, 10_000]] as const) {
      const r = await late({ room, noteChars: size, mode: 'off', longText: filler(120_000), replies: thenNote(size) });
      expect([size, room, r.result.ok, r.writes, r.wire.length]).toEqual([size, room, true, ['write notes/a'], 3]);
      expect(r.reader.pages).toBe(1);
      expect(r.reader.unread().texts).toBe(1);
    }
  });

  test('without compaction, page, note, write in less room than a fold note takes: a page is served and the note written, where the fixed figure served none', async () => {
    for (const [size, room] of [[1_000, 1_750], [2_000, 2_500], [3_000, 3_000]] as const) {
      const r = await late({ room, noteChars: size, mode: 'off', longText: filler(120_000), replies: thenNote(size) });
      expect([size, room, r.result.ok, r.writes, r.reader.pages]).toEqual([size, room, true, ['write notes/a'], 1]);
      expect(r.wire[1]!.text).not.toContain(NO_ROOM);
      expect(r.reader.chars).toBeGreaterThan(300);
    }
  });

  test('without compaction, pages read on one after another do not use up the room the first one left for a note', async () => {
    for (const further of [1, 2]) for (const room of [8_000, 12_000, 30_000]) {
      const r = await late({ room, noteChars: 8_000, mode: 'off', longText: filler(120_000), replies: thenNote(8_000, further) });
      expect([further, room, r.result.ok, r.writes, r.wire.length]).toEqual([further, room, true, ['write notes/a'], 3 + further]);
      // A third page may find no room but the room held for the note: it is refused, and the note still fits.
      expect(r.reader.pages).toBeGreaterThanOrEqual(2);
    }
  });

  test('without compaction, a note too long for what is left is named, not sent, and the pass still ends as it decides', async () => {
    const r = await late({ room: 3_000, noteChars: 8_000, mode: 'off', longText: filler(120_000), replies: [readFirst, lookup(['notes/a']), create] });
    expect(r.wire[2]!.text).toContain('There was no room for these in this answer.');
    expect(r.wire[2]!.text).not.toContain('Synthetic note notes/a.');
    expect(r.result.ok).toBe(true);
    expect(r.writes).toEqual(['write notes/thursdays']);
  });

  // A write that cites the long message (row 11) rests on its cut text read to the end, and so does a closed gap.
  /** Reads on while the results name a rest, then goes on with `after`. */
  const readOn = (after: Reply[]): Reply[] => {
    let started = false;
    const step: Reply = (sent) => {
      const ref = started ? nextRef(sent) : /s\d+\.\d+@\d+/.exec(sent)![0];
      started = true;
      if (ref) return lookup([], [ref]);
      const next = after.shift()!;
      return typeof next === 'function' ? next(sent) : next as string;
    };
    return Array.from({ length: 7 }, () => step);
  };
  const withNote: Reply = (sent) => lookup(['notes/a'], [/s\d+\.\d+@\d+/.exec(sent)![0]]);

  test('without compaction, a write that cites the paged row: a page that can end its cut does, page first, note first or both in one lookup, and the gap has nothing unread', async () => {
    // [long message, note, room]: aa951ac4c held a note's room back in each and ended with no write.
    for (const [long, size, room] of [[20_000, 1_000, 4_250], [20_000, 8_000, 6_750], [40_000, 1_000, 11_250], [40_000, 8_000, 13_750]] as const) {
      for (const [order, replies] of [
        ['page first', readOn([lookup(['notes/a']), add('notes/a', size, [11])])],
        ['note first', [lookup(['notes/a']), ...readOn([add('notes/a', size, [11])])]],
        ['one lookup', [withNote, add('notes/a', size, [11])]],
      ] as const) {
        const r = await late({ room, noteChars: size, mode: 'off', longText: filler(long), replies: [...replies] });
        expect([order, long, size, r.result.ok, r.writes, r.reader.pages]).toEqual([order, long, size, true, ['write notes/a'], 1]);
        expect(r.reader.unread()).toEqual({ texts: 0, inputs: 0, results: 0 });
      }
    }
  });

  test('without compaction, a pass that only reads its source reads it to its end in the room that holds it; in less the part stays unread', async () => {
    for (const [long, room] of [[20_000, 3_500], [40_000, 10_500]] as const) {
      const r = await late({ room, mode: 'off', longText: filler(long), replies: [readFirst, noChange] });
      expect([long, r.result.ok, r.reader.pages, r.reader.unread().texts]).toEqual([long, true, 1, 0]);
      // Ended ok, and still not closed.
      const less = await late({ room: room - 1_000, mode: 'off', longText: filler(long), replies: [readFirst, noChange] });
      expect([long, less.result.ok, less.reader.pages, less.reader.unread().texts]).toEqual([long, true, 1, 1]);
    }
  });

  test('without compaction, a page that cannot end its cut leaves a lookup\'s room only while a first note may still be opened', async () => {
    const scene = { room: 12_000, noteChars: 1_000, mode: 'off' as const, longText: filler(120_000) };
    const held = await late({ ...scene, replies: [readFirst, noChange] });
    const noted = await late({ ...scene, replies: [withNote, noChange] });
    for (const r of [held, noted]) expect([r.result.ok, r.reader.pages, r.reader.unread().texts]).toEqual([true, 1, 1]);
    expect(noted.reader.chars).toBeGreaterThan(held.reader.chars + 10_000);
  });

  /** A lookup of the source alone. */
  const sourceOnly = (ref: string) => JSON.stringify({ action: 'lookup', summary: 's', candidates: [], source: [ref] });
  /** `first`, then a source-only lookup for as long as the last results name a rest, then `end`. */
  const followNext = (first: Reply[], end: Reply): Reply[] => {
    const opening = [...first];
    const step: Reply = async (sent) => {
      const reply = opening.shift() ?? (nextRef(sent) ? sourceOnly(nextRef(sent)!) : end);
      return typeof reply === 'function' ? reply(sent) : reply as string;
    };
    return Array.from({ length: 8 }, () => step);
  };
  const sourceFirst: Reply = (sent) => sourceOnly(/s\d+\.\d+@\d+/.exec(sent)![0]);

  test('without compaction, "next" is followed to the end of the pass, also after a note was shown: the Review is told that no room is left, and the pass ends as it decides', async () => {
    // 4618aaa18 left nothing after such a page: each of these ended late-round-exceeds-ceiling.
    const long = { mode: 'off' as const, noteChars: 1_000, longText: filler(120_000) };
    for (const room of [2_000, 3_000, 6_000, 12_000, 30_000]) {
      for (const [order, first] of [
        ['one lookup', [withNote]], ['note first', [lookup(['notes/a']), sourceFirst]], ['no note', [readFirst]],
      ] as const) {
        const r = await late({ ...long, room, replies: followNext([...first], noChange) });
        expect([order, room, r.result.ok, r.reader.unread().texts]).toEqual([order, room, true, 1]);
        expect(r.wire.length).toBeGreaterThan(first.length + 1);
        expect(r.wire.at(-1)!.text).toContain(NO_ROOM);
      }
      // What was not read is still no evidence; a row shown whole is, and the write is made once.
      const shown = await late({ ...long, room, replies: followNext([withNote], add('notes/a', 1_000, [10])) });
      expect([room, shown.result.ok, shown.writes, shown.reader.unread().texts]).toEqual([room, true, ['write notes/a'], 1]);
    }
  });

  test('without compaction, a second note may still not fit after a page: only a bare round is left for it, and that pass ends unwritten', async () => {
    const scene = { noteChars: 8_000, mode: 'off' as const, longText: filler(120_000) };
    const second = () => [withNote, lookup(['notes/b']), add('notes/b', 8_000)];
    const without = await late({ ...scene, room: 8_000, replies: second() });
    expect(without.result).toMatchObject({ ok: false, lateFailureCode: 'late-round-exceeds-ceiling' });
    expect(without.writes).toEqual([]);
    // Both notes before the page: written in the same room.
    const notesFirst = await late({ ...scene, room: 8_000, replies: [lookup(['notes/a', 'notes/b']), sourceFirst, add('notes/b', 8_000)] });
    expect([notesFirst.result.ok, notesFirst.writes]).toEqual([true, ['write notes/b']]);
  });

  test('without compaction, page first: a page that can end its cut may take the room of a note opened later. That pass writes nothing; one that asks for both together, or for no note, does not', async () => {
    const scene = { room: 5_500, noteChars: 8_000, mode: 'off' as const, longText: filler(20_000) };
    const pageFirst = await late({ ...scene, replies: [readFirst, lookup(['notes/a']), noChange] });
    expect(pageFirst.wire[2]!.text).toContain('There was no room for these in this answer.');
    expect([pageFirst.result.ok, pageFirst.reader.unread().texts]).toEqual([true, 0]);
    const alone = await late({ ...scene, replies: [readFirst, noChange] });
    expect([alone.result.ok, alone.reader.unread().texts]).toEqual([true, 0]);
    const together = await late({ ...scene, room: 6_250, replies: [withNote, add('notes/a', 8_000, [11])] });
    expect([together.result.ok, together.writes, together.reader.unread().texts]).toEqual([true, ['write notes/a'], 0]);
  });

  test('without compaction, a second note after a page: written on the paged row where all of it fits; where the source cannot, on a row shown whole only, and the gap stays open', async () => {
    const whole = await late({ room: 10_000, noteChars: 8_000, mode: 'off', longText: filler(20_000), replies: [
      lookup(['notes/a']), readFirst, lookup(['notes/b']), add('notes/b', 8_000, [11]),
    ] });
    expect([whole.result.ok, whole.writes, whole.reader.unread().texts]).toEqual([true, ['write notes/b'], 0]);
    const cut = { room: 9_000, noteChars: 1_000, mode: 'off' as const, longText: filler(40_000) };
    const second = [lookup(['notes/a']), readFirst, lookup(['notes/b'])];
    const shown = await late({ ...cut, replies: [...second, add('notes/b', 1_000, [10])] });
    expect([shown.result.ok, shown.writes, shown.reader.unread().texts]).toEqual([true, ['write notes/b'], 1]);
    const paged = await late({ ...cut, replies: [...second, add('notes/b', 1_000, [11]), add('notes/b', 1_000, [11])] });
    expect(paged.result).toMatchObject({ ok: false, revalidationCode: 'late-evidence-unread', lateCorrection: 'evidence-unread' });
    expect(paged.writes).toEqual([]);
  });

  test('without compaction, two cut texts in one lookup: the one that fits is read to its end, also behind one that does not, and only it is evidence', async () => {
    const both: Reply = (sent) => lookup(['notes/a'], [/s11\.\d+@\d+/.exec(sent)![0], /s12\.\d+@\d+/.exec(sent)![0]]);
    const scene = { room: 6_000, noteChars: 1_000, mode: 'off' as const, longText: filler(120_000), nextText: filler(20_000) };
    const r = await late({ ...scene, replies: [both, add('notes/a', 1_000, [12])] });
    expect([r.result.ok, r.writes, r.reader.unread().texts]).toEqual([true, ['write notes/a'], 1]);
    const other = await late({ ...scene, replies: [both, add('notes/a', 1_000, [11]), noChange] });
    expect([other.result.ok, other.writes, other.result.lateCorrection]).toEqual([true, [], 'evidence-unread']);
  });

  test('text that grows as it is serialized is served in pages the ceiling holds', async () => {
    const r = await late({ room: 9_000, longText: filler(40_000, '{"a":"b\\n"}\n'), replies: [
      (sent) => lookup([], [sent.match(/s\d+\.\d+@\d+/)![0]]), (sent) => { expect(nextRef(sent)).toBeDefined(); return noChange; },
    ] });
    expect(r.result.ok).toBe(true);
    expect(r.reader.pages).toBe(1);
    expect(r.reader.unread().texts).toBe(1);
  });

  test('a part of the source folded before it was sent is unread: no evidence for a write until it is read, and the gap is not closed without', async () => {
    const tooLong = new Error('prompt is too long');
    // Only a fold that keeps no round: the page of the last lookup goes before it is sent.
    const unseen: Scene = { room: 50_000, longText: filler(20_000), wrapFold: (fold) => async (tail, o) => (o.keepRecentRounds > 0 ? null : fold(tail, o)), replies: [] };
    const read: Reply = (sent) => lookup([], [sent.match(/s\d+\.\d+@\d+/)![0]]);
    const ended = await late({ ...unseen, replies: [lookup(['notes/a']), read, tooLong, noChange] });
    expect(ended.wire[3]!.text).toContain('you have not seen these parts of the source, for which there was no room');
    expect(ended.result.ok).toBe(true);
    expect([ended.reader.pages, ended.reader.chars, ended.reader.unread().texts]).toEqual([0, 0, 1]);
    // A plan on it is answered with the text itself, and only the next plan is written.
    const plan = await late({ ...unseen, replies: [lookup(['notes/a']), read, tooLong, add('notes/b', 300, [11]), lookup(['notes/b']), add('notes/b', 300, [11])] });
    expect(plan.wire[4]!.text).toContain('remainingHostReads');
    expect(plan.result).not.toHaveProperty('lateCorrection');
    expect([plan.result.ok, plan.writes, plan.reader.unread().texts]).toEqual([true, ['write notes/b'], 0]);
  });

  test('a note whose read was folded away is read again before it is updated; the refused plan writes nothing', async () => {
    const r = await late({ room: 6_500, noteChars: 6_000, replies: [
      lookup(['notes/a']), lookup(['notes/b']), lookup(['notes/c']), add('notes/a', 6_000), lookup(['notes/a']), add('notes/a', 6_000),
    ] });
    expect(r.result).toMatchObject({ ok: true, lateCorrection: 'plan-read-evicted' });
    expect(r.writes).toEqual(['write notes/a']);
    expect(r.calls.filter((c) => c === 'show notes/a')).toHaveLength(2);
  });
});

describe('late Gap Review: summaries, cancellation and refusals', () => {
  const crossing = { room: 6_500, noteChars: 6_000, mode: 'model' as const };
  const three = [lookup(['notes/a']), lookup(['notes/b']), lookup(['notes/c'])];

  test('the summary goes by the late route under the same ceiling, and the pass goes on from it', async () => {
    const r = await late({ ...crossing, replies: [...three, noChange], summaries: ['SUMMARY-ONE', 'SUMMARY-TWO', 'SUMMARY-THREE'] });
    expect(r.result.ok).toBe(true);
    expect(r.wire.filter((w) => w.kind === 'summary').length).toBeGreaterThan(0);
    expect(r.wire.at(-1)!.text).toContain('SUMMARY-');
  });

  test('a summary request over the ceiling is refused here as too long, and one after the hold ends as an abort: neither is sent', async () => {
    let sent = 0;
    const membrane = { complete: async () => { sent++; return {}; } } as unknown as Membrane;
    const request = { messages: [{ participant: 'x', content: [{ type: 'text', text: filler(5_000) }] }], config: { model: 'm', maxTokens: 10 } } as NormalizedRequest;
    const base = { membrane, signal: new AbortController().signal, estimateRequestTokens: estimateRequest };
    await expect(lateFoldComplete({ ...base, ceilingTokens: 100, proceed: () => true })(request)).rejects.toMatchObject({ type: 'context_length' });
    await expect(lateFoldComplete({ ...base, ceilingTokens: 10_000, proceed: () => false })(request)).rejects.toMatchObject({ name: 'AbortError' });
    expect(sent).toBe(0);
  });

  test('cancelled while a summary is written: the fold is not used, nothing more is sent, read or written', async () => {
    const abort = new AbortController();
    const r = await late({ ...crossing, abort, replies: [...three, noChange], summaries: [() => { abort.abort(); return 'TOO-LATE'; }] });
    expect(r.result).toMatchObject({ ok: false, withdrawn: true, revalidationCode: 'ordinary-priority' });
    expect(r.wire.at(-1)!.kind).toBe('summary');
    expect(r.wire.filter((w) => w.kind === 'summary')).toHaveLength(1);
    expect(r.writes).toEqual([]);
  });

  test('refused by the provider as too long under the ceiling: folded and sent again once, then the pass ends', async () => {
    const tooLong = () => new Error('prompt is too long');
    const again = await late({ room: 50_000, noteChars: 2_000, replies: [lookup(['notes/a']), lookup(['notes/b']), tooLong(), noChange] });
    expect(again.result.ok).toBe(true);
    expect(again.wire).toHaveLength(4);
    const ended = await late({ room: 50_000, noteChars: 2_000, replies: [lookup(['notes/a']), lookup(['notes/b']), tooLong(), tooLong(), noChange] });
    expect(ended.result).toMatchObject({ ok: false, revalidationCode: 'late-request-failed' });
    expect(ended.wire).toHaveLength(4);
    expect(ended.writes).toEqual([]);
  });
});

test('LateSourceReader.withdraw takes back one serving; an earlier serving of the same part stands', () => {
  const text = filler(1_000);
  const reader = new LateSourceReader([{ ref: 's1.0', rows: [1], stretch: true, kind: 'text', from: 100, to: 900, text }] as never, { pageChars: 5_000, totalChars: 5_000 });
  const page = (max?: number): LateSourcePage => { const r = reader.page('s1.0@100', max); if (!r.ok) throw new Error(r.why); return r.page; };
  expect(page(50)).toMatchObject({ from: 100, through: 150, next: 's1.0@150' });
  const [seen, unseen] = [page(), page()];
  reader.withdraw(unseen);
  expect(reader.unread().texts).toBe(0);
  reader.withdraw(seen);
  expect(reader.unread().texts).toBe(1);
  expect([reader.pages, reader.chars, reader.remainingChars]).toEqual([1, 50, 4_950]);
});

test('LateSourceReader.page: no room is told apart from a used-up allowance, which goes first', () => {
  const text = filler(1_000);
  const reader = new LateSourceReader([{ ref: 's1.0', rows: [1], stretch: true, kind: 'text', from: 100, to: 900, text }] as never, { pageChars: 50, totalChars: 50 });
  for (const none of [0, 0.5, -1]) expect(reader.page('s1.0@100', none)).toEqual({ ok: false, why: 'noRoom' });
  expect(reader.page('s1.0@100', 50).ok).toBe(true);
  for (const room of [0, 1_000]) expect(reader.page('s1.0@150', room)).toEqual({ ok: false, why: 'limit' });
});
