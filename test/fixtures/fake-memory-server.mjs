// SYNTHETIC stand-in for the OKFy memory connector: MCP over stdio with its
// tool names, and no bundle access at all. Started as `<launcher> serve <bundle>`.
import { createInterface } from 'node:readline';

const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const tools = ['okfy_show', 'okfy_overview', 'okfy_query', 'okfy_write', 'okfy_propose', 'okfy_history']
  .map(name => ({ name, description: `synthetic ${name}`, inputSchema: { type: 'object', properties: {} } }));
const lines = createInterface({ input: process.stdin });
lines.on('close', () => process.exit(0));
lines.on('line', line => {
  const { id, method } = JSON.parse(line);
  if (id === undefined || id === null) return;
  if (method === 'initialize') reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-memory', version: '0.0.0' } });
  else if (method === 'tools/list') reply(id, { tools });
  else reply(id, {});
});
