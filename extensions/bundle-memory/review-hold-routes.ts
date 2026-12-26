/**
 * The operator's workflow for a durable native Memory Review write hold, as
 * two Web UI routes of this extension (ExtensionApi.registerWebRoute, served
 * under /ext/ to the operator only, a write only from the console's origin):
 *
 * - GET  /ext/bundle-memory/review-holds: read-only discovery of the holds of
 *   this host's agents that run the bundle-memory strategy, with the exact
 *   values a reconciliation must name.
 * - POST /ext/bundle-memory/review-reconcile, body
 *   { agent, bundleDnaSha256, operationId }: the one operator action that
 *   settles a hold.
 *
 * Both are refused unless the Web UI has basicAuth credentials configured
 * (recipe modules.webui.basicAuth): an uncredentialed loopback session is not
 * an operator here. Not a slash command on purpose: slash commands are also
 * reachable by a parent agent's `fleet--command` tool and by any console,
 * with no caller identity. Every field answered is checked against its exact
 * shape (identifiers, digests, statuses); what is answered and logged is a
 * fixed code with its one sentence. No exception text and no
 * strategy-supplied sentence reaches the client or the operator log.
 */

export const REVIEW_HOLDS_ROUTE = 'bundle-memory/review-holds';
export const REVIEW_RECONCILE_ROUTE = 'bundle-memory/review-reconcile';

/**
 * The closed set of reconciliation results and the one fixed sentence shown
 * for each. The server renders only these: a result whose code is not in
 * this table is shown as `unclassified`, and what an exception said is never
 * sent to a client or written to the operator log.
 */
export const MEMORY_REVIEW_RECONCILE_TEXT = Object.freeze({
  'reconciled': 'The hold is reconciled: no write dispatched; credited is only what the bundle proves reviewed',
  'already-running': 'A reconciliation of this hold is already running',
  'binding-required': 'Reconciliation requires the exact agent, bundle DNA digest and open operation ID',
  'review-running': 'A Memory Review pass is running',
  'store-unavailable': 'The memory state store is unavailable',
  'binding-mismatch': 'The named agent or bundle is not the one this memory strategy is bound to',
  'no-durable-record': 'The stop has no durable operation record; reconcile the bundle and restart the Host',
  'no-hold': 'No durable Review write hold is recorded',
  'journal-unreadable': 'The stored write journal is unreadable or unbound; the hold stays',
  'operation-mismatch': 'The named operation is not the open operation of this hold',
  'dna-unavailable': 'Verified DNA is unavailable; the hold stays',
  'evidence-unreadable': 'Bundle evidence unreadable; the hold stays',
  'writer-foreign':
    'A dispatched operation has no committed receipt and its writer belonged to another Host process: ' +
    'its exit cannot be proven here, so absence is not settled; the hold stays',
  'writer-exit-unconfirmed': 'The Review writer process could not be confirmed exited; the hold stays',
  'state-changed': 'Memory state changed while the writer was drained; the hold stays',
  'diverged': 'At least one recorded operation matches neither its committed receipt nor its base; inspect the bundle',
  'uncommitted': 'The bundle holds uncommitted bytes for the ledger or a recorded concept; a working-tree receipt is not a commit',
  'writer-unsettled': 'A dispatched operation has no committed receipt and its writer is not proven exited',
  'core-uncommitted': 'On-disk core differs from the committed bundle',
  'core-not-confirmed':
    'On-disk core, with the landed core writes undone, is not the confirmed generation; the hold stays',
  'recorded-core-unbound':
    'The journal\'s recorded core file list is not the confirmed generation\'s core; the hold stays',
  'head-moved': 'The bundle HEAD moved during reconciliation; the hold stays',
  'publication-unsettled':
    'A Git publication is not settled: a writer is not excluded, or the evidence is missing, damaged or unreadable; the hold stays',
  'ledger-unknown': 'OKFy could not say whether the memory ledger holds only committed rows and pending proposals; the hold stays',
  'ledger-changed': 'Committed rows of the memory ledger are altered or missing on disk or in the index; the hold stays',
  'ledger-invalid': 'The memory ledger holds an uncommitted row that is not a pending proposal; the hold stays',
  'ledger-short': 'The memory ledger is shorter than the committed one, and OKFy has not confirmed that it was completed; the hold stays',
  'ledger-fragment': 'The memory ledger ends in an incomplete row, and OKFy has not confirmed that it was set aside; the hold stays',
  'main-not-validated': 'The bundle\'s current main could not be validated as the confirmed memory; the hold stays',
  'save-failed': 'Reconciled state could not be saved; the hold stays',
  'internal-error': 'The reconciliation failed inside the Host; the hold stays (see the Host\'s own log)',
  'unclassified': 'The Host returned a result this Web UI does not know; treat the hold as kept',
} as const);

