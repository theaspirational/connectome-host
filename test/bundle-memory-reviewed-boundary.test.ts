// The reviewed boundary is in the commit of the Review (its timeline page is named after the first and last message it
// read), and the state only repeats it: every way the two can come apart, each ended by the Host alone. A real framework,
// Chronicle store and Git bundle, a scripted provider and OKFy child (fixtures/publication-pressure-host.ts). Fictional data only.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { TIMELINE_FILE_KINDS, timelineSourceIds, timelineStretches } from '../extensions/bundle-memory/timeline-file.js';
import {
  boot, bundle, commits, dispose, git, interrupted, later, long, okfy, page, passes, planOf, provision, reviews, root, settles, until, type Host,
} from './fixtures/publication-pressure-host.js';

const FILES = { v1TimelineFiles: true, v1Handoff: true, v1LatestTimelineEntry: true };
/** One Review that creates these pages and leaves this record. */
const writes = (h: Host, record: string, ...ids: string[]) => h.adapter.plans.push(
  JSON.stringify({ action: 'lookup', queries: [{ text: 'meetings' }], shows: ids }),
  JSON.stringify({ action: 'plan', summary: `Summary of ${record}`, candidates: ['a fact'], handoff: record,
    updates: ids.map(path => ({ path, mode: 'create', baseSha256: 'absent', content: page(`Fictional ${path}.`) })) }));
const lastRow = (h: Host) => h.cm.getAllMessages().at(-1)!.sequence;
const frontier = (h: Host) => h.strategy.getReviewedThroughSequence();
const timelinePages = () => git(['ls-tree', '-r', '--name-only', 'main', 'notes/timeline/']).split('\n').filter(Boolean);
const copy = (from: string, to: string) => { rmSync(join(root, to), { recursive: true, force: true }); cpSync(join(root, from), join(root, to), { recursive: true }); };
/** No stored time can be read by a Review. */
function withoutTimes(h: Host): void {
  type Rows = { getAll(): object[] };
  const st = h.strategy as unknown as { startReviewPass(mode: string, ctx: { messageStore: Rows }, ...rest: unknown[]): unknown };
  const start = st.startReviewPass.bind(h.strategy);
  st.startReviewPass = (mode, ctx, ...rest) => start(mode, { ...ctx, messageStore: new Proxy(ctx.messageStore, { get: (target, key) => {
    const value = Reflect.get(target, key);
    return key === 'getAll' ? () => target.getAll().map(m => ({ ...m, timestamp: new Date(NaN) })) : typeof value === 'function' ? value.bind(target) : value;
  } }) }, ...rest);
}
/** A look at the publications from its start: the first call may only join one that runs. */
const looks = async (h: Host) => { for (let i = 0; i < 2; i++) await h.strategy.releasePublications(); };
/** What a Gap Review answers: it read the stretch, and leaves its record. */
const readsAgain = (h: Host) => h.adapter.lateReplies.push(...Array.from({ length: 12 }, () =>
  JSON.stringify({ action: 'no_change', summary: 'read again', candidates: [], handoff: 'RECORD-AGAIN' })));
const quiet = async (h: Host) => { await passes(); await until(() => h.fw.getHostModeStatus().activeTurns === 0, 'nothing runs'); };

beforeEach(() => provision(true));
afterEach(dispose);

