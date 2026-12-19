#!/usr/bin/env bun
/**
 * Operator client for a durable native Memory Review write hold
 * (bundle-memory). It is a client of the running Host's existing Web UI
 * socket and nothing else: it authenticates with that Web UI's configured
 * `basicAuth` credentials, reads the holds the Host lists, and (only when
 * asked, and only for the exact hold the operator named) sends the one
 * `memory-review-reconcile` action. It reads no bundle, store or state file,
 * starts nothing and writes nothing.
 *
 *   WEBUI_URL=http://127.0.0.1:7340 WEBUI_USER=... WEBUI_PASS=... \
 *     bun scripts/memory-review-hold.ts list
 *
 *   WEBUI_URL=... WEBUI_USER=... WEBUI_PASS=... \
 *     bun scripts/memory-review-hold.ts reconcile \
 *       --agent <exact agent name> \
 *       --bundle-dna-sha256 <the recipe's pinned DNA manifest digest> \
 *       --operation <operation ID from the bundle-review-write-uncertain notice>
 *
 * `reconcile` first lists the holds and sends the action only when the Host
 * currently reports, for that agent, a readable hold whose bundle digest and
 * open operation are exactly the two values given. The Host checks the same
 * binding again itself. Credentials come from the environment, never from
 * arguments.
 *
 * Exit status: 0 listed / reconciled; 2 usage; 3 the hold stays (or the named
 * hold is not the current one: nothing was sent); 4 no connection, refused
 * credentials, or no answer. No answer is not an outcome: run `list` again.
 */
import { randomUUID } from 'node:crypto';
import {
  MEMORY_REVIEW_OP_OUTCOMES,
  MEMORY_REVIEW_OP_STATUSES,
  MEMORY_REVIEW_RECONCILE_TEXT,
  type MemoryReviewHoldWire,
  type MemoryReviewHoldsMessage,
  type MemoryReviewReconcileCode,
  type MemoryReviewReconcileResultMessage,
} from '../src/web/protocol.js';

const SHA256_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
/** How long one answer is awaited. A drain of the Host's own writer can take its full stop escalation. */
const DEFAULT_ANSWER_TIMEOUT_MS = 120_000;

export class MemoryReviewClientError extends Error {}

type Frame = Record<string, unknown>;

export interface MemoryReviewHoldClient {
  listHolds(): Promise<MemoryReviewHoldsMessage>;
  reconcile(binding: { agent: string; bundleDnaSha256: string; operationId: string }): Promise<MemoryReviewReconcileResultMessage>;
  close(): void;
}

/** Printable ASCII only, bounded: nothing a Host sent can move the terminal or flood it. */
function shown(value: unknown, max = 128): string {
  return String(value).replace(/[^\x21-\x7e]+/g, '?').slice(0, max);
}

/**
 * Open one authenticated operator session on the Web UI socket. Rejects with
 * a fixed message when the socket cannot be opened or the session is not a
 * full (credentialed) one.
 */
