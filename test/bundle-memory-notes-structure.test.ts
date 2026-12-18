/**
 * notes-structure: the tree of a notes/ branch in ordinary turns (notes-scope okfy_overview prefix/depth).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MAX_TREE_ENTRIES, noteTree, scopedRead } from '../extensions/bundle-memory/notes-scope.js';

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