export type MemoryReviewReconcileCode = keyof typeof MEMORY_REVIEW_RECONCILE_TEXT;

export const MEMORY_REVIEW_OP_STATUSES = ['planned', 'in-flight', 'confirmed', 'refused', 'uncertain'] as const;
export const MEMORY_REVIEW_OP_OUTCOMES = ['landed', 'not-landed', 'unclear', 'uncommitted', 'writer-unsettled', 'diverged'] as const;
export const MEMORY_REVIEW_PUBLICATION_PHASES = ['opened', 'intent', 'pending', 'diverged', 'settled', 'fenced'] as const;
export const MEMORY_REVIEW_PUBLICATION_EVIDENCE = ['not-asked', 'no-answer', 'mixed', 'uncertain', 'old-version'] as const;
/** Bounds of one answer: holds listed, and operations shown per hold or result. */
export const MEMORY_REVIEW_MAX_HOLDS = 16;
export const MEMORY_REVIEW_MAX_OPS = 8;

/**
 * One durable native Memory Review write hold, as an authenticated operator
 * may see it: identifiers, digests and statuses only (no concept body, no
 * core file list, no path on the Host).
 */
export interface MemoryReviewHoldWire {
  /** The runtime agent's exact name: the `agent` a reconciliation names. */
  agent: string;
  /** The pinned DNA manifest digest the agent's strategy is bound to. Compare it with the recipe's before acting. */
  bundleDnaSha256: string;
  /** False: the stored record is malformed or unbound. It names no operation and cannot be reconciled. */
  readable: boolean;
  /** The hold's one open operation: the `operationId` a reconciliation names. */
  openOperationId?: string;
  planId?: string;
  state?: 'writing' | 'blocked';
  blockedReason?: 'uncertain-effect' | 'incomplete-plan' | 'credit-not-finalized' | 'process-lost';
  /**
   * False: the plan's writer belonged to another Host process. A dispatched
   * operation of it that has no commit cannot be settled (`writer-foreign`).
   */
  writerOfThisHost?: boolean;
  /**
   * gitPublication: the plan's one attempt while it is not settled, what OKFy last said of it (`mixed`: its evidence
   * contradicts itself), and the leftover Git lock files it named, relative to the Git directory.
   */
  publication?: {
    attempt: string;
    phase: (typeof MEMORY_REVIEW_PUBLICATION_PHASES)[number];
    evidence: (typeof MEMORY_REVIEW_PUBLICATION_EVIDENCE)[number];
    contradiction?: string;
    locks: string[];
  };
  activeGeneration: string;
  pendingGeneration: string | null;
  reviewedThroughSequence: number;
  ops: Array<{
    conceptId: string;
    operationId: string;
    mode: 'create' | 'update';
    status: (typeof MEMORY_REVIEW_OP_STATUSES)[number];
  }>;
}

/** The answer to GET review-holds. */
export interface MemoryReviewHoldsAnswer {
  holds: MemoryReviewHoldWire[];
  /** True when more agents hold a record than this answer lists. */
  truncated: boolean;
}

