// gitPublication: a whole Review plan as one publication (publication-plan.ts, publishReviewPlan), its negative controls, and
// what a lost child or Host leaves. The OKFy child is scripted and fictional (fixtures/okfy-plan-stdio.py); the Host's code,
// the Chronicle store, the stdio connection and the Git bundle are real. It proves the Host's side of the contract only.
import { PROGRAMS, PYTHON } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { memoryReviewWire } from './fixtures/hold-wire.js';
import { digest, OkfyWriteRefusedError } from '../extensions/bundle-memory/okfy.js';
import { planRequestSha256, publicationRecordType, type PublicationIntent } from '../extensions/bundle-memory/publication-journal.js';
import { shownLocks } from '../extensions/bundle-memory/publication-link.js';
import type { ConfirmedReviewWrite } from '../extensions/bundle-memory/review-runner.js';
import { create, page, provision, startHost, update, type PlanHost, type World } from './fixtures/publication-plan-host.js';

let w: World;
const hosts: PlanHost[] = [];
const start = async (over?: Parameters<typeof startHost>[1]) => { const h = await startHost(w, over); hosts.push(h); return h; };
const called = (name: string) => w.calls().filter(c => c.call === name).length;
const asked = (command: string) => w.calls().filter(c => c.host === `okfy/publication-${command}`);
const move = (from: string, to: string): ConfirmedReviewWrite => ({ path: from, mode: 'move', content: '', base: w.sha(from), destination: to });
const remove = (path: string, replacedBy?: string): ConfirmedReviewWrite => ({ path, mode: 'delete', content: '', base: w.sha(path), ...(replacedBy ? { replacedBy } : {}) });

beforeEach(() => { w = provision(realpathSync(mkdtempSync(join(tmpdir(), 'bm-plan-')))); });
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop();
  rmSync(w.root, { recursive: true, force: true });
});

/** Nothing of the plan is there: no commit, file, hold or open attempt; and the next Review writes. */
async function expectNothing(h: PlanHost, at: string) {
  await h.look();
  expect([w.head(), h.held(), h.plan(), h.journal.outstanding()]).toEqual([at, false, null, []]);
  expect(w.git('status', '--porcelain')).toBe('');
  expect(h.attempts().every(a => a.withdrawn && a.intent === null)).toBe(true);
  w.faults();
  expect(await h.review([create('notes/next', 'Next.')])).toMatchObject({ ok: true, gitCommit: w.head() });
  expect(w.git('rev-parse', 'main^')).toBe(at);
}

