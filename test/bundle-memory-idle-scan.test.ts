/**
 * v1IdleReview.fold: the idle task list's bounded scan, its cursor across passes and restarts, honest page sizes, and
 * the decision's machine signal that keeps a record open for Idle ("idle_work").
 */
import './bundle-memory-host.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  IDLE_FOLD_TASK_MAX_READS,
  IDLE_FOLD_TASK_MAX_SIZE_CHECKS,
  IDLE_FOLD_TASK_TIMELINE_PAGES,
  buildIdleFoldTaskList,
  parseReadBeforeWriteStep,
  planIdleFoldTasks,
  readIdleScanCursor,
} from '../extensions/bundle-memory/review-runner.js';
import { BundleStore, coreTextBytes, snapshot } from '../extensions/bundle-memory/bundle-store.js';
import { DEFAULT_REVIEW_PROMPTS, resolveReviewPrompts, ReviewPrompts } from '../extensions/bundle-memory/review-prompts.js';
import { handoffHasForCore, handoffHasRecordParts, timelineRecordNeedsFold } from '../extensions/bundle-memory/timeline-file.js';
import type { ReviewListing } from '../extensions/bundle-memory/okfy.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** The ID of timeline page `n` in a month: IDs sort by `n`. */
const tl = (n: number, month = '2026-11') => `notes/timeline/${month}/p${String(n).padStart(5, '0')}-idle`;
const concept = (id: string, title = `Title ${id.slice(-12)}`, bytes?: number) => ({ id, title, ...(bytes !== undefined ? { bytes } : {}) });
const head = (folded: 'true' | 'false' | null) => (folded === null ? '---\ntype: timeline\n---\n' : `---\ntype: timeline\nfolded: ${folded}\n---\n`);
const priorityHead = '---\ntype: timeline\nfolded: false\nneeds_notes: true\n---\n';
const dated = (day: number) => `notes/timeline/2026-11/202611${String(day).padStart(2, '0')}t100000z-to-20261130t110000z-idle-0123456789ab`;

/** A bundle of timeline pages: `open` holds the IDs whose head reads `folded: false`; every other is folded. */
function scene(ids: string[], open: ReadonlySet<string>) {
  const reads: string[] = [];
  const listing: ReviewListing = { concepts: ids.map((id) => concept(id)) };
  const frontmatterOf = (id: string) => {
    reads.push(id);
    return head(open.has(id) ? 'false' : 'true');
  };
  return { listing, frontmatterOf, reads };
}

/** The open IDs a task list text names, in its order. */
const listed = (text: string | null) => (text ?? '').split('\n').filter((l) => l.startsWith('- notes/timeline/')).map((l) => l.slice(2).split(':')[0]);

/** One pass after another, the cursor carried as a store would carry it (JSON out and back). */
function passes(listing: () => ReviewListing, frontmatterOf: (id: string) => string | null, count: number, start: unknown = null) {
  let stored: unknown = start;
  const out: Array<ReturnType<typeof planIdleFoldTasks>> = [];
  for (let i = 0; i < count; i++) {
    const plan = planIdleFoldTasks(listing(), frontmatterOf, undefined, DEFAULT_REVIEW_PROMPTS, { cursor: readIdleScanCursor(stored) });
    stored = JSON.parse(JSON.stringify(plan.cursor));
    out.push(plan);
  }
  return { plans: out, stored };
}