/** The answer to POST review-reconcile once the agent's strategy was reached. */
export interface MemoryReviewReconcileResult {
  agent: string;
  /** The operation the request named. */
  operationId: string;
  /** True only for `reconciled`: the hold is cleared. Anything else: the hold stays. */
  resolved: boolean;
  code: MemoryReviewReconcileCode;
  /** `MEMORY_REVIEW_RECONCILE_TEXT[code]`. */
  text: string;
  ops: Array<{
    conceptId: string;
    operationId: string;
    recorded: (typeof MEMORY_REVIEW_OP_STATUSES)[number];
    outcome: (typeof MEMORY_REVIEW_OP_OUTCOMES)[number];
  }>;
  bundleHead?: string;
  /** Set when landed core writes were staged; never a credit. */
  pendingGeneration?: string;
  reviewedThroughSequence?: number;
  /** The Review client was closed to drain its writer and is not open again; restart the module to review. */
  reviewClientClosed?: boolean;
}

const MEMORY_REVIEW_SHA256_RE = /^[0-9a-f]{64}$/;
const MEMORY_REVIEW_COMMIT_RE = /^[0-9a-f]{40,64}$/;
const MEMORY_REVIEW_UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const MEMORY_REVIEW_CONCEPT_RE = /^(?:core|notes)(?:\/[a-z0-9][a-z0-9_-]*)+$/;
const MEMORY_REVIEW_GENERATION_RE = /^gen\.(?:0|[1-9][0-9]{0,8})$/;
const MEMORY_REVIEW_HOLD_REASONS = ['uncertain-effect', 'incomplete-plan', 'credit-not-finalized', 'process-lost'] as const;

function memoryReviewRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Recorded operations of exact shape, or null when any is not (or there are too many). */
function memoryReviewOps<K extends 'status' | 'recorded'>(
  value: unknown,
  statusKey: K,
): Array<Record<string, unknown>> | null {
  if (!Array.isArray(value) || value.length > MEMORY_REVIEW_MAX_OPS) return null;
  const out: Array<Record<string, unknown>> = [];
  for (const entry of value) {
    const op = memoryReviewRecord(entry);
    if (!op || typeof op.conceptId !== 'string' || op.conceptId.length > 128 || !MEMORY_REVIEW_CONCEPT_RE.test(op.conceptId) ||
        typeof op.operationId !== 'string' || !MEMORY_REVIEW_UUID_RE.test(op.operationId) ||
        !(MEMORY_REVIEW_OP_STATUSES as readonly unknown[]).includes(op[statusKey])) {
      return null;
    }
    out.push(op);
  }
  return out;
}

/** The attempt of a hold in its exact shape, or nothing: it adds to the hold and is never needed to name it. */
function memoryReviewPublication(value: unknown): Pick<MemoryReviewHoldWire, 'publication'> {
  const v = memoryReviewRecord(value);
  if (!v || typeof v.attempt !== 'string' || !MEMORY_REVIEW_UUID_RE.test(v.attempt) ||
      !(MEMORY_REVIEW_PUBLICATION_PHASES as readonly unknown[]).includes(v.phase) ||
      !(MEMORY_REVIEW_PUBLICATION_EVIDENCE as readonly unknown[]).includes(v.evidence) ||
      !Array.isArray(v.locks)) return {};
  type Publication = NonNullable<MemoryReviewHoldWire['publication']>;
  return { publication: {
    attempt: v.attempt, phase: v.phase as Publication['phase'], evidence: v.evidence as Publication['evidence'],
    ...(typeof v.contradiction === 'string' && /^[a-z-]{1,64}$/.test(v.contradiction) ? { contradiction: v.contradiction } : {}),
    locks: v.locks.filter((name): name is string => name === '(name not shown)' ||
      (typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}\.lock$/.test(name))).slice(0, 8),
  } };
}

/**
 * One hold as sent to an operator, rebuilt field by field from what the
 * strategy described. A hold that exists is always listed under the
 * framework's own name for the agent; a description that does not fit its
 * exact shape (or names another agent) is `readable: false`, with no
 * operation. Null only when the agent's name itself cannot be shown.
 */
