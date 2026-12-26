// A stored memory state with a fault: a side field is rebuilt and the conversation goes on, a fault in what binds the conversation to
// its memory still refuses the start. Real Chronicle store and Git bundle, scripted OKFy child; fictional data, no provider or network.
import './bundle-memory-host.js';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsStore } from '@animalabs/chronicle';
import { rebuildSideFields, storedStateFault } from '../extensions/bundle-memory/strategy.js';
import type { PersistedBundleStrategyState } from '../extensions/bundle-memory/types.js';
import { create, page, provision, startHost, type World } from './fixtures/publication-plan-host.js';

let root: string;
let w: World;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-state-'))); w = provision(root); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** A Host over a core that somebody committed, which waits as gen.1; stopped after its stored state was changed. */
async function hostLeft(change: (state: Record<string, unknown>) => void) {
  const h = await startHost(w);
  writeFileSync(join(w.bundle, 'core/standing.md'), page('A fictional team of six.'));
  w.git('commit', '-qam', 'Owner edit of core');
  await h.look();
  const { stateId } = h.strategy as unknown as { stateId: string };
  const state = structuredClone(h.strategy.getState());
  const left = structuredClone(state) as unknown as Record<string, unknown>;
  change(left);
  (h.store as JsStore).setStateJson(stateId, left);
  (h.store as JsStore).sync();
  await h.stop();
  return state;
}
const gap = { fromSequence: 1, throughSequence: 1, reason: 'review-failed', cause: 'pass-failed', at: '2026-12-01T00:00:00.000Z', attempts: 1 };
const SIDE: Record<string, unknown> = {
  v1Pressure: { boundary: 'x' }, v1Gaps: [{ ...gap, reason: 'of-another-host' }], v1WindowMove: { throughSequence: -1 }, v1CarriedThrough: 'x',
  v1Handoff: [], v1TimelineRecords: [{ throughSequence: 0 }], v1Recovery: { tries: 'x' }, v1HandoffWake: { through: 0 },
  v1Timeline: { next: -1, owed: [] }, ownerAdoptions: 'x', confirmedMain: { branch: 'main', commit: 'abc', tree: 'def' },
};

test('every side field at fault is left out, the Host starts and Review goes on; what binds the conversation is as it was', async () => {
  const before = await hostLeft((state) => Object.assign(state, structuredClone(SIDE)));
  const h = await startHost(w);
  const after = h.strategy.getState();
  const told = h.notices.find((n) => n.startsWith('bundle-state-rebuilt'));
  for (const field of Object.keys(SIDE)) expect(told).toContain(field);
  for (const field of ['activeFiles', 'activeGeneration', 'pendingGeneration', 'generations', 'anchor', 'reviewedThroughSequence', 'dnaSha256'] as const) {
    expect(after[field]).toEqual(before[field] as never);
  }
  expect(storedStateFault(after, h.store.currentSequence())).toBeNull();
  expect([h.held(), await h.review([create('notes/next', 'Next.')])]).toMatchObject([false, { ok: true }]);
  await h.stop();
  // The state as saved since is of its form: nothing is told again.
  const again = await startHost(w);
  expect(again.notices.filter((n) => n.startsWith('bundle-state-rebuilt'))).toEqual([]);
  await again.stop();
}, 60_000);

test('a pending generation at fault: its committed core is taken again', async () => {
  const before = await hostLeft((state) => { state.pendingGeneration = { tag: 'gen.1' }; });
  expect(before.pendingGeneration).not.toBeNull();
  const h = await startHost(w);
  expect(h.strategy.getState().pendingGeneration).toMatchObject({ gen: 1, tag: 'gen.1', gitCommit: w.head(), coreSha256: before.pendingGeneration!.coreSha256 });
  expect(await h.review([create('notes/next', 'Next.')])).toMatchObject({ ok: true });
  await h.stop();
}, 60_000);

test('only the rows at fault go, and the timeline goes on at its own length', () => {
  const generation = { gen: 0, tag: 'gen.0', reviewedThroughSequence: 0 };
  const state = { activeGeneration: generation, generations: [generation], pendingGeneration: null, anchor: 0, reviewedThroughSequence: 3,
    v1Gaps: [gap, { ...gap, attempts: -1 }, { ...gap, fromSequence: 2, throughSequence: 5 }],
    v1TimelineRecords: [{ throughSequence: 5, text: 'kept' }, { throughSequence: 6, text: 'past every gap' }],
    v1Recovery: { wrote: [5], gaps: [{ throughSequence: 5, attempts: 1, at: 1, reason: 'of-another-host' }] },
    v1Timeline: { next: 4, owed: [{ ordinal: 9, kind: 'gap' }] } } as unknown as PersistedBundleStrategyState;
  expect(rebuildSideFields(state, 9, 7, true)).toMatchObject({
    rebuilt: ['v1Gaps', 'v1TimelineRecords', 'v1Recovery', 'v1Timeline'],
    state: { v1Gaps: [{ throughSequence: 1 }, { throughSequence: 5 }], v1TimelineRecords: [{ text: 'kept' }], v1Recovery: { wrote: [5] }, v1Timeline: { next: 7, owed: [] } },
  });
  // Without gitPublication nothing takes a committed core, so a pending generation at fault is left for the refusal.
  const pending = { ...state, pendingGeneration: { gen: 5 } } as unknown as PersistedBundleStrategyState;
  expect(rebuildSideFields(pending, 9, 7, false).rebuilt).not.toContain('pendingGeneration');
});

for (const [name, change] of [
  ['the active core', (state) => { (state.activeFiles as Array<{ content: string }>)[0]!.content += 'x'; }],
  ['the generations', (state) => { state.generations = []; }],
] as Array<[string, (state: Record<string, unknown>) => void]>) {
  test(`a fault in ${name} still refuses the start and changes nothing`, async () => {
    await hostLeft((state) => { change(state); state.v1Handoff = []; });
    await expect(startHost(w)).rejects.toThrow(/Stored active core digest mismatch|Invalid stored memory frontier/);
  }, 30_000);
}

test('a reviewed frontier that is no sequence of the store is taken from the credits on record, beside a side field at fault', async () => {
  const before = await hostLeft((state) => { state.reviewedThroughSequence = 1e9; state.v1Handoff = []; });
  const h = await startHost(w);
  expect(h.strategy.getState().reviewedThroughSequence).toBe(before.reviewedThroughSequence);
  await h.stop();
}, 30_000);