test('the name of a page says which rows it is about, for every kind an earlier Host wrote, and is of no other session, branch or message', () => {
  const row = (sequence: number, at: string) => ({ sequence, id: String(sequence), at: new Date(at) });
  const rows = [row(4, '2026-12-24T10:00:00.100Z'), row(7, '2026-12-24T10:00:00.900Z'), row(11, '2026-12-24T10:05:00.000Z'), row(15, '2026-12-24T10:05:00.300Z')];
  const source = { session: 'gen.0@1', branch: 'main', first: rows[1]!, last: rows[3]! };
  const ids = timelineSourceIds(source);
  const found = timelineStretches([...ids, 'notes/timeline/2026-12/by-hand', 'notes/tea'], rows, 'gen.0@1', ['other', 'main']);
  expect(found.map(one => [one.page, one.kind, one.first.sequence, one.last.sequence]))
    .toEqual(TIMELINE_FILE_KINDS.map((kind, i) => [ids[i]!, kind, 7, 15]));
  expect(TIMELINE_FILE_KINDS).toContain('full');
  expect(timelineStretches(ids, rows, 'gen.0@2', ['main'])).toEqual([]);
  expect(timelineStretches(ids, rows, 'gen.0@1', ['other'])).toEqual([]);
  expect(timelineStretches(ids, rows.slice(0, 3), 'gen.0@1', ['main'])).toEqual([]);
  expect(timelineStretches(ids, [...rows.slice(0, 3), row(15, '2026-12-24T10:05:00.301Z')], 'gen.0@1', ['main'])).toEqual([]);
});

