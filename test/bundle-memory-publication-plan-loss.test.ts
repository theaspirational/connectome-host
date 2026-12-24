// A4.6: a Host that is lost (SIGKILL) while it stages ONE Review plan of two pages, or while it waits for the memory ledger
// ahead of its publication. Real Host, AF with its own timer, Chronicle, OKFy's MCP adapter and Git (fixtures/publication-world.ts).
//
// The five losses of the diagnostic aecd6929, which pinned what the Host did when every write of a plan was a commit of its own:
// the first write stayed without the second, and a Host lost in the wait left a write that nobody could settle
// (`writer-foreign`). Over whole plans neither may be: nothing of a lost plan is live, and the next start needs nobody.
//
// How each is reached now. The first page is staged in OKFy's clone when the Host ends (`step-1`); the second was never sent.
// The wait for the ledger is one for the whole plan, after its last step, so no step but the first has a lock ahead of it:
// OKFy takes the lock itself when it opens the plan, and that wait is the sixth case. "The second write" is therefore lost with
// both steps staged, before the lock of the publication.
//
// Runs only with OKFY_PUBLICATION_PYTHON (see there). All data is fictional. No provider, network or credentials.
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HAS_OKFY, HostLost, LEDGER, confirmed, doc, heldCodes, lines, makeWorld, reopens, type Host, type Seen, type World } from './fixtures/publication-world.js';

let w: World;
beforeEach(() => {
  if (!HAS_OKFY) return;
  w = makeWorld();
  w.seed({ 'core/standing': 'The fictional crew meets on Tuesdays.', 'notes/tea': 'Tea.', 'notes/draft': 'Draft.' });
});
afterEach(async () => { if (HAS_OKFY) await w.end(); });

const note = (name: string) => ({ path: `notes/${name}`, content: doc(name, `Fictional ${name}.`) });
const CORE = { path: 'core/standing', content: doc('standing', 'The fictional crew meets on Wednesdays.') };

/** One credited Review, and a Host at rest. */
async function begun() {
  const host = await w.startHost();
  const from = w.tip();
  const before = await w.review(host, 'one', [note('one')]);
  expect(before).toMatchObject({ outcomes: ['credited'], stop: null, outstanding: 0, reviewed: before.last });
  return { host, from, before, were: w.state(), epoch: w.epoch() };
}
type Begun = Awaited<ReturnType<typeof begun>>;

/** Nothing of the plan was published, announced or credited, and no clone of it is taken for memory. */
function untouched({ before, were, epoch }: Begun, seen: Seen) {
  expect(w.state()).toEqual(were);
  expect(w.epoch()).toEqual(epoch);
  expect(seen.attempts).toEqual(before.attempts);
  expect(seen).toMatchObject({ fault: null, paused: false, reviews: 0, reviewed: before.reviewed, gaps: [] });
  expect(confirmed(seen)).toEqual(confirmed(before));
  expect(seen.notices.join('\n') + seen.ops.join('\n')).not.toContain('writer-foreign');
}

/** The next Review, about something else, has the rows of the lost one before it, writes once, and only then they are credited. */
async function goesOn(host: Host, { from, before }: Begun) {
  const seen = await w.review(host, 'five', [note('five')]);
  expect(seen).toMatchObject({ outcomes: ['credited'], reviews: 2, stop: null, planHeld: false, outstanding: 0, gaps: [], reviewed: seen.last });
  expect(seen.reviewed).toBeGreaterThan(before.reviewed);
  for (const request of seen.asked) expect(request).toEqual(expect.arrayContaining(['notes/four', 'notes/five']));
  // One commit a plan, in this order, each by its one settled attempt, with one row for its one page.
  const ops = w.operations(from);
  expect(seen.attempts.map(a => a.operationId)).toEqual(ops);
  expect(new Set(ops).size).toBe(2);
  for (const a of seen.attempts) expect(a).toMatchObject({ withdrawn: false, intent: { version: 2, phase: 'settled', outcome: 'published' } });
  expect(lines(w.git('log', '--reverse', '--first-parent', '--name-only', '--format=', `${from}..master`, '--', 'notes', 'core')).filter(f => f !== ''))
    .toEqual(['notes/one.md', 'notes/five.md']);
  for (const op of ops) expect(lines(w.read(LEDGER).trimEnd()).filter(row => row.includes(op))).toHaveLength(1);
  expect(w.read('core/standing.md')).toBe(doc('standing', 'The fictional crew meets on Tuesdays.'));
  expect([w.git('status', '--porcelain'), w.exists('notes/four.md'), w.exists('notes/rest.md'), w.clones()]).toEqual(['', false, false, []]);
  expect(w.epoch()).toMatchObject({ outcome: 'published', commit: w.tip() });
  w.git('fsck', '--no-dangling');
  await host.stop();
  await reopens(w, seen);
}

