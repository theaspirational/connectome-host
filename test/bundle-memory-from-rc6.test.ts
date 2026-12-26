// What the Host of v0.1.0-rc.6 left behind, met by this one: the memory state in its Chronicle, the journal of a publication
// that was cut, an open timeline page of a full context, a recipe with options and texts that are gone. Each is taken on
// without a person. The states and the page are literally what that Host (8c2f2209) wrote; all data is fictional.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/index.js';
import { PublicationJournal, publicationRecordType } from '../extensions/bundle-memory/publication-journal.js';
import { bundleMemoryRecipeFault } from '../extensions/bundle-memory/recipe-checks.js';
import { DEFAULT_REVIEW_PROMPTS } from '../extensions/bundle-memory/review-prompts.js';
import { planIdleFoldTasks, readIdleScanCursor } from '../extensions/bundle-memory/review-runner.js';
import { foldTimelineText, timelineSourceIds } from '../extensions/bundle-memory/timeline-file.js';
import { retiredLimitsOf } from '../extensions/bundle-memory/types.js';
import { clockedHost, closeHosts, noChange, prose, provenBundle, until, type V1Host } from './fixtures/v1-host.js';

afterEach(closeHosts);

const RECORD = 'Decided: RECORD-ONE.\nOpen: b.\nLast: c.';
const START = Date.parse('2026-12-20T12:00:00Z');
const HOUR = 3_600_000;

describe('the memory state', () => {
  /** A Host with one answered turn; `rc6` puts that release's fields into its state, and the Host is started again. */
  async function over(rc6: (through: number) => Record<string, unknown>, more: { held?: string; nativeReview?: Record<string, unknown> } = {}) {
    const { h, clock, reopen } = await clockedHost(more.nativeReview ? { nativeReview: more.nativeReview } : {});
    clock.now = START;
    await h.turn('OLD: ' + prose(45_000));
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    if (more.held) {
      // Stored and not answered: over 70% of the limit, under the 80% of this Host.
      h.cm.addMessage('User', [{ type: 'text', text: more.held }]);
    }
    h.save((raw) => Object.assign(raw, rc6(through)));
    return { r: await reopen(h), clock, through };
  }
  const opensWith = (h: V1Host) => JSON.stringify(h.requests('stream').at(-1)!.messages);

  test('a window move that is owed: the next message opens the window on that Review\'s record, and nothing is reviewed again', async () => {
    const { r, through } = await over((throughSequence) => ({
      reviewedThroughSequence: throughSequence,
      v1WindowMove: { throughSequence, handoff: RECORD, asOfBoundary: true },
      v1TimelineRecords: [{ throughSequence, text: RECORD }],
    }));
    await r.tick(3);
    expect(r.requests('review')).toHaveLength(0);
    await r.turn('NEXT: hello');
    expect(opensWith(r)).toContain('RECORD-ONE');
    expect(opensWith(r)).not.toContain('OLD: ');
    expect(r.strategy.getAnchor()).toBeGreaterThan(through);
    expect(r.state()).not.toHaveProperty('v1WindowMove');
    expect([r.strategy.getV1Gaps(), r.inferenceErrors]).toEqual([[], []]);
  }, 60_000);

  const episode = (boundary: number, more: Record<string, unknown> = {}) => ({
    boundary, attempts: 0, actualTokens: 66_901, capTokens: 61_250, limitTokens: 87_500, startedAt: '2026-12-20T11:59:00.000Z',
    confirmedEffects: { creditedPasses: 0, notesCreated: 0, notesUpdated: 0, coreCreated: 0, coreUpdated: 0 }, ...more,
  });

  test('a message held at 70% of the limit: its Review runs, the window moves and the message is read', async () => {
    const { r, through } = await over((boundary) => ({ v1Pressure: episode(boundary) }), { held: 'HELD: ' + prose(20_000) });
    r.scripted.reviews.push(noChange(RECORD));
    await r.tick(3);
    expect(r.strategy.getReviewedThroughSequence()).toBe(through);
    await r.turn('NEXT: hello');
    expect(opensWith(r)).toContain('RECORD-ONE');
    expect(opensWith(r)).toContain('HELD: ');
    expect(opensWith(r)).not.toContain('OLD: ');
    expect(r.state().v1Pressure ?? null).toBeNull();
    expect([r.requests('review').length, r.strategy.getV1Gaps(), r.inferenceErrors]).toEqual([1, [], []]);
  }, 60_000);

  test('the same, whose Review had been credited: only the move is left, and no Review runs', async () => {
    const { r } = await over((throughSequence) => ({
      reviewedThroughSequence: throughSequence,
      v1Pressure: episode(throughSequence, { attempts: 1, moveThrough: throughSequence }),
      v1WindowMove: { throughSequence, handoff: RECORD },
      v1TimelineRecords: [{ throughSequence, text: RECORD }],
    }), { held: 'HELD: ' + prose(20_000) });
    await r.tick(3);
    await r.turn('NEXT: hello');
    expect(opensWith(r)).toContain('RECORD-ONE');
    expect(opensWith(r)).toContain('HELD: ');
    expect(r.state().v1Pressure ?? null).toBeNull();
    expect([r.requests('review').length, r.strategy.getV1Gaps(), r.inferenceErrors]).toEqual([0, [], []]);
  }, 60_000);

  test('gaps with four long retries within the day, all that release allowed: another gap whose own pause is over is reviewed', async () => {
    const { h, clock, reopen } = await clockedHost({ nativeReview: { v1GapReview: true } });
    clock.now = START;
    for (const word of ['ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX']) await h.turn(`${word}: hello`);
    const users = h.cm.getAllMessages().filter((m) => m.participant === 'User').map((m) => m.sequence);
    const gaps = users.slice(0, 5).map((fromSequence, i) => ({
      fromSequence, throughSequence: users[i + 1]! - 1, reason: 'review-failed', cause: 'round-failed-provider-unknown',
      at: '2026-12-01T12:00:00.000Z', attempts: 2,
    }));
    provenBundle(h, gaps[0]!);
    h.save((raw) => Object.assign(raw, { anchor: users[5], v1Gaps: gaps, v1Recovery: { gaps: gaps.map((gap, i) => ({
      // Four retried in the last hours; the fifth's first pause ended.
      throughSequence: gap.throughSequence, attempts: i < 4 ? 1 : 0, at: START - (i < 4 ? i + 1 : 25) * HOUR, reason: 'no-effect',
    })) } }));
    const r = await reopen(h);
    r.scripted.late.push(noChange('Decided: FIVE.'));
    await r.tick();
    expect(r.requests('late')).toHaveLength(1);
    expect(JSON.stringify(r.requests('late')[0]!.messages)).toContain('FIVE: hello');
    expect(r.strategy.getV1GapRetryStatus().map((one) => [one.held, one.attempts])).toEqual([[false, 1], [false, 1], [false, 1], [false, 1]]);
  }, 60_000);
});

