/**
 * nativeReview.v1GapReview under its own request ceiling: every request of a late pass, summary calls of a fold
 * included, is measured as assembled with its output reserve before it is sent; its later rounds are folded by the
 * installed agent-framework and context-manager, its opening message never; what a fold removes unseen is unread.
 * Requests are recorded as the provider adapter is handed them. Mock transport only.
 */
import './bundle-memory-host.js';
import { afterEach, describe, expect, test } from 'bun:test';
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
import { estimateNativeRequestTokens, NATIVE_REVIEW_HOST_PARTICIPANT } from '../extensions/bundle-memory/native-review.js';
import { digest, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import { DEFAULT_REVIEW_PROMPTS } from '../extensions/bundle-memory/review-prompts.js';
import {
  COMPACTION_NOTE_LEAD, detectPrivateTailCompactor, privateTailFold, type NativeReviewCompaction,
} from '../extensions/bundle-memory/review-compaction.js';
import { runMemoryReview, type MemoryReviewFailure, type MemoryReviewOutcome } from '../extensions/bundle-memory/review-runner.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const SUMMARY_MARK = 'about to be removed from the context';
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
  /** Characters of the one long message of the stretch. */
  longText?: string;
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
    readBeforeWrite: { enabled: true, maxRounds: 8, maxReadCalls: 4 }, nativeReview: { enabled: true },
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
    async query(q) { calls.push('query'); return { query: q, results: [{ id: 'notes/meetings', type: 'Memory', title: 'Meetings', description: 'd', score: 1 }], omitted: [] }; },
    async show(id) { calls.push(`show ${id}`); const content = noteBody(id, size); return { id, exists: true, content, sha256: digest(content), truncated: false }; },
    async takesOrigin() { return false; },
    async write(id) { calls.push(`write ${id}`); return { commit: 'c'.repeat(40), sha256: 'd'.repeat(64) }; },
    async close() {},
  } as ReviewMemory;

  const row = (sequence: number, participant: string, text: string) =>
    ({ id: `m${sequence}`, sequence, participant, content: [{ type: 'text', text }], timestamp: new Date(sequence * 60_000), metadata: {} }) as unknown as StoredMessage;
  const rows = [row(10, 'Ada', 'We meet on Thursdays.'), row(11, 'Ada', scene.longText ?? filler(60_000)), row(12, 'Bo', 'Agreed.')];
  const source = buildLateTranscript({
    ordinal: 1, fromSequence: 10, throughSequence: 12, fromAt: null, throughAt: null, rows, before: [row(9, 'Bo', PREDECESSOR)], after: [], later: [],
    estimateTokens: () => 10,
  });
  if (!source.ok) throw new Error('fixture source refused');
  const reader = new LateSourceReader(source.cuts, { pageChars: 200_000, totalChars: 200_000 });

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
      measured.push(estimateNativeRequestTokens(request) + (request.config.maxTokens ?? 0));
      return inner.complete(request, options);
    },
  } as unknown as Membrane;

  // The first request's own size, to place the ceiling.
  let first = 0;
  const abort = scene.abort ?? new AbortController();
  const pass = (ceilingTokens: number, compaction?: NativeReviewCompaction, probe = false) => runMemoryReview(coordinator, {
    messages: rows, reviewedThroughSequence: 0, model: 'late-model', estimateTokens: () => 10,
    membrane: probe ? { complete: async (r: NormalizedRequest) => { first = estimateNativeRequestTokens(r) + RESERVE; throw new Error('probe'); } } as unknown as Membrane : membrane,
    revalidateBeforeRead: () => (abort.signal.aborted ? { ok: false, withdrawn: true, code: 'ordinary-priority' } : { ok: true }),
    revalidateBeforeWrite: () => ({ ok: true }),
    writeJournal: { save() {} },
    lateSource: reader,
    late: { transcript: source.text, maxTokens: RESERVE, signal: abort.signal, ceilingTokens, outputReserveTokens: RESERVE,
      estimateRequestTokens: estimateNativeRequestTokens, ...(compaction ? { compaction } : {}) },
  });
  await pass(10_000_000, undefined, true);
  const ceiling = first + scene.room;
  const compactor = detectPrivateTailCompactor();
  if (!compactor) throw new Error('the installed packages cannot fold');
  const mode = scene.mode ?? 'ledger';
  const fold = mode === 'off' ? undefined : privateTailFold({
    settings: { triggerFraction: 1, keepRecentRounds: scene.keepRecentRounds ?? 1, maxCompactions: 3, summaryMaxTokens: 400, mode },
    compactor,
    pass: {
      base: { messages: [], assistantParticipant: LATE_REVIEW_ASSISTANT_PARTICIPANT, config: { model: 'late-model', maxTokens: RESERVE } },
      complete: lateFoldComplete({ membrane, signal: abort.signal, ceilingTokens: ceiling, estimateRequestTokens: estimateNativeRequestTokens, proceed: () => true }),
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
const nextRef = (sent: string): string | undefined => /next\W+(s\d+\.\d+@\d+)/.exec(sent.slice(sent.lastIndexOf('remainingRounds')))?.[1];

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

  test('without compaction a round over the ceiling is not sent and the pass ends unwritten', async () => {
    const r = await late({ room: 4_000, noteChars: 7_000, mode: 'off', replies: [lookup(['notes/a']), lookup(['notes/b']), noChange] });
    expect(r.result).toMatchObject({ ok: false, lateFailureCode: 'late-round-exceeds-ceiling' });
    expect(r.wire).toHaveLength(2);
    expect(r.writes).toEqual([]);
  });

  test('early crossing: results that never fit are folded unseen and named so; the same pass reads again, and writes once', async () => {
    const r = await late({ room: 4_500, noteChars: 6_000, replies: [
      lookup(['notes/a', 'notes/b', 'notes/c']), create, lookup(['notes/a']), add('notes/a', 6_000),
    ] });
    expect(r.wire[1]!.text).toContain('were removed before you saw them');
    // The plan on a search it never saw is refused; after a new search and read it is written, once.
    expect(r.result).toMatchObject({ ok: true, lateCorrection: 'plan-search-required' });
    expect(r.writes).toEqual(['write notes/a']);
    expect(r.wire).toHaveLength(4);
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

  test('with no fold left a source page is refused before the last room is gone: the pass still ends, with the part unread', async () => {
    const first: Reply = (sent) => lookup([], [sent.match(/s\d+\.\d+@\d+/)![0]]);
    const r = await late({ room: 5_000, mode: 'off', noteChars: 3_000, longText: filler(40_000), replies: [lookup(['notes/a']), first, noChange] });
    expect(r.wire[2]!.text).toContain('as much of its source as one pass may');
    expect(r.result.ok).toBe(true);
    expect([r.reader.pages, r.reader.unread().texts]).toEqual([0, 1]);
  });

  test('text that grows as it is serialized is served in pages the ceiling holds', async () => {
    const r = await late({ room: 9_000, longText: filler(40_000, '{"a":"b\\n"}\n'), replies: [
      (sent) => lookup([], [sent.match(/s\d+\.\d+@\d+/)![0]]), (sent) => { expect(nextRef(sent)).toBeDefined(); return noChange; },
    ] });
    expect(r.result.ok).toBe(true);
    expect(r.reader.pages).toBe(1);
    expect(r.reader.unread().texts).toBe(1);
  });

  test('a part of the source folded before it was sent is unread: no evidence for a write, and the gap is not closed', async () => {
    // Only a fold that keeps no round: the page of the last lookup goes before it is sent.
    const unseen: Scene = { room: 6_500, noteChars: 14_000, longText: filler(20_000), wrapFold: (fold) => async (tail, o) => (o.keepRecentRounds > 0 ? null : fold(tail, o)), replies: [] };
    const read: Reply = (sent) => lookup([], [sent.match(/s\d+\.\d+@\d+/)![0]]);
    const ended = await late({ ...unseen, replies: [lookup(['notes/a']), read, noChange] });
    expect(ended.wire[2]!.text).toContain('count as unread');
    expect(ended.result.ok).toBe(true);
    expect([ended.reader.pages, ended.reader.chars, ended.reader.unread().texts]).toEqual([0, 0, 1]);
    const plan = await late({ ...unseen, replies: [lookup(['notes/a']), read, add('notes/a', 14_000, [11]), add('notes/a', 14_000, [11])] });
    expect(plan.result.ok).toBe(false);
    expect(plan.writes).toEqual([]);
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
    const base = { membrane, signal: new AbortController().signal, estimateRequestTokens: estimateNativeRequestTokens };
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