describe('idle task list: the timeline scan goes round the whole listing', () => {
  test('201 pages, the first 200 folded: one pass reads 200 heads and lists nothing; the next lists page 201', () => {
    const ids = Array.from({ length: 201 }, (_, n) => tl(n + 1));
    const { listing, frontmatterOf, reads } = scene(ids, new Set([tl(201)]));
    // Without a cursor every pass is the first one and never gets past the 200 folded pages.
    expect(buildIdleFoldTaskList(listing, frontmatterOf, undefined)).toBeNull();
    expect(buildIdleFoldTaskList(listing, frontmatterOf, undefined)).toBeNull();
    reads.length = 0;

    const first = planIdleFoldTasks(listing, frontmatterOf, undefined);
    expect(first.text).toBeNull();
    expect(reads).toEqual(ids.slice(0, IDLE_FOLD_TASK_MAX_READS));
    expect(first.cursor).toEqual({ version: 1, timeline: tl(200) });
    expect(first.timeline).toEqual({ total: 201, checked: 200, open: 0, unreadable: 0 });

    reads.length = 0;
    const second = planIdleFoldTasks(listing, frontmatterOf, undefined, DEFAULT_REVIEW_PROMPTS, { cursor: first.cursor });
    expect(listed(second.text)).toEqual([tl(201)]);
    // It read page 201 and wrapped round to the rest: still one head per page at most, and at most 200.
    expect(reads[0]).toBe(tl(201));
    expect(reads.length).toBeLessThanOrEqual(IDLE_FOLD_TASK_MAX_READS);
    expect(new Set(reads).size).toBe(reads.length);
    expect(second.text).toContain('Timeline records checked for this list: 200 of 201; the others were not checked and are not known to be folded.');
  });

  test('a restart in between: the stored cursor round-trips and the next pass rereads the overlap', () => {
    const ids = Array.from({ length: 450 }, (_, n) => tl(n + 1));
    const { listing, frontmatterOf, reads } = scene(ids, new Set([tl(430)]));
    const before = passes(() => listing, frontmatterOf, 2);
    expect(before.plans.map((p) => p.text)).toEqual([null, null]);
    // 450 and 200 share a factor, so each pass reads 200 but advances 199.
    expect(reads[399]).toBe(tl(399));
    expect(before.stored).toEqual({ version: 1, timeline: tl(398) });
    // A cold start: only the stored JSON is left.
    const after = passes(() => listing, frontmatterOf, 1, JSON.parse(JSON.stringify(before.stored)));
    expect(reads[400]).toBe(tl(399));
    expect(listed(after.plans[0]!.text)).toEqual([tl(430)]);
  });

  test('consecutive passes read every listed page once a round, in ID order, nothing skipped', () => {
    const ids = Array.from({ length: 517 }, (_, n) => tl(n + 1));
    const { listing, frontmatterOf, reads } = scene(ids, new Set());
    const rounds = Math.ceil(ids.length / IDLE_FOLD_TASK_MAX_READS);
    passes(() => listing, frontmatterOf, rounds);
    expect(reads.slice(0, ids.length)).toEqual(ids);
    // The next round starts again at the first page.
    passes(() => listing, frontmatterOf, rounds);
  });

  test('a Gap Review page that arrives late with an older ID than the cursor is reached when the scan wraps', () => {
    const ids = Array.from({ length: 260 }, (_, n) => tl(n + 1));
    const late = 'notes/timeline/2026-09/p00001-gap';
    const open = new Set([late]);
    const { frontmatterOf, reads } = scene([], open);
    let listing: ReviewListing = { concepts: ids.map((id) => concept(id)) };
    const first = planIdleFoldTasks(listing, frontmatterOf, undefined);
    expect(first.text).toBeNull();
    expect(first.cursor.timeline).toBe(tl(199));
    // The late page sorts before every page read so far.
    listing = { concepts: [concept(late), ...ids.map((id) => concept(id))] };
    reads.length = 0;
    const second = planIdleFoldTasks(listing, frontmatterOf, undefined, DEFAULT_REVIEW_PROMPTS, { cursor: first.cursor });
    expect(listed(second.text)).toEqual([late]);
    expect(reads.slice(0, 62)).toEqual([...ids.slice(199), late]);
  });

  test.each([9, 10, 11])('%i open: only proven excess asks for a fold or explanation, even on a partial listing', (count) => {
    const ids = Array.from({ length: count }, (_, n) => dated(n + 1));
    for (const partial of [false, true]) {
      const { listing, frontmatterOf } = scene([...ids].reverse(), new Set(ids));
      if (partial) listing.incomplete = 'missing rows';
      const plan = planIdleFoldTasks(listing, frontmatterOf, undefined);
      expect(plan.timeline).toEqual({ total: count, checked: count, open: count, unreadable: 0 });
      expect(plan.selection).toMatchObject({
        complete: !partial, overLimit: count > 10 ? 'over' : partial ? 'unknown' : 'not-over',
        oldestOf: partial ? 'scanned' : 'all-open',
      });
      expect(listed(plan.text)).toEqual(ids.slice(0, IDLE_FOLD_TASK_TIMELINE_PAGES));
      expect(plan.text).toContain(partial ? `Known open timeline records: ${count}.` : `Open timeline records at the start of this pass: ${count}.`);
      expect(plan.text!.includes('the total is unknown')).toBe(partial);
      expect(plan.text!.includes('Oldest first')).toBe(!partial);
      expect(plan.text!.includes('Fold what you can this pass or explain')).toBe(count > 10);
      // Every head was read. With all listed the cursor is the last one; else the last that had its turn.
      expect(plan.cursor).toEqual({ version: 1, timeline: ids[Math.min(count, 10) - 1]! });
    }
  });

  test('a listing one pass can read is read whole from its first page wherever the cursor is, and counted exactly', () => {
    const ids = Array.from({ length: 12 }, (_, n) => dated(n + 1));
    for (const at of [dated(8), dated(12), tl(1, '2026-01')]) {
      const { listing, frontmatterOf, reads } = scene(ids, new Set([dated(2), dated(11)]));
      const plan = planIdleFoldTasks(listing, frontmatterOf, undefined, DEFAULT_REVIEW_PROMPTS, { cursor: { version: 1, timeline: at } });
      expect(reads).toEqual(ids);
      expect(listed(plan.text)).toEqual([dated(2), dated(11)]);
      expect(plan.selection).toMatchObject({ complete: true, oldestOf: 'all-open', overLimit: 'not-over' });
      expect(plan.text).toContain('Open timeline records at the start of this pass: 2.');
      expect(plan.text).not.toContain('the total is unknown');
    }
  });

  test('a rotated scan sorts the dated records it saw but does not claim global order or an exact count', () => {
    const old = Array.from({ length: 200 }, (_, n) => tl(n + 1, '2026-01'));
    const ids = [...old, ...Array.from({ length: 12 }, (_, n) => dated(n + 1))];
    const early = dated(2).replaceAll('202611', '202512').replace('2026-11/', '2025-12/');
    const { listing, frontmatterOf, reads } = scene([early, ...ids], new Set([early, dated(11)]));
    const plan = planIdleFoldTasks(listing, frontmatterOf, undefined, DEFAULT_REVIEW_PROMPTS, { cursor: { version: 1, timeline: dated(8) } });
    expect(reads).toEqual([...ids.slice(208), early, ...ids.slice(0, 195)]);
    expect(listed(plan.text)).toEqual([early, dated(11)]);
    expect(plan.selection).toMatchObject({ complete: false, oldestOf: 'scanned', overLimit: 'unknown' });
    expect(plan.text).toContain('the total is unknown');
    expect(plan.text).not.toMatch(/oldest|remaining/i);
  });

  test('a bad stamp or mismatched month keeps scan order, without an age claim', () => {
    for (const bad of [dated(31), dated(4).replace('2026-11/', '2026-12/'), tl(1)]) {
      const ids = [dated(1), dated(2), bad];
      const { listing, frontmatterOf, reads } = scene(ids, new Set(ids));
      const plan = planIdleFoldTasks(listing, frontmatterOf, undefined, DEFAULT_REVIEW_PROMPTS,
        { cursor: { version: 1, timeline: dated(1) } });
      expect(listed(plan.text)).toEqual(reads);
      expect(plan.selection.oldestOf).toBe('unknown');
      expect(plan.text).not.toMatch(/oldest/i);
    }
  });

  test('an unsafe listing row cannot enter a read or a cursor, nor make a complete scan', () => {
    const ids = [tl(1), 'notes/timeline/zzz/../escape'];
    const { listing, frontmatterOf, reads } = scene(ids, new Set(ids));
    const plan = planIdleFoldTasks(listing, frontmatterOf, undefined);
    expect(reads).toEqual([tl(1)]);
    expect(plan.cursor).toEqual({ version: 1, timeline: tl(1) });
    expect(plan.selection).toMatchObject({ complete: false, overLimit: 'unknown' });
    expect(plan.text).not.toContain('escape');
  });

  test('priority at the end of 200 open heads wins six places; ordinary retains four and the cursor advances past all 200', () => {
    const ids = Array.from({ length: 201 }, (_, n) => tl(n + 1));
    const { listing, frontmatterOf, reads } = scene(ids, new Set(ids));
    const plan = planIdleFoldTasks(listing, (id) => {
      const ordinary = frontmatterOf(id);
      return id >= tl(191) ? priorityHead : ordinary;
    }, undefined);
    expect(reads).toEqual(ids.slice(0, 200));
    expect(plan.timeline.open).toBe(200);
    expect(plan.cursor).toEqual({ version: 1, timeline: tl(200) });
    expect(plan.selection).toMatchObject({ complete: false, oldestOf: 'unknown', overLimit: 'over' });
    expect(plan.text).toContain('Known open timeline records: 200.');
    expect(plan.text).toContain('Priority records needing notes (listed first): 6.');
    expect(plan.text).not.toMatch(/oldest|remaining/i);
    expect(listed(plan.text)).toEqual([...ids.slice(190, 196), ...ids.slice(0, 4)]);
    planIdleFoldTasks(listing, frontmatterOf, undefined, DEFAULT_REVIEW_PROMPTS, { cursor: plan.cursor });
    expect(reads[200]).toBe(tl(201));
  });

  test('only an explicit boolean in a Timeline head gets priority; legacy and lookalikes backfill as ordinary', () => {
    const heads = [
      head(null) + 'needs_notes: true\nFor core: deferred work.',
      ...['false', '"true"', "'true'", 'yes', '1', 'true\nneeds_notes: false'].map((value) =>
        priorityHead.replace('needs_notes: true', `needs_notes: ${value}`)),
      priorityHead.replace('needs_notes:', 'extra:\n  needs_notes:'),
      head('false'),
      head('false'),
      priorityHead,
      priorityHead.replace('type: timeline', 'type: note'),
      priorityHead.replace('folded: false', 'folded: true'),
    ];
    const byId = new Map(heads.map((front, n) => [tl(n + 1), front]));
    const concepts = [...byId.keys(), 'notes/topic', 'core/rule'].map((id) => concept(id));
    const plan = planIdleFoldTasks({ concepts }, (id) => byId.get(id) ?? priorityHead, undefined);
    expect(plan.timeline).toEqual({ total: 13, checked: 13, open: 11, unreadable: 1 });
    expect(plan.selection.selected.filter((page) => page.needsNotes)).toEqual([{ id: tl(11), needsNotes: true }]);
    expect(listed(plan.text)).toEqual([tl(11), ...Array.from({ length: 9 }, (_, i) => tl(i + 1))]);
    expect(plan.text).not.toContain('For core');
  });

  test('duplicate rows cannot prove excess, and undated records have no age claim even on a complete scan', () => {
    const ids = Array.from({ length: 10 }, (_, n) => tl(n + 1));
    const { listing, frontmatterOf } = scene([...ids, tl(1)], new Set(ids));
    const plan = planIdleFoldTasks(listing, frontmatterOf, undefined);
    expect(plan.timeline.open).toBe(10);
    expect(plan.selection).toMatchObject({ complete: true, oldestOf: 'unknown', overLimit: 'not-over' });
    expect(listed(plan.text)).toEqual(ids);
    expect(plan.text).not.toMatch(/oldest|or explain/i);
  });

  test('ordinary places backfill with priority records, oldest within each group on a dated scan', () => {
    const ids = Array.from({ length: 12 }, (_, n) => dated(n + 1));
    const listing = { concepts: [...ids].reverse().map((id) => concept(id)) };
    const plan = planIdleFoldTasks(listing, (id) => id <= dated(2) ? head(null) : priorityHead, undefined);
    expect(listed(plan.text)).toEqual([...ids.slice(2, 10), ...ids.slice(0, 2)]);
    expect(plan.text).toContain('Priority records needing notes (listed first): 8.');
    expect(plan.text).toContain('Oldest first within each priority group.');
  });

  test('closed, open and unreadable stay apart: an unreadable head is neither listed nor taken as folded, and the scan goes on past it', () => {
    const ids = Array.from({ length: 6 }, (_, n) => tl(n + 1));
    const plan = planIdleFoldTasks({ concepts: ids.map((id) => concept(id)) }, (id) => {
      if (id === tl(1)) throw new Error('unreadable');
      if (id === tl(2)) return null;
      if (id === tl(3)) return '---\ntype: timeline\nfolded: maybe\n---\n';
      if (id === tl(4)) return head(null);
      if (id === tl(5)) return head('true');
      return head('false');
    }, undefined);
    expect(listed(plan.text)).toEqual([tl(4), tl(6)]);
    expect(plan.timeline).toEqual({ total: 6, checked: 6, open: 2, unreadable: 3 });
    expect(plan.selection).toMatchObject({ complete: false, overLimit: 'unknown' });
    expect(plan.text).toContain('the total is unknown');
  });

  test('an incomplete listing says so; a cursor naming a page no longer listed still places the scan', () => {
    const ids = Array.from({ length: 5 }, (_, n) => tl(n * 2 + 1));
    const { frontmatterOf, reads } = scene([], new Set(ids));
    const plan = planIdleFoldTasks({ concepts: ids.map((id) => concept(id)), incomplete: 'the bundle holds more than 10000 concepts' },
      frontmatterOf, undefined, DEFAULT_REVIEW_PROMPTS, { cursor: { version: 1, timeline: tl(4) } });
    expect(reads[0]).toBe(tl(5));
    expect(plan.text).toContain('The bundle listing was incomplete: pages it left out were not checked for this list.');
    expect(plan.incomplete).toBe('the bundle holds more than 10000 concepts');
  });

  test('readIdleScanCursor: only the Host\'s own shape is read; anything else starts at the first page', () => {
    expect(readIdleScanCursor({ version: 1, timeline: tl(3), sizes: 'notes/a' })).toEqual({ version: 1, timeline: tl(3), sizes: 'notes/a' });
    expect(readIdleScanCursor({ version: 1 })).toEqual({ version: 1 });
    expect(readIdleScanCursor({ version: 1, timeline: '../x', sizes: 7 })).toEqual({ version: 1 });
    for (const bad of [null, undefined, 'x', [], { version: 2, timeline: tl(1) }]) expect(readIdleScanCursor(bad)).toBeNull();
  });
});

