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

  test('a restart in between: the stored cursor round-trips and the next pass resumes where the last one stopped', () => {
    const ids = Array.from({ length: 450 }, (_, n) => tl(n + 1));
    const { listing, frontmatterOf } = scene(ids, new Set([tl(430)]));
    const before = passes(() => listing, frontmatterOf, 2);
    expect(before.plans.map((p) => p.text)).toEqual([null, null]);
    expect(before.stored).toEqual({ version: 1, timeline: tl(400) });
    // A cold start: only the stored JSON is left.
    const after = passes(() => listing, frontmatterOf, 1, JSON.parse(JSON.stringify(before.stored)));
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
    expect(first.cursor.timeline).toBe(tl(200));
    // The late page sorts before every page read so far.
    listing = { concepts: [concept(late), ...ids.map((id) => concept(id))] };
    reads.length = 0;
    const second = planIdleFoldTasks(listing, frontmatterOf, undefined, DEFAULT_REVIEW_PROMPTS, { cursor: first.cursor });
    expect(listed(second.text)).toEqual([late]);
    expect(reads.slice(0, 61)).toEqual([...ids.slice(200), late]);
  });

  test('at most ten open pages a pass, oldest first; the next pass goes on after the last page read', () => {
    const ids = Array.from({ length: 30 }, (_, n) => tl(n + 1));
    const { listing, frontmatterOf } = scene(ids, new Set(ids));
    const { plans } = passes(() => listing, frontmatterOf, 4);
    expect(plans.map((p) => listed(p.text))).toEqual([ids.slice(0, 10), ids.slice(10, 20), ids.slice(20, 30), ids.slice(0, 10)]);
    expect(plans[0]!.timeline).toEqual({ total: 30, checked: 10, open: IDLE_FOLD_TASK_TIMELINE_PAGES, unreadable: 0 });
  });

  test('a wrapped list is still oldest first', () => {
    const ids = Array.from({ length: 12 }, (_, n) => tl(n + 1));
    const { listing, frontmatterOf } = scene(ids, new Set([tl(2), tl(11)]));
    const plan = planIdleFoldTasks(listing, frontmatterOf, undefined, DEFAULT_REVIEW_PROMPTS, { cursor: { version: 1, timeline: tl(8) } });
    expect(listed(plan.text)).toEqual([tl(2), tl(11)]);
    // The whole listing was read: no coverage line.
    expect(plan.text).not.toContain('checked for this list');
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
    // The timeline is never sized; a listed size is used as it is.
    expect(asked).not.toContain(tl(1));
    expect(plan.sizes).toEqual({ total: 6, checked: 4, oversized: 3 });
    const listedSize = planIdleFoldTasks({ concepts: [concept(notes(1), 'x', 5000)] }, () => null, 4000, DEFAULT_REVIEW_PROMPTS,
      { sizeOf: () => { throw new Error('not asked'); } });
    expect(listedSize.text).toContain(`- ${notes(1)}: 5000 bytes`);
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