const FULL = {
  path: 'notes/timeline/2026-12/20261220t100000z-to-20261220t113000z-full-551abca15343',
  content: '---\ntype: timeline\ntitle: "2026-12-20: Harbor crew; the meeting moved to Thursday"\ndescription: "Harbor crew; the meeting moved to Thursday."\n' +
    'tags: [d20261220, m202612, review-full]\nperiod_start: 2026-12-20T10:00:00Z\nperiod_end: 2026-12-20T11:30:00Z\nfolded: false\n---\n\n' +
    'Decided: Ada moved the weekly meeting to Thursday.\nOpen: nothing.\nLast: Ada said thanks.\n\n## Summary\n\nHarbor crew; the meeting moved to Thursday.\n',
};

test('an open page of a full context and a scan cursor with no `expires`: the page is on the next Idle Review\'s list and is folded; its stretch gets no second page', () => {
  const expired = 'notes/harbor';
  const listing = () => ({ concepts: [{ id: expired, title: 'Harbor', bytes: 200 }, { id: FULL.path, title: 'Day', bytes: 400 }] });
  const head = (id: string) => id === FULL.path ? FULL.content : '---\ntype: Memory\ntitle: Harbor\nexpires: 2026-12-01\n---\n';
  const cursor = readIdleScanCursor({ version: 1, timeline: 'notes/timeline/2026-12/20261221t100000z-to-20261221t110000z-idle-0123456789ab', sizes: expired });
  const plan = planIdleFoldTasks(listing(), head, 8192, DEFAULT_REVIEW_PROMPTS, { cursor, now: START } as never);
  expect(plan.text).toContain(FULL.path);
  expect(plan.text).toContain(expired);
  expect(plan.cursor).toMatchObject({ version: 1, expires: expired });
  expect(foldTimelineText(FULL.content)).toBe(FULL.content.replace('folded: false', 'folded: true'));
  const row = (sequence: number, at: string) => ({ sequence, id: `m${sequence}`, at: new Date(at) });
  expect(timelineSourceIds({ session: 's1', branch: 'main', first: row(4, '2026-12-20T10:00:00Z'), last: row(9, '2026-12-20T11:30:00Z') })).toContain(FULL.path);
});