describe('idle task list: pages that cannot be folded do not keep later ones off it', () => {
  const page = (n: number) => dated(1).replace('t100000z-to', `t10${String(Math.floor(n / 60)).padStart(2, '0')}${String(n % 60).padStart(2, '0')}z-to`);
  const pages = (count: number) => Array.from({ length: count }, (_, n) => page(n));
  const listingOf = (ids: string[]): ReviewListing => ({ concepts: ids.map((id) => concept(id)) });
  const offered = (plans: Array<ReturnType<typeof planIdleFoldTasks>>) => new Set(plans.flatMap((plan) => listed(plan.text)));

  test('30 ordinary open and none ever folded: four complete passes list all 30, the oldest three every time, each count exact', () => {
    const ids = pages(30);
    const { plans } = passes(() => listingOf(ids), () => head('false'), 4);
    expect(listed(plans[0]!.text)).toEqual(ids.slice(0, 10));
    expect(offered(plans)).toEqual(new Set(ids));
    for (const plan of plans) {
      const list = listed(plan.text);
      expect(list).toHaveLength(10);
      expect(list.slice(0, 3)).toEqual(ids.slice(0, 3));
      expect(list).toEqual([...list].sort());
      expect(plan.selection).toMatchObject({ complete: true, overLimit: 'over', oldestOf: 'all-open' });
      expect(plan.text).toContain('Open timeline records at the start of this pass: 30.');
    }
  });

  test.each([[15, 15], [6, 24], [20, 11], [7, 23], [3, 27], [27, 3], [100, 100]])(
    '%i needing notes and %i others, none folded: six and four places a pass, and every page of both gets a turn', (needing, ordinary) => {
      const ids = pages(needing + ordinary);
      // Mixed by age as far as the numbers go, so one cursor passes both classes at different speeds.
      const priority = new Set(ids.filter((_, n) => Math.floor((n + 1) * needing / ids.length) > Math.floor(n * needing / ids.length)));
      expect(priority.size).toBe(needing);
      const places = Math.min(needing, Math.max(6, 10 - ordinary));
      const bound = Math.ceil(needing / 4) + Math.ceil(ordinary / 3);
      const { plans } = passes(() => listingOf(ids), (id) => priority.has(id) ? priorityHead : head('false'), bound);
      for (const plan of plans) {
        expect(plan.selection.selected.filter((p) => p.needsNotes)).toHaveLength(places);
        expect(plan.selection.selected).toHaveLength(10);
        expect(plan.selection.complete).toBe(true);
      }
      expect(offered(plans)).toEqual(new Set(ids));
    });

  test('one new open page a pass: every count is exact, and old and new pages all get a turn', () => {
    let count = 29;
    const { plans } = passes(() => listingOf(pages(++count)), () => head('false'), 12);
    expect(plans.map((plan) => plan.selection.openIds.length)).toEqual(Array.from({ length: 12 }, (_, n) => 30 + n));
    expect(plans.every((plan) => plan.selection.complete)).toBe(true);
    const [early, all] = [offered(plans.slice(0, 6)), offered(plans)];
    expect(pages(30).filter((id) => !early.has(id))).toEqual([]);
    expect(pages(38).filter((id) => !all.has(id))).toEqual([]);
  });

  test('9, 10, then 11 open: nothing is left out until the eleventh, and it is listed on the pass that first sees it', () => {
    let count = 8;
    const { plans } = passes(() => listingOf(pages(++count)), () => head('false'), 3);
    expect(plans.map((plan) => plan.selection.overLimit)).toEqual(['not-over', 'not-over', 'over']);
    expect(plans.slice(0, 2).map((plan) => listed(plan.text))).toEqual([pages(9), pages(10)]);
    expect(listed(plans[2]!.text)).toContain(page(10));
  });

  test('the ten oldest are blocked and the rest fold when listed: the backlog comes down to the ten', () => {
    const ids = pages(30);
    const folded = new Set<string>();
    let stored: unknown = null;
    for (let pass = 0; pass < 5; pass++) {
      const plan = planIdleFoldTasks(listingOf(ids), (id) => head(folded.has(id) ? 'true' : 'false'), undefined, DEFAULT_REVIEW_PROMPTS,
        { cursor: readIdleScanCursor(stored) });
      for (const id of listed(plan.text)) if (id! >= page(10)) folded.add(id!);
      stored = JSON.parse(JSON.stringify(plan.cursor));
    }
    expect(folded.size).toBe(20);
  });

  test('200 pages are counted exactly every pass; the 201st ends that, and the scan goes on from the same cursor', () => {
    const { plans, stored } = passes(() => listingOf(pages(200)), () => head('false'), 29);
    expect(plans.every((plan) => plan.selection.complete && plan.selection.openIds.length === 200)).toBe(true);
    expect(offered(plans)).toEqual(new Set(pages(200)));
    const reads: string[] = [];
    const more = passes(() => listingOf(pages(201)), (id) => { reads.push(id); return head('false'); }, 2, stored);
    const at = pages(200).indexOf((stored as { timeline: string }).timeline);
    expect(reads[0]).toBe(page(at + 1));
    expect(new Set(reads)).toEqual(new Set(pages(201)));
    for (const plan of more.plans) {
      expect(plan.selection).toMatchObject({ complete: false, overLimit: 'over', oldestOf: 'scanned' });
      expect(plan.text).toContain('Known open timeline records: 200.');
      expect(plan.text).toContain('the total is unknown');
    }
  });

  test('398 static pages from cursor 197: empty passes still advance and both classes get past the blocked ten', () => {
    const ids = pages(398);
    const open = new Set(ids.slice(200, 230));
    const priority = new Set([...ids.slice(200, 206), ...ids.slice(210, 215)]);
    const { listing, frontmatterOf, reads } = scene(ids, open);
    // No writes. The old wrap rule saved 396, then 197 on an empty pass, repeating the same ten offers.
    const { plans } = passes(() => listing, (id) => {
      const ordinary = frontmatterOf(id);
      return priority.has(id) ? priorityHead : ordinary;
    }, 20, { version: 1, timeline: ids[197] });
    expect(reads.slice(0, 200)).toEqual(ids.slice(198));
    expect(listed(plans[0]!.text)).toEqual(ids.slice(200, 210));
    expect(plans[1]!.text).toBeNull();
    expect(offered(plans.slice(0, 3)).size).toBeGreaterThan(10);
    expect(plans.slice(0, 2).map((plan) => plan.cursor.timeline)).toEqual([ids[394], ids[193]]);
    expect(new Set(reads.slice(0, 600))).toEqual(new Set(ids));
    expect(offered(plans)).toEqual(open);
    for (const plan of plans) {
      expect(plan.timeline.checked).toBe(200);
      expect(plan.selection.complete).toBe(false);
      if (plan.text === null) continue;
      const list = listed(plan.text);
      expect(list).toHaveLength(10);
      expect(list.filter((id) => priority.has(id!))).toHaveLength(6);
      expect(list).toContain(ids[200]);
      expect(list).toContain(ids[201]);
      expect(list).toContain(ids[206]);
      expect(plan.text).toContain('the total is unknown');
    }
  });

  test('a static mixed listing gives every page a scan start and offers it even when the scan wraps', () => {
    const ids = pages(398);
    const priority = new Set(ids.filter((_, n) => n % 2 === 0));
    const listing = listingOf(ids);
    const starts = new Set<string>();
    let cursor = readIdleScanCursor({ version: 1, timeline: ids[197] });
    for (let pass = 0; pass < ids.length; pass++) {
      const reads: string[] = [];
      const plan = planIdleFoldTasks(listing, (id) => {
        reads.push(id);
        return priority.has(id) ? priorityHead : head('false');
      }, undefined, DEFAULT_REVIEW_PROMPTS, { cursor });
      expect(reads).toHaveLength(200);
      starts.add(reads[0]!);
      const list = listed(plan.text);
      expect(list).toContain(reads[0]);
      expect(list.filter((id) => priority.has(id!))).toHaveLength(6);
      expect(list.filter((id) => !priority.has(id!))).toHaveLength(4);
      cursor = plan.cursor;
    }
    expect(starts).toEqual(new Set(ids));
    expect(cursor?.timeline).toBe(ids[197]);
  });

  test.each([201, 230, 400, 401, 600])('%i pages, the newest 30 open and none folded: every head is still read each round, and all 30 are listed in time', (total) => {
    const ids = pages(total);
    const open = new Set(ids.slice(-30));
    const lastRead = new Map<string, number>();
    let stored: unknown = null;
    let longest = 0;
    const seen = new Set<string>();
    for (let pass = 1; pass <= 40; pass++) {
      const plan = planIdleFoldTasks(listingOf(ids), (id) => {
        longest = Math.max(longest, pass - (lastRead.get(id) ?? 0));
        lastRead.set(id, pass);
        return head(open.has(id) ? 'false' : 'true');
      }, undefined, DEFAULT_REVIEW_PROMPTS, { cursor: readIdleScanCursor(stored) });
      expect(plan.timeline.checked).toBe(200);
      expect(plan.selection.complete).toBe(false);
      for (const id of listed(plan.text)) seen.add(id!);
      stored = JSON.parse(JSON.stringify(plan.cursor));
    }
    expect(longest).toBeLessThanOrEqual(Math.ceil(total / 200) + 1);
    expect(seen).toEqual(open);
  });
});

