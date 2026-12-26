// gitPublication under v1 context pressure (v1Window + v1AutoStart): the window moves past a publication that is not
// settled, and a later proof of it credits exactly its own stretch, once.
//
// A real framework, its budget hold and its own maintenance, a real Chronicle store that is reopened, a real Git bundle,
// and a scripted provider. The OKFy child is scripted (fixtures/okfy-plan-stdio.py): it keeps the plan contract
// (publication-plan.ts) over plain Git, and `okfy.locked` stands for another writer that holds OKFy's review lock. Fictional data only.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REVIEW_WRITE_UNCERTAIN_CLEAR_KIND, reviewPassNotice, reviewPassText } from '../extensions/bundle-memory/notices/review-pass-notice.js';
import { readReviewWriteJournal, storedStateFault } from '../extensions/bundle-memory/strategy.js';
import { type ReviewWriteJournal } from '../extensions/bundle-memory/types.js';
import { holdLateReviews } from './fixtures/hold-late-reviews.js';

import {
  bundle, commits, dispose, FAILED, git, interrupted, later, long, okfy, page, passes, planOf, provision, reviews, settles, toldTimeline, until, boot as bootHost, type Host,
} from './fixtures/publication-pressure-host.js';

/** As the released recipe: a Review writes its timeline page, which is what credits it later. */
const boot = (nativeReview: Record<string, unknown> = {}) => bootHost({ v1TimelineFiles: true, ...nativeReview });

beforeEach(() => provision(true));
afterEach(dispose);

