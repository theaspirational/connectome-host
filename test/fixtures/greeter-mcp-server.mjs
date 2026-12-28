// SYNTHETIC MCP server over stdio with one tool, `greet`: it answers with its own GREETING and the name it is given.
import { createInterface } from 'node:readline';

const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const greet = { name: 'greet', description: 'Greets by name.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } };
const lines = createInterface({ input: process.stdin });
lines.on('close', () => process.exit(0));
lines.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || id === null) return;
  if (method === 'initialize') reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'greeter', version: '1.0.0' } });
  else if (method === 'tools/list') reply(id, { tools: [greet] });
  else if (method === 'tools/call') reply(id, { content: [{ type: 'text', text: `${process.env.GREETING ?? 'Hello'}, ${params.arguments.name}!` }] });
  else reply(id, {});
});
