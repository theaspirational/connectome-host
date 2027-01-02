#!/usr/bin/env bun
/**
 * Operator client for a durable native Memory Review write hold
 * (bundle-memory). It is a client of the running Host's Web UI and nothing
 * else: it authenticates with that Web UI's configured `basicAuth`
 * credentials, reads the holds the Host lists (GET
 * /ext/bundle-memory/review-holds), and (only when asked, and only for the
 * exact hold the operator named) sends the one reconciliation (POST
 * /ext/bundle-memory/review-reconcile). It reads no bundle, store or state
 * file, starts nothing and writes nothing.
 *
 *   WEBUI_URL=http://127.0.0.1:7340 WEBUI_USER=... WEBUI_PASS=... \
 *     bun extensions/bundle-memory/scripts/memory-review-hold.ts list
 *
 *   WEBUI_URL=... WEBUI_USER=... WEBUI_PASS=... \
 *     bun extensions/bundle-memory/scripts/memory-review-hold.ts reconcile \
 *       --agent <exact agent name> \
 *       --bundle-dna-sha256 <the recipe's pinned DNA manifest digest; with gitPublication, which pins none, scripts/dna-digest.ts says it> \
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
import {
  MEMORY_REVIEW_OP_OUTCOMES,
  MEMORY_REVIEW_OP_STATUSES,
  MEMORY_REVIEW_RECONCILE_TEXT,
  REVIEW_HOLDS_ROUTE,
  REVIEW_RECONCILE_ROUTE,
  type MemoryReviewHoldWire,
  type MemoryReviewHoldsAnswer,
  type MemoryReviewReconcileCode,
  type MemoryReviewReconcileResult,
} from '../review-hold-routes.js';

const SHA256_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
/** How long one answer is awaited. A drain of the Host's own writer can take its full stop escalation. */
const DEFAULT_ANSWER_TIMEOUT_MS = 120_000;

export class MemoryReviewClientError extends Error {}

export interface MemoryReviewHoldClient {
  listHolds(): Promise<MemoryReviewHoldsAnswer>;
  reconcile(binding: { agent: string; bundleDnaSha256: string; operationId: string }): Promise<MemoryReviewReconcileResult>;
  close(): void;
}

/** Printable ASCII only, bounded: nothing a Host sent can move the terminal or flood it. */
function shown(value: unknown, max = 128): string {
  return String(value).replace(/[^\x21-\x7e]+/g, '?').slice(0, max);
}

/**
 * A client of the Web UI's Memory Review routes as one authenticated
 * operator. Rejects with a fixed message when the URL is not an http(s) one.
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
  const authorization = `Basic ${Buffer.from(`${opts.username}:${opts.password}`).toString('base64')}`;
  const aborts = new Set<AbortController>();

  /** One request to an extension route; the JSON answer, or a fixed error. A timeout is not an answer. */
  async function ask(route: string, init: { method: 'GET' | 'POST'; body?: unknown }): Promise<Record<string, unknown>> {
    const abort = new AbortController();
    aborts.add(abort);
    const timer = setTimeout(() => abort.abort(), answerTimeoutMs);
    let response: Response;
    try {
      response = await fetch(new URL(`/ext/${route}`, base.origin), {
        method: init.method,
        // A write names the console's own origin, as the Web UI requires of one.
        headers: {
          authorization,
          ...(init.method === 'POST' ? { origin: base.origin, 'content-type': 'application/json' } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: abort.signal,
        redirect: 'error',
      });
    } catch {
      throw new MemoryReviewClientError(abort.signal.aborted
        ? 'no answer from the Host in time; that is not an outcome: list the holds again'
        : 'the Web UI could not be reached (wrong address, or the connection failed)');
    } finally {
      clearTimeout(timer);
      aborts.delete(abort);
    }
    if (response.status === 401) throw new MemoryReviewClientError('the Web UI did not accept the credentials as an operator session');
    let answer: unknown;
    try {
      answer = await response.json();
    } catch {
      throw new MemoryReviewClientError('the Host answered with an unexpected shape');
    }
    const record = answer && typeof answer === 'object' && !Array.isArray(answer) ? answer as Record<string, unknown> : null;
    if (!record) throw new MemoryReviewClientError('the Host answered with an unexpected shape');
    if (!response.ok) {
      throw new MemoryReviewClientError(`the Host refused the request: ${shown(record.error ?? response.status, 240).replace(/\?/g, ' ')}`);
    }
    return record;
  }

  return {
    async listHolds() {
      const answer = await ask(REVIEW_HOLDS_ROUTE, { method: 'GET' });
      if (!Array.isArray(answer.holds)) throw new MemoryReviewClientError('the Host answered with an unexpected shape');
      return answer as unknown as MemoryReviewHoldsAnswer;
    },
    async reconcile(binding) {
      return await ask(REVIEW_RECONCILE_ROUTE, { method: 'POST', body: binding }) as unknown as MemoryReviewReconcileResult;
    },
    close() {
      for (const abort of aborts) abort.abort();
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
  if (hold.publication) {
    const { attempt, phase, evidence, contradiction, locks } = hold.publication;
    lines.push(`  publication        attempt ${shown(attempt)}, ${shown(phase, 16)}; evidence ${shown(evidence, 16)}${contradiction ? ` (${shown(contradiction, 64)})` : ''}`);
    for (const lock of locks) lines.push(`  git lock left      ${shown(lock)}`);
  }
  for (const op of hold.ops) {
    lines.push(`  op ${shown(op.operationId)}  ${shown(op.mode, 8)}  ${shown(op.status, 12)}  ${shown(op.conceptId)}`);
  }
  return lines;
}

export function renderResult(result: MemoryReviewReconcileResult): string[] {
  const code: MemoryReviewReconcileCode =
    typeof result.code === 'string' && Object.hasOwn(MEMORY_REVIEW_RECONCILE_TEXT, result.code) ? result.code : 'unclassified';
  const resolved = result.resolved === true && code === 'reconciled';
  const lines = [
    resolved ? `RECONCILED (${code})` : `NOT RECONCILED, the hold stays (${code})`,
    `  ${MEMORY_REVIEW_RECONCILE_TEXT[code]}`,
  ];
  if (typeof result.bundleHead === 'string') lines.push(`  bundle HEAD ${shown(result.bundleHead, 64)}`);
  if (resolved && typeof result.reviewedThroughSequence === 'number') {
    lines.push(`  reviewed through sequence ${shown(result.reviewedThroughSequence, 20)}`);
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
      out('NOT SENT: the agent\'s bundle DNA digest is not the one given. Check the recipe\'s pinned digest, or what scripts/dna-digest.ts says of the bundle where the recipe pins none; do not copy the listed one to make it fit.');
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