describe('one plan, one publication', () => {
  test('writes, a move and a delete that rest on each other, a page changed twice, and core: one commit, one attempt, nothing live before', async () => {
    const h = await start();
    const old = w.head();
    let seen: unknown;
    const outcome = await h.review([
      create('notes/list', 'It names notes/tea.'), move('notes/tea', 'notes/drinks'), remove('notes/draft', 'notes/list'),
      update(w, 'core/standing', 'A changed fictional team.'), create('core/third', 'A third fact.'),
    ], { revalidateAtDispatch: () => {
      seen = [w.head() === old, w.exists('notes/list'), w.exists('notes/tea'), w.text('core/standing').includes('changed'), h.attempts().length, h.plan()!.ops.map(op => op.status)];
      return { ok: true };
    } });
    // Asked while OKFy waits with the finished commit: all is as before, and no attempt is open yet.
    expect(seen).toEqual([true, false, true, false, 0, Array(5).fill('planned')]);
    const commit = w.head();
    expect(w.commits()).toBe(2);
    expect(outcome).toMatchObject({ ok: true, gitCommit: commit,
      confirmedWrites: { notesCreated: 1, notesUpdated: 0, notesMoved: 1, notesDeleted: 1, coreCreated: 1, coreUpdated: 1 },
      confirmedPaths: [{ path: 'notes/list' }, { path: 'notes/drinks', from: 'notes/tea' }, { path: 'notes/draft' }, { path: 'core/standing' }, { path: 'core/third' }].map(p => ({ ...p, commit })) });
    // The page the move rewrote after it was written: its last version, not the one of its own step.
    expect(w.text('notes/list')).toContain('It names notes/drinks.');
    expect(outcome.ok && outcome.pendingGeneration!.sharedNote).toEqual({ id: 'notes/list', sha256: w.sha('notes/list') });
    expect(h.attempts()).toMatchObject([{ operationId: h.plan()!.planId, intent: { version: 2, old, new: commit, phase: 'settled' } }]);
    expect(h.attempts()).toHaveLength(1);
    expect([asked('ready').length, asked('record').length, called('okfy_plan_begin'), called('okfy_plan_publish')]).toEqual([1, 2, 1, 1]);
    // What the store keeps has no page text, and a Host that finds this record proves every step from the commit alone.
    expect(JSON.stringify([h.attempts(), h.plan()])).not.toContain('fictional');
    await h.stop();
    const again = await start();
    await again.look();
    expect([again.held(), again.plan(), again.strategy.getReviewedThroughSequence()]).toEqual([false, null, 0]);
    expect(again.strategy.getState().pendingGeneration).toMatchObject({ gitCommit: commit });
    expect(called('okfy_plan_publish')).toBe(1);
  }, 30_000);

  test('a step without effect is in the plan and in no count; a plan of only such steps is no publication and no hold', async () => {
    const h = await start();
    const same: ConfirmedReviewWrite = { path: 'notes/plain', mode: 'update', base: w.sha('notes/plain'), content: w.text('notes/plain') };
    const outcome = await h.review([same, create('notes/new', 'New.')]);
    expect(outcome).toMatchObject({ ok: true, confirmedWrites: { notesCreated: 1, notesUpdated: 0 }, confirmedPaths: [{ path: 'notes/new' }] });
    expect(outcome.ok && outcome.confirmedPaths).toHaveLength(1);
    expect(w.calls().find(c => c.call === 'okfy_plan_publish')!.steps).toHaveLength(2);
    h.strategy['saveReviewWriteJournal'](null);
    const [at, ready] = [w.head(), asked('ready').length];
    expect(await h.review([same])).toMatchObject({ ok: true, gitCommit: null, pendingGeneration: null, confirmedWrites: { notesUpdated: 0 } });
    expect([w.head(), asked('ready').length, h.attempts().length, h.plan(), h.held()]).toEqual([at, ready, 1, null, false]);
  }, 30_000);

  test('a write of its own is refused on this connection, and an adapter that lacks a part of the contract gets nothing', async () => {
    const h = await start();
    const { reviewMemory } = h.coordinator;
    for (const run of [() => reviewMemory!.write('notes/x', page('X'), 'absent', []), () => reviewMemory!.remove!('notes/tea', { 'notes/tea': w.sha('notes/tea') }, crypto.randomUUID())]) {
      expect(await run().catch(e => e)).toBeInstanceOf(OkfyWriteRefusedError);
    }
    await h.stop();
    // The last is an OKFy from before `watch`, which would answer no page of core/.
    for (const env of [{ WITHOUT: 'okfy_plan_begin' }, { WITHOUT: 'okfy_plan_publish' }, { WITHOUT: 'okfy_publication_status' }, { NO_WATCH: '1' }] as Array<Record<string, string>>) {
      const bare = await start({ env });
      expect(await bare.review([create('notes/x', 'X.')])).toMatchObject({ ok: false });
      await bare.look();
      expect(bare.coordinator.getUnreconciledWrite()).toMatchObject({ publication: 'adapter-unsupported' });
      await bare.stop();
    }
    expect([called('okfy_plan_begin'), called('okfy_write'), called('okfy_reorganize'), w.commits()]).toEqual([0, 0, 0, 1]);
  }, 30_000);
});

