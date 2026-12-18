/**
 * notes-structure: the tree of a notes/ branch in ordinary turns (notes-scope okfy_overview prefix/depth).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MAX_TREE_ENTRIES, noteTree, scopedRead } from '../extensions/bundle-memory/notes-scope.js';
import {
  digest, listMemory, moveBases, moveMemory, OkfyMoveRefusedError, okfyMoveInput, okfyTakesMove, reviewMoveRequestSha256,
  type CallTool,
} from '../extensions/bundle-memory/okfy.js';
import { continuationCreate, linkedConceptIds, unlinkedCreate } from '../extensions/bundle-memory/notes-structure.js';
import {
  MAX_REVIEW_TREE_ENTRIES,
  ReviewDecisionError,
  parseReadBeforeWriteStep,
  reviewTreeAnswer,
} from '../extensions/bundle-memory/review-runner.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function bundle(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'notes-tree-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const overview = (root: string, input: Record<string, unknown>) =>
  scopedRead(root, 'okfy_overview', input) as Record<string, unknown>;

describe('ordinary okfy_overview: the tree of a notes/ branch', () => {
  const FILES = {
    'notes/a.md': 'aa',
    'notes/users/owner.md': 'owner page',
    'notes/users/owner/rules/dispatch.md': 'dispatch rules',
    'notes/users/owner/rules/deep/x.md': 'x',
    'notes/users/guest.md': '123',
    'notes/projects/q3-2026.md': 'q3',
    'core/rules.md': 'not a note',
  };

  test('without prefix or depth the flat paged list is unchanged', () => {
    const root = bundle(FILES);
    expect(overview(root, { listing: true })).toEqual({
      scope: 'notes',
      concepts: ['notes/a', 'notes/projects/q3-2026', 'notes/users/guest', 'notes/users/owner',
        'notes/users/owner/rules/deep/x', 'notes/users/owner/rules/dispatch'].map((id) => ({ id })),
      total: 6,
    });
  });

  test('depth 1 from notes: folders count every page beneath them, pages carry their size', () => {
    const root = bundle(FILES);
    const tree = overview(root, { depth: 1 });
    expect(tree).toMatchObject({ scope: 'notes', prefix: 'notes', depth: 1, pages: 6, total: 3 });
    expect(tree.entries).toEqual([
      { path: 'notes/a', kind: 'page', bytes: 2 },
      { path: 'notes/projects', kind: 'folder', pages: 1 },
      { path: 'notes/users', kind: 'folder', pages: 4 },
    ]);
    expect(tree.truncated).toBeUndefined();
  });

  test('a deeper prefix and depth: a page beside a folder of the same name, deeper content folded', () => {
    const root = bundle(FILES);
    const tree = overview(root, { prefix: 'notes/users', depth: 2 });
    expect(tree).toMatchObject({ prefix: 'notes/users', depth: 2, pages: 4 });
    expect(tree.entries).toEqual([
      { path: 'notes/users/guest', kind: 'page', bytes: 3 },
      { path: 'notes/users/owner', kind: 'folder', pages: 2 },
      { path: 'notes/users/owner', kind: 'page', bytes: 10 },
      { path: 'notes/users/owner/rules', kind: 'folder', pages: 2 },
    ]);
    // The default depth is 2; a prefix with no pages is an empty tree.
    expect((overview(root, { prefix: 'notes/users' }) as { depth: number }).depth).toBe(2);
    expect(overview(root, { prefix: 'notes/nothing-here' })).toMatchObject({ pages: 0, entries: [], total: 0 });
  });

  test('paging: max_items caps the entries and truncated says more remain', () => {
    const root = bundle(FILES);
    const first = overview(root, { prefix: 'notes', depth: 8, max_items: 2 });
    expect(first).toMatchObject({ total: 11, truncated: true, next_offset: 2 });
    expect((first.entries as unknown[]).length).toBe(2);
    const last = overview(root, { prefix: 'notes', depth: 8, max_items: 2, offset: 10 });
    expect((last.entries as unknown[]).length).toBe(1);
    expect(last.truncated).toBeUndefined();
  });

  test('refuses a prefix outside notes/, a bad segment, a depth outside 1-8 and unknown keys', () => {
    const root = bundle(FILES);
    for (const prefix of ['core', 'core/rules', 'notes/', 'notes/Users', 'notes/../core', 'notes/a.md', '', 7]) {
      expect(() => overview(root, { prefix })).toThrow('Bundle memory: expected a canonical notes/ concept-ID prefix');
    }
    for (const depth of [0, 9, 1.5, '2']) {
      expect(() => overview(root, { depth })).toThrow('paging or result budget outside pilot bounds');
    }
    expect(() => overview(root, { depth: 2, max_items: MAX_TREE_ENTRIES + 1 })).toThrow('outside pilot bounds');
    expect(() => overview(root, { depth: 2, query: 'x' })).toThrow('unsupported notes argument');
  });

  test('a linked page is not listed in the tree', () => {
    const root = bundle({ 'notes/a.md': 'a', 'outside.md': 'secret' });
    symlinkSync(join(root, 'outside.md'), join(root, 'notes/link.md'));
    expect((overview(root, { depth: 1 }).entries as unknown[])).toEqual([{ path: 'notes/a', kind: 'page', bytes: 1 }]);
  });

  test('noteTree works on IDs without sizes', () => {
    expect(noteTree([{ id: 'core/a' }, { id: 'core/b/c' }, { id: 'notes/x' }], 'core', 1)).toEqual({
      pages: 2, entries: [{ path: 'core/a', kind: 'page' }, { path: 'core/b', kind: 'folder', pages: 1 }],
    });
  });
});

describe('Review lookup "tree"', () => {
  const parse = (value: unknown, options: Record<string, unknown> = { tolerant: true, tree: true }) =>
    parseReadBeforeWriteStep(JSON.stringify(value), 6, options);
  const code = (fn: () => unknown) => {
    try { fn(); } catch (err) { return err instanceof ReviewDecisionError ? `${err.code}${err.detail ? `/${err.detail}` : ''}` : String(err); }
    return 'accepted';
  };

  test('a lookup may carry trees alone; depth defaults to 2', () => {
    expect(parse({ action: 'lookup', tree: [{ path: 'notes/users' }, { path: 'core', depth: 1 }] })).toEqual({
      action: 'lookup', summary: '', candidates: [], queries: [], shows: [],
      trees: [{ path: 'notes/users', depth: 2 }, { path: 'core', depth: 1 }],
    });
  });

  test('bad trees are refused with a code; without the option a tree is ignored (tolerant) or refused (strict)', () => {
    expect(code(() => parse({ action: 'lookup', tree: 'notes' }))).toBe('field-invalid/tree:type');
    expect(code(() => parse({ action: 'lookup', tree: [1] }))).toBe('field-invalid/tree[0]:type');
    expect(code(() => parse({ action: 'lookup', tree: Array(5).fill({ path: 'notes' }) }))).toBe('field-invalid/tree:5>4');
    expect(code(() => parse({ action: 'lookup', tree: [{ path: 'dna' }] }))).toBe('path-refused/tree-dna');
    expect(code(() => parse({ action: 'lookup', tree: [{ path: 'meta' }] }))).toBe('path-refused/tree-root');
    expect(code(() => parse({ action: 'lookup', tree: [{ path: 'notes/' }] }))).toBe('path-refused/tree-shape');
    expect(code(() => parse({ action: 'lookup', tree: [{ path: 'notes', depth: 9 }] }))).toBe('field-invalid/tree[0].depth:type');
    expect(code(() => parse({ action: 'lookup', tree: [{ path: 'notes', depth: 0 }] }))).toBe('field-invalid/tree[0].depth:type');
    // Strict item keys outside the native lane.
    expect(code(() => parse({ action: 'lookup', tree: [{ path: 'notes', x: 1 }] }, { tree: true }))).toBe('field-invalid/tree[0]:type');
    // Where trees are not served: the native lane ignores the key (and an empty lookup is refused); strict refuses it.
    expect(code(() => parse({ action: 'lookup', tree: [{ path: 'notes' }] }, { tolerant: true }))).toBe('lookup-empty');
    expect(code(() => parse({ action: 'lookup', tree: [{ path: 'notes' }], queries: [{ text: 'x' }] }, {}))).toBe('unsupported-keys');
    // A late pass never takes a tree.
    expect(code(() => parse({ action: 'lookup', tree: [{ path: 'notes' }], queries: [{ text: 'x' }] }, { late: true, tree: true })))
      .toBe('unsupported-keys');
  });

  test('a tree answer lists folders and pages with titles; it is capped and says what it lacks', () => {
    const listing = { concepts: [{ id: 'notes/a', title: 'A' }, { id: 'notes/b/c', title: 'C', bytes: 5 }, { id: 'core/x', title: 'X' }] };
    expect(reviewTreeAnswer({ path: 'notes', depth: 1 }, listing, null)).toEqual({
      path: 'notes', depth: 1, pages: 2,
      entries: [{ path: 'notes/a', kind: 'page', title: 'A' }, { path: 'notes/b', kind: 'folder', pages: 1 }],
    });
    expect(reviewTreeAnswer({ path: 'notes/b', depth: 2 }, { ...listing, incomplete: 'x' }, null)).toEqual({
      path: 'notes/b', depth: 2, pages: 1, entries: [{ path: 'notes/b/c', kind: 'page', bytes: 5, title: 'C' }], incomplete: 'x',
    });
    expect(reviewTreeAnswer({ path: 'core', depth: 2 }, null, 'down')).toEqual({ path: 'core', depth: 2, unavailable: 'down' });
    const many = { concepts: Array.from({ length: MAX_REVIEW_TREE_ENTRIES + 5 }, (_, i) => ({ id: `notes/p${i}`, title: '' })) };
    const capped = reviewTreeAnswer({ path: 'notes', depth: 1 }, many, null);
    expect(capped.entries).toHaveLength(MAX_REVIEW_TREE_ENTRIES);
    expect(capped).toMatchObject({ pages: MAX_REVIEW_TREE_ENTRIES + 5, truncated: true });
  });

  test('listMemory pages the live listing, keeps core/ and notes/ only, and marks an incomplete scan', async () => {
    const asked: Array<Record<string, unknown>> = [];
    const pages = [
      { concepts: [{ id: 'notes/a', title: 'A', sha256: 'x' }, { id: 'meta/purpose', title: 'P' }, { id: 'dna/x' }], total: 3, next_offset: 500 },
      { concepts: [{ id: 'core/r', title: 'R'.repeat(200) }, { nope: 1 }], total: 5, unreadable: ['notes/bad'] },
    ];
    const callTool: CallTool = async (tool, input) => {
      expect(tool).toBe('okfy_overview');
      asked.push(input);
      return JSON.stringify(pages[asked.length - 1]);
    };
    const listing = await listMemory(callTool);
    expect(asked).toEqual([{ listing: true, max_items: 500, offset: 0 }, { listing: true, max_items: 500, offset: 500 }]);
    expect(listing.concepts.map((c) => c.id)).toEqual(['notes/a', 'core/r']);
    expect(listing.concepts[1]!.title.length).toBe(121);
    expect(listing.incomplete).toBe('the store could not read every concept');
    await expect(listMemory(async () => JSON.stringify({ error: 'E_X', message: 'no listing' }))).rejects.toThrow('no listing');
  });
});

describe('page structure checks', () => {
  test('links resolve as OKFy resolves them: root-relative, relative to the page folder, decoded, no fragment', () => {
    const text = [
      '[a](/notes/users/owner.md)', '[b](rules/dispatch.md#top)', '[c](../projects/q3-2026.md)', '[d](https://x.example/notes/y.md)',
      '[e](#heading)', '[f](/core/rules.md)', '[g](/meta/purpose.md)', '[h](../../../../outside.md)', '[i](/notes/with%20space.md)',
      '[j](/notes/users/owner)', '[k](%E0%A4%A.md)', '[l](./same.md)',
    ].join(' ');
    expect(linkedConceptIds('notes/users/index', text).sort()).toEqual([
      'core/rules', 'notes/projects/q3-2026', 'notes/users/owner', 'notes/users/rules/dispatch', 'notes/users/same',
    ]);
  });

  test('continuation creates: a continuation word always, a short number only beside the same ID without it', () => {
    const none = () => false;
    const create = (path: string) => ({ path, mode: 'create' });
    for (const path of ['notes/a/venue-part-2', 'notes/a/venue_part2', 'notes/a/venue-pt3', 'notes/a/venue-cont', 'notes/a/venue-continued',
      'notes/a/venue-more', 'notes/a/extra', 'notes/a/venue-extra-1', 'notes/a/part']) {
      expect([path, continuationCreate([create(path)], none)]).toEqual([path, 0]);
    }
    for (const path of ['notes/projects/q3-2026', 'notes/a/venue-2', 'notes/a/sprint_12', 'notes/a/departure', 'notes/a/account',
      'notes/timeline/2026-12/part-2', 'notes/a/furthermore-notes']) {
      expect([path, continuationCreate([create(path)], none)]).toEqual([path, -1]);
    }
    // Beside the same ID without the number: on disk, or in the same plan.
    expect(continuationCreate([create('notes/a/venue-2')], (id) => id === 'notes/a/venue')).toBe(0);
    expect(continuationCreate([{ path: 'notes/a/venue', mode: 'update' }, create('notes/a/venue_3')], none)).toBe(1);
    // A four-digit year never counts, even beside the shorter ID; an update is never judged.
    expect(continuationCreate([create('notes/projects/q3-2026')], () => true)).toBe(-1);
    expect(continuationCreate([{ path: 'notes/a/venue-part-2', mode: 'update' }], none)).toBe(-1);
  });

  test('unlinked creates: a new page links out, or another page of the plan links to it', () => {
    const create = (path: string, content: string) => ({ path, mode: 'create', content });
    const update = (path: string, content: string) => ({ path, mode: 'update', content });
    expect(unlinkedCreate([create('notes/a/new', 'no links here')])).toBe(0);
    expect(unlinkedCreate([create('notes/a/new', 'self [x](/notes/a/new.md) only')])).toBe(0);
    expect(unlinkedCreate([create('notes/a/new', 'see [parent](/notes/a.md)')])).toBe(-1);
    expect(unlinkedCreate([update('notes/a', '- [new](a/new.md)'), create('notes/a/new', 'no links')])).toBe(-1);
    expect(unlinkedCreate([create('notes/a/one', 'x'), create('notes/a/two', 'x [one](one.md)')])).toBe(-1);
    expect(unlinkedCreate([create('notes/timeline/2026-12/x', 'no links'), update('notes/a', 'no links')])).toBe(-1);
  });
});

describe('idle move: the plan entry', () => {
  const SHA = 'a'.repeat(64);
  const idle = (raw: string, opts: { deletes?: boolean; moves?: boolean; late?: boolean } = { moves: true }) =>
    parseReadBeforeWriteStep(raw, 6, { tolerant: true, ...opts });
  const plan = (...updates: Array<Record<string, unknown>>) => JSON.stringify({ action: 'plan', summary: 's', candidates: ['c'], updates });
  const move = { path: 'notes/old', mode: 'move', destination: 'notes/topic/new', baseSha256: SHA };
  const codeOf = (fn: () => unknown) => {
    try { fn(); } catch (err) { return err instanceof ReviewDecisionError ? `${err.code}${err.detail ? `/${err.detail}` : ''}` : String(err); }
    return 'accepted';
  };

  test('a move goes to the plan\'s own list; without the option, or in a late pass, it is an unsupported mode', () => {
    expect(idle(plan(move))).toEqual({ action: 'plan', summary: 's', candidates: ['c'], updates: [],
      moves: [{ path: 'notes/old', destination: 'notes/topic/new', baseSha256: SHA }] });
    expect(idle(plan(move, { path: 'notes/x', mode: 'delete', baseSha256: SHA }), { deletes: true, moves: true }))
      .toMatchObject({ moves: [{ path: 'notes/old' }], deletes: [{ path: 'notes/x' }] });
    expect(codeOf(() => idle(plan(move), {}))).toBe('mode-unsupported');
    expect(codeOf(() => idle(plan(move), { deletes: true }))).toBe('mode-unsupported');
    expect(codeOf(() => idle(plan(move), { moves: true, late: true }))).toBe('mode-unsupported');
  });

  test('what a move may name: a notes/ page outside the timeline to another such page, at a read base, with no content', () => {
    expect(codeOf(() => idle(plan({ ...move, path: 'core/rule' })))).toBe('path-refused/path-move-scope');
    expect(codeOf(() => idle(plan({ ...move, path: 'notes/timeline/2026-12/x' })))).toBe('path-refused/path-move-scope');
    expect(codeOf(() => idle(plan({ ...move, destination: 'core/rule' })))).toBe('path-refused/destination-move-scope');
    expect(codeOf(() => idle(plan({ ...move, destination: 'notes/timeline/2026-12/x' })))).toBe('path-refused/destination-move-scope');
    expect(codeOf(() => idle(plan({ ...move, destination: 'dna/10-fixture' })))).toMatch(/^path-refused\/destination-/);
    expect(codeOf(() => idle(plan({ ...move, destination: 'notes/old' })))).toBe('path-refused/destination-move-scope');
    expect(codeOf(() => idle(plan({ ...move, destination: 'notes/New.md' })))).toMatch(/^path-refused\/destination-/);
    expect(codeOf(() => idle(plan({ ...move, destination: undefined })))).toBe('field-invalid/updates[0].destination:type');
    expect(codeOf(() => idle(plan({ ...move, content: 'x' })))).toBe('content-invalid');
    expect(codeOf(() => idle(plan({ ...move, baseSha256: 'absent' })))).toBe('base-invalid');
  });

  test('one step for each page: a moved page or its new ID is named by no other entry', () => {
    const write = (path: string) => ({ path, mode: 'update', baseSha256: SHA, content: 'x' });
    expect(codeOf(() => idle(plan(move, write('notes/old'))))).toBe('conflicting-fields');
    expect(codeOf(() => idle(plan(move, write('notes/topic/new'))))).toBe('conflicting-fields');
    expect(codeOf(() => idle(plan(move, { ...move, path: 'notes/other' })))).toBe('conflicting-fields');
    expect(codeOf(() => idle(plan(move, { path: 'notes/x', mode: 'delete', baseSha256: SHA, replacedBy: 'notes/old' }),
      { deletes: true, moves: true }))).toBe('conflicting-fields');
    // A delete's "replacedBy" and a move's "destination" belong to their own modes.
    expect(codeOf(() => idle(plan({ path: 'notes/x', mode: 'delete', baseSha256: SHA, destination: 'notes/y' }),
      { deletes: true, moves: true }))).toBe('conflicting-fields');
    expect(codeOf(() => idle(plan({ ...move, replacedBy: 'notes/y' }), { deletes: true, moves: true }))).toBe('conflicting-fields');
    // Moves count toward the plan's size like its writes.
    expect(codeOf(() => parseReadBeforeWriteStep(plan(move, write('notes/z')), 1, { tolerant: true, moves: true }))).toBe('too-many-updates');
  });
});

describe('idle move: the OKFy side', () => {
  const OP = '0f0e0d0c-0b0a-4908-8706-050403020100';
  const SHA = 'a'.repeat(64);

  test('okfyTakesMove: an okfy_reorganize whose actions list move, beside okfy_links', () => {
    const reorganize = (actions: string) => ({ name: 'okfy_reorganize', description: `Move or delete a page. action=${actions}. Only split takes extract.` });
    const links = { name: 'okfy_links', description: 'Links.' };
    expect(okfyTakesMove([reorganize('move|split|merge|delete'), links])).toBe(true);
    expect(okfyTakesMove([reorganize('split|merge|delete'), links])).toBe(false);
    expect(okfyTakesMove([reorganize('move|split')])).toBe(false);
    expect(okfyTakesMove(undefined)).toBe(false);
  });

  test('moveBases: the page, its new ID as absent, and each notes/ page linking to it; a page outside notes/ refuses', async () => {
    const pages: Record<string, string> = { 'notes/a': 'See [old](/notes/old.md).\n', 'core/rule': 'See [old](/notes/old.md).\n' };
    const tool = (backlinks: string[]): CallTool => async (name, input) => {
      if (name === 'okfy_links') return JSON.stringify({ id: input.concept_id, backlinks });
      const id = input.concept_id as string;
      return JSON.stringify({ id, content: pages[id], sha256: digest(pages[id]!) });
    };
    expect(await moveBases(tool(['notes/a', 'notes/old']), 'notes/old', SHA, 'notes/new'))
      .toEqual({ 'notes/old': SHA, 'notes/new': 'absent', 'notes/a': digest(pages['notes/a']!) });
    expect(await moveBases(tool(['notes/a']), 'notes/old', SHA, 'notes/new', new Set(['notes/a'])))
      .toEqual({ 'notes/old': SHA, 'notes/new': 'absent' });
    await expect(moveBases(tool(['core/rule']), 'notes/old', SHA, 'notes/new')).rejects.toBeInstanceOf(OkfyMoveRefusedError);
  });

  test('the journal digest and the request of a move', () => {
    const bases = { 'notes/old': SHA, 'notes/new': 'absent' };
    const a = reviewMoveRequestSha256('notes/old', bases, 'notes/new');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(reviewMoveRequestSha256('notes/old', { 'notes/new': 'absent', 'notes/old': SHA }, 'notes/new')).toBe(a);
    expect(reviewMoveRequestSha256('notes/old', bases, 'notes/other')).not.toBe(a);
    expect(okfyMoveInput(OP, 'notes/old', bases, 'notes/new')).toEqual({
      action: 'move', source: 'notes/old', destination: 'notes/new', bases, operation_id: OP, actor: 'memory-review/1' });
  });

  test('moveMemory: only a committed direct receipt with the old ID absent and the new ID\'s version is a move', async () => {
    const bases = { 'notes/old': SHA, 'notes/new': 'absent' };
    const receipt = { channel: 'direct', effect: 'committed', persisted: true, operation_id: OP, bases: { ...bases },
      versions: { 'notes/old': 'absent', 'notes/new': 'b'.repeat(64) }, commit: 'c'.repeat(40) };
    const answering = (value: unknown): CallTool => async (name, input) => {
      expect(name).toBe('okfy_reorganize');
      expect(input).toMatchObject({ action: 'move', source: 'notes/old', destination: 'notes/new' });
      return JSON.stringify(value);
    };
    expect(await moveMemory(answering(receipt), 'notes/old', bases, OP, 'notes/new')).toEqual({ commit: 'c'.repeat(40), sha256: 'b'.repeat(64) });
    for (const bad of [
      { ...receipt, versions: { 'notes/old': SHA, 'notes/new': 'b'.repeat(64) } },
      { ...receipt, versions: { 'notes/old': 'absent' } },
      { ...receipt, effect: 'no-op' },
      { ...receipt, operation_id: 'other' },
    ]) {
      await expect(moveMemory(answering(bad), 'notes/old', bases, OP, 'notes/new')).rejects.toThrow();
    }
    await expect(moveMemory(answering(receipt), 'core/old', bases, OP, 'notes/new')).rejects.toThrow('only a notes/ page');
    await expect(moveMemory(answering(receipt), 'notes/old', bases, OP, 'notes/old')).rejects.toThrow('only a notes/ page');
  });
});