function memoryReviewHoldWire(agentName: unknown, value: unknown): MemoryReviewHoldWire | null {
  if (typeof agentName !== 'string' || agentName.length < 1 || agentName.length > 128) return null;
  const view = memoryReviewRecord(value) ?? {};
  const digest = typeof view.bundleDnaSha256 === 'string' && MEMORY_REVIEW_SHA256_RE.test(view.bundleDnaSha256)
    ? view.bundleDnaSha256 : null;
  const generation = (v: unknown): v is string => typeof v === 'string' && MEMORY_REVIEW_GENERATION_RE.test(v);
  const sequence = typeof view.reviewedThroughSequence === 'number' && Number.isSafeInteger(view.reviewedThroughSequence) &&
    view.reviewedThroughSequence >= 0 ? view.reviewedThroughSequence : null;
  const base = {
    agent: agentName,
    bundleDnaSha256: digest ?? 'unknown',
    activeGeneration: generation(view.activeGeneration) ? view.activeGeneration : 'unknown',
    pendingGeneration: generation(view.pendingGeneration) ? view.pendingGeneration : null,
    reviewedThroughSequence: sequence ?? 0,
  };
  const unreadable: MemoryReviewHoldWire = { ...base, readable: false, ops: [] };
  const ops = memoryReviewOps(view.ops, 'status');
  if (view.readable !== true || view.agentName !== agentName || digest === null ||
      sequence === null || !generation(view.activeGeneration) ||
      !(view.pendingGeneration === null || generation(view.pendingGeneration)) ||
      !ops || ops.length < 1 || !ops.every((op) => op.mode === 'create' || op.mode === 'update') ||
      typeof view.openOperationId !== 'string' || !ops.some((op) => op.operationId === view.openOperationId) ||
      typeof view.planId !== 'string' || !MEMORY_REVIEW_UUID_RE.test(view.planId) ||
      (view.state !== 'writing' && view.state !== 'blocked') ||
      !(view.blockedReason === undefined || (MEMORY_REVIEW_HOLD_REASONS as readonly unknown[]).includes(view.blockedReason)) ||
      typeof view.writerOfThisHost !== 'boolean') {
    return unreadable;
  }
  return {
    ...base,
    readable: true,
    openOperationId: view.openOperationId,
    planId: view.planId,
    state: view.state,
    ...(view.blockedReason !== undefined ? { blockedReason: view.blockedReason as MemoryReviewHoldWire['blockedReason'] } : {}),
    writerOfThisHost: view.writerOfThisHost,
    ...memoryReviewPublication(view.publication),
    ops: ops.map((op) => ({
      conceptId: op.conceptId as string,
      operationId: op.operationId as string,
      mode: op.mode as 'create' | 'update',
      status: op.status as MemoryReviewHoldWire['ops'][number]['status'],
    })),
  };
}

/**
 * A reconciliation result as sent and logged: the code when it is one this
 * Web UI knows (else `unclassified`), its fixed sentence, and the fields of
 * exact shape. `resolved` only for `reconciled`. No sentence supplied by the
 * strategy is used.
 */