describe('nothing published', () => {
  const plan = () => [create('notes/a', 'A.'), update(w, 'core/standing', 'Changed.')];
  // attempts: how many the plan opened. Every one of these must leave nothing.
  for (const [fault, attempts] of [
    ['begin-core', 0], ['step-refused', 0], ['step-dies', 0], ['step-core-lie', 0], ['step-replayed', 0], ['step-committed', 0],
    ['uncertain', 0], ['ready-old', 0], ['ready-ref', 0], ['ready-steps', 0], ['ready-core', 0], ['ready-request', 0], ['ready-plan', 0], ['ready-extra', 0],
    ['die-before-ready', 0], ['ready-twice', 1], ['die-after-ready', 1], ['refuse-after-ready', 1], ['intent-new', 1], ['intent-v1', 1], ['intent-request', 1],
  ] as const) {
    test(`${fault}: no commit, credit or hold, and the next Review writes`, async () => {
      const h = await start();
      const at = w.head();
      w.faults(fault);
      expect(await h.review(plan())).not.toMatchObject({ ok: true });
      expect([w.head(), h.held(), h.plan(), h.attempts().length]).toEqual([at, false, null, attempts]);
      await expectNothing(h, at);
    }, 30_000);
  }

  test('withdrawn while OKFy waits, or between two steps: no attempt, and it is told as withdrawn', async () => {
    const h = await start();
    const at = w.head();
    const no = { ok: false, reason: 'the resident goes first', withdrawn: true, code: 'ordinary-priority' } as const;
    expect(await h.review(plan(), { revalidateAtDispatch: () => no })).toMatchObject({ ok: false, withdrawn: true, revalidationCode: 'ordinary-priority' });
    expect(asked('ready').map(c => c.answer)).toEqual([null]);
    expect(await h.review(plan(), { revalidateBeforeWrite: () => no })).toMatchObject({ ok: false, withdrawn: true });
    expect([called('okfy_plan_publish'), called('okfy_plan_discard'), h.attempts().length]).toEqual([1, 1, 0]);
    await expectNothing(h, at);
  }, 30_000);

  test('a call given up before `ready` came gets no attempt afterwards', async () => {
    const h = await start({ timeoutMs: 1_200 });
    const at = w.head();
    w.faults('stall-before-ready');
    expect(await h.review(plan())).toMatchObject({ ok: false });
    for (let i = 0; i < 100 && asked('ready').length === 0; i++) await Bun.sleep(50);
    expect(asked('ready').map(c => c.answer)).toEqual([null]);
    expect(h.attempts()).toEqual([]);
    await expectNothing(h, at);
  }, 30_000);

  test('the record of the attempt cannot be saved: it is withdrawn before OKFy has it', async () => {
    const h = await start();
    const at = w.head();
    let saves = 0;
    const save = (h.strategy as unknown as { saveReviewWriteJournal(j: unknown): void });
    expect(await h.review(plan(), { writeJournal: { save: j => { if (++saves === 2) throw new Error('fixture: disk'); save.saveReviewWriteJournal(j); } } })).toMatchObject({ ok: false });
    expect(h.attempts()).toMatchObject([{ withdrawn: true, intent: null }]);
    await expectNothing(h, at);
  }, 30_000);

  test('main moved, or the live core did, while the plan was staged: refused, and nothing of the other change is touched', async () => {
    const h = await start();
    const commit = () => { writeFileSync(join(w.bundle, 'notes/plain.md'), page('Somebody else.')); w.git('commit', '-qam', 'Another writer'); };
    expect(await h.review(plan(), { revalidateBeforeWrite: () => { commit(); return { ok: true }; }, revalidateAtDispatch: () => ({ ok: true }) })).toMatchObject({ ok: false });
    expect([w.git('log', '-1', '--format=%s'), asked('ready').length, h.attempts().length, h.held()]).toEqual(['Another writer', 0, 0, false]);
    const core = w.text('core/second');
    const draft = () => { writeFileSync(join(w.bundle, 'core/second.md'), page('A draft.')); return { ok: true as const }; };
    // After OKFy's own look: the Host reads the live core once more before it opens the attempt.
    expect(await h.review(plan(), { revalidateBeforeWrite: () => ({ ok: true }), revalidateAtDispatch: draft })).toMatchObject({ ok: false });
    expect([w.text('core/second'), h.attempts().length, h.held()]).toEqual([page('A draft.'), 0, false]);
    writeFileSync(join(w.bundle, 'core/second.md'), core);
    await expectNothing(h, w.head());
  }, 30_000);

  test('a ledger only its owner can settle: the plan is given up unsent, and Review stops with that reason until it is gone', async () => {
    const h = await start();
    const at = w.head();
    const forge = () => appendFileSync(join(w.bundle, 'meta/memory.jsonl'), '{"event": "forged"}\n');
    // Met while the plan is staged, by the look ahead of its publication.
    expect(await h.review(plan(), { revalidateBeforeWrite: () => { forge(); return { ok: true }; } })).toMatchObject({ ok: false });
    expect([called('okfy_plan_begin'), called('okfy_plan_publish'), called('okfy_plan_discard'), h.plan()]).toEqual([1, 0, 1, null]);
    // Met before: no plan is begun, and nobody asks for an attempt.
    expect(await h.review(plan())).toMatchObject({ ok: false, reason: expect.stringContaining('(ledger-invalid); nothing was sent') });
    expect([called('okfy_plan_begin'), asked('ready').length, h.attempts(), h.plan()]).toEqual([1, 0, [], null]);
    await h.look();
    expect(h.coordinator.getUnreconciledWrite()).toMatchObject({ publication: 'ledger-invalid' });
    writeFileSync(join(w.bundle, 'meta/memory.jsonl'), '');
    await expectNothing(h, at);
  }, 30_000);
});

