import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { ordinaryTool } from '../extensions/bundle-memory/notes-scope.js';

test('shared model discovery omits only okfy_write and a named write never reaches OKFy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memory-stdio-'));
  const server = join(root, 'server');
  const write = { name: 'okfy_write', inputSchema: { type: 'object', properties: { write_origin: {} } } };
  const tools = [{ name: 'okfy_show' }, write, { name: 'okfy_query' }, { name: 'okfy_overview' },
    { name: 'okfy_history', description: 'unchanged' }, { name: 'okfy_write_history' }];
  writeFileSync(server, `#!${process.execPath}
import { createInterface } from 'node:readline';
const calls = [];
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'tools/call') calls.push(params.name);
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: ${JSON.stringify(tools)}, calls } }));
}`, { mode: 0o700 });
  const child = spawn(process.execPath, ['extensions/bundle-memory/read-only-stdio.ts', server, root]);
  const exited = once(child, 'close');
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function request(id: number | string, method: string, params?: object) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const line = await lines.next();
      if (line.done) throw new Error('Memory facade closed before replying');
      const reply = JSON.parse(line.value);
      expect(reply.id).toBe(id);
      return reply.result;
    }
    const first = await request('list', 'tools/list');
    expect(first.tools).toEqual(tools.filter(tool => tool !== write).map(ordinaryTool));
    const denied = await request(2, 'tools/call', {
      name: 'okfy_write', arguments: { concept_id: 'notes/x', content: 'not authorized', expect_sha256: 'absent' },
    });
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain('no bundle operation was dispatched');
    expect(await request(3, 'tools/list')).toEqual({ tools: first.tools, calls: [] });
  } finally {
    child.stdin.end();
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
});