function memoryReviewReconcileWire(
  value: unknown,
): Omit<MemoryReviewReconcileResult, 'agent' | 'operationId'> {
  const result = memoryReviewRecord(value) ?? {};
  const known = typeof result.code === 'string' && Object.hasOwn(MEMORY_REVIEW_RECONCILE_TEXT, result.code) &&
    result.code !== 'internal-error' && result.code !== 'unclassified';
  const consistent = known && (result.resolved === true) === (result.code === 'reconciled');
  const code: MemoryReviewReconcileCode = consistent ? result.code as MemoryReviewReconcileCode : 'unclassified';
  const ops = (memoryReviewOps(result.ops, 'recorded') ?? [])
    .filter((op) => (MEMORY_REVIEW_OP_OUTCOMES as readonly unknown[]).includes(op.outcome));
  return {
    resolved: code === 'reconciled',
    code,
    text: MEMORY_REVIEW_RECONCILE_TEXT[code],
    ops: ops.map((op) => ({
      conceptId: op.conceptId as string,
      operationId: op.operationId as string,
      recorded: op.recorded as MemoryReviewReconcileResult['ops'][number]['recorded'],
      outcome: op.outcome as MemoryReviewReconcileResult['ops'][number]['outcome'],
    })),
    ...(typeof result.bundleHead === 'string' && MEMORY_REVIEW_COMMIT_RE.test(result.bundleHead) ? { bundleHead: result.bundleHead } : {}),
    ...(typeof result.pendingGeneration === 'string' && MEMORY_REVIEW_GENERATION_RE.test(result.pendingGeneration)
      ? { pendingGeneration: result.pendingGeneration } : {}),
    ...(typeof result.reviewedThroughSequence === 'number' && Number.isSafeInteger(result.reviewedThroughSequence) &&
        result.reviewedThroughSequence >= 0 ? { reviewedThroughSequence: result.reviewedThroughSequence } : {}),
    ...(result.reviewClientClosed !== undefined ? { reviewClientClosed: true } : {}),
  };
}

/** What the routes read of the running framework (duck-typed, as the Web UI read it). */
export interface ReviewHoldFramework {
  getAllAgents(): unknown;
  getAgent(name: string): unknown;
  recordOperatorAction?: (entry: Record<string, unknown>) => unknown;
}

export interface ReviewHoldRouteHost {
  /** The framework the extension's module was given, or null before that. */
  framework(): ReviewHoldFramework | null;
  /** The Web UI's configured basicAuth user name, or undefined where none is configured. */
  operatorName(): string | undefined;
}

const OPERATOR_ONLY = 'it requires an operator session authenticated with this Web UI\'s basicAuth credentials';

function memoryReviewReconcileRequest(value: unknown): { agent: string; bundleDnaSha256: string; operationId: string } | null {
  const v = memoryReviewRecord(value);
  if (!v || typeof v.agent !== 'string' || v.agent.length < 1 || v.agent.length > 128 ||
      typeof v.bundleDnaSha256 !== 'string' || !MEMORY_REVIEW_SHA256_RE.test(v.bundleDnaSha256) ||
      typeof v.operationId !== 'string' || !MEMORY_REVIEW_UUID_RE.test(v.operationId)) return null;
  return { agent: v.agent, bundleDnaSha256: v.bundleDnaSha256, operationId: v.operationId };
}

/**
 * GET review-holds: for each agent that runs the bundle-memory strategy and
 * has a hold, the exact values a reconciliation must name. A record that does
 * not fit its exact shape is listed as not readable, with no operation.
 * Nothing is written to the operator log: it is a read, and observers with
 * the `ops` scope can read that log.
 */
export function reviewHoldsRoute(host: ReviewHoldRouteHost): (req: Request) => Response {
  return (req) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return Response.json({ error: 'Method Not Allowed' }, { status: 405, headers: { allow: 'GET, HEAD' } });
    }
    if (host.operatorName() === undefined) {
      return Response.json({ error: `review-holds refused: ${OPERATOR_ONLY}` }, { status: 403 });
    }
    const holds: MemoryReviewHoldWire[] = [];
    let truncated = false;
    let agents: Array<{ name?: unknown; getContextManager?: () => { getStrategy?: () => unknown } }> = [];
    try {
      agents = (host.framework()?.getAllAgents() ?? []) as typeof agents;
    } catch {
      agents = [];
    }
    for (const agent of agents) {
      let view: unknown;
      try {
        const strategy = agent.getContextManager?.().getStrategy?.() as { describeReviewWriteHold?: () => unknown } | undefined;
        if (typeof strategy?.describeReviewWriteHold !== 'function') continue;
        view = strategy.describeReviewWriteHold();
      } catch {
        continue;
      }
      if (view === null || view === undefined) continue;
      if (holds.length >= MEMORY_REVIEW_MAX_HOLDS) {
        truncated = true;
        break;
      }
      const hold = memoryReviewHoldWire(agent.name, view);
      if (hold) holds.push(hold);
    }
    return Response.json({ holds, truncated } satisfies MemoryReviewHoldsAnswer);
  };
}