describe('announced, then interrupted', () => {
  for (const [fault, lands] of [['before-refs', false], ['after-refs', true], ['before-outcome', true], ['lose-answer', true], ['answer-uncertain', true]] as const) {
    for (const restart of [false, true]) {
      test(`${fault}, ${restart ? 'cold' : 'same Host'}: ${lands ? 'the whole plan landed once' : 'fenced'}; settled with no operator, no replay, no credit`, async () => {
        let h = await start();
        const at = w.head();
        w.faults(fault);
        expect(await h.review([create('notes/a', 'A.'), update(w, 'core/standing', 'Changed.')])).toMatchObject({ ok: false, writeOutcome: 'unknown' });
        expect(h.held()).toBe(true);
        if (restart) { await h.stop(); h = await start(); }
        await h.look();
        expect([h.held(), h.plan(), h.journal.held(), called('okfy_plan_publish')]).toEqual([false, null, [], 1]);
        expect([w.commits(), w.exists('notes/a'), w.text('core/standing').includes('Changed')]).toEqual([lands ? 2 : 1, lands, lands]);
        expect(h.attempts()).toMatchObject([{ intent: { outcome: lands ? 'published' : 'not-published' } }]);
        const state = h.strategy.getState();
        expect(state.reviewedThroughSequence).toBe(0);
        // Landed core is staged for a later generation; that is no credit.
        if (lands) expect(state.pendingGeneration).toMatchObject({ gitCommit: w.head() });
        else expect([state.pendingGeneration, w.head()]).toEqual([null, at]);
        expect(await h.review([create('notes/next', 'Next.')])).toMatchObject({ ok: true });
      }, 30_000);
    }
  }

  test('a leftover Git lock is named in the notice and in the hold, never removed; once its owner took it away the plan is settled', async () => {
    const h = await start();
    w.faults('after-refs');
    await h.review([create('notes/a', 'A.')]);
    const lock = join(w.bundle, '.git/index.lock');
    writeFileSync(lock, '');
    await h.look();
    const { attempt } = h.attempts()[0]!;
    expect(h.strategy.describeReviewWriteHold()!.publication).toEqual({ attempt, phase: 'intent', evidence: 'uncertain', locks: ['index.lock'] });
    expect(h.notices.at(-1)).toContain('Git lock files are left: index.lock; only their owner may remove them');
    expect(await memoryReviewWire(h.strategy)).toMatchObject({ readable: true, publication: { locks: ['index.lock'], evidence: 'uncertain' } });
    const told = h.notices.length;
    await h.look();
    expect([h.notices.length, existsSync(lock)]).toEqual([told, true]);
    // The recovery did not name it: the read-only status is asked.
    w.faults('locks-in-status');
    await h.look();
    expect(called('okfy_publication_status')).toBeGreaterThan(0);
    expect(h.strategy.describeReviewWriteHold()!.publication!.locks).toEqual(['index.lock']);
    rmSync(lock);
    await h.look();
    expect([h.held(), h.journal.held(), w.commits()]).toEqual([false, [], 2]);
  }, 30_000);

  test('mixed evidence is shown as such while something else stands in the way, then closed as unclear, with no credit; a core page in it stays held', async () => {
    for (const core of [false, true]) {
      const h = await start();
      const second = w.text('core/second');
      w.faults('before-refs');
      await h.review([core ? update(w, 'core/standing', 'Changed.') : create('notes/a', 'A.')]);
      const { attempt, intent } = h.attempts().at(-1)!;
      // The branch alone gets the commit, by hand: the epoch does not say so. Beside it a core draft nobody committed.
      w.git('update-ref', 'refs/heads/main', intent!.new);
      w.git('reset', '-q', '--hard');
      writeFileSync(join(w.bundle, 'core/second.md'), page('A draft.'));
      await h.look();
      expect(h.strategy.describeReviewWriteHold()!.publication).toMatchObject({ attempt, evidence: 'mixed', contradiction: 'commit-without-epoch' });
      writeFileSync(join(w.bundle, 'core/second.md'), second);
      await h.look();
      expect([h.journal.get(attempt)!.unclear, h.held()]).toEqual(core ? [undefined, true] : ['commit-without-epoch', false]);
      expect([h.strategy.getState().pendingGeneration, h.strategy.getReviewedThroughSequence()]).toEqual([null, 0]);
      await h.stop();
    }
  }, 30_000);

  const both = () => [create('notes/a', 'A.'), update(w, 'core/standing', 'Changed.')];
  const uncredited = (h: PlanHost) => {
    const { pendingGeneration, reviewedThroughSequence, v1Gaps, v1Timeline } = h.strategy.getState();
    expect([h.held(), h.plan()?.blockedReason, w.commits(), called('okfy_plan_publish')]).toEqual([true, 'credit-not-finalized', 2, 1]);
    expect([pendingGeneration, reviewedThroughSequence, v1Gaps, v1Timeline]).toEqual([null, 0, undefined, undefined]);
  };
  const restore = () => w.git('checkout', '-q', 'HEAD', '--', 'core');

  for (const restart of ['never', 'while the core is another one', 'once it is back'] as const) {
    test(`settled, and the live core is another one (restart: ${restart}): held until exactly the published core is back, then lifted with no credit and no replay`, async () => {
      let h = await start();
      const again = async () => { await h.stop(); h = await start(); };
      w.faults('core-drifts');
      expect(await h.review(both())).toMatchObject({ ok: false, writeOutcome: 'unknown' });
      const commit = w.head();
      const drifted = w.git('status', '--porcelain');
      expect(drifted).toMatch(/^M core\/\S+$/);
      expect(h.plan()!.ops.map(op => [op.status, op.commit, op.versionSha256])).toEqual([
        ['confirmed', commit, w.sha('notes/a')], ['confirmed', commit, digest(`${w.git('show', 'HEAD:core/standing.md')}\n`)]]);
      if (restart === 'while the core is another one') await again();
      for (let i = 0; i < 3; i++) await h.look();
      uncredited(h);
      // Whatever is there was not touched.
      expect([w.head(), w.git('status', '--porcelain')]).toEqual([commit, drifted]);
      restore();
      if (restart === 'once it is back') await again();
      const recovers = called('okfy_publication_recover');
      await h.look();
      expect([h.held(), h.plan(), h.journal.held(), w.head(), w.git('status', '--porcelain')]).toEqual([false, null, [], commit, '']);
      expect(called('okfy_publication_recover')).toBe(recovers);
      const { reviewedThroughSequence, activeGeneration, pendingGeneration, v1Gaps, v1Timeline } = h.strategy.getState();
      expect([reviewedThroughSequence, activeGeneration.gen, v1Gaps, v1Timeline]).toEqual([0, 0, undefined, undefined]);
      // As for any landed core: staged for the next rollover, from the frontier before.
      expect(pendingGeneration).toMatchObject({ gen: 1, gitCommit: commit, reviewedThroughSequence: 0, provenance: [], coreSha256: h.coordinator.confirmedDiskCore().sha256 });
      // An independent write goes on top, once, and leaves what was published as it is.
      expect(await h.review([create('notes/next', 'Next.')])).toMatchObject({ ok: true, gitCommit: w.head() });
      expect([w.git('rev-parse', 'main^'), w.commits(), h.attempts().length, called('okfy_plan_publish')]).toEqual([commit, 3, 2, 2]);
      expect(w.git('diff', '--name-only', commit, 'main').split('\n')).toEqual(['log.md', 'meta/memory.jsonl', 'notes/next.md']);
      expect([w.text('core/standing').includes('Changed.'), w.text('notes/a').includes('A.')]).toEqual([true, true]);
    }, 30_000);
  }

  test('a move, a delete and a step without effect beside the other core: their receipts are read back, and the hold ends the same way', async () => {
    let h = await start();
    w.faults('core-drifts');
    const same: ConfirmedReviewWrite = { path: 'notes/plain', mode: 'update', base: w.sha('notes/plain'), content: w.text('notes/plain') };
    await h.review([same, create('notes/list', 'It names notes/tea.'), move('notes/tea', 'notes/drinks'), remove('notes/draft', 'notes/list')]);
    uncredited(h);
    await h.stop();
    h = await start();
    expect(h.plan()!.ops.map(op => op.versionSha256)).toEqual([w.sha('notes/plain'), w.sha('notes/list'), 'absent', 'absent']);
    await h.look();
    uncredited(h);
    restore();
    await h.look();
    // No core page was in the plan: nothing is staged.
    expect([h.held(), h.plan(), h.strategy.getState().pendingGeneration, h.strategy.getReviewedThroughSequence()]).toEqual([false, null, null, 0]);
    expect(await h.review([create('notes/next', 'Next.')])).toMatchObject({ ok: true });
  }, 30_000);

  test('not lifted while anything else is not as published: another core committed, a page of the plan edited, a stray core page, the commit off main', async () => {
    const h = await start();
    w.faults('core-drifts');
    await h.review(both());
    const commit = w.head();
    const kept = async () => {
      const [at, status] = [w.head(), w.git('status', '--porcelain')];
      await h.look();
      expect([h.held(), h.plan()!.blockedReason, h.strategy.getState().pendingGeneration, h.strategy.getReviewedThroughSequence()]).toEqual([true, 'credit-not-finalized', null, 0]);
      expect([w.head(), w.git('status', '--porcelain'), called('okfy_plan_publish')]).toEqual([at, status, 1]);
    };
    // The clean tree is not enough: the owner committed that other core.
    w.git('commit', '-qam', 'Another core');
    await kept();
    w.git('reset', '-q', '--hard', commit);
    writeFileSync(join(w.bundle, 'notes/a.md'), page('Edited since.'));
    await kept();
    w.git('checkout', '-q', 'HEAD', '--', 'notes');
    writeFileSync(join(w.bundle, 'core/stray.md'), page('A stray fact.'));
    await kept();
    rmSync(join(w.bundle, 'core/stray.md'));
    w.git('reset', '-q', '--hard', 'main^');
    await kept();
    w.git('reset', '-q', '--hard', commit);
    await h.look();
    expect([h.held(), h.plan(), h.strategy.getReviewedThroughSequence()]).toEqual([false, null, 0]);
  }, 30_000);

  // `spoil`: what the record says instead, over a bundle that is exactly as published.
  for (const [what, spoil] of [
    ['the answer named another commit', null],
    ['the credit was refused after the core was checked', 'credit'],
    ['one operation has no receipt', 'receipt'],
    ['a receipt names another commit', 'commit'],
  ] as const) {
    test(`${what}: the Host proves from the one commit that the plan landed, and lifts the stop with no credit and no replay`, async () => {
      let h = await start();
      const inner = () => h.strategy as unknown as { saveReviewWriteJournal(j: unknown): void; blockReviewWriteJournal(cause: string): boolean };
      w.faults(spoil === null ? 'wrong-commit' : spoil === 'credit' ? null : 'core-drifts');
      expect(await h.review(both())).toMatchObject({ ok: spoil === 'credit' });
      restore();
      if (spoil === 'credit') {
        // As the strategy does when its own check before the credit fails.
        expect(inner().blockReviewWriteJournal('credit-not-finalized')).toBe(true);
      } else if (spoil !== null) {
        const plan = structuredClone(h.plan()!);
        const op = plan.ops[1]!;
        if (spoil === 'commit') op.commit = 'f'.repeat(40);
        else { op.status = 'uncertain'; delete op.commit; delete op.versionSha256; }
        inner().saveReviewWriteJournal(plan);
      }
      expect(w.git('status', '--porcelain')).toBe('');
      await h.stop();
      h = await start();
      await h.look();
      // The core the plan published is staged.
      expect([h.held(), h.plan(), h.strategy.getState().pendingGeneration?.gitCommit]).toEqual([false, null, w.head()]);
      expect([w.commits(), called('okfy_plan_publish')]).toEqual([2, 1]);
      if (spoil !== 'credit') expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    }, 30_000);
  }

  test('an epoch that says published for a commit the owner took off main: shown as mixed, held, and nothing is credited or moved', async () => {
    const h = await start();
    const at = w.head();
    w.faults('after-refs');
    await h.review([create('notes/a', 'A.')]);
    w.git('update-ref', 'refs/heads/main', at);
    await h.look();
    expect(h.strategy.describeReviewWriteHold()!.publication).toEqual({ attempt: h.attempts()[0]!.attempt, phase: 'intent', evidence: 'mixed', locks: [] });
    expect([h.held(), w.head(), w.exists('notes/a'), h.journal.outstanding().length]).toEqual([true, at, false, 1]);
  }, 30_000);

  test('an open intent of the experimental version 1: said as that, never sent to OKFy, not converted, and no Review starts', async () => {
    const path = join(w.root, 'store');
    const store = JsStore.create({ path });
    const [attempt, operationId] = [crypto.randomUUID(), crypto.randomUUID()];
    const sha256 = 'a'.repeat(64);
    const intent: PublicationIntent = { version: 1, attempt, operation_id: operationId, request: sha256, ref: 'refs/heads/main', old: w.head(), new: '2'.repeat(40),
      epoch: { old: '0'.repeat(40), new: '3'.repeat(40) }, memory: { length: 0, sha256 }, log: { length: 0, sha256 }, plan: sha256, phase: 'intent', outcome: 'unknown' };
    for (const record of [{ kind: 'open', attempt, operationId }, { kind: 'intent', intent }]) store.appendJson(publicationRecordType('plan'), record);
    store.sync();
    store.close();
    const h = await start();
    await h.look();
    expect([h.held(), h.journal.get(attempt)!.intent, h.journal.outstanding().length]).toEqual([true, intent, 1]);
    expect(h.notices.filter(n => n.startsWith('bundle-publication-held:'))).toEqual([expect.stringContaining(`Attempt ${attempt}: it was announced by an older experimental version`)]);
    expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: false, reason: expect.stringContaining('older experimental version') });
    expect(['okfy_publication_recover', 'okfy_publication_status', 'okfy_plan_begin'].map(called)).toEqual([0, 0, 0]);
  }, 30_000);

  test('a commit OKFy claims without having asked for an attempt is not believed and not lifted', async () => {
    const h = await start();
    w.faults('claims-commit');
    expect(await h.review([create('notes/a', 'A.')])).toMatchObject({ ok: false, writeOutcome: 'unknown' });
    await h.look();
    expect([h.held(), h.attempts(), h.plan()!.ops[0]!.status]).toEqual([true, [], 'uncertain']);
  }, 30_000);
});

