/**
 * Model-facing transport shared by ordinary turns and native Review. Omit
 * okfy_write, preserving discovery order and the scoped read schemas. The
 * Host's private Review writer discovers tools directly from pinned OKFy.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { ordinaryTool, READ_MAIN, scopedRead, scopedSearch, SearchFailedError, type OkfyQuery } from './notes-scope.js';

const [, , command, root, mode] = process.argv;
if (!command || !root) throw new Error('Missing bundle-memory stdio launcher or root');
if (mode !== undefined && mode !== READ_MAIN) throw new Error('Unknown bundle-memory stdio mode');
// gitPublication: every read is answered from the commit the checked-out branch names, and none from the working tree.
// Loaded only then.
const main = mode === READ_MAIN ? new (await import('./main-reads.js')).MainReads(root) : null;
/** A search that OKFy has not answered by then is over: OKFy hangs, and is started again. Below the Host's own 60 seconds. */
const SEARCH_DEADLINE_MS = 50_000;

type Request = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown } };
type Reply = {
  id?: unknown; error?: { message?: unknown };
  result?: { tools?: unknown; isError?: boolean; content?: Array<{ text?: unknown }> };
};
interface Pending { answer(reply: Reply): void; stopped(): void }
/** One OKFy process, and what was asked of it and not yet answered, by request ID. */
interface Okfy { child: ChildProcess & { stdin: Writable }; pending: Map<unknown, Pending>; spoke: boolean }
let okfy: Okfy | null = null;
let initialize: unknown;
let closing = false;
let asked = 0;

/** MCP stdio uses one JSON-RPC message per line. Split at the line feed alone: readline also ends a line at U+2028. */
function eachLine(stream: Readable, take: (line: string) => void) {
  let rest = '';
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop()!;
    lines.forEach(take);
  });
}

/** Lone halves of a surrogate pair become U+FFFD: OKFy drops a request that has one, and never answers it. */
function send(to: Okfy, request: object, pending?: Pending) {
  const { id } = request as Request;
  if (id !== undefined && pending) to.pending.set(id, pending);
  to.child.stdin.write(JSON.stringify(request, (_, value) => typeof value === 'string' ? value.replace(/\p{Surrogate}/gu, '\uFFFD') : value) + '\n');
}

/** The running OKFy. One that ended since the Host's handshake is started again here, by the next call that needs it. */
function running(): Okfy {
  if (okfy) return okfy;
  const child = spawn(command!, ['serve', root!], { stdio: ['pipe', 'pipe', 'inherit'] });
  const self: Okfy = okfy = { child, pending: new Map() };
  eachLine(child.stdout, line => {
    let reply: Reply | null;
    try { reply = JSON.parse(line); } catch { process.stdout.write(line + '\n'); return; }
    const pending = self.pending.get(reply?.id);
    if (!pending) { process.stdout.write(line + '\n'); return; }
    self.pending.delete(reply!.id);
    pending.answer(reply!);
  });
  let ended = false;
  const end = (code?: number | null) => {
    if (ended) return;
    ended = true;
    if (okfy === self) okfy = null;
    for (const { stopped } of self.pending.values()) stopped();
    // Never answered the handshake: a launcher that cannot work, which the Host must see.
    if (!closing && !initialize) { process.exitCode = code || 1; stop(); }
  };
  child.stdin.on('error', () => {}); // it ended, and `close` follows
  child.once('error', () => end());
  child.once('close', end);
  if (initialize) {
    const id = `bundle-memory-${++asked}`;
    send(self, { ...initialize, id }, { answer() {}, stopped() {} });
    send(self, { jsonrpc: '2.0', method: 'notifications/initialized' });
  }
  return self;
}

const okfySearch: OkfyQuery = input => new Promise((resolve, reject) => {
  const to = running();
  const failed = (why: string) => { clearTimeout(timer); reject(new SearchFailedError(why)); };
  const timer = setTimeout(() => {
    failed(`OKFy gave no answer in ${SEARCH_DEADLINE_MS / 1000} seconds and is started again`);
    to.child.kill('SIGKILL');
  }, SEARCH_DEADLINE_MS);
  send(to, { jsonrpc: '2.0', id: `bundle-memory-${++asked}`, method: 'tools/call', params: { name: 'okfy_query', arguments: input } }, {
    stopped: () => failed('OKFy stopped'),
    answer({ result, error }) {
      let answer: Record<string, unknown> | null = null;
      const text = result?.content?.[0]?.text;
      try { answer = result?.isError ? null : JSON.parse(String(text)); } catch { /* no usable answer */ }
      if (!answer || typeof answer !== 'object' || answer.error) {
        failed(`OKFy: ${String(answer?.message ?? error?.message ?? text ?? 'no usable answer').slice(0, 300)}`);
        return;
      }
      clearTimeout(timer);
      resolve(answer);
    },
  });
});

/** The Host's own request, sent on; its reply goes back unchanged, but for the list of tools. */
function forward(request: Request) {
  const to = running();
  send(to, request, {
    stopped() {
      const why = 'Bundle memory: OKFy stopped before it answered; the next call starts it again';
      if (request.method === 'tools/call') reply(request.id, why, true);
      else process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: why } }) + '\n');
    },
    answer(answer) {
      if (request.method === 'initialize' && answer.result) initialize = request;
      if (request.method === 'tools/list' && Array.isArray(answer.result?.tools)) {
        answer.result.tools = answer.result.tools
          .filter((tool: { name?: unknown } | null) => tool?.name !== 'okfy_write')
          .map((tool: unknown) => tool && typeof tool === 'object' ? ordinaryTool(tool as Record<string, unknown>, main !== null) : tool);
      }
      process.stdout.write(JSON.stringify(answer) + '\n');
    },
  });
}

function stop() {
  if (closing) return;
  closing = true;
  process.stdin.destroy();
  const child = okfy?.child;
  if (!child) return;
  child.stdin.end();
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
  timer.unref();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);

function reply(id: unknown, text: string, isError = false) {
  if (id !== undefined) process.stdout.write(JSON.stringify({
    jsonrpc: '2.0', id, result: { isError, content: [{ type: 'text', text }] },
  }) + '\n');
}

async function call(request: Request) {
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
      forward({ jsonrpc: '2.0', id: request.id, method: 'tools/call', params: { name: 'okfy_show', arguments: input } });
    } else reply(request.id, JSON.stringify(result));
  } catch (error) {
    reply(request.id, error instanceof Error && error.message.startsWith('Bundle memory:')
      ? error.message : 'Bundle memory: scoped read refused; no bundle operation was dispatched', true);
  }
}

// The Host's handshake shows whether the launcher works, so OKFy is started for it at once.
running();
eachLine(process.stdin, line => {
  if (closing) return;
  let request: Request | null;
  try { request = JSON.parse(line); } catch { return; }
  if (!request || request.jsonrpc !== '2.0') return;
  switch (request.method) {
    case 'initialize':
    case 'notifications/initialized':
    case 'ping':
    case 'tools/list':
      forward(request);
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
});
process.stdin.once('end', stop).once('close', stop);