describe('idle task list: oversized pages from honest sizes', () => {
  const notes = (n: number) => `notes/topic-${String(n).padStart(4, '0')}`;

  test('without listed sizes, sizes are taken from disk metadata: exact bytes, largest first; no size is no line, never an estimate', () => {
    const sizes = new Map([[notes(1), 9000], [notes(2), 100], [notes(3), 4001], [notes(4), 12_000]]);
    const asked: string[] = [];
    const plan = planIdleFoldTasks({ concepts: [...[1, 2, 3, 4, 5, 6].map((n) => concept(notes(n))), concept(tl(1))] }, () => head('true'), 4000,
      DEFAULT_REVIEW_PROMPTS, {
        sizeOf: (id) => {
          asked.push(id);
          if (id === notes(5)) return null;
          if (id === notes(6)) throw new Error('unsafe');
          return sizes.get(id)!;
        },
      });
    const lines = plan.text!.split('\n');
    expect(lines[1]).toBe('notes/ pages over 4000 bytes, largest first (3 listed); split each into topic pages:');
    expect(lines.slice(2, 5)).toEqual([`- ${notes(4)}: 12000 bytes`, `- ${notes(1)}: 9000 bytes`, `- ${notes(3)}: 4001 bytes`]);
    expect(lines[5]).toBe('notes/ page sizes checked for this list: 4 of 6; the others were not checked.');
    // The timeline is never sized.
    expect(asked).not.toContain(tl(1));
    expect(plan.sizes).toEqual({ total: 6, checked: 4, oversized: 3 });
    // A listed size is of the raw file: within the limit it settles the page, over it the page is measured (note-size.ts).
    const within = planIdleFoldTasks({ concepts: [concept(notes(1), 'x', 4000)] }, () => null, 4000, DEFAULT_REVIEW_PROMPTS,
      { sizeOf: () => { throw new Error('not asked'); } });
    expect(within.sizes).toEqual({ total: 1, checked: 1, oversized: 0 });
    const over = planIdleFoldTasks({ concepts: [concept(notes(1), 'x', 5000)] }, () => null, 4000, DEFAULT_REVIEW_PROMPTS,
      { sizeOf: () => 4500 });
    expect(over.text).toContain(`- ${notes(1)}: 4500 bytes`);
  });

  test('size checks are bounded a pass and go round the listing with their own cursor', () => {
    const count = IDLE_FOLD_TASK_MAX_SIZE_CHECKS + 20;
    const ids = Array.from({ length: count }, (_, n) => notes(n + 1));
    const asked: string[] = [];
    const listing = { concepts: ids.map((id) => concept(id)) };
    const sizeOf = (id: string) => { asked.push(id); return id === notes(count) ? 50_000 : 10; };
    const first = planIdleFoldTasks(listing, () => null, 4000, DEFAULT_REVIEW_PROMPTS, { sizeOf });
    expect(asked).toHaveLength(IDLE_FOLD_TASK_MAX_SIZE_CHECKS);
    expect(first.text).toBeNull();
    expect(first.cursor).toEqual({ version: 1, sizes: notes(IDLE_FOLD_TASK_MAX_SIZE_CHECKS) });
    asked.length = 0;
    const second = planIdleFoldTasks(listing, () => null, 4000, DEFAULT_REVIEW_PROMPTS, { sizeOf, cursor: first.cursor });
    expect(asked[0]).toBe(notes(IDLE_FOLD_TASK_MAX_SIZE_CHECKS + 1));
    expect(second.text).toContain(`- ${notes(count)}: 50000 bytes`);
    // Without maxNoteBytes nothing is sized.
    asked.length = 0;
    planIdleFoldTasks(listing, () => null, undefined, DEFAULT_REVIEW_PROMPTS, { sizeOf });
    expect(asked).toEqual([]);
  });

  test('BundleStore: the size of a page on disk without reading it, and a bounded head however large the page', () => {
    const root = mkdtempSync(join(tmpdir(), 'idle-scan-'));
    dirs.push(root);
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    const front = '---\ntype: timeline\nfolded: false\n---\n';
    const body = 'Ünïcode body line.\n'.repeat(400);
    write('notes/timeline/2026-11/a.md', front + body);
    write('notes/topic.md', 'x'.repeat(70_000));
    write('outside.md', 'outside');
    const store = new BundleStore({ bundlePath: root, dnaSha256: 'a'.repeat(64) });
    expect(store.conceptHead('notes/timeline/2026-11/a')).toEqual({ frontmatter: front, bytes: Buffer.byteLength(front + body) });
    expect(store.conceptFileBytes('notes/timeline/2026-11/a')).toBe(Buffer.byteLength(front + body));
    expect(store.conceptHead('notes/topic')).toEqual({ frontmatter: null, bytes: 70_000 });
    expect(store.conceptFileBytes('notes/missing')).toBeNull();
    expect(store.conceptHead('notes/missing')).toBeNull();
    symlinkSync(join(root, 'outside.md'), join(root, 'notes', 'link.md'));
    expect(() => store.conceptFileBytes('notes/link')).toThrow();
    expect(() => store.conceptHead('notes/link')).toThrow();
    expect(() => store.conceptFileBytes('core/rule')).toThrow();

    // A page far larger than memory (sparse): only its head is read, and its size is exact.
    write('notes/timeline/2026-11/huge.md', front + 'body\n');
    try {
      truncateSync(join(root, 'notes/timeline/2026-11/huge.md'), 2 ** 40);
    } catch {
      return; // A filesystem without sparse files: the bounded read is still covered above.
    }
    expect(store.conceptFrontmatter('notes/timeline/2026-11/huge')).toBe(front);
    expect(store.conceptHead('notes/timeline/2026-11/huge')).toEqual({ frontmatter: front, bytes: 2 ** 40 });
    expect(store.conceptFileBytes('notes/timeline/2026-11/huge')).toBe(2 ** 40);
  });
});