describe('gitPublication under context pressure', () => {
  test('the window moves past the unsettled publication as an ordinary gap, the attempt stays held over a restart, and its later proof credits exactly that stretch once', async () => {
    let h = await boot({ v1GapReview: true });
    const { from, through } = await interrupted(h, ['after-refs']);
    const history = h.row('HISTORY');

    // The turn that waited was answered, in a window that starts at it. Nothing is credited or lost.
    expect(JSON.stringify(h.adapter.ordinary.at(-1)!.messages)).not.toContain('HISTORY: ');
    expect(h.strategy.getAnchor()).toBe(h.row('WAKE').sequence);
    expect(h.gaps()).toMatchObject([{ fromSequence: from, throughSequence: through, reason: 'write-unconfirmed', cause: 'publication-unsettled' }]);
    expect(h.notices.filter(n => n.kind === FAILED).map(n => n.data)).toMatchObject([
      { outcome: 'gap', cause: 'write-unconfirmed', detail: 'publication-unsettled', fromSequence: from, throughSequence: through }]);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect(h.cm.getMessage(history.id)).toEqual(history);
    expect(h.errors).toEqual([]);
    // The open plan: the bounds of its origin; no model or text.
    expect(planOf(h).origin).toMatchObject({ fromSequence: from, throughSequence: through });
    expect(JSON.stringify(planOf(h))).not.toMatch(/gpt-5\.4|HISTORY|fictional team/);

    // It was the 80% admission of the assembled request that found no room.
    expect(h.strategy.getLastOrdinaryAdmission()).toMatchObject({ capTokens: 70_000 });
    expect(h.notices.some(n => n.data?.code === 'ordinary-admission-held' && n.data.basis !== 'ordinary-room')).toBe(true);

    // Unknown stays unknown, however often it is looked at.
    await passes();
    expect(h.held()).toBe(true);
    expect(h.journal.outstanding()).toHaveLength(1);
    expect(h.credited()).toEqual([]);
    await h.stop();
    h = await boot({ v1GapReview: true });
    await passes();
    expect([h.held(), h.journal.outstanding().length, h.credited().length]).toEqual([true, 1, 0]);
    await h.say('SMALL: a question while the stop stands.');

    await settles(h);
    await passes();
    const gap = h.timeline().find(e => e.kind === 'gap')!;
    expect(h.credited()).toMatchObject([{ fromSequence: from, throughSequence: through, handoff: null,
      writes: ['notes/a', expect.stringMatching(/^notes\/timeline\/.*-pressure-/)].map(path => ({ path, mode: 'create', commit: git(['rev-parse', 'main']) })),
      late: { gap: gap.ordinal, settled: true } }]);
    // The model is not recorded, and none is put in its place.
    expect(h.credited()[0]!.late).not.toHaveProperty('model');
    expect(h.strategy.getReviewWriteHold()).toBeNull();
    // What the operator and the resident read says what happened: the Host's own settlement, no new Review.
    const cleared = h.notices.filter(n => n.kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND);
    expect(cleared.map(n => n.data)).toMatchObject([{ byHost: true, stretch: 'credited' }]);
    const told = reviewPassText(reviewPassNotice(cleared[0]!.kind, cleared[0]!.data)!);
    expect(told).toContain('settled by the host itself');
    expect(told).toContain('no new Review was made');
    expect(told).toContain('credits exactly the stretch');
    expect(told).not.toMatch(/operator reconciliation|nothing was credited|reviewed again/);
    const read = toldTimeline(h);
    expect(read).toContain('its Review had been made, but its writes were not proven published. They were proven later: see [h1].');
    expect(read).toContain('reviewed before the window moved past it, credited later');
    expect(read).toContain('by a model that is not recorded (unknown)');
    expect(read).not.toMatch(/gpt-5\.4|NOT REVIEWED|reviewed late|reviewed later|Late Review/);
    expect(h.timeline()).toHaveLength(2);
    // The gap stays as recorded, the frontier did not jump, nothing was sent again, and no late Review was paid for it.
    expect(h.gaps()).toHaveLength(1);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect([okfy.writes, commits(), h.adapter.late]).toEqual([1, 2, 0]);

    // A restart adds nothing.
    await h.stop();
    h = await boot({ v1GapReview: true });
    await passes();
    expect(h.timeline()).toHaveLength(2);
    expect([okfy.writes, commits(), h.adapter.late]).toEqual([1, 2, 0]);
  }, 60_000);

  // What main has of the plan decides: with its page it is credited, also where the live core was another one at first; a plan
  // without its page names no rows, and the last saved Review is still the earlier one.
  for (const { paged, drifts, name } of [
    { paged: true, drifts: false, name: 'a plan with its page, credited by its later proof: the reason an earlier Review left is not told of it' },
    { paged: true, drifts: true, name: 'a published plan that met another live core: credited once that is back' },
    { paged: false, drifts: false, name: 'a plan without its page: never credited, and the reason stays the one of the last saved Review' },
  ]) {
    test(`v1TimelineFiles: ${name}`, async () => {
      const h = await boot({ v1TimelineFiles: true });
      // What a Review is given alone: no stored time can be read, as long as `untimed`.
      let untimed = true;
      type Rows = { getAll(): object[] };
      const st = h.strategy as unknown as { startReviewPass(mode: string, ctx: { messageStore: Rows }, ...rest: unknown[]): unknown };
      const startReviewPass = st.startReviewPass.bind(h.strategy);
      st.startReviewPass = (mode, ctx, ...rest) => startReviewPass(mode, !untimed ? ctx : { ...ctx, messageStore: new Proxy(ctx.messageStore, {
        get: (target, key) => {
          const value = Reflect.get(target, key);
          return key === 'getAll' ? () => target.getAll().map(m => ({ ...m, timestamp: new Date(NaN) }))
            : typeof value === 'function' ? value.bind(target) : value;
        } }) }, ...rest);
      const missing = () => h.strategy.getV1TimelineStatus().timelinePageMissing;
      await h.say('SMALL: a first question.');
      expect(await reviews(h)).toMatchObject({ ok: true, timelinePageMissing: 'invalid-start-and-end' });
      expect(missing()).toBe('invalid-start-and-end');

      untimed = !paged;
      const { from, through } = await interrupted(h, [drifts ? 'core-drifts' : 'after-refs']); // one publication, with or without the page
      expect(h.gaps()).toMatchObject([{ fromSequence: from, throughSequence: through, cause: drifts ? 'uncertain-write' : 'publication-unsettled' }]);
      // Not settled: the last saved Review is still the first one, and nothing more is credited.
      expect([missing(), h.credited().length]).toEqual(['invalid-start-and-end', 1]);
      if (drifts) git(['checkout', '-q', 'HEAD', '--', 'core']);
      await settles(h);
      await passes();
      expect([okfy.writes, commits()]).toEqual([1, 2]);
      expect(h.errors).toEqual([]);
      if (!paged) {
        expect([missing(), h.credited().length, h.gaps().length]).toEqual(['invalid-start-and-end', 1, 1]);
        return;
      }
      expect(h.credited()).toHaveLength(2);
      const { writes, late } = h.credited()[1]!;
      expect(late).toMatchObject({ settled: true });
      expect(writes.map(w => w.path.replace(/^notes\/timeline\/.*/, 'the page'))).toEqual(['notes/a', 'the page']);
      expect(missing()).toBeUndefined();
    }, 60_000);
  }

  test('nothing moves while there is room; under pressure only the plan\'s own stretch is credited later, the rows after it stay a gap', async () => {
    const h = await boot();
    await h.say(long('HISTORY'));
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    okfy.locked = true;
    okfy.faults = ['after-refs'];
    h.adapter.creates('notes/a');
    expect(await reviews(h)).toMatchObject({ ok: false, writeOutcome: 'unknown' });
    for (const n of [1, 2, 3]) await h.say(`SMALL-${n}: still room.`);
    await passes();
    expect([h.held(), h.strategy.getAnchor(), h.gaps().length, h.timeline().length]).toEqual([true, 0, 0, 0]);
    const last = h.cm.getAllMessages().at(-1)!.sequence;

    await h.say(long('WAKE'));
    const from = h.row('HISTORY').sequence;
    const rest = h.row('SMALL-1').sequence;
    expect(h.gaps()).toMatchObject([
      { fromSequence: from, throughSequence: through, cause: 'publication-unsettled' },
      { fromSequence: rest, throughSequence: last, cause: 'publication-unsettled' }]);
    expect(h.strategy.getAnchor()).toBe(h.row('WAKE').sequence);
    await settles(h);
    expect(h.credited()).toMatchObject([{ fromSequence: from, throughSequence: through }]);
    expect(h.timeline().map(e => e.kind)).toEqual(['gap', 'gap', 'credited']);
    expect(h.errors).toEqual([]);
  }, 60_000);

  for (const at of ['the start of the Host', 'the next Review']) {
    test(`recovered at ${at}, with proposals pending and no operator: the next Review writes something else`, async () => {
      let h = await bootHost({ v1AutoStart: false, v1Timeline: false });
      await h.say('HISTORY: a fictional day.');
      const row = `${JSON.stringify({ event: 'proposal', id: 'pending-one' })}\n`;
      appendFileSync(join(bundle, 'meta/memory.jsonl'), row);
      okfy.locked = true;
      okfy.faults = ['after-refs'];
      h.adapter.creates('notes/a');
      expect(await reviews(h)).toMatchObject({ ok: false, writeOutcome: 'unknown' });
      await h.stop();
      const landed = git(['rev-parse', 'main']);
      if (at === 'the start of the Host') okfy.locked = false;
      h = await bootHost({ v1AutoStart: false, v1Timeline: false });
      if (at === 'the next Review') {
        // The look at the start met the lock, and its pause is not over: time stands still here.
        await until(() => h.notices.some(n => n.kind === 'bundle-publication-held'), 'the first look ended');
        expect([h.held(), h.journal.outstanding().length]).toEqual([true, 1]);
        okfy.locked = false;
      } else {
        await until(() => !h.held(), 'the stop was lifted at the start');
        expect([h.adapter.reviews, okfy.writes, existsSync(join(bundle, 'notes/a.md'))]).toEqual([0, 1, true]);
      }
      h.adapter.creates('notes/b');
      expect(await reviews(h)).toMatchObject({ ok: true, gitCommit: git(['rev-parse', 'main']) });
      expect([git(['rev-parse', 'main^']), commits(), okfy.writes, h.held()]).toEqual([landed, 3, 2, false]);
      expect(readFileSync(join(bundle, 'meta/memory.jsonl'), 'utf8').endsWith(row)).toBe(true);
      expect(h.notices.filter(n => n.kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND).map(n => n.data)).toMatchObject([{ byHost: true }]);
    }, 60_000);
  }

  // The Timeline continuity of v1Handoff over a stretch that only a later proof credits: its record is on its page.
  test('v1Handoff: a stretch credited by its later proof has the record of its page, and nothing more is made for it; the next window is reviewed with that record', async () => {
    const RECORD = 'RECORD-ONE: the fictional team meets in the north room.';
    let h = await boot({ v1Handoff: true });
    h.adapter.record = RECORD;
    const { from, through } = await interrupted(h, ['after-refs']);
    // While nobody knows what was published, nothing is recovered or reviewed.
    await passes();
    expect([h.held(), h.adapter.late, h.credited().length]).toEqual([true, 0, 0]);
    expect(h.strategy.getV1RecoveryStatus()).toMatchObject({ need: 'review', fromSequence: from, throughSequence: through });

    await settles(h);
    await passes();
    const gap = h.timeline()[0]!;
    expect(h.timeline().map(e => e.kind)).toEqual(['gap', 'credited']);
    expect(h.credited()).toMatchObject([
      { fromSequence: from, throughSequence: through, handoff: expect.stringContaining(RECORD), late: { gap: gap.ordinal, settled: true } }]);
    // No text request, no second Review, publication or commit; the frontier did not move.
    expect([h.adapter.late, okfy.writes, commits(), h.gaps().length, h.strategy.getReviewedThroughSequence()]).toEqual([0, 1, 2, 1, 0]);
    expect(h.strategy.getV1RecoveryStatus()).toBeNull();

    // The saved record is part of the state every start and the initial baseline check.
    const { state, sequence } = { state: h.strategy.getState(), sequence: 1_000_000 };
    expect(storedStateFault(state as never, sequence)).toBeNull();
    expect(storedStateFault({ ...state, v1TimelineRecords: [{ throughSequence: through + 1, text: 'x' }] } as never, sequence)).toBe('Invalid stored Timeline records');
    expect(storedStateFault({ ...state, v1Recovery: { wrote: [-1] } } as never, sequence)).toBe('Invalid stored Timeline recovery account');

    await h.stop();
    h = await boot({ v1Handoff: true });
    const outcome = await reviews(h);
    expect(outcome).toMatchObject({ ok: true });
    expect(JSON.stringify(h.adapter.reviewed[0]!.messages)).toContain(RECORD);
    // That one changed no note; its commit is its own page.
    expect([h.adapter.late, okfy.writes, commits()]).toEqual([0, 2, 3]);
    expect(h.errors).toEqual([]);
  }, 60_000);

  // Two corrections, each for another cause, and only while the whole plan is known to have had no effect.
  test('a plan refused twice, each time for another cause, is corrected twice and published once; the same cause twice, or an unknown effect, is not asked about again', async () => {
    const h = await boot();
    const plan = (id: string) => JSON.stringify({ action: 'plan', summary: 'new notes', candidates: ['a fact'],
      updates: [{ path: id, mode: 'create', baseSha256: 'absent', content: page(`Fictional ${id}.`) }] });
    const attempts = () => (h.journal as unknown as { attempts: Map<string, unknown> }).attempts.size;
    await h.say('SMALL: a first question.');
    okfy.faults = ['step-refused', 'step-refused-frontmatter'];
    h.adapter.creates('notes/a');
    h.adapter.plans.push(plan('notes/a'), plan('notes/a'));
    expect(await reviews(h)).toMatchObject({ ok: true, nativeCorrection: 'write-refused-okfy-e-unknown-type,write-refused-okfy-e-frontmatter',
      gitCommit: git(['rev-parse', 'main']) });
    expect([h.adapter.plans.length, okfy.writes, commits(), attempts(), h.held()]).toEqual([0, 1, 2, 1, false]);

    await h.say('SMALL: a second question.');
    okfy.faults = ['step-refused', 'step-refused'];
    h.adapter.creates('notes/b');
    h.adapter.plans.push(plan('notes/b'), plan('notes/b'));
    expect(await reviews(h)).toMatchObject({ ok: false, nativeCorrection: 'write-refused-okfy-e-unknown-type' });
    expect([h.adapter.plans.length, okfy.writes, commits(), attempts(), h.held()]).toEqual([1, 1, 2, 1, false]);

    h.adapter.plans.length = 0;
    okfy.locked = true;
    okfy.faults = ['after-refs'];
    h.adapter.creates('notes/b');
    h.adapter.plans.push(plan('notes/b'));
    const unknown = await reviews(h);
    expect(unknown).toMatchObject({ ok: false, writeOutcome: 'unknown' });
    expect(unknown).not.toHaveProperty('nativeCorrection');
    expect([h.adapter.plans.length, okfy.writes, attempts(), h.held()]).toEqual([1, 2, 2, true]);
    okfy.locked = false;
  }, 60_000);

  test('settled before any pressure: no gap, and the stretch is credited in its own window', async () => {
    const h = await boot();
    await h.say(long('HISTORY'));
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    okfy.faults = ['after-refs'];
    h.adapter.creates('notes/a');
    await reviews(h);
    await settles(h);
    expect([h.strategy.getReviewedThroughSequence(), h.gaps().length, h.timeline().map(e => e.kind), h.strategy.getAnchor()]).toEqual([through, 0, ['credited'], 0]);
  }, 60_000);

  test('a plan of a note and a core page, interrupted and landed as one commit: credited with both; the core is staged, not active', async () => {
    const h = await boot();
    const { from, through } = await interrupted(h, ['after-refs'], ['notes/a', 'core/added']);
    await settles(h);
    const head = git(['rev-parse', 'main']);
    expect(commits()).toBe(2);
    expect(h.credited()).toMatchObject([{ fromSequence: from, throughSequence: through,
      writes: ['core/added', 'notes/a', expect.stringMatching(/^notes\/timeline\//)].map(path => ({ path, commit: head })) }]);
    expect(toldTimeline(h)).toContain('the publication of its writes was interrupted and proven later');
    expect(h.strategy.getState()).toMatchObject({ reviewedThroughSequence: 0, activeGeneration: { gen: 0 },
      pendingGeneration: { gen: 1, gitCommit: head, reviewedThroughSequence: 0 } });
    // The next turn is answered in the same window.
    await h.say('SMALL: a question.');
    expect(h.errors).toEqual([]);
  }, 60_000);

  for (const [what, faults, ids, landed] of [
    ['a plan whose publication was fenced', ['before-refs'], ['notes/a'], 0],
    ['a plan of two writes whose publication was fenced', ['before-refs'], ['notes/a', 'notes/b'], 0],
  ] as const) {
    test(`${what} is never credited: the gap stays open`, async () => {
      const h = await boot();
      const { from, through } = await interrupted(h, [...faults], [...ids]);
      expect(h.gaps()).toMatchObject([{ fromSequence: from, throughSequence: through }]);
      await settles(h);
      await passes();
      expect(h.timeline().map(e => e.kind)).toEqual(['gap']);
      expect(commits()).toBe(1 + landed);
      const clear = h.notices.find(n => n.kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND)!;
      expect(clear.data).toMatchObject({ byHost: true, stretch: 'gap' });
      expect(reviewPassText(reviewPassNotice(clear.kind, clear.data)!)).toMatch(/nothing was credited.*stays stored as a recorded gap/);
      expect(toldTimeline(h)).toContain('NOT REVIEWED (write-unconfirmed');
      expect(okfy.writes).toBe(1);
    }, 60_000);
  }

  test('a row of the stretch that was changed since: reviewed as it was then, as after any credit', async () => {
    const h = await boot();
    await interrupted(h, ['after-refs']);
    const { id } = h.row('HISTORY');
    h.push({ type: 'fixture-edit', id });
    await until(() => JSON.stringify(h.cm.getMessage(id)).includes('Edited afterwards.'), 'the row was edited');
    await settles(h);
    expect(h.timeline().map(e => e.kind)).toEqual(['gap', 'credited']);
  }, 60_000);

  test('a plan on record from rc.4 to rc.6 has a digest of its rows: read, and its page credits it', async () => {
    let h = await boot();
    await interrupted(h, ['after-refs']);
    const plan = planOf(h);
    const read = (change: object) => readReviewWriteJournal({ ...plan, ...change }, h.strategy.getState() as never, 1_000_000).ok;
    expect([read({}), read({ sourceSha256: 'a'.repeat(64) }), read({ sourceSha256: 'x' }), read({ source: {} })]).toEqual([true, true, false, false]);
    (h.strategy as unknown as { saveReviewWriteJournal(j: unknown): void }).saveReviewWriteJournal({ ...plan, sourceSha256: 'a'.repeat(64) });
    await h.stop();
    h = await boot();
    await settles(h);
    expect(h.timeline().map(e => e.kind)).toEqual(['gap', 'credited']);
  }, 60_000);

  test('kept turns: a gap shorter than the plan\'s stretch, and the rows after it: both are credited, for the page covers them', async () => {
    const h = await boot({ v1CarryTurnsPercent: 25 });
    await h.say(long('HISTORY'));
    await h.say('SMALL: a short exchange that is kept.');
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    okfy.locked = true;
    okfy.faults = ['after-refs'];
    h.adapter.creates('notes/a');
    await h.say(long('WAKE'));
    expect(planOf(h).origin!.throughSequence).toBe(through);
    expect(h.gaps()).toHaveLength(1);
    expect(h.gaps()[0]!.throughSequence).toBeLessThan(through);
    expect(h.strategy.getAnchor()).toBeLessThanOrEqual(h.row('SMALL').sequence);
    await settles(h);
    await passes();
    const gap = h.gaps()[0]!;
    expect(h.credited().map(e => [e.fromSequence, e.throughSequence, e.late?.settled])).toEqual([
      [gap.fromSequence, gap.throughSequence, true], [h.row('SMALL').sequence, through, undefined]]);
    expect([h.strategy.getReviewedThroughSequence(), okfy.writes, h.errors]).toEqual([through, 1, []]);
  }, 60_000);

  test('a stop because the Host itself refused the credit: the operator\'s; what main proves is credited then', async () => {
    let h = await boot();
    await interrupted(h, ['after-refs']);
    (h.strategy as unknown as { saveReviewWriteJournal(j: unknown): void })
      .saveReviewWriteJournal({ ...planOf(h), state: 'blocked', blockedReason: 'credit-not-finalized' });
    await h.stop();
    okfy.locked = false;
    h = await boot();
    await passes();
    expect(h.held()).toBe(true);
    const hold = h.strategy.describeReviewWriteHold()!;
    expect(await h.strategy.reconcileReviewWriteHold({ agentName: hold.agentName, bundleDnaSha256: hold.bundleDnaSha256,
      operationId: hold.openOperationId! })).toMatchObject({ resolved: true, ops: [{ outcome: 'landed' }, { outcome: 'landed' }] });
    expect(h.timeline().map(e => e.kind)).toEqual(['gap', 'credited']);
  }, 60_000);

  test('published, but another live core was met: the window moves past it as a gap; once the core is back the Host lifts the stop, and the gap is credited from the page', async () => {
    let h = await boot();
    const { from, through } = await interrupted(h, ['core-drifts']);
    okfy.locked = false;
    const gap = { fromSequence: from, throughSequence: through, reason: 'write-unconfirmed', cause: 'uncertain-write' };
    expect(h.gaps()).toMatchObject([gap]);
    expect(planOf(h)).toMatchObject({ blockedReason: 'credit-not-finalized', ops: [{ status: 'confirmed' }, { status: 'confirmed' }] });
    await passes();
    await h.stop();
    h = await boot();
    await passes();
    expect([h.held(), h.timeline().map(e => e.kind)]).toEqual([true, ['gap']]);
    git(['checkout', '-q', 'HEAD', '--', 'core']);
    await settles(h);
    await passes();
    expect(h.gaps()).toMatchObject([gap]);
    expect([h.timeline().map(e => e.kind), h.strategy.getReviewedThroughSequence(), h.strategy.getReviewWriteHold()]).toEqual([['gap', 'credited'], 0, null]);
    expect([okfy.writes, commits()]).toEqual([1, 2]);
    expect(h.notices.filter(n => n.kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND).map(n => n.data)).toMatchObject([{ byHost: true, stretch: 'credited' }]);
    // The next Review writes, once.
    h.adapter.creates('notes/b');
    expect(await reviews(h)).toMatchObject({ ok: true });
    expect([okfy.writes, commits(), existsSync(join(bundle, 'notes/b.md'))]).toEqual([2, 3, true]);
  }, 60_000);

  test('a window over the ordinary room, and then an input no window can carry: the conversation goes on under the same stop', async () => {
    const h = await boot();
    await interrupted(h, ['after-refs']);
    // Over the ordinary room (87,500 less the 4,000 reply reserve) by its rows alone, so refused before any admission.
    await h.say(long('MID', 50_000));
    expect(h.strategy.getAnchor()).toBe(h.row('WAKE').sequence);
    await h.say(long('WIDE', 170_000));
    expect(h.notices.some(n => n.data?.basis === 'ordinary-room')).toBe(true);
    expect(h.strategy.getAnchor()).toBe(h.row('WIDE').sequence);
    h.push({ type: 'external-message', content: long('HUGE', 340_000) });
    await until(() => h.gaps().some(g => g.cause === 'held-input-skipped'), 'the input was skipped');
    await h.say('NEXT: a short question.');
    expect(JSON.stringify(h.adapter.ordinary.at(-1)!.messages)).toContain('NEXT: ');
    expect(h.strategy.getAnchor()).toBeGreaterThan(h.row('HUGE').sequence);
    expect(h.held()).toBe(true);
    expect(h.journal.outstanding()).toHaveLength(1);
    // Every row is in one gap at most, and stored.
    const gaps = h.gaps();
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]!.fromSequence).toBeGreaterThan(gaps[i - 1]!.throughSequence);
    for (const mark of ['HISTORY', 'WAKE', 'WIDE', 'HUGE']) expect(h.row(mark)).toBeDefined();
    await settles(h);
    expect(h.credited()).toHaveLength(1);
    expect(okfy.writes).toBe(1);
  }, 60_000);
});

// The bounded retry of a Gap Review (gap-retry.ts) beside publications that nobody could settle at once. The scripted
// OKFy labels no commit with the rows of its Review, so the bundle's history alone never holds a gap here: what the Host
// itself recorded has to.
// Without timeline pages, so that every commit here is one of a note.
describe('gitPublication and the retry of Gap Reviews', () => {
  const boot = bootHost;
  const DAY = 86_400_000;
  type Account = { throughSequence: number; attempts: number; reason: string };
  const account = (h: Host, through: number) => (h.strategy.getState().v1Recovery as { gaps?: Account[] } | undefined)?.gaps
    ?.find(one => one.throughSequence === through)?.reason;
  /** Every pause of a retry is over several times, over as many maintenance passes. */
  async function weeks() {
    for (let i = 0; i < 4; i++) {
      later(9 * DAY);
      await Bun.sleep(80);
    }
  }
  /** One late Review of the gap that creates these pages: its read of them, then its plan. */
  const lateCreates = (h: Host, ...ids: string[]) => h.adapter.lateReplies.push(
    JSON.stringify({ action: 'lookup', summary: 's', candidates: ['a fact'], queries: [{ text: 'meetings' }], shows: ids }),
    JSON.stringify({ action: 'plan', summary: 'new notes', candidates: ['a fact'], handoff: 'h',
      updates: ids.map(path => ({ path, mode: 'create', baseSha256: 'absent', content: page(`Fictional ${path}.`), evidence: [h.gaps().at(-1)!.throughSequence] })) }));
  /** One late Review that reads its stretch, changes nothing and closes the gap. */
  const closesLate = (h: Host) => h.adapter.lateReplies.push(
    JSON.stringify({ action: 'lookup', summary: 's', candidates: ['none'], queries: [{ text: 'meetings' }] }),
    JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: [], handoff: 'h' }));
  /** The gap of a plan that is proven not to have landed gets a Gap Review of its own, a day later. */
  async function takenAgain(h: Host, from: number, through: number) {
    expect(account(h, through)).toBe('no-effect');
    const about = () => h.adapter.lateRequests.filter(r => JSON.stringify(r.messages).includes(`source: messages ${from} to ${through},`)).length;
    const before = about();
    closesLate(h);
    await until(() => about() >= before + 2 && account(h, through) !== 'started', 'the gap was taken again', () => { later(DAY); });
    expect(h.held()).toBe(false);
  }
  /** An ordinary gap: every Review of the first exchange fails before any write, and the window moves past it. */
  async function plainGap(h: Host, late: () => void = () => {}) {
    const early = h.strategy as unknown as { v1LateNotBefore: number };
    holdLateReviews(early);
    await h.say(long('HISTORY'));
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    h.adapter.plans.push(...Array.from({ length: 12 }, () => 'no decision'));
    h.push({ type: 'external-message', content: long('WAKE') });
    await until(() => h.gaps().length === 1 && JSON.stringify(h.adapter.ordinary.at(-1)!.messages).includes('WAKE: '),
      'the window moved past a failed Review', () => { later(5_000); });
    await until(() => h.fw.getHostModeStatus().activeTurns === 0, 'the turn ended');
    h.adapter.plans.length = 0;
    expect(h.gaps()).toMatchObject([{ throughSequence: through, reason: 'review-failed' }]);
    expect([account(h, through), okfy.writes, h.adapter.late]).toEqual(['not-tried', 0, 0]);
    late();
    early.v1LateNotBefore = 0;
    return { from: h.row('HISTORY').sequence, through };
  }
  /** An explicit ordinary Review still writes. */
  async function ordinaryWrites(h: Host, id: string) {
    const [writes, before] = [okfy.writes, commits()];
    h.adapter.plans.length = 0;
    h.adapter.creates(id);
    await h.say('LATER: an unrelated question.');
    await until(() => existsSync(join(bundle, `${id}.md`)) && !h.held(), 'an ordinary Review wrote', () => { void h.strategy.triggerMemoryReview(); later(31_000); });
    expect([okfy.writes, commits()]).toEqual([writes + 1, before + 1]);
  }

  for (const landed of [true, false]) {
    test(`an ordinary Review whose publication ${landed ? 'landed' : 'did not land'}, unsettled over a restart: its own stretch gets ${landed ? 'no Gap Review' : 'its Gap Review once that is proven'}; the rows it never read get theirs, once`, async () => {
      let h = await boot({ v1GapReview: true });
      await h.say(long('HISTORY'));
      const through = h.cm.getAllMessages().at(-1)!.sequence;
      okfy.locked = true;
      okfy.faults = [landed ? 'after-refs' : 'before-refs'];
      h.adapter.creates('notes/a');
      expect(await reviews(h)).toMatchObject({ ok: false, writeOutcome: 'unknown' });
      await h.say('SMALL-1: still room.');
      const last = h.cm.getAllMessages().at(-1)!.sequence;
      await h.say(long('WAKE'));
      expect(h.gaps().map(g => [g.throughSequence, g.reason])).toEqual([[through, 'write-unconfirmed'], [last, 'write-unconfirmed']]);
      expect([account(h, through), account(h, last)]).toEqual(['write-unknown', 'not-tried']);
      await h.stop();
      h = await boot({ v1GapReview: true });
      await weeks();
      expect([h.held(), h.adapter.late]).toEqual([true, 0]);
      closesLate(h);
      await settles(h);
      await until(() => h.adapter.late === 2, 'the rows after the plan got their Gap Review', () => { later(60_000); });
      if (landed) {
        await weeks();
        expect(h.adapter.late).toBe(2);
      } else await takenAgain(h, h.row('HISTORY').sequence, through);
      expect(JSON.stringify(h.adapter.lateRequests[0]!.messages)).toContain(`messages ${h.row('SMALL-1').sequence} to ${last}`);
      expect(account(h, last)).toBe('closed');
      // No page of it in main, so no credit from there: what it wrote stands, and the account holds the gap.
      expect(h.credited().filter(e => e.throughSequence === through && e.late?.settled)).toEqual([]);
      expect([okfy.writes, commits()]).toEqual([1, landed ? 2 : 1]);
      await ordinaryWrites(h, 'notes/b');
      expect(h.errors).toEqual([]);
    }, 60_000);
  }

  for (const landed of [true, false]) {
    for (const config of [{ v1GapReview: true }, { v1Handoff: true }]) {
      test(`${Object.keys(config)[0]}: a Gap Review whose own publication ${landed ? 'landed' : 'did not land'}, unsettled over two restarts: ${landed ? 'never taken again, no credit' : 'taken again once that is proven'}; ordinary Review goes on`, async () => {
        let h = await boot(config);
        const { through } = await plainGap(h, () => {
          okfy.locked = true;
          okfy.faults = [landed ? 'after-refs' : 'before-refs'];
          lateCreates(h, 'notes/late');
        });
        await until(() => h.held() && h.adapter.late === 2, 'the Gap Review was interrupted', () => { later(10_000); });
        await until(() => account(h, through) !== 'started', 'the pass ended');
        expect([okfy.writes, account(h, through), h.journal.outstanding().length]).toEqual([1, 'write-unknown', 1]);
        await h.stop();
        h = await boot(config);
        await weeks();
        expect([h.held(), h.adapter.late]).toEqual([true, 0]);
        await settles(h);
        if (!landed) {
          await takenAgain(h, h.row('HISTORY').sequence, through);
          expect([okfy.writes, commits()]).toEqual([1, 1]);
          await ordinaryWrites(h, 'notes/b');
          expect(h.errors).toEqual([]);
          return;
        }
        await weeks();
        await h.stop();
        h = await boot(config);
        await weeks();
        expect([h.held(), h.adapter.late, okfy.writes, commits()]).toEqual([false, 0, 1, 2]);
        expect(h.strategy.getV1GapRetryStatus()).toMatchObject([{ held: true, reason: 'write-unknown' }]);
        expect(h.credited().filter(e => e.throughSequence === through)).toEqual([]);
        await ordinaryWrites(h, 'notes/b');
        expect(account(h, through)).toBe('write-unknown');
        expect(h.errors).toEqual([]);
      }, 60_000);
    }
  }

  test('a process that ended inside the publication of a Gap Review: held as interrupted, also once the publication is settled', async () => {
    let h = await boot({ v1GapReview: true });
    const { through } = await plainGap(h, () => {
      okfy.locked = true;
      okfy.faults = ['after-refs'];
      lateCreates(h, 'notes/late');
    });
    await until(() => h.held() && account(h, through) === 'write-unknown', 'the Gap Review was interrupted', () => { later(10_000); });
    // What a Host that was killed before the pass ended leaves of the account.
    const st = h.strategy as unknown as { v1SaveGapAccount(a: unknown): boolean; v1GapAccount(t: number): object };
    expect(st.v1SaveGapAccount({ ...st.v1GapAccount(through), reason: 'started' })).toBe(true);
    await h.stop();
    h = await boot({ v1GapReview: true });
    await settles(h);
    await weeks();
    expect([h.adapter.late, okfy.writes, commits()]).toEqual([0, 1, 2]);
    expect(h.strategy.getV1GapRetryStatus()).toMatchObject([{ held: true, reason: 'interrupted' }]);
  }, 60_000);

  test('a Gap Review OKFy refused after it had asked for the attempt: known to have had no effect, so its bounded retries go on', async () => {
    const h = await boot({ v1GapReview: true });
    const { through } = await plainGap(h, () => {
      okfy.faults = ['refuse-after-ready'];
      lateCreates(h, 'notes/late');
    });
    await until(() => h.adapter.late === 2 && !['started', 'not-tried'].includes(account(h, through)!), 'the Gap Review ended', () => { later(10_000); });
    expect([h.held(), commits(), account(h, through)]).toEqual([false, 1, 'no-effect']);
  }, 60_000);

  test('skipped input that takes in the stretch of an unsettled plan: that stretch is held whatever the reason of the gap, the rows around it are not', async () => {
    const h = await boot({ v1GapReview: true });
    const { from, through } = await interrupted(h, ['after-refs']);
    const st = h.strategy as unknown as { v1GapAccounts(r: object[]): { v1Recovery: { gaps: Account[] } } };
    const gap = (fromSequence: number, throughSequence: number) => ({ fromSequence, throughSequence, reason: 'review-not-started',
      cause: 'held-input-skipped', at: new Date(0).toISOString(), attempts: 0 });
    const { gaps } = st.v1GapAccounts([gap(from, through), gap(through + 1, through + 5)]).v1Recovery;
    expect(gaps.map(one => one.reason)).toEqual(['write-unknown', 'not-tried']);
  }, 60_000);

  // The accounts, and the plan's own record, go back with the Chronicle; the attempt and the bundle do not.
  for (const { proof, faults, landed } of [
    { proof: 'contradictory', faults: ['before-refs', 'contradicts'], landed: false },
    { proof: 'published', faults: ['after-refs'], landed: true },
    { proof: 'not published', faults: ['before-refs'], landed: false },
  ] as const) {
    test(`a Chronicle fork back before a Gap Review, whose publication then proves ${proof}: the older account does not let it be taken again, and ordinary Review goes on`, async () => {
      let h = await boot({ v1GapReview: true });
      const { through } = await plainGap(h, () => {
        okfy.locked = true;
        okfy.faults = [...faults] as never;
        lateCreates(h, 'notes/late');
      });
      const back = h.cm.branchAt(h.cm.getAllMessages().at(-1)!.id);
      await until(() => h.held() && account(h, through) === 'write-unknown', 'the Gap Review was interrupted', () => { later(10_000); });
      await h.cm.switchBranch(back);
      await h.stop();
      h = await boot({ v1GapReview: true });
      expect([h.held(), h.strategy.getReviewWriteHold() ?? null, h.journal.outstanding().length]).toEqual([true, null, 1]);
      await weeks();
      expect([h.held(), h.adapter.late, account(h, through)]).toEqual([true, 0, 'write-unknown']);
      await settles(h);
      await weeks();
      expect(h.journal.last()!.unclear ?? h.journal.last()!.intent!.outcome).toBe(
        proof === 'contradictory' ? 'epoch-names-other-commit' : proof === 'published' ? 'published' : 'not-published');
      expect([h.adapter.late, okfy.writes, commits()]).toEqual([0, 1, landed ? 2 : 1]);
      expect(account(h, through)).toBe('write-unknown');
      await ordinaryWrites(h, 'notes/b');
    }, 60_000);
  }

  /**
   * An ordinary Review whose publication is interrupted, with its plan on record while the window moves past it; the plan is
   * settled; the Gap Review of the rows after it is interrupted in its own publication. Then the Chronicle goes back to a row
   * stored while the first plan was on record: that plan is there again, beside the attempt of the second.
   */
  async function backToEarlierPlan(first: 'after-refs' | 'before-refs', second: string[], byOperator = false) {
    let h = await boot({ v1GapReview: true });
    const late = h.strategy as unknown as { v1LateNotBefore: number };
    holdLateReviews(late);
    await h.say(long('HISTORY'));
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    okfy.locked = true;
    okfy.faults = [first];
    h.adapter.creates('notes/a');
    expect(await reviews(h)).toMatchObject({ ok: false, writeOutcome: 'unknown' });
    const { planId } = planOf(h);
    // What the Host itself leaves to the operator.
    if (byOperator) (h.strategy as unknown as { saveReviewWriteJournal(j: unknown): void })
      .saveReviewWriteJournal({ ...planOf(h), state: 'blocked', blockedReason: 'credit-not-finalized' });
    await h.say('SMALL-1: still room.');
    const last = h.cm.getAllMessages().at(-1)!.sequence;
    await h.say(long('WAKE'));
    expect([account(h, through), account(h, last)]).toEqual(['write-unknown', 'not-tried']);
    const back = h.cm.branchAt(h.cm.getAllMessages().at(-1)!.id);
    okfy.locked = false;
    if (byOperator) expect(await reconciles(h)).toMatchObject({ resolved: true });
    await settles(h);
    expect(h.journal.outstanding()).toEqual([]);

    okfy.locked = true;
    okfy.faults = second as never;
    lateCreates(h, 'notes/late');
    late.v1LateNotBefore = 0;
    await until(() => h.held() && account(h, last) === 'write-unknown', 'the Gap Review was interrupted', () => { later(10_000); });
    expect([okfy.writes, h.journal.outstanding().length, h.journal.of(planId).length]).toEqual([2, 1, 1]);
    await h.cm.switchBranch(back);
    await h.stop();
    h = await boot({ v1GapReview: true });
    expect([planOf(h).planId, h.journal.outstanding().map(a => a.operationId === planId)]).toEqual([planId, [false]]);
    return { h, through, last, landed: commits() };
  }
  const reconciles = (h: Host) => {
    const hold = h.strategy.describeReviewWriteHold()!;
    return h.strategy.reconcileReviewWriteHold({ agentName: hold.agentName, bundleDnaSha256: hold.bundleDnaSha256, operationId: hold.openOperationId! });
  };
  /** Everything is settled; the gap is not taken again, whatever a second pass would answer, and ordinary Review goes on. */
  async function notRepeated(h: Host, last: number, landed: number) {
    // The stretch of an earlier plan that is proven not to have landed gets its own Gap Review meanwhile (v1PlanUndone).
    const taken = () => h.adapter.lateRequests.filter(r => JSON.stringify(r.messages).includes(` to ${last},`)).length;
    closesLate(h);
    await weeks();
    expect([h.held(), h.journal.outstanding().length]).toEqual([false, 0]);
    expect([taken(), okfy.writes, commits(), account(h, last)]).toEqual([0, 2, landed, 'write-unknown']);
    await ordinaryWrites(h, 'notes/b');
    await h.stop();
    h = await boot({ v1GapReview: true });
    await weeks();
    expect([taken(), account(h, last)]).toEqual([0, 'write-unknown']);
  }

  for (const first of ['after-refs', 'before-refs'] as const) {
    for (const second of [['after-refs'], ['before-refs'], ['before-refs', 'contradicts']]) {
      test(`a Chronicle fork back to the plan of an earlier Review (${first}), beside the unsettled publication of a later Gap Review (${second.join(', ')}): the Host settles both, and the gap is not taken again`, async () => {
        const { h, last, landed } = await backToEarlierPlan(first, second);
        // Held on disk while nothing is settled yet.
        await until(() => account(h, last) === 'write-unknown', 'the gap was held', () => { later(1_000); });
        expect([h.held(), h.journal.outstanding().length, h.adapter.late]).toEqual([true, 1, 0]);
        // A gap recorded meanwhile: held as far as the later attempt can be about it, a row stored since is not.
        const st = h.strategy as unknown as { v1GapAccounts(r: object[]): { v1Recovery: { gaps: Account[] } } };
        const opened = h.journal.openedAt(h.journal.outstanding()[0]!.attempt)!;
        const made = [last - 1, opened + 1].map(at => ({ fromSequence: at, throughSequence: at, reason: 'write-unconfirmed', cause: 'uncertain-write', at: new Date(0).toISOString(), attempts: 1 }));
        expect(st.v1GapAccounts(made).v1Recovery.gaps.slice(-2).map(one => one.reason)).toEqual(['write-unknown', 'not-tried']);
        await settles(h);
        await notRepeated(h, last, landed);
      }, 60_000);
    }

    test(`the same fork (${first}) with a hold only the operator may settle: nothing is settled before the gap is held, and it is not taken again`, async () => {
      const { h, last, landed } = await backToEarlierPlan(first, [first], true);
      okfy.locked = false;
      await weeks();
      expect([h.held(), h.journal.outstanding().length, account(h, last), h.adapter.late]).toEqual([true, 1, 'not-tried', 0]);
      const st = h.strategy as unknown as { v1SaveRecovery?: () => boolean };
      st.v1SaveRecovery = () => false;
      expect(await reconciles(h)).toMatchObject({ resolved: false, code: 'publication-unsettled' });
      expect([h.held(), h.journal.outstanding().length]).toEqual([true, 1]);
      delete st.v1SaveRecovery;
      expect(await reconciles(h)).toMatchObject({ resolved: true });
      expect(account(h, last)).toBe('write-unknown');
      await settles(h);
      await notRepeated(h, last, landed);
    }, 60_000);
  }
});