describe('a Host that is killed', () => {
  // staging: between two steps. waiting: OKFy has the commit and has not asked. attempt: it is on disk, the plan's record of it is not.
  for (const point of ['staging', 'waiting', 'attempt', 'attempt-saved', 'announced'] as const) {
    test(`${point}: the old memory stands, no foreign writer is left to an operator, and the next Review writes`, async () => {
      const at = w.head();
      if (point === 'waiting') w.faults('wait-at-ready');
      if (point === 'announced') w.faults('before-refs');
      const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', join(import.meta.dir, 'fixtures/publication-plan-host.ts'), w.root, point],
        { env: { ...PROGRAMS, HOME: w.root, TMPDIR: w.root }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
      if (point === 'waiting') {
        for (let i = 0; i < 400 && !w.calls().some(c => c.waiting); i++) await Bun.sleep(25);
        child.kill('SIGKILL');
      }
      await child.exited;
      expect([child.signalCode, w.head()]).toEqual(['SIGKILL', at]);
      const h = await start();
      const attempts = h.attempts().length;
      expect(attempts).toBe(point === 'staging' || point === 'waiting' ? 0 : 1);
      await h.look();
      expect([h.held(), h.plan(), h.journal.held(), w.head()]).toEqual([false, null, [], at]);
      expect(h.notices.join('\n')).not.toContain('writer-foreign');
      expect(w.exists('notes/lost')).toBe(false);
      w.faults();
      expect(await h.review([create('notes/next', 'Next.')])).toMatchObject({ ok: true });
      expect([w.commits(), h.attempts().length]).toEqual([2, attempts + 1]);
    }, 30_000);
  }

  test('after the refs moved, with proposals pending: the next Host settles it by itself, keeps the proposals, and an independent plan publishes', async () => {
    const row = `${JSON.stringify({ event: 'proposal', id: 'fictional' })}\n`;
    appendFileSync(join(w.bundle, 'meta/memory.jsonl'), row);
    w.faults('after-refs');
    const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', join(import.meta.dir, 'fixtures/publication-plan-host.ts'), w.root, 'announced'],
      { env: { ...PROGRAMS, HOME: w.root, TMPDIR: w.root }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    await child.exited;
    const landed = w.head();
    expect([child.signalCode, w.commits(), w.exists('notes/lost')]).toEqual(['SIGKILL', 2, false]);
    const before = w.calls().length;
    const h = await start();
    // As the module does when it has opened the client; no operator and no Review.
    await h.coordinator.releasePublications!();
    expect([h.held(), h.plan(), h.journal.held(), w.exists('notes/lost'), w.head()]).toEqual([false, null, [], true, landed]);
    expect(h.strategy.getState().pendingGeneration).toMatchObject({ gitCommit: landed });
    // The settlement of the publication first, then the look at the ledger; never the plan again.
    const calls = w.calls().slice(before).map(c => c.call as string).filter(name => name?.startsWith('okfy_p'));
    expect(calls[0]).toBe('okfy_publication_recover');
    expect(calls.lastIndexOf('okfy_publication_recover')).toBeLessThan(calls.indexOf('okfy_publication_reconcile'));
    expect(calls).not.toContain('okfy_plan_begin');
    w.faults();
    expect(await h.review([create('notes/next', 'Next.')])).toMatchObject({ ok: true, gitCommit: w.head() });
    expect([w.commits(), w.git('rev-parse', 'main^'), w.exists('notes/next')]).toEqual([3, landed, true]);
    // Pending still, once, after the rows of both plans.
    const ledger = readFileSync(join(w.bundle, 'meta/memory.jsonl'), 'utf8');
    expect([ledger.endsWith(row), ledger.split(row).length]).toEqual([true, 2]);
    expect(w.git('show', 'main:meta/memory.jsonl')).not.toContain('fictional');
  }, 30_000);
});

describe('a stop is told as durable only where its record is', () => {
  const writes = () => [create('notes/a', 'A.')];
  test('saved, not saved, and with no journal at all', async () => {
    const h = await start();
    const inner = h.strategy as unknown as { saveReviewWriteJournal(j: unknown): void };
    w.faults('after-refs');
    // No journal (a Review that is not native): the stop is this process's alone, and no record is made up for it.
    expect(await h.review(writes(), { writeJournal: undefined })).toMatchObject({ ok: false, writeOutcome: 'unknown', conceptId: 'notes/a' });
    const alone = h.coordinator.getUnreconciledWrite()!;
    expect([alone.durable, alone.cause, h.plan()]).toEqual([undefined, undefined, null]);
    expect(h.notices.at(-1)).toContain('in-memory stop only');
    await h.stop();
    // The publication itself has its attempt in Chronicle, and the next Host settles it.
    const next = await start();
    await next.look();
    expect([next.held(), next.journal.held(), w.exists('notes/a')]).toEqual([false, [], true]);
    await next.stop();
    const at = await start();
    const save = (at.strategy as unknown as typeof inner);
    w.faults('after-refs');
    expect(await at.review([create('notes/b', 'B.')], { writeJournal: { save: (j) => {
      if ((j as { state?: string } | null)?.state === 'blocked') throw new Error('fixture: disk');
      save.saveReviewWriteJournal(j);
    } } })).toMatchObject({ ok: false, writeOutcome: 'unknown' });
    const unsaved = at.coordinator.getUnreconciledWrite()!;
    expect([unsaved.durable, unsaved.cause]).toEqual([undefined, 'uncertain-effect']);
    expect(at.notices.at(-1)).toContain('in-memory stop only');
    await at.look();
    expect(at.held()).toBe(false);
    w.faults('after-refs');
    expect(await at.review([create('notes/c', 'C.')])).toMatchObject({ ok: false, writeOutcome: 'unknown' });
    expect([at.coordinator.getUnreconciledWrite()!.durable, at.plan()!.state, at.plan()!.blockedReason]).toEqual([true, 'blocked', 'uncertain-effect']);
    expect(at.notices.at(-1)).toContain('recorded durably');
  }, 30_000);
});

describe('the private directory of the clones', () => {
  test('one path over restarts, mode 0700, and what is in it is left to OKFy; one that others can enter is not used', async () => {
    const scratch = join(w.root, 'scratch');
    let h = await start();
    expect(statSync(scratch).mode & 0o7777).toBe(0o700);
    mkdirSync(join(scratch, 'okfy-plan-left'));
    await h.stop();
    h = await start();
    expect(readdirSync(scratch)).toContain('okfy-plan-left');
    await h.stop();
    chmodSync(scratch, 0o755);
    await expect(start()).rejects.toThrow('mode 0700');
    expect(statSync(scratch).mode & 0o7777).toBe(0o755);
  }, 30_000);
});

describe('the proof', () => {
  test('the plan\'s request digest is the one Python writes, Unicode and control characters too', () => {
    const pages: Array<[string, string]> = [['notes/é', 'absent'], ['notes/\u{1F600}', 'a'.repeat(64)], ['notes/\uffee', 'b'], ['notes/a"\\\u007f\n\u0001/', 'c'], ['notes/b', '']];
    const requests = ['r2', 'r1', 'ü\u2028'];
    const python = execFileSync(PYTHON, ['-I', '-c', 'import sys,json,hashlib; v=json.loads(sys.stdin.buffer.read()); ' +
      'print(hashlib.sha256(json.dumps(v,sort_keys=True,ensure_ascii=True,separators=(",",":")).encode()).hexdigest())'],
    { input: JSON.stringify({ plan: requests, bases: Object.fromEntries(pages) }), encoding: 'utf8' }).trim();
    expect(planRequestSha256(new Map(pages), requests)).toBe(python);
    expect(planRequestSha256(new Map(pages), [...requests].reverse())).not.toBe(python);
  });

  test('a commit is the plan only with every recorded step, in order, on its bases', async () => {
    const h = await start();
    const same = { path: 'notes/plain', mode: 'update' as const, base: w.sha('notes/plain'), content: w.text('notes/plain') };
    await h.review([same, create('notes/list', 'It names notes/tea.'), move('notes/tea', 'notes/drinks')]);
    const { planId, ops } = h.plan()!;
    const steps = ops.map(op => ({ conceptId: op.conceptId, baseSha256: op.baseSha256, pages: Object.keys(op.bases ?? { [op.conceptId]: '' }), mayBeNoOp: op.mode === 'update' }));
    const read = (over: typeof steps) => h.coordinator.store.committedPlan(w.head(), planId, over);
    const proof = read(steps);
    expect(proof).toMatchObject({ kind: 'committed', steps: [null, expect.any(String), 'absent'] });
    if (proof.kind !== 'committed') throw new Error('unreachable');
    expect(planRequestSha256(proof.bases, proof.requests)).toBe(h.attempts()[0]!.intent!.request);
    const [a, b, c] = steps as [typeof steps[0], typeof steps[0], typeof steps[0]];
    for (const over of [[a, b], [b], [a, c, b], [a, b, { ...c, pages: c.pages.slice(0, 2) }], [a, b, { ...c, baseSha256: 'f'.repeat(64) }],
      [{ ...a, baseSha256: 'f'.repeat(64) }, b, c], [{ ...a, mayBeNoOp: false }, b, c], [a, b, c, { ...a, conceptId: 'notes/other', pages: ['notes/other'], mayBeNoOp: false }]]) {
      expect(read(over).kind).toBe('invalid');
    }
    expect(h.coordinator.store.committedPlan(w.head(), crypto.randomUUID(), steps)).toEqual({ kind: 'none' });
  }, 30_000);

  test('lock names are shown only when they are plain', () => {
    expect(shownLocks(['/home/somebody/bundle/.git/refs/heads/main.lock', 'HEAD.lock', '../x.lock', 'a\nb.lock', 7]))
      .toEqual(['refs/heads/main.lock', 'HEAD.lock', '(name not shown)']);
    expect(shownLocks(undefined)).toEqual([]);
  });
});
