/**
 * notes-structure: the tree of a notes/ branch in ordinary turns (notes-scope okfy_overview prefix/depth).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MAX_TREE_ENTRIES, noteTree, scopedRead } from '../extensions/bundle-memory/notes-scope.js';
import { listMemory, type CallTool } from '../extensions/bundle-memory/okfy.js';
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