/**
 * POST review-reconcile: the one operator action that settles a durable
 * native Memory Review write hold. The strategy itself enforces the rest: the
 * exact agent/bundle/operation binding (the named operation must be the
 * hold's current open one), committed evidence only, and a confirmed exit of
 * the host's own writer before any not-landed verdict; otherwise the hold
 * stays. Nothing is written to the bundle and no new Review is made; at most
 * the plan's own stretch is credited, as its page in main proves (creditProvenRows). The
 * operator log (readable by `ops` observers) carries no concept ID: the code,
 * outcome counts and the request's own binding.
 */
export function reviewReconcileRoute(host: ReviewHoldRouteHost): (req: Request) => Promise<Response> {
  return async (req) => {
    const refuse = (status: number, message: string) =>
      Response.json({ error: `memory-review-reconcile refused: ${message}` }, { status });
    if (req.method !== 'POST') {
      return Response.json({ error: 'Method Not Allowed' }, { status: 405, headers: { allow: 'POST' } });
    }
    const operator = host.operatorName();
    if (operator === undefined) return refuse(403, OPERATOR_ONLY);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      body = undefined;
    }
    const binding = memoryReviewReconcileRequest(body);
    if (!binding) {
      return refuse(400, 'the body must be { agent, bundleDnaSha256 (64 lowercase hex), operationId (a lowercase UUID) }');
    }
    const fw = host.framework();
    let strategy: { reconcileReviewWriteHold?: (binding: { agentName: string; bundleDnaSha256: string; operationId: string }) => Promise<unknown> } | undefined;
    try {
      strategy = (fw?.getAgent(binding.agent) as { getContextManager(): { getStrategy(): unknown } } | undefined)
        ?.getContextManager().getStrategy() as typeof strategy;
    } catch {
      strategy = undefined;
    }
    if (typeof strategy?.reconcileReviewWriteHold !== 'function') {
      return refuse(404, 'no agent of that exact name runs the bundle-memory strategy on this Host');
    }
    let answer: Omit<MemoryReviewReconcileResult, 'agent' | 'operationId'>;
    try {
      answer = memoryReviewReconcileWire(await strategy.reconcileReviewWriteHold({
        agentName: binding.agent, bundleDnaSha256: binding.bundleDnaSha256, operationId: binding.operationId,
      }));
    } catch (err) {
      // What the exception said stays on this Host's own stderr.
      const detail = (err instanceof Error ? err.message : String(err)).replace(/[^\x20-\x7e]+/g, ' ').slice(0, 240);
      console.error(`[webui] memory-review-reconcile failed inside the Host: ${detail}`);
      answer = { resolved: false, code: 'internal-error', text: MEMORY_REVIEW_RECONCILE_TEXT['internal-error'], ops: [] };
    }
    const outcomes: Record<string, number> = {};
    for (const op of answer.ops) outcomes[op.outcome] = (outcomes[op.outcome] ?? 0) + 1;
    fw?.recordOperatorAction?.({
      kind: 'memory-review-reconcile',
      agent: binding.agent,
      requester: { via: 'webui', name: operator },
      params: { bundleDnaSha256: binding.bundleDnaSha256, operationId: binding.operationId },
      result: {
        resolved: answer.resolved,
        code: answer.code,
        outcomes,
        ...(answer.bundleHead ? { bundleHead: answer.bundleHead } : {}),
        ...(answer.pendingGeneration ? { pendingGeneration: answer.pendingGeneration } : {}),
      },
      ...(answer.resolved ? {} : { error: answer.code }),
    });
    return Response.json({ agent: binding.agent, operationId: binding.operationId, ...answer } satisfies MemoryReviewReconcileResult);
  };
}