describe('the state is behind main', () => {
  test('the Host and OKFy end between the publication and the credit: the next start credits the Review from its commit, with its record, and reviews nothing twice', async () => {
    let h = await boot(FILES);
    await h.say(long('HISTORY'));
    const [first, last] = [h.row('HISTORY').sequence, lastRow(h)];
    okfy.locked = true;
    okfy.faults = ['after-refs'];
    writes(h, 'RECORD-ONE of the first stretch', 'notes/a', 'core/added');
    expect(await reviews(h)).toMatchObject({ ok: false, writeOutcome: 'unknown' });
    expect([frontier(h), h.credited(), planOf(h).origin]).toMatchObject([0, [], { fromSequence: first, throughSequence: last }]);
    await h.stop();

    h = await boot(FILES);
    expect(frontier(h)).toBe(0);           // OKFy's lock is still somebody else's
    await h.say('SMALL: meanwhile.');
    await settles(h);
    await quiet(h);
    const head = git(['rev-parse', 'main']);
    expect([frontier(h), h.gaps(), h.strategy.getReviewWriteHold()]).toEqual([last, [], null]);
    expect(h.credited()).toMatchObject([{ fromSequence: first, throughSequence: last, handoff: expect.stringContaining('RECORD-ONE') }]);
    expect(h.credited()[0]!.writes).toEqual([
      { path: 'core/added', mode: 'create', commit: head }, { path: 'notes/a', mode: 'create', commit: head },
      { path: timelinePages()[0]!.slice(0, -3), mode: 'create', commit: head }]);
    // The next window opens with the record of the page, and holds only what was not reviewed.
    await h.say('NEXT: a question.');
    const request = JSON.stringify(h.adapter.ordinary.at(-1)!.messages);
    expect([request.includes('RECORD-ONE'), request.includes('SMALL: '), request.includes('HISTORY: ')]).toEqual([true, true, false]);
    expect(h.strategy.getState().activeGeneration).toMatchObject({ gen: 1, gitCommit: head });
    // The next Review reads what came after, once.
    const rounds = h.adapter.reviewed.length;
    writes(h, 'RECORD-TWO', 'notes/b');
    expect(await reviews(h)).toMatchObject({ ok: true, reviewedThroughSequence: lastRow(h) });
    expect(JSON.stringify(h.adapter.reviewed.slice(rounds).map(r => r.messages))).not.toContain('HISTORY: ');
    expect([okfy.writes, commits(), timelinePages().length, h.errors]).toEqual([2, 3, 2, []]);

    await h.stop();
    h = await boot(FILES);
    await quiet(h);
    expect([h.credited().length, okfy.writes]).toEqual([2, 2]);
  }, 60_000);

  test('the same for a Review that gave no record: it is owed as without the restart, and neither its summary nor what it left for the notes stands for one', async () => {
    const seen: unknown[] = [];
    for (const restart of [false, true]) {
      let h = await boot(FILES);
      await h.say(long('HISTORY'));
      okfy.locked = restart;
      okfy.faults = restart ? ['after-refs'] : [];
      h.adapter.plans.push(JSON.stringify({ action: 'lookup', queries: [{ text: 'meetings' }], shows: ['core/added'] }),
        JSON.stringify({ action: 'plan', summary: 'SUMMARY-ONLY of it.', candidates: ['a fact'],
          updates: [{ path: 'core/added', mode: 'create', baseSha256: 'absent', content: page('Fictional rule.') }] }));
      expect(await reviews(h)).toMatchObject({ ok: !restart });
      if (restart) {
        await h.stop();
        h = await boot(FILES);
        await h.say('SMALL: meanwhile.');
        await settles(h);
        await quiet(h);
      }
      expect(h.credited()).toMatchObject([{ handoff: null, summary: 'SUMMARY-ONLY of it.' }]);
      seen.push(h.strategy.getState().v1TimelineRecords!.map(({ text, summaryOnly }) => ({ text, summaryOnly })));
      await h.stop();
      await dispose();
      provision(true);
    }
    expect(seen).toEqual([[{ text: 'SUMMARY-ONLY of it.', summaryOnly: true }], [{ text: 'SUMMARY-ONLY of it.', summaryOnly: true }]]);
  }, 60_000);

  test('the same for a Review a held turn waits for, whose OKFy ended: the look comes before the gap, and the turn opens the window with the record', async () => {
    const h = await boot({ ...FILES, v1GapReview: true });
    await h.say(long('HISTORY'));
    const last = lastRow(h);
    okfy.faults = ['after-refs'];
    writes(h, 'RECORD-ONE', 'notes/a');
    await h.say(long('WAKE'));
    expect(h.credited()).toMatchObject([{ throughSequence: last, handoff: expect.stringContaining('RECORD-ONE') }]);
    expect(h.credited()[0]).not.toHaveProperty('late');
    expect(JSON.stringify(h.adapter.ordinary.at(-1)!.messages)).toContain('RECORD-ONE');
    expect([h.gaps(), h.held(), h.adapter.late, okfy.writes, h.errors, h.notices.filter((n) => n.message.includes('Review failed'))]).toEqual([[], false, 0, 1, [], []]);
  }, 60_000);

  test('the same, with OKFy out of reach until after the turn: it goes on past an open gap, which the page then closes, and no second Review is made', async () => {
    let h = await boot({ ...FILES, v1GapReview: true });
    await h.say(long('HISTORY'));
    const last = lastRow(h);
    okfy.faults = ['after-refs'];
    okfy.locked = true;
    writes(h, 'RECORD-ONE', 'notes/a');
    await h.say(long('WAKE'));
    expect(h.credited()).toEqual([]);
    await h.stop();
    okfy.locked = false;
    h = await boot({ ...FILES, v1GapReview: true });
    await until(() => h.credited().length > 0, 'the Review was credited', () => { later(1_000); });
    await quiet(h);
    expect(h.credited()).toMatchObject([{ throughSequence: last, handoff: expect.stringContaining('RECORD-ONE'), late: { settled: true } }]);
    expect([h.held(), h.adapter.late, okfy.writes, h.errors]).toEqual([false, 0, 1, []]);
    // What the next Review is given as the record before its window.
    const rounds = h.adapter.reviewed.length;
    writes(h, 'RECORD-TWO', 'notes/b');
    expect(await reviews(h)).toMatchObject({ ok: true });
    expect(JSON.stringify(h.adapter.reviewed[rounds]!.messages)).toContain('RECORD-ONE');
  }, 60_000);

  for (const published of [true, false]) {
    test(`the Host is killed while a turn waits and its Review writes, ${published ? 'after' : 'before'} the commit: the window opens with a record, and no gap`, async () => {
      let h = await boot({ ...FILES, v1CarryTurnsPercent: 10 });
      await h.say(long('HISTORY'));
      // The store and the bundle as they stand at that moment, put back afterwards.
      const [target, name] = published ? [h.strategy, 'v1MoveAtCredit'] : [h.journal, 'record'];
      const calls = target as unknown as Record<string, (...args: unknown[]) => unknown>;
      const inner = calls[name]!.bind(target);
      let taken = false;
      calls[name] = (...args) => {
        // Before the credit is saved, and right after the intent of the publication is.
        const out = published ? undefined : inner(...args);
        if (!taken) { taken = true; copy('store', 'killed-store'); copy('bundle', 'killed-bundle'); }
        return published ? inner(...args) : out;
      };
      writes(h, 'RECORD-ONE', 'notes/a');
      await h.say(long('WAKE'));
      expect(taken).toBe(true);
      await h.stop();
      copy('killed-store', 'store');
      copy('killed-bundle', 'bundle');
      h = await boot({ ...FILES, v1CarryTurnsPercent: 10 });
      expect([h.held(), commits(), h.strategy.getState().v1Pressure]).toMatchObject([true, published ? 2 : 1, { wakeRows: [h.row('WAKE').id] }]);
      writes(h, 'RECORD-ONE again', 'notes/a');
      await until(() => h.adapter.ordinary.length > 0, 'the message was not answered', () => { later(1_000); });
      expect(JSON.stringify(h.adapter.ordinary[0]!.messages)).toContain('RECORD-ONE');
      expect([h.gaps(), h.credited().length, h.credited()[0]!.late, h.adapter.reviews, h.errors]).toEqual([[], 1, undefined, published ? 0 : 2, []]);
    }, 60_000);
  }

  for (const closes of [true, false]) {
    test(`a Gap Review whose publication landed while the Host ended: its page says that it ${closes ? 'closed the gap: credited, with its record, and not reviewed again' : 'did not read all of the stretch: the gap stays open and gets its next Review by itself'}`, async () => {
      const config = { ...FILES, v1GapReview: true };
      let h = await boot(config);
      // Messages short enough to be read whole by a Gap Review.
      for (const mark of ['HISTORY', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J']) await h.say(long(mark, 11_000));
      const [from, through] = [h.row('HISTORY').sequence, lastRow(h)];
      okfy.faults = ['before-refs'];
      okfy.locked = true;
      writes(h, 'RECORD-LOST', 'notes/a');
      await h.say(long('WAKE'));
      okfy.locked = false;
      const [plans, answer] = [okfy.writes, { action: 'no_change', summary: 'read later', candidates: [], handoff: 'RECORD-LATE' }];
      okfy.faults = ['after-refs'];
      h.adapter.lateReplies.push(JSON.stringify({ ...answer, ...(closes ? {} : { incomplete: true }) }));
      await until(() => okfy.writes > plans, 'the Gap Review was published', () => { later(100_000); });
      okfy.locked = true;
      await until(() => h.held(), 'its answer was lost');
      expect(h.credited()).toEqual([]);
      expect(git(['show', `main:${timelinePages()[0]}`])).toContain(`gap_closed: ${closes}`);
      await h.stop();

      okfy.locked = false;
      h = await boot(config);
      // The scripted OKFy names no rows in its commits, as the real one does.
      h.coordinator.store.gapHistory = () => 'clean';
      await until(() => h.credited().length > 0, 'main says how it ended', () => { later(1_000); });
      const late = h.adapter.late;
      expect(h.credited()).toMatchObject([{ fromSequence: from, throughSequence: through, handoff: expect.stringContaining('RECORD-LATE'),
        writes: [{ mode: 'create' }], late: closes ? {} : { incomplete: true } }]);
      // It is no Review of the time that was proven later.
      expect(h.credited()[0]!.late).not.toHaveProperty('settled');
      expect(h.strategy.getV1GapRetryStatus()).toMatchObject(closes ? [] : [{ reason: 'no-effect', held: false }]);
      readsAgain(h);
      if (closes) {
        for (let i = 0; i < 3; i++) await quiet(h);
        expect([h.adapter.late, okfy.writes]).toEqual([late, plans + 1]);
      } else {
        await until(() => h.credited().length > 1, 'its next Gap Review', () => { later(3_600_000); });
        expect(h.credited()[1]!.late).not.toHaveProperty('incomplete');
        expect([h.strategy.getV1GapRetryStatus(), timelinePages().length]).toEqual([[], 2]);
      }
      expect([h.held(), h.errors]).toEqual([false, []]);
    }, 120_000);
  }

  for (const { what, older } of [
    { what: 'a copy of the Chronicle from before the Review', older: false },
    { what: 'the same, with a person\'s commits after it', older: true },
  ]) {
    test(`${what}: no journal, attempt or state knows of the Review; its commit does`, async () => {
      let h = await boot(FILES);
      await h.say(long('HISTORY'));
      const last = lastRow(h);
      await h.stop();
      copy('store', 'copied');
      h = await boot(FILES);
      writes(h, 'RECORD-ONE', 'notes/a', 'core/added');
      expect(await reviews(h)).toMatchObject({ ok: true });
      await h.stop();
      copy('copied', 'store');
      if (older) {
        writeFileSync(join(bundle, 'notes/mine.md'), page('Written by hand.'));
        git(['add', '-A']);
        git(['commit', '-qm', 'By hand']);
      }

      h = await boot(FILES);
      await quiet(h);
      expect([frontier(h), h.credited().length, h.gaps(), h.held(), h.adapter.reviews]).toEqual([last, 1, [], false, 0]);
      await h.say('NEXT: a question.');
      expect(JSON.stringify(h.adapter.ordinary.at(-1)!.messages)).toContain('RECORD-ONE');
      expect(JSON.stringify(h.adapter.ordinary.at(-1)!.messages)).not.toContain('HISTORY: ');
      writes(h, 'RECORD-TWO', 'notes/b');
      expect(await reviews(h)).toMatchObject({ ok: true });
      expect([okfy.writes, h.errors]).toEqual([2, []]);
    }, 60_000);
  }

  test('the stored boundary is no sequence: the start takes the last credit on record, and main proves the one after it', async () => {
    let h = await boot(FILES);
    await h.say('FIRST: a question.');
    writes(h, 'RECORD-ONE', 'notes/a');
    expect(await reviews(h)).toMatchObject({ ok: true });
    const first = lastRow(h);
    await h.say('SECOND: another.');
    const second = lastRow(h);
    await h.stop();
    copy('store', 'copied');
    h = await boot(FILES);
    writes(h, 'RECORD-TWO', 'notes/b');
    expect(await reviews(h)).toMatchObject({ ok: true });
    await h.stop();
    for (const [from, credited] of [['store', second], ['copied', first]] as const) {
      if (from === 'copied') copy('copied', 'store');
      for (const bad of ['x', -1, 1e15, null]) {
        const store = JsStore.open({ path: join(root, 'store') });
        const id = store.listStates().find(s => s.id.endsWith('bundle-memory:okfy-state'))!.id;
        store.setStateJson(id, { ...store.getStateJson(id) as object, reviewedThroughSequence: bad });
        store.close();
        h = await boot(FILES);
        expect([bad, frontier(h)]).toEqual([bad, credited]);
        if (from === 'store') { await h.stop(); continue; }
        await quiet(h);
        expect([frontier(h), h.credited().length, h.gaps(), h.adapter.reviews]).toEqual([second, 2, [], 0]);
        break;
      }
    }
  }, 60_000);

  test('a fork: what the page covers is credited to the branch that has all its rows; one cut in the middle of them gets no credit from it', async () => {
    const h = await boot(FILES);
    await h.say(long('HISTORY'));
    const last = lastRow(h);
    const whole = h.cm.branchAt(h.cm.getAllMessages().at(-1)!.id);
    const part = h.cm.branchAt(h.cm.getAllMessages().at(-2)!.id);
    writes(h, 'RECORD-ONE', 'notes/a');
    expect(await reviews(h)).toMatchObject({ ok: true });
    for (const [branch, credited] of [[whole, true], [part, false]] as const) {
      await h.cm.switchBranch(branch);
      expect(frontier(h)).toBe(0);
      await looks(h);
      expect([branch, frontier(h), h.credited().length]).toEqual([branch, credited ? last : 0, credited ? 1 : 0]);
    }
    // The branch that was cut stores another row at the sequence the page ends at: still not that page's row.
    await h.say('OTHER: something else.');
    expect(lastRow(h)).toBeGreaterThanOrEqual(last);
    await h.strategy.releasePublications();
    expect([frontier(h), h.errors]).toEqual([0, []]);
  }, 60_000);

  for (const [what, config, untimed] of [
    ['no timeline page is possible (no stored time can be read)', FILES, true],
    ['timeline files are off', { v1Handoff: true }, false],
  ] as const) {
    test(`${what}: a commit that names no rows credits nothing, and the stretch is reviewed again`, async () => {
      const h = await boot(config);
      await h.say(long('HISTORY'));
      const last = lastRow(h);
      if (untimed) withoutTimes(h);
      okfy.faults = ['after-refs'];
      writes(h, 'RECORD-ONE', 'notes/a');
      expect(await reviews(h)).toMatchObject({ ok: false, writeOutcome: 'unknown' });
      await settles(h);
      await quiet(h);
      expect([frontier(h), timelinePages(), h.gaps(), h.credited()]).toEqual([0, [], [], []]);
      writes(h, 'RECORD-AGAIN', 'notes/b');
      expect(await reviews(h)).toMatchObject({ ok: true, reviewedThroughSequence: last });
      expect([okfy.writes, h.errors]).toEqual([2, []]);
    }, 60_000);
  }
});

describe('main is behind the state', () => {
  test('a memory folder put back from an older copy: what its lost Reviews had read is an open gap again and gets a Gap Review; a Review that main has does not', async () => {
    const config = { ...FILES, v1GapReview: true };
    let h = await boot(config);
    await h.say('FIRST: a question.');
    writes(h, 'RECORD-ONE', 'notes/a');
    expect(await reviews(h)).toMatchObject({ ok: true });
    const kept = lastRow(h);
    copy('bundle', 'copied');
    await h.say(long('SECOND', 20_000));
    writes(h, 'RECORD-TWO', 'notes/b', 'core/added');
    expect(await reviews(h)).toMatchObject({ ok: true });
    const lost = lastRow(h);
    await h.say('THIRD: the window has moved.');
    expect(h.strategy.getState().activeGeneration.gen).toBe(2);
    await h.stop();
    copy('copied', 'bundle');

    h = await boot(config);
    readsAgain(h);
    await until(() => h.gaps().length > 0, 'the lost stretch is open again');
    expect(h.gaps()).toMatchObject([{ fromSequence: h.row('SECOND').sequence, throughSequence: lost, cause: 'memory-restored' }]);
    await until(() => h.credited().some(e => e.late), 'its Gap Review was credited', () => { later(1_000); });
    await quiet(h);
    expect(h.credited().map(e => [e.throughSequence, e.late?.gap !== undefined])).toEqual([[kept, false], [lost, false], [lost, true]]);
    expect([frontier(h), h.gaps().length, h.held()]).toEqual([lost, 1, false]);
    expect(git(['ls-tree', '-r', '--name-only', 'main', 'notes/']).split('\n').map(f => f.replace(/.*-(\w+)-\w+\.md$/, '$1')).sort()).toEqual(['gap', 'manual', 'notes/a.md']);
    // The core the folder has now is the next generation, and Reviews go on writing.
    await h.say('FOURTH: go on.');
    writes(h, 'RECORD-THREE', 'notes/c');
    expect(await reviews(h)).toMatchObject({ ok: true });
    await h.say('FIFTH: the next window.');
    expect(h.strategy.getState().activeFiles.map(f => f.relativePath)).toEqual(['core/standing.md']);
    expect(h.errors).toEqual([]);
    // A start later nothing more is opened.
    await h.stop();
    h = await boot(config);
    await quiet(h);
    expect([h.gaps().length, h.held()]).toEqual([1, false]);
  }, 90_000);

  test('the owner drops the last Review from main: writes go on from what main has and that stretch is open again; with main back it is credited from its page', async () => {
    const h = await boot(FILES);
    await h.say('FIRST: a question.');
    writes(h, 'RECORD-ONE', 'notes/a');
    expect(await reviews(h)).toMatchObject({ ok: true });
    await h.say('SECOND: another.');
    writes(h, 'RECORD-TWO', 'notes/b');
    expect(await reviews(h)).toMatchObject({ ok: true });
    const [last, tip] = [lastRow(h), git(['rev-parse', 'main'])];
    await looks(h);
    git(['reset', '-q', '--hard', 'HEAD~1']);
    const gone = { fromSequence: h.row('SECOND').sequence, throughSequence: last, cause: 'memory-restored' };
    await h.say('THIRD: go on.');
    writes(h, 'RECORD-THREE', 'notes/c');
    const third = await reviews(h);
    expect(third).toMatchObject({ ok: true });
    expect([h.held(), h.gaps(), frontier(h)]).toMatchObject([false, [gone], lastRow(h)]);
    expect(git(['ls-tree', '--name-only', 'main', 'notes/'])).not.toContain('notes/b.md');

    // Main as it was: the third Review is what is lost now, and the second is there again.
    await looks(h);
    git(['reset', '-q', '--hard', tip]);
    await looks(h);
    expect(h.gaps()).toMatchObject([gone, { fromSequence: h.row('THIRD').sequence }]);
    expect(h.credited().at(-1)).toMatchObject({ fromSequence: gone.fromSequence, throughSequence: last, handoff: expect.stringContaining('RECORD-TWO'), late: { settled: true } });
    writes(h, 'RECORD-FOUR', 'notes/d');
    await h.say('FOURTH: go on.');
    expect(await reviews(h)).toMatchObject({ ok: true });
    expect([h.held(), h.errors]).toEqual([false, []]);
  }, 60_000);

  test('main and the Chronicle both go back, and OKFy\'s epoch names a publication neither knows: it is this conversation\'s, so writes go on', async () => {
    let h = await boot(FILES);
    await h.say('FIRST: a question.');
    writes(h, 'RECORD-ONE', 'notes/a');
    expect(await reviews(h)).toMatchObject({ ok: true });
    const kept = git(['rev-parse', 'main']);
    await h.stop();
    copy('store', 'copied');
    h = await boot(FILES);
    await h.say('SECOND: another one.');
    writes(h, 'RECORD-TWO', 'notes/b');
    expect(await reviews(h)).toMatchObject({ ok: true });
    await h.stop();
    copy('copied', 'store');
    git(['reset', '-q', '--hard', kept]);

    h = await boot(FILES);
    await looks(h);
    expect(h.held()).toBe(false);
    await h.say('THIRD: go on.');
    writes(h, 'RECORD-THREE', 'notes/c');
    expect(await reviews(h)).toMatchObject({ ok: true });
    expect([git(['rev-parse', 'main^']), h.errors]).toEqual([kept, []]);
  }, 90_000);

  test('a history squashed into one commit that keeps the pages has lost no Review', async () => {
    const h = await boot(FILES);
    await h.say('FIRST: a question.');
    writes(h, 'RECORD-ONE', 'notes/a', 'core/added');
    expect(await reviews(h)).toMatchObject({ ok: true });
    await looks(h);
    git(['reset', '-q', '--soft', git(['rev-list', '--max-parents=0', 'main'])]);
    git(['commit', '-q', '--amend', '-m', 'All in one']);
    await h.say('SECOND: another.');
    writes(h, 'RECORD-TWO', 'notes/b');
    expect(await reviews(h)).toMatchObject({ ok: true });
    expect([h.gaps(), h.credited().length, commits(), h.held(), h.errors]).toEqual([[], 2, 2, false, []]);
  }, 60_000);
});
