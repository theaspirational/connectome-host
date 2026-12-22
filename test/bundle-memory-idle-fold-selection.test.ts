/**
 * v1IdleReview.fold: the pure choice of the pages one idle pass is asked to fold, and what may be said of the number
 * open before and after it (idle-fold-selection.ts). Synthetic IDs only.
 */
import { describe, expect, test } from 'bun:test';
import {
  IDLE_FOLD_NEEDS_NOTES_PLACES,
  IDLE_FOLD_ORDINARY_PLACES,
  IDLE_FOLD_SELECTION_LIMIT,
  MAX_IDLE_FOLD_CANDIDATES,
  selectIdleFolds,
  settleIdleFolds,
  type IdleFoldCandidate,
  type IdleFoldScan,
} from '../extensions/bundle-memory/idle-fold-selection.js';

/** The ID of timeline page `n`: IDs sort by `n`, oldest first. */
const tl = (n: number) => `notes/timeline/2026-11/p${String(n).padStart(5, '0')}-idle`;
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
const pages = (ns: number[], needsNotes = false): IdleFoldCandidate[] => ns.map((n) => ({ id: tl(n), needsNotes }));
const scan = (candidates: IdleFoldCandidate[], over: Partial<IdleFoldScan> = {}): IdleFoldScan =>
  ({ candidates, complete: true, order: 'oldest-first', ...over });
const ids = (list: readonly IdleFoldCandidate[]) => list.map((page) => page.id);
const confirmed = (list: readonly string[]) => list.map((id) => ({ id, status: 'confirmed' as const }));

describe('selectIdleFolds: how many are open', () => {
  test.each([
    [0, 'not-over', 'unknown'],
    [9, 'not-over', 'unknown'],
    [10, 'not-over', 'unknown'],
    [11, 'over', 'over'],
  ] as const)('%i open: %s when complete, %s when not', (count, whole, partial) => {
    const candidates = pages(range(1, count));
    const complete = selectIdleFolds(scan(candidates));
    expect(complete.overLimit).toBe(whole);
    expect(complete.openIds).toHaveLength(count);
    expect(complete.selected).toHaveLength(Math.min(count, IDLE_FOLD_SELECTION_LIMIT));
    expect(selectIdleFolds(scan(candidates, { complete: false })).overLimit).toBe(partial);
  });

  test('duplicates do not make ten pages eleven', () => {
    const ten = pages(range(1, 10));
    expect(selectIdleFolds(scan([...ten, ...ten])).overLimit).toBe('not-over');
    const partial = selectIdleFolds(scan([...ten, ...ten], { complete: false }));
    expect(partial.overLimit).toBe('unknown');
    expect(partial.openIds).toEqual(ids(ten));
    expect(ids(partial.selected)).toEqual(ids(ten));
  });

  test('200 candidates of a partial scan: over is proven, all-open oldest and the remaining count are not', () => {
    const result = selectIdleFolds(scan(pages(range(301, 200)), { complete: false }));
    expect(result.overLimit).toBe('over');
    expect(result.complete).toBe(false);
    expect(result.oldestOf).toBe('scanned');
    expect(ids(result.selected)).toEqual(range(301, 10).map(tl));
    expect(settleIdleFolds(result, confirmed(ids(result.selected))).remaining).toBeNull();
  });

  test('more candidates than one scan reads are refused, not cut', () => {
    expect(() => selectIdleFolds(scan(pages(range(1, MAX_IDLE_FOLD_CANDIDATES + 1))))).toThrow(RangeError);
  });
});