test('the journal of a publication that was cut: the attempt is held with its whole intent, and is closed by the answer to a recovery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-from-rc6-'));
  const [attempt, operation, a40, a64] = ['7f0c6e57-1d3c-4f2e-9a68-0d6b5b8e4c11', '3b1f2f6a-9d6e-4c39-8a55-5d2f0c7e9b20', 'a'.repeat(40), 'a'.repeat(64)];
  const intent = {
    version: 2, attempt, operation_id: operation, request: a64, ref: 'refs/heads/main', old: a40, new: 'b'.repeat(40),
    epoch: { old: '0'.repeat(40), new: 'c'.repeat(40) }, memory: { length: 120, sha256: a64 },
    log: { length: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' }, plan: 'd'.repeat(64), phase: 'intent', outcome: 'unknown',
  };
  const store = JsStore.create({ path: join(dir, 'store') });
  try {
    for (const record of [{ kind: 'open', attempt, operationId: operation }, { kind: 'intent', intent }]) store.appendJson(publicationRecordType('agents/A'), record);
    const journal = new PublicationJournal(store, 'agents/A');
    expect(journal.fault).toBeNull();
    expect(journal.held().map((one) => [one.attempt, one.intent])).toEqual([[attempt, intent as never]]);
    journal.record(attempt, { ...intent, phase: 'settled', outcome: 'published' } as never);
    expect(journal.held()).toEqual([]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('the recipe', () => {
  // The Bundle Memory config of the template of v0.1.0-rc.6, its long texts cut.
  const config = () => ({
    bundlePath: '/synthetic/bundle', dnaSha256: 'a'.repeat(64), dnaAlertKind: 'bundle-dna-unavailable', gitPublication: true,
    readBeforeWrite: { enabled: true, maxQueryHits: 15, maxQueryTokens: 2000, maxReadCalls: 16, maxRounds: 8, maxShowChars: 32000 },
    reviewInstructions: '- Routine events stay in history and in the timeline.',
    nativeReview: {
      enabled: true, reviewCeilingTokens: 1000000, lookupReserveTokens: 10000, suffixReserveTokens: 2048, startHeadroomTokens: 0, idleDelayMs: 0,
      v1Window: true, v1HoldTimeoutMs: 600000, v1AutoStart: true, v1PressureMaxAttempts: 2, cacheTtlMs: 3600000, cacheTtlMarginMs: 600000,
      v1EarlyStartPercent: 50, v1EarlyIdleMs: 60000, v1CarryTurnsPercent: 10, v1Handoff: true, v1HandoffWake: 'hint', v1Snapshot: true,
      v1SnapshotBeside: true, v1Timeline: true, v1TimelineTool: true, v1TimelineFiles: true, v1LatestTimelineEntry: true,
      v1TimelineHandoffInstructions: 'Three short parts.', v1GapReview: true, maxNoteBytes: 8192,
      v1IdleReview: { instructions: 'Idle Review.', maxRounds: 16, maxReadCalls: 64, maxPlanUpdates: 8, maxShowChars: 32000,
        quietAfterMs: 7200000, quietMinIntervalMs: 86400000, quietHours: null, fold: true },
      compaction: { enabled: true, maxCompactions: 2 },
    },
  }) as Record<string, any>;

  test('the template\'s own, with the limits that are gone: it loads, and they are named', () => {
    const raw = config();
    expect(resolveBundleMemoryConfig(raw).nativeReview).toMatchObject({ enabled: true, v1IdleReview: { fold: true, maxPlanUpdates: 8 } });
    expect(bundleMemoryRecipeFault({ recipe: { agent: { contextBudgetTokens: 160_000 } }, maxTokens: 16_384, config: raw, writtenConfig: raw } as never)).toBeUndefined();
    expect(retiredLimitsOf(raw)).toEqual(['readBeforeWrite.maxReadCalls', 'readBeforeWrite.maxRounds',
      'nativeReview.v1IdleReview.maxReadCalls', 'nativeReview.v1IdleReview.maxRounds', 'nativeReview.v1IdleReview.maxShowChars', 'nativeReview.compaction.maxCompactions']);
  });

  test('an Idle Review that only widened the limits that are gone', () => {
    for (const v1IdleReview of [{ maxRounds: 16 }, { maxReadCalls: 64 }, { maxShowChars: 32_000 }, { maxRounds: 16, maxReadCalls: 64 }]) {
      const raw = config();
      raw.nativeReview.v1IdleReview = v1IdleReview;
      expect(resolveBundleMemoryConfig(raw).nativeReview).toMatchObject({ enabled: true });
    }
  });

  test('texts for keys and placeholders that are gone are not sent, and the others are', () => {
    const raw = config();
    raw.prompts = {
      results: { lastRound: 'This is the last round.' },
      corrections: { frame: 'Refused ({code}): {why} {roundsLeft}', lateIdPath: 'Give {ids}.', why: { 'reply-empty': 'At most {maxUpdates}.' } },
      gap: { ids: 'Pages: {idRule}' }, legacyOneShot: 'Old.', latestTimelineNewer: 'What follows is newer.',
    };
    expect(resolveBundleMemoryConfig(raw).prompts).toEqual({ latestTimelineNewer: 'What follows is newer.' });
  });
});