describe('idle task list: the size of the core text the request carries', () => {
  const NOTE = ' its "## core/..." headings included. For information, not a task or a limit; it is not a file size or a token count.';
  const activeLine = (bytes: number, tag = 'gen.0') => `Core memory text in this request (active generation ${tag}): ${bytes} bytes (UTF-8),${NOTE}`;
  const pendingLine = (bytes: number, tag = 'gen.1') =>
    `Pending core text also in this request (generation ${tag}, not yet active): ${bytes} bytes (UTF-8), counted the same way.`;
  const front = '---\ntype: Memory\ntitle: A long title that no request carries\n---\n';

  test('coreTextBytes counts UTF-8 bytes of the assembled text: file headings and separators in, frontmatter and trimmed blank lines out', () => {
    // Two-, three- and four-byte characters: neither UTF-16 units nor characters.
    const body = 'Привіт, Ünï — 会議 🗓️';
    const one = snapshot([{ relativePath: 'core/a.md', content: `${front}\n${body}\n\n\n` }]);
    expect(one.text).toBe(`## core/a.md\n${body}`);
    expect(coreTextBytes(one)).toBe(new TextEncoder().encode(`## core/a.md\n${body}`).length);
    expect(coreTextBytes(one)).toBeGreaterThan(one.text.length);
    expect(coreTextBytes(one)).toBeLessThan(Buffer.byteLength(one.files[0]!.content) + '## core/a.md\n'.length);
    // The same body without frontmatter has the same size.
    expect(coreTextBytes(snapshot([{ relativePath: 'core/a.md', content: body }]))).toBe(coreTextBytes(one));
    // Two files: each under its heading, one blank line (two bytes) between them.
    const b = { relativePath: 'core/b.md', content: 'x' };
    const two = snapshot([one.files[0]!, b]);
    expect(coreTextBytes(two)).toBe(coreTextBytes(one) + 2 + coreTextBytes(snapshot([b])));
    expect(coreTextBytes(snapshot([]))).toBe(0);
  });

  test('the list ends with the active size, then the pending one; an empty core is 0 bytes', () => {
    const { listing, frontmatterOf } = scene([tl(1)], new Set([tl(1)]));
    const without = planIdleFoldTasks(listing, frontmatterOf, undefined);
    const active = planIdleFoldTasks(listing, frontmatterOf, undefined, DEFAULT_REVIEW_PROMPTS, { core: { active: { tag: 'gen.0', bytes: 0 } } });
    expect(active).toEqual({ ...without, text: `${without.text}\n${activeLine(0)}` });
    const both = planIdleFoldTasks(listing, frontmatterOf, undefined, DEFAULT_REVIEW_PROMPTS,
      { core: { active: { tag: 'gen.0', bytes: 41 }, pending: { tag: 'gen.1', bytes: 1234 } } });
    expect(both.text).toBe(`${without.text}\n${activeLine(41)}\n${pendingLine(1234)}`);
  });

  test('with no work to list the size stands alone, without the lead that asks for work', () => {
    const plan = planIdleFoldTasks({ concepts: [] }, () => null, 4000, DEFAULT_REVIEW_PROMPTS, { core: { active: { tag: 'gen.0', bytes: 70_000 } } });
    expect(plan.text).toBe(activeLine(70_000));
  });
});