export async function openMemoryReviewHoldClient(opts: {
  url: string;
  username: string;
  password: string;
  answerTimeoutMs?: number;
}): Promise<MemoryReviewHoldClient> {
  let base: URL;
  try {
    base = new URL(opts.url);
  } catch {
    throw new MemoryReviewClientError('WEBUI_URL is not a URL');
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new MemoryReviewClientError('WEBUI_URL must be an http or https URL');
  }
  const answerTimeoutMs = opts.answerTimeoutMs ?? DEFAULT_ANSWER_TIMEOUT_MS;
  const wsUrl = `${base.protocol === 'https:' ? 'wss:' : 'ws:'}//${base.host}/ws`;
  const authorization = `Basic ${Buffer.from(`${opts.username}:${opts.password}`).toString('base64')}`;
  const ws = new WebSocket(wsUrl, { headers: { origin: base.origin, authorization } } as never);
  const frames: Frame[] = [];
  let failure: string | null = null;
  let wake: (() => void) | null = null;
  const signal = () => { wake?.(); wake = null; };
  ws.addEventListener('message', (event) => {
    try {
      const frame = JSON.parse(String(event.data)) as unknown;
      if (frame && typeof frame === 'object' && !Array.isArray(frame)) frames.push(frame as Frame);
    } catch {
      // Not a frame of this protocol.
    }
    signal();
  });
  ws.addEventListener('error', () => { failure ??= 'the Web UI socket could not be opened (wrong address, or the credentials were refused)'; signal(); });
  ws.addEventListener('close', () => { failure ??= 'the Web UI socket closed'; signal(); });

  /** The first frame the predicate accepts. A timeout or a closed socket rejects: neither is an answer. */
  async function until(match: (frame: Frame) => boolean, scanned = 0): Promise<Frame> {
    const deadline = Date.now() + answerTimeoutMs;
    for (;;) {
      for (; scanned < frames.length; scanned++) {
        if (match(frames[scanned]!)) return frames[scanned]!;
      }
      if (failure) throw new MemoryReviewClientError(failure);
      const left = deadline - Date.now();
      if (left <= 0) throw new MemoryReviewClientError('no answer from the Host in time; that is not an outcome: list the holds again');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 250));
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  }

  let first: Frame;
  try {
    first = await until((f) => f.type === 'welcome' || f.type === 'observer-auth-required');
  } catch (err) {
    ws.close();
    throw err;
  }
  if (first.type !== 'welcome') {
    ws.close();
    throw new MemoryReviewClientError('the Web UI did not accept the credentials as an operator session');
  }

  async function ask(message: Frame, answerType: string): Promise<Frame> {
    const corrId = randomUUID();
    const scanned = frames.length;
    ws.send(JSON.stringify({ ...message, corrId }));
    const answer = await until((f) => f.corrId === corrId && (f.type === answerType || f.type === 'error'), scanned);
    if (answer.type === 'error') {
      throw new MemoryReviewClientError(`the Host refused the request: ${shown(answer.message, 240).replace(/\?/g, ' ')}`);
    }
    return answer;
  }

  return {
    async listHolds() {
      const answer = await ask({ type: 'request-memory-review-holds' }, 'memory-review-holds');
      if (!Array.isArray(answer.holds)) throw new MemoryReviewClientError('the Host answered with an unexpected shape');
      return answer as unknown as MemoryReviewHoldsMessage;
    },
    async reconcile(binding) {
      const answer = await ask({ type: 'memory-review-reconcile', ...binding }, 'memory-review-reconcile-result');
      return answer as unknown as MemoryReviewReconcileResultMessage;
    },
    close() {
      failure ??= 'the Web UI socket closed';
      ws.close();
    },
  };
}

export function renderHold(hold: MemoryReviewHoldWire): string[] {
  const lines = [
    `agent ${shown(hold.agent)}`,
    `  bundle DNA sha256  ${shown(hold.bundleDnaSha256)}`,
    `  generations        active ${shown(hold.activeGeneration, 16)}, pending ${shown(hold.pendingGeneration ?? 'none', 16)}; reviewed through ${shown(hold.reviewedThroughSequence, 20)}`,
  ];
  if (!hold.readable || typeof hold.openOperationId !== 'string') {
    lines.push('  record             NOT READABLE or not bound to this state: it names no operation and cannot be reconciled');
    return lines;
  }
  lines.push(
    `  open operation     ${shown(hold.openOperationId)}`,
    `  plan               ${shown(hold.planId)} (${shown(hold.state, 16)}${hold.blockedReason ? `, ${shown(hold.blockedReason, 32)}` : ''})`,
    `  writer             ${hold.writerOfThisHost
      ? 'launched by this running Host process'
      : 'of another Host process: a dispatched operation without a commit cannot be settled'}`,
  );
  for (const op of hold.ops) {
    lines.push(`  op ${shown(op.operationId)}  ${shown(op.mode, 8)}  ${shown(op.status, 12)}  ${shown(op.conceptId)}`);
  }
  return lines;
}

export function renderResult(result: MemoryReviewReconcileResultMessage): string[] {
  const code: MemoryReviewReconcileCode =
    typeof result.code === 'string' && Object.hasOwn(MEMORY_REVIEW_RECONCILE_TEXT, result.code) ? result.code : 'unclassified';
  const resolved = result.resolved === true && code === 'reconciled';
  const lines = [
    resolved ? `RECONCILED (${code})` : `NOT RECONCILED, the hold stays (${code})`,
    `  ${MEMORY_REVIEW_RECONCILE_TEXT[code]}`,
  ];
  if (typeof result.bundleHead === 'string') lines.push(`  bundle HEAD ${shown(result.bundleHead, 64)}`);
  if (resolved && typeof result.reviewedThroughSequence === 'number') {
    lines.push(`  reviewed frontier unchanged at ${shown(result.reviewedThroughSequence, 20)}`);
  }
  if (resolved && typeof result.pendingGeneration === 'string') {
    lines.push(`  landed core staged as ${shown(result.pendingGeneration, 16)} (not active, not credited)`);
  }
  for (const op of Array.isArray(result.ops) ? result.ops.slice(0, 8) : []) {
    if (!(MEMORY_REVIEW_OP_STATUSES as readonly unknown[]).includes(op?.recorded) ||
        !(MEMORY_REVIEW_OP_OUTCOMES as readonly unknown[]).includes(op?.outcome)) continue;
    lines.push(`  op ${shown(op.operationId)}  recorded=${op.recorded}  outcome=${op.outcome}  ${shown(op.conceptId)}`);
  }
  if (result.reviewClientClosed) lines.push('  The Review client is closed and was not reopened: restart the module to review again');
  return lines;
}