describe('selectIdleFolds: which', () => {
  test('the places of the two classes are the whole limit', () => {
    expect(IDLE_FOLD_NEEDS_NOTES_PLACES + IDLE_FOLD_ORDINARY_PLACES).toBe(IDLE_FOLD_SELECTION_LIMIT);
  });

  test('pages that need notes are chosen before the cut to ten, though every one is behind it', () => {
    const result = selectIdleFolds(scan([...pages(range(1, 190)), ...pages(range(191, 10), true)]));
    expect(ids(result.selected)).toEqual([...range(191, 6), ...range(1, 4)].map(tl));
  });

  // needing, ordinary -> how many of each are chosen
  test.each([
    [20, 20, 6, 4],
    [6, 4, 6, 4],
    [199, 1, 9, 1],
    [1, 199, 1, 9],
    [3, 20, 3, 7],
    [20, 2, 8, 2],
    [7, 3, 7, 3],
    [5, 5, 5, 5],
    [20, 0, 10, 0],
    [0, 20, 0, 10],
    [2, 3, 2, 3],
  ])('%i needing notes and %i others: %i and %i', (needing, ordinary, needingTaken, ordinaryTaken) => {
    // The others are the older ones, so the scan's order alone would not give these numbers.
    const result = selectIdleFolds(scan([...pages(range(1, ordinary)), ...pages(range(ordinary + 1, needing), true)]));
    expect(result.selected).toEqual([
      ...pages(range(ordinary + 1, needingTaken), true),
      ...pages(range(1, ordinaryTaken)),
    ]);
  });

  test('an unknown order is kept as given and never called oldest', () => {
    const given = [7, 3, 12, 1];
    for (const complete of [true, false]) {
      const result = selectIdleFolds(scan(pages(given), { order: 'unknown', complete }));
      expect(ids(result.selected)).toEqual(given.map(tl));
      expect(result.oldestOf).toBe('unknown');
    }
    expect(selectIdleFolds(scan(pages([1, 3, 7]))).oldestOf).toBe('all-open');
  });

  test('a page given with and without needsNotes is one page that needs notes, in either order, and is reported', () => {
    for (const first of [true, false]) {
      const result = selectIdleFolds(scan([
        ...pages([1]), { id: tl(2), needsNotes: first }, { id: tl(2), needsNotes: !first }, ...pages([3], true),
      ]));
      expect(result.selected).toEqual([...pages([2, 3], true), ...pages([1])]);
      expect(result.openIds).toEqual([1, 2, 3].map(tl));
      expect(result.conflictingIds).toEqual([tl(2)]);
    }
  });

  test('a candidate that is no timeline page is left out, and "not over" is then no longer proven', () => {
    const bad = ['notes/topic', 'core/notes/timeline/x', 'notes/timeline/', 'notes/timeline/../core/x', 'notes/timelines/x'];
    const result = selectIdleFolds(scan([...bad.map((id) => ({ id, needsNotes: true })), ...pages([1])]));
    expect(ids(result.selected)).toEqual([tl(1)]);
    expect(result.rejectedIds).toEqual(bad);
    expect(result.complete).toBe(false);
    expect(result.overLimit).toBe('unknown');
    expect(result.oldestOf).toBe('scanned');
  });

  test('turns: the oldest third of the places stays, the rest follow the cursor and wrap; resumeAfter passes over no page', () => {
    const open = pages(range(1, 20));
    const at = (after: string) => selectIdleFolds(scan(open, { rotation: { after } }));
    expect(ids(at('').selected)).toEqual(range(1, 10).map(tl));
    expect(at('').resumeAfter).toBe(tl(10));
    expect(ids(at(tl(10)).selected)).toEqual([1, 2, 3, ...range(11, 7)].map(tl));
    expect(at(tl(10)).resumeAfter).toBe(tl(17));
    expect(ids(at(tl(17)).selected)).toEqual([...range(1, 7), 18, 19, 20].map(tl));
    expect(at(tl(17)).resumeAfter).toBe(tl(7));
    expect(ids(at(tl(20)).selected)).toEqual(range(1, 10).map(tl));
    // Two classes: the cursor stops at the end that comes first, here the others' (3 turns), not the 4th of the first class.
    const both = selectIdleFolds(scan([...pages(range(1, 20)), ...pages(range(21, 20), true)], { rotation: { after: '' } }));
    expect(both.resumeAfter).toBe(tl(4));
    // Nothing waits: no place to resume from.
    expect(selectIdleFolds(scan(pages(range(1, 10)), { rotation: { after: tl(4) } })).resumeAfter).toBeNull();
  });

  test('turns by number: the same places, no resumeAfter, any number', () => {
    const turn = (n: number) => selectIdleFolds(scan(pages(range(1, 20)), { rotation: { turn: n } }));
    expect(ids(turn(0).selected)).toEqual(range(1, 10).map(tl));
    expect(ids(turn(7).selected)).toEqual([1, 2, 3, ...range(11, 7)].map(tl));
    expect(ids(turn(7 + 17).selected)).toEqual(ids(turn(7).selected));
    expect(turn(7).resumeAfter).toBeNull();
  });

  test('the input is not changed', () => {
    const candidates = Object.freeze([...pages([2, 1]), ...pages([3], true)].map((page) => Object.freeze(page)));
    selectIdleFolds({ candidates, complete: true, order: 'unknown' });
    expect(ids(candidates)).toEqual([2, 1, 3].map(tl));
  });
});

