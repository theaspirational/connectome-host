import { expect, test } from 'bun:test';
import { calledTool, carryRenamedTools } from '../extensions/bundle-memory/agent-tool-names.js';
import { ordinaryTool } from '../extensions/bundle-memory/notes-scope.js';

test('a read is called by its name or by the one it had before, and any other name is left as it is', () => {
  for (const [name, read] of [['search', 'okfy_query'], ['read', 'okfy_show'], ['overview', 'okfy_overview']] as const) {
    expect(ordinaryTool({ name: read }).name).toBe(name);
    expect(calledTool(name)).toBe(read);
    expect(calledTool(read)).toBe(read);
  }
  for (const other of ['okfy_write', 'timeline', 'toString', '']) expect(calledTool(other)).toBe(other);
});

test("the recipe's lists hold for a renamed tool under both names", () => {
  // Allowed by either name: allowed by both, and nothing that was not named.
  const allowed = { allowedTools: ['memory--okfy_query', 'shell--launch', 'memory--read'] };
  const list = allowed.allowedTools;
  expect(carryRenamedTools(allowed)).toEqual([]);
  expect(list).toEqual(['memory--okfy_query', 'shell--launch', 'memory--read', 'memory--search', 'memory--okfy_show']);
  expect(carryRenamedTools(allowed)).toEqual([]);
  expect(list).toHaveLength(5);
  const all = { allowedTools: 'all' };
  expect(carryRenamedTools(all)).toEqual([]);
  expect(all).toEqual({ allowedTools: 'all' });
  // Refused by either name: refused by both. The list itself stays the operator's.
  const denyTools = ['memory--okfy_show', 'memory--search', 'shell--launch'];
  expect(carryRenamedTools({ denyTools }).sort())
    .toEqual(['memory--okfy_query', 'memory--okfy_show', 'memory--read', 'memory--search']);
  expect(denyTools).toHaveLength(3);
  expect(carryRenamedTools({})).toEqual([]);
});