const PLANS = [['notes, then notes', [note('four'), note('rest')]], ['core, then notes', [CORE, note('rest')]]] as const;

describe.skipIf(!HAS_OKFY)('a Host lost after the first staged step of a plan, before the second is sent', () => {
  for (const [name, updates] of PLANS) {
    for (const busy of name.startsWith('notes') ? [false, true] : [false]) {
      test(`${name}${busy ? ', the ledger busy at the new start' : ''}: neither is live or committed, no credit, and the next Review reads the rows again and writes once`, async () => {
        const world = await begun();
        // The Host alone is killed; OKFy goes on, finds nobody to answer, and ends with its input.
        w.arm('step-1', 'orphan', world.host.pid);
        await world.host.arm(updates);
        await expect(world.host.say('four').then(() => world.host.reviewed(2))).rejects.toBeInstanceOf(HostLost);
        expect(await world.host.exited).toBe(137);
        expect(await w.hit()).toBe(true);
        const free = busy ? await w.holdLock() : async () => {};
        const host = await w.startHost();
        let seen = host.ready;
        if (busy) {
          seen = await host.until(s => heldCodes(s).length > 0, 10_000);
          expect(heldCodes(seen)).toEqual(['ledger-unknown']);
          // The stop is the ledger's, and there is no plan on record that anybody would have to settle.
          expect(seen).toMatchObject({ planHeld: false, plan: [], outstanding: 0, stop: { publication: 'ledger-unknown' } });
          untouched(world, seen);
          await free();
        }
        // No command but `observe` from here on: the start, or AF's timer, does it.
        seen = await host.settled();
        expect(seen).toMatchObject({ stop: null, planHeld: false, plan: [], outstanding: 0 });
        untouched(world, seen);
        await goesOn(host, world);
      }, 120_000);
    }
  }
});

describe.skipIf(!HAS_OKFY)('a Host lost while it waits for the ledger, before the plan is published', () => {
  for (const [name, updates] of [['the only write', [note('four')]], ['the second write of a plan', [note('four'), note('rest')]]] as const) {
    test(`${name}: nothing sent, live or credited, no foreign writer is left to an operator, and the next Review writes once`, async () => {
      const world = await begun();
      const { host: lost } = world;
      // The Host stands still where it has stored the whole plan, with every step staged, and has not asked for the ledger yet.
      const point = join(w.root, 'point');
      const statuses = updates.map(() => 'planned');
      await lost.arm(updates);
      await lost.send('at', { statuses, act: 'stand', file: point });
      await lost.say('four');
      for (const end = Date.now() + 20_000; !existsSync(point) && Date.now() < end;) await Bun.sleep(10);
      expect(existsSync(point)).toBe(true);
      const free = await w.holdLock();
      writeFileSync(`${point}.go`, '');
      let seen = await lost.until(s => s.ledgerAnswers.length >= 3, 4_000);
      // It is in that wait: asked again and again, each time told of the lock, and no attempt opened.
      expect(seen.ledgerAnswers.length).toBeGreaterThanOrEqual(3);
      expect(new Set(seen.ledgerAnswers)).toEqual(new Set(['unknown: a writer, or a git child that outlived one, still holds the review lock']));
      expect(seen.plan.map(op => [op.conceptId, op.status])).toEqual(updates.map(u => [u.path, 'planned']));
      expect(seen.attempts).toEqual(world.before.attempts);
      expect(w.calls().filter(call => call === 'publish')).toHaveLength(1); // of the Review before
      process.kill(lost.pid, 'SIGKILL');
      expect(await lost.exited).toBe(137);
      await free();

      const host = await w.startHost();
      seen = await host.settled();
      expect(seen).toMatchObject({ stop: null, planHeld: false, plan: [], outstanding: 0 });
      untouched(world, seen);
      await goesOn(host, world);
    }, 120_000);
  }

  test('OKFy itself waits, to open the plan: nothing staged, live or credited, and the next Review writes once', async () => {
    const world = await begun();
    const { host: lost } = world;
    // The look before the Review needs the ledger too, so the lock is taken when OKFy has the call already.
    w.arm('before-begin', 'wait');
    await lost.arm([note('four')]);
    await lost.say('four');
    expect(await w.hit()).toBe(true);
    const free = await w.holdLock();
    w.go();
    await Bun.sleep(1_000);
    expect(await lost.send('observe')).toMatchObject({ outcomes: ['credited'], plan: [], outstanding: 0 });
    expect(w.clones()).toEqual([]);
    process.kill(lost.pid, 'SIGKILL');
    expect(await lost.exited).toBe(137);
    await free();
    const host = await w.startHost();
    const seen = await host.settled();
    expect(seen).toMatchObject({ stop: null, planHeld: false, plan: [], outstanding: 0 });
    untouched(world, seen);
    await goesOn(host, world);
  }, 120_000);
});
