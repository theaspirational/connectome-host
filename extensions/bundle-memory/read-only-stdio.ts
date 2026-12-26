/**
 * Model-facing transport shared by ordinary turns and native Review. Omit
 * okfy_write, preserving discovery order and the scoped read schemas. The
 * Host's private Review writer discovers tools directly from pinned OKFy.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { ordinaryTool, READ_MAIN, scopedRead, scopedSearch, SearchFailedError, type OkfyQuery } from './notes-scope.js';

const [, , command, root, mode] = process.argv;
if (!command || !root) throw new Error('Missing bundle-memory stdio launcher or root');
if (mode !== undefined && mode !== READ_MAIN) throw new Error('Unknown bundle-memory stdio mode');
// gitPublication: every read is answered from the commit the checked-out branch names, and none from the working tree.
// Loaded only then.
const main = mode === READ_MAIN ? new (await import('./main-reads.js')).MainReads(root) : null;
const child = spawn(command, ['serve', root], { stdio: ['pipe', 'pipe', 'inherit'] });
// MCP stdio uses one JSON-RPC message per line. Match list replies by ID
// so tool results and notifications pass through unchanged.
const lists = new Set<string | number>();
// The searches asked of OKFy here, by the IDs they were sent with; their replies are not passed on.
const searches = new Map<string, { resolve(answer: Record<string, unknown>): void; reject(err: SearchFailedError): void }>();
let searched = 0;
const okfySearch: OkfyQuery = input => new Promise((resolve, reject) => {
  const id = `bundle-memory-search-${++searched}`;
  searches.set(id, { resolve, reject });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'okfy_query', arguments: input } }) + '\n');
});
function searchReply(reply: { result?: { isError?: boolean; content?: Array<{ text?: unknown }> }; error?: { message?: unknown } }): Record<string, unknown> {
  let answer: Record<string, unknown> | null = null;
  const text = reply.result?.content?.[0]?.text;
  try { answer = reply.result?.isError ? null : JSON.parse(String(text)); } catch { /* no usable answer */ }
  if (answer && typeof answer === 'object' && !answer.error) return answer;
  throw new SearchFailedError(`OKFy: ${String(answer?.message ?? reply.error?.message ?? text ?? 'no usable answer').slice(0, 300)}`);
}
createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
  let reply;
  try { reply = JSON.parse(line); } catch { process.stdout.write(line + '\n'); return; }
  const search = searches.get(reply?.id);
  if (search) {
    searches.delete(reply.id);
    try { search.resolve(searchReply(reply)); } catch (err) { search.reject(err as SearchFailedError); }
    return;
  }
  if (lists.delete(reply?.id) && Array.isArray(reply?.result?.tools)) {
    reply.result.tools = reply.result.tools
      .filter((tool: { name?: unknown } | null) => tool?.name !== 'okfy_write')
      .map((tool: unknown) => tool && typeof tool === 'object' ? ordinaryTool(tool as Record<string, unknown>, main !== null) : tool);
    line = JSON.stringify(reply);
  }
  process.stdout.write(line + '\n');
});
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let closing = false;
function stop() {
  if (closing) return;
  closing = true;
  lines.close();
  process.stdin.pause();
  child.stdin.end();
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
  timer.unref();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
lines.once('close', stop);
child.stdin.on('error', stop);
child.once('error', () => { process.exitCode = 1; stop(); });
child.once('close', () => { for (const { reject } of searches.values()) reject(new SearchFailedError('OKFy stopped')); });
child.once('close', code => { if (!closing) process.exitCode = code || 1; stop(); });

function reply(id: unknown, text: string, isError = false) {
  if (id !== undefined) process.stdout.write(JSON.stringify({
    jsonrpc: '2.0', id, result: { isError, content: [{ type: 'text', text }] },
  }) + '\n');
}

async function call(request: { id?: unknown; params?: { name?: unknown; arguments?: unknown } }) {
  try {
    const { name, arguments: given = {} } = request.params ?? {};
    if (!given || typeof given !== 'object' || Array.isArray(given)) throw new Error('Expected object arguments');
    const input = given as Record<string, unknown>;
    if (main) {
      const { text, isError } = await main.call(name as string, input, okfySearch);
      reply(request.id, text, isError);
      return;
    }
    const result = name === 'okfy_query' ? await scopedSearch(root, input, okfySearch) : scopedRead(root, name, input);
    if (result === undefined) {
      // Pass only the one checked read, never an extra state/instance
      // field or model-provided authorization.
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: request.id, method: 'tools/call', params: { name: 'okfy_show', arguments: input },
      }) + '\n');
    } else reply(request.id, JSON.stringify(result));
  } catch (error) {
    reply(request.id, error instanceof Error && error.message.startsWith('Bundle memory:')
      ? error.message : 'Bundle memory: scoped read refused; no bundle operation was dispatched', true);
  }
}

for await (const line of lines) {
  if (closing) break;
  let request;
  try { request = JSON.parse(line); } catch { continue; }
  if (!request || request.jsonrpc !== '2.0') continue;
  switch (request.method) {
    case 'initialize':
    case 'notifications/initialized':
    case 'ping':
    case 'tools/list':
      if (request.method === 'tools/list' && (typeof request.id === 'string' || typeof request.id === 'number')) {
        lists.add(request.id);
      }
      child.stdin.write(JSON.stringify(request) + '\n');
      break;
    case 'tools/call':
      // Not awaited: a search that waits for OKFy holds up no other read.
      void call(request);
      break;
    default:
      if (request.id !== undefined) process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Not available through the bundle-memory pilot' },
      }) + '\n');
  }
}