describe('deferred work: the "idle_work" signal and the records Idle must still weigh', () => {
  const noChange = (more: Record<string, unknown>) => JSON.stringify({ action: 'no_change', summary: 's', candidates: [], ...more });
  const plan = (more: Record<string, unknown>) => JSON.stringify({ action: 'plan', summary: 's', candidates: ['c'],
    updates: [{ path: 'notes/a', mode: 'create', baseSha256: 'absent', content: 'x' }], ...more });

  test('a final decision\'s "idle_work": true is read only where offered; any other value is no signal', () => {
    for (const late of [false, true]) {
      const options = { tolerant: !late, late, idleWork: true };
      expect(parseReadBeforeWriteStep(noChange({ idle_work: true }), 4, options)).toMatchObject({ action: 'no_change', idleWork: true });
      expect(parseReadBeforeWriteStep(plan({ idle_work: true }), 4, options)).toMatchObject({ action: 'plan', idleWork: true });
      for (const other of [false, 'true', 1, null]) {
        expect(parseReadBeforeWriteStep(noChange({ idle_work: other }), 4, options)).not.toHaveProperty('idleWork');
      }
    }
    // Not offered: a tolerant pass ignores it, a strict (late) pass refuses the unknown key as before.
    expect(parseReadBeforeWriteStep(noChange({ idle_work: true }), 4, { tolerant: true })).not.toHaveProperty('idleWork');
    expect(() => parseReadBeforeWriteStep(noChange({ idle_work: true }), 4, { late: true })).toThrow('unsupported keys');
    expect(() => parseReadBeforeWriteStep(plan({ idle_work: true }), 4, { late: true })).toThrow('unsupported keys');
    // A lookup never carries it.
    expect(() => parseReadBeforeWriteStep(JSON.stringify({ action: 'lookup', summary: 's', candidates: [], shows: ['notes/a'], idle_work: true }),
      4, { late: true, idleWork: true })).toThrow('unsupported keys');
  });

  test('a record stays open with the signal in any language; a Gap record the Host cannot read as its parts stays open; legacy parts keep their meaning', () => {
    const ukrainian = 'Вирішено: Ада обрала вівторок для щотижневої зустрічі.\nВідкрито: нічого.\nДля ядра: Ада сказала «зустрічі по вівторках».';
    const german = 'Entschieden: nichts Neues.\nOffen: nichts.\nZuletzt: der Termin.';
    const english = 'Decided: Ada named Tuesdays.\nOpen: nothing.\nLast: the meeting day.';
    expect([ukrainian, german].map(handoffHasRecordParts)).toEqual([false, false]);
    expect(handoffHasRecordParts(english)).toBe(true);
    // The machine signal, whatever the kind and language.
    for (const kind of ['idle', 'full', 'manual', 'review', 'gap'] as const) {
      for (const handoff of [ukrainian, german, english, undefined]) {
        expect(timelineRecordNeedsFold({ kind, changed: false, idleWork: true, ...(handoff ? { handoff } : {}) })).toBe(true);
      }
    }
    // A Gap record without the signal: open unless it reads as the Host's parts with nothing for core.
    expect(timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff: ukrainian })).toBe(true);
    expect(timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff: german })).toBe(true);
    expect(timelineRecordNeedsFold({ kind: 'gap', changed: false })).toBe(true);
    expect(timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff: english })).toBe(false);
    expect(timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff: `${english}\nFor core: none.` })).toBe(false);
    expect(timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff: `${english}\nFor core: Ada said "Tuesdays".` })).toBe(true);
    expect(timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff: english, incomplete: true })).toBe(true);
    // Any other pass without the signal: as before, its no_change record is folded at once in any language.
    expect(timelineRecordNeedsFold({ kind: 'idle', changed: false, handoff: ukrainian })).toBe(false);
    expect(timelineRecordNeedsFold({ kind: 'full', changed: false, handoff: 'For core: a rule' })).toBe(false);
    expect(timelineRecordNeedsFold({ kind: 'idle', changed: true })).toBe(true);
  });

  test('legacy "For core:" parts in Markdown are read; any other mention of core keeps a Gap record open; an empty part does not', () => {
    const english = 'Decided: Ada named Tuesdays.\nOpen: nothing.\nLast: the meeting day.';
    const rule = 'Ada said "meetings are on Tuesdays from now on".';
    for (const label of ['**For core:**', '**For core**:', '- For core:', '* **For core:**', '## For core:', '> For core:', '__For core:__', '1. For core:']) {
      const inline = `${english}\n${label} ${rule}`;
      const below = `${english}\n${label}\n- ${rule}`;
      for (const handoff of [inline, below]) {
        expect([handoff, handoffHasForCore(handoff)]).toEqual([handoff, true]);
        expect([handoff, timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff })]).toEqual([handoff, true]);
      }
      for (const nothing of ['none', '*none*', '**None.**', '-', 'n/a']) {
        const handoff = `${english}\n${label} ${nothing}`;
        expect([handoff, handoffHasForCore(handoff)]).toEqual([handoff, false]);
        expect([handoff, timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff })]).toEqual([handoff, false]);
      }
    }
    // A heading may leave the colon out, alone on its line. With words after it on the line it is no label, and the
    // record stays open all the same, whatever the words.
    expect(handoffHasForCore(`${english}\n### For core\n- ${rule}`)).toBe(true);
    expect(handoffHasForCore(`${english}\n### For core\nnone`)).toBe(false);
    expect(timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff: `${english}\n### For core\nnone` })).toBe(false);
    for (const words of [rule, 'none']) {
      expect(handoffHasForCore(`${english}\n### For core ${words}`)).toBe(false);
      expect(timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff: `${english}\n### For core ${words}` })).toBe(true);
    }
    // Headings in Markdown are still the Host's parts; a later part ends the For core part.
    expect(handoffHasRecordParts('**Decided:** x.\n## Open\nnothing')).toBe(true);
    expect(handoffHasForCore('**For core:** none\n**Last:** the meeting day.')).toBe(false);
    // Mid-line: not a part the Host reads, but the record speaks of core, so a Gap record stays open.
    const midLine = `${english} **For core:** ${rule}`;
    expect(handoffHasForCore(midLine)).toBe(false);
    expect(timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff: midLine })).toBe(true);
    expect(timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff: `${english}\nNothing for core here.` })).toBe(true);
    // "For core" without a colon and not a heading is not a label, and plain words elsewhere are not core.
    expect(handoffHasForCore(`${english}\nFor core reasons we waited.`)).toBe(false);
    expect(timelineRecordNeedsFold({ kind: 'gap', changed: false, handoff: `${english}\nForecast: rain.` })).toBe(false);
  });

  test('the prompt key idleWork: a recipe text must keep "idle_work"', () => {
    expect(DEFAULT_REVIEW_PROMPTS.text('idleWork')).toContain('"idle_work": true');
    const own = 'Wenn der Eintrag Arbeit für Idle lässt, füge "idle_work": true hinzu.';
    expect(new ReviewPrompts(resolveReviewPrompts({ idleWork: own })).text('idleWork')).toBe(own);
    expect(() => resolveReviewPrompts({ idleWork: 'Say when work is left.' })).toThrow();
  });
});