describe('settleIdleFolds', () => {
  const twelve = selectIdleFolds(scan(pages(range(1, 12))));

  test('a complete scan: each confirmed page is subtracted once', () => {
    const settled = settleIdleFolds(twelve, confirmed([tl(2), tl(1), tl(2)]));
    expect(settled).toEqual({ foldedIds: [tl(1), tl(2)], remaining: 10, unmatchedIds: [], conflictingIds: [] });
    expect(settleIdleFolds(twelve, []).remaining).toBe(12);
    expect(settleIdleFolds(twelve, confirmed(twelve.openIds)).remaining).toBe(0);
  });

  test('an open page that was not selected counts when its fold is confirmed', () => {
    expect(ids(twelve.selected)).not.toContain(tl(12));
    expect(settleIdleFolds(twelve, confirmed([tl(12)])).remaining).toBe(11);
  });

  test.each(['planned', 'in-flight', 'refused', 'uncertain'] as const)('a fold that is %s leaves its page open', (status) => {
    const settled = settleIdleFolds(twelve, [{ id: tl(1), status }]);
    expect(settled).toEqual({ foldedIds: [], remaining: 12, unmatchedIds: [], conflictingIds: [] });
  });

  test('a page reported both confirmed and not, in either order, is a conflict and stays open', () => {
    const both = [{ id: tl(1), status: 'confirmed' as const }, { id: tl(1), status: 'uncertain' as const }];
    for (const outcomes of [both, [...both].reverse()]) {
      const settled = settleIdleFolds(twelve, [...outcomes, ...confirmed([tl(2)])]);
      expect(settled).toEqual({ foldedIds: [tl(2)], remaining: 11, unmatchedIds: [], conflictingIds: [tl(1)] });
    }
  });

  test('a confirmed fold of a page the scan did not give is reported, not subtracted', () => {
    const settled = settleIdleFolds(twelve, confirmed([tl(99), 'notes/topic', tl(1)]));
    expect(settled).toEqual({ foldedIds: [tl(1)], remaining: 11, unmatchedIds: [tl(99), 'notes/topic'], conflictingIds: [] });
  });

  test('a partial scan: what was folded is known, what is left is not, even when all it saw is folded', () => {
    const partial = selectIdleFolds(scan(pages([1, 2]), { complete: false }));
    expect(settleIdleFolds(partial, confirmed([tl(1), tl(2)]))).toEqual({
      foldedIds: [tl(1), tl(2)], remaining: null, unmatchedIds: [], conflictingIds: [],
    });
  });
});

describe('complete scans with confirmed progress starve no page', () => {
  /** Pass after pass over `open`, folding what `fold` picks of each selection; returns how many passes emptied it. */
  const drain = (open: IdleFoldCandidate[], fold: (selected: readonly IdleFoldCandidate[]) => readonly IdleFoldCandidate[]) => {
    let left = open;
    let passes = 0;
    while (left.length > 0 && passes <= open.length) {
      const selection = selectIdleFolds(scan(left));
      const settled = settleIdleFolds(selection, confirmed(ids(fold(selection.selected))));
      left = left.filter((page) => !settled.foldedIds.includes(page.id));
      expect(settled.remaining).toBe(left.length);
      passes++;
    }
    expect(left).toEqual([]);
    return passes;
  };

  test.each([[200, 0], [0, 200], [190, 10], [10, 190], [100, 100]])(
    '%i needing notes and %i others: twenty passes when all ten are confirmed', (needing, ordinary) => {
      expect(drain([...pages(range(1, needing), true), ...pages(range(1001, ordinary))], (selected) => selected)).toBe(20);
    });

  test('one confirmed fold a pass, the first or the last listed, still empties a skewed cohort', () => {
    const open = [...pages(range(1, 45), true), ...pages(range(1001, 5))];
    expect(drain(open, (selected) => selected.slice(0, 1))).toBe(50);
    expect(drain(open, (selected) => selected.slice(-1))).toBe(50);
  });

  test('ordinary pages are folded at four a pass while new pages that need notes keep coming', () => {
    let ordinary = pages(range(1, 20));
    let needing = pages(range(1001, 100), true);
    for (let pass = 1; pass <= 5; pass++) {
      const selection = selectIdleFolds(scan([...ordinary, ...needing]));
      const { foldedIds } = settleIdleFolds(selection, confirmed(ids(selection.selected)));
      ordinary = ordinary.filter((page) => !foldedIds.includes(page.id));
      needing = [...needing.filter((page) => !foldedIds.includes(page.id)), ...pages(range(2000 + pass * 10, 6), true)];
      expect(ordinary).toHaveLength(20 - pass * 4);
      expect(needing).toHaveLength(100);
    }
  });
});