const USAGE = [
  'usage: memory-review-hold.ts list',
  '       memory-review-hold.ts reconcile --agent <name> --bundle-dna-sha256 <64 hex> --operation <uuid>',
  'environment: WEBUI_URL, WEBUI_USER, WEBUI_PASS (the Web UI\'s configured basicAuth)',
];

/** The command line. `out` receives every line; the status is returned, never thrown. */
export async function runMemoryReviewHoldCli(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  out: (line: string) => void,
  opts: { answerTimeoutMs?: number } = {},
): Promise<number> {
  const usage = (problem?: string): number => {
    if (problem) out(problem);
    USAGE.forEach(out);
    return 2;
  };
  const [verb, ...rest] = argv;
  if (verb !== 'list' && verb !== 'reconcile') return usage();
  const named = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i]!;
    const value = rest[i + 1];
    if (!['--agent', '--bundle-dna-sha256', '--operation'].includes(flag) || value === undefined || named.has(flag)) return usage();
    named.set(flag, value);
  }
  if (verb === 'list' && named.size > 0) return usage();
  const agent = named.get('--agent');
  const bundleDnaSha256 = named.get('--bundle-dna-sha256');
  const operationId = named.get('--operation');
  if (verb === 'reconcile') {
    if (!agent || agent.length > 128 || !bundleDnaSha256 || !SHA256_RE.test(bundleDnaSha256) || !operationId || !UUID_RE.test(operationId)) {
      return usage('reconcile needs --agent, --bundle-dna-sha256 (64 lowercase hex) and --operation (a lowercase UUID), exactly');
    }
  }
  const { WEBUI_URL: url, WEBUI_USER: username, WEBUI_PASS: password } = env;
  if (!url || !username || !password) return usage('WEBUI_URL, WEBUI_USER and WEBUI_PASS must be set');

  let client: MemoryReviewHoldClient | undefined;
  try {
    client = await openMemoryReviewHoldClient({ url, username, password, ...opts });
    const listing = await client.listHolds();
    if (verb === 'list') {
      if (listing.holds.length === 0) out('No durable Memory Review write hold is recorded on this Host.');
      for (const hold of listing.holds) renderHold(hold).forEach(out);
      if (listing.truncated) out('More agents hold a record than are listed here.');
      return 0;
    }
    // Send only for the hold the Host reports now, and only when it is exactly the one named.
    const hold = listing.holds.find((h) => h.agent === agent);
    if (!hold) {
      out('NOT SENT: the Host lists no durable hold for that exact agent name.');
      return 3;
    }
    if (!hold.readable || typeof hold.openOperationId !== 'string') {
      out('NOT SENT: that agent\'s stored record is not readable or not bound; it cannot be reconciled.');
      return 3;
    }
    if (hold.bundleDnaSha256 !== bundleDnaSha256) {
      out('NOT SENT: the agent\'s bundle DNA digest is not the one given. Check the recipe\'s pinned digest; do not copy the listed one to make it fit.');
      return 3;
    }
    if (hold.openOperationId !== operationId) {
      out('NOT SENT: the given operation is not the open operation of the agent\'s current hold.');
      renderHold(hold).forEach(out);
      return 3;
    }
    const result = await client.reconcile({ agent: agent!, bundleDnaSha256: bundleDnaSha256!, operationId: operationId! });
    renderResult(result).forEach(out);
    return result.resolved === true && result.code === 'reconciled' ? 0 : 3;
  } catch (err) {
    out(err instanceof MemoryReviewClientError ? `ERROR: ${err.message}` : 'ERROR: the client failed unexpectedly');
    return 4;
  } finally {
    client?.close();
  }
}

if (import.meta.main) {
  process.exitCode = await runMemoryReviewHoldCli(process.argv.slice(2), process.env, (line) => console.log(line));
}
