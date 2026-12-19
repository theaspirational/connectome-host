/**
 * The operator workflow for a durable native Memory Review write hold:
 * a read-only discovery of the current hold and the one action that settles
 * it, both bundle-memory extension routes of the Web UI
 * (extensions/bundle-memory/review-hold-routes.ts), reachable only by an
 * operator authenticated with the configured basicAuth credentials, with the
 * exact agent/bundle/operation binding handed unchanged to the live agent's
 * own strategy; what is answered and logged is a fixed code and sentence.
 * Also the operator client procedure
 * (extensions/bundle-memory/scripts/memory-review-hold.ts) against those
 * routes. Not a slash command (those are reachable by a parent agent's fleet
 * tool).
 *
 * Synthetic stubs only: no bundle, model, provider or network beyond loopback.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { handleCommand } from '../src/commands.js';
import {
  MEMORY_REVIEW_RECONCILE_TEXT, REVIEW_HOLDS_ROUTE, REVIEW_RECONCILE_ROUTE, reviewHoldsRoute, reviewReconcileRoute,
} from '../extensions/bundle-memory/review-hold-routes.js';
import { REVIEW_WRITE_RECONCILE_TEXT } from '../extensions/bundle-memory/strategy.js';
import { runMemoryReviewHoldCli } from '../extensions/bundle-memory/scripts/memory-review-hold.js';
import { BASIC, startObservedHost } from './web-ui-observed-host.js';

const AGENT = 'PilotAgent';
const DNA = 'a'.repeat(64);
const OPERATION = '1111aaaa-2222-4333-8444-555555555555';
const PLAN = '9999aaaa-2222-4333-8444-555555555555';
/** Text that must never leave the Host: what an exception or a strategy sentence might carry. */
const PRIVATE = 'SYNTHETIC-PRIVATE-DETAIL /srv/private/bundle/notes/secret.md';

type Binding = { agentName: string; bundleDnaSha256: string; operationId: string };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

type HostOptions = {
  basicAuth: boolean;
  resolved?: boolean;
  strategy?: boolean;
  /** What the stub strategy's reconciliation returns or throws instead of the default. */
  reconcile?: () => unknown;
  /** What the stub strategy describes as its hold (default: one readable hold). */
  view?: unknown;
};

const holdView = (over: Record<string, unknown> = {}) => ({
  agentName: AGENT,
  bundleDnaSha256: DNA,
  readable: true,
  openOperationId: OPERATION,
  planId: PLAN,
  state: 'blocked',
  blockedReason: 'uncertain-effect',
  writerOfThisHost: true,
  activeGeneration: 'gen.0',
  pendingGeneration: null,
  reviewedThroughSequence: 7,
  ops: [{ conceptId: 'notes/meetings', operationId: OPERATION, mode: 'update', status: 'uncertain' }],
  ...over,
});

async function host(opts: HostOptions) {
  const calls: Binding[] = [];
  const operatorLog: Array<Record<string, unknown>> = [];
  const strategy = {
    describeReviewWriteHold: () => ('view' in opts ? opts.view : holdView()),
    async reconcileReviewWriteHold(binding: Binding) {
      calls.push(binding);
      if (opts.reconcile) return opts.reconcile();
      return opts.resolved === false
        ? {
            resolved: false,
            code: 'writer-unsettled',
            reason: `A sentence the strategy supplied ${PRIVATE}`,
            ops: [{ conceptId: 'notes/meetings', operationId: OPERATION, recorded: 'in-flight', outcome: 'writer-unsettled' }],
            bundleHead: 'c'.repeat(40),
          }
        : {
            resolved: true,
            code: 'reconciled',
            ops: [{ conceptId: 'core/standing', operationId: OPERATION, recorded: 'uncertain', outcome: 'landed' }],
            pendingGeneration: 'gen.1',
            reviewedThroughSequence: 7,
            bundleHead: 'c'.repeat(40),
          };
    },
  };
  const agent = { name: AGENT, getContextManager: () => ({ getAllMessages: () => [], currentBranch: () => ({ id: 'b', name: 'main' }), getStrategy: () => (opts.strategy === false ? {} : strategy) }) };
  const other = { name: 'Plain', getContextManager: () => ({ getAllMessages: () => [], currentBranch: () => ({ id: 'b', name: 'main' }), getStrategy: () => ({}) }) };
  // What the extension's module was given: the framework, and the recipe's Web UI basicAuth user.
  const routeHost = {
    framework: () => ({
      getAgent: (name: string) => (name === AGENT ? agent : undefined),
      getAllAgents: () => [other, agent],
      recordOperatorAction: (entry: Record<string, unknown>) => { operatorLog.push(entry); },
    }),
    operatorName: () => (opts.basicAuth ? 'admin' : undefined),
  };
  const observed = await startObservedHost({
    grants: { viewer: ['health', 'ops', 'messages'] },
    config: {
      extensionRoutes: new Map<string, (req: Request) => Response | Promise<Response>>([
        [REVIEW_HOLDS_ROUTE, reviewHoldsRoute(routeHost)],
        [REVIEW_RECONCILE_ROUTE, reviewReconcileRoute(routeHost)],
      ]),
      ...(opts.basicAuth ? {} : { basicAuth: undefined }),
    },
  });
  cleanups.push(() => observed.stop());
  const base = `http://127.0.0.1:${observed.port}`;
  /** One request to a route, as the operator (or without credentials); its status and JSON answer. */
  async function http(route: string, init: { body?: unknown; credentials?: boolean } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${base}/ext/${route}`, {
      method: init.body === undefined ? 'GET' : 'POST',
      headers: {
        ...(init.credentials === false ? {} : { authorization: BASIC }),
        ...(init.body === undefined ? {} : { origin: base, 'content-type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) }),
    });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = { text }; }
    return { status: res.status, body };
  }
  const holds = (credentials?: boolean) => http(REVIEW_HOLDS_ROUTE, { credentials });
  const reconcile = (over: Record<string, unknown> = {}, credentials?: boolean) => http(REVIEW_RECONCILE_ROUTE, { body: request(over), credentials });
  /** The operator client procedure against this Host's routes, with the given credentials. */
  async function cli(argv: string[], credentials: { user?: string; pass?: string } = {}) {
    const lines: string[] = [];
    const status = await runMemoryReviewHoldCli(argv, {
      WEBUI_URL: base,
      WEBUI_USER: credentials.user ?? 'admin',
      WEBUI_PASS: credentials.pass ?? 'pw',
    }, (line) => lines.push(line), { answerTimeoutMs: 5000 });
    return { status, lines, text: lines.join('\n') };
  }
  return { observed, http, holds, reconcile, cli, calls, operatorLog };
}

const request = (over: Record<string, unknown> = {}) =>
  ({ agent: AGENT, bundleDnaSha256: DNA, operationId: OPERATION, ...over });

describe('Web UI operator action: memory-review-reconcile', () => {
  test('a basicAuth operator reaches the live agent strategy with the exact binding; the outcome is answered and logged', async () => {
    const h = await host({ basicAuth: true });
    const answer = await h.reconcile();
    expect(h.calls).toEqual([{ agentName: AGENT, bundleDnaSha256: DNA, operationId: OPERATION }]);
    expect(answer).toEqual({ status: 200, body: {
      agent: AGENT, operationId: OPERATION,
      resolved: true, code: 'reconciled', text: MEMORY_REVIEW_RECONCILE_TEXT.reconciled,
      ops: [{ conceptId: 'core/standing', operationId: OPERATION, recorded: 'uncertain', outcome: 'landed' }],
      bundleHead: 'c'.repeat(40), pendingGeneration: 'gen.1', reviewedThroughSequence: 7,
    } });
    expect(h.operatorLog).toEqual([{
      kind: 'memory-review-reconcile', agent: AGENT, requester: { via: 'webui', name: 'admin' },
      params: { bundleDnaSha256: DNA, operationId: OPERATION },
      result: { resolved: true, code: 'reconciled', outcomes: { landed: 1 }, bundleHead: 'c'.repeat(40), pendingGeneration: 'gen.1' },
    }]);
  }, 15_000);

  test('a hold the strategy keeps is answered and logged by its fixed code and sentence; the strategy\'s own sentence and the concept ID stay off the log', async () => {
    const h = await host({ basicAuth: true, resolved: false });
    const answer = (await h.reconcile()).body;
    expect(answer).toMatchObject({
      resolved: false, code: 'writer-unsettled',
      text: MEMORY_REVIEW_RECONCILE_TEXT['writer-unsettled'],
      ops: [{ conceptId: 'notes/meetings', operationId: OPERATION, recorded: 'in-flight', outcome: 'writer-unsettled' }],
    });
    expect(JSON.stringify(answer)).not.toContain('SYNTHETIC-PRIVATE');
    expect(h.operatorLog).toEqual([{
      kind: 'memory-review-reconcile', agent: AGENT, requester: { via: 'webui', name: 'admin' },
      params: { bundleDnaSha256: DNA, operationId: OPERATION },
      result: { resolved: false, code: 'writer-unsettled', outcomes: { 'writer-unsettled': 1 }, bundleHead: 'c'.repeat(40) },
      error: 'writer-unsettled',
    }]);
    expect(JSON.stringify(h.operatorLog)).not.toContain('notes/');
  }, 15_000);

  test.each([
    ['an exception with an arbitrary body', () => { throw new Error(`${PRIVATE}\n${'x'.repeat(5000)}`); }, 'internal-error'],
    ['a code this Web UI does not know', () => ({ resolved: false, code: PRIVATE, reason: PRIVATE, ops: [] }), 'unclassified'],
    ['no code at all', () => ({ resolved: true, reason: PRIVATE, ops: [] }), 'unclassified'],
    ['resolved without the reconciled code', () => ({ resolved: true, code: 'diverged', ops: [] }), 'unclassified'],
    ['the reconciled code without resolved', () => ({ resolved: false, code: 'reconciled', ops: [] }), 'unclassified'],
    ['fields of the wrong shape', () => ({
      resolved: false, code: 'diverged', reason: PRIVATE, bundleHead: PRIVATE, pendingGeneration: PRIVATE, planId: PRIVATE,
      reviewedThroughSequence: PRIVATE, reviewClientClosed: PRIVATE,
      ops: [{ conceptId: PRIVATE, operationId: OPERATION, recorded: 'uncertain', outcome: 'diverged' }],
    }), 'diverged'],
    ['not an object', () => PRIVATE, 'unclassified'],
  ] as const)('bounded fixed rendering, %s: only the fixed code and sentence are answered and logged; the hold is reported kept', async (_label, reconcile, code) => {
    const errors: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
    let answer: Record<string, unknown>;
    const h = await host({ basicAuth: true, reconcile });
    try {
      answer = (await h.reconcile()).body;
    } finally {
      console.error = realError;
    }
    expect(answer).toMatchObject({ resolved: false, code, text: MEMORY_REVIEW_RECONCILE_TEXT[code], ops: [] });
    expect(JSON.stringify(answer)).not.toContain('SYNTHETIC-PRIVATE');
    expect(JSON.stringify(answer).length).toBeLessThan(600);
    expect(h.operatorLog).toHaveLength(1);
    expect(h.operatorLog[0]).toMatchObject({ kind: 'memory-review-reconcile', result: { resolved: false, code, outcomes: {} }, error: code });
    expect(JSON.stringify(h.operatorLog)).not.toContain('SYNTHETIC-PRIVATE');
    // An observer with the ops scope reads that log: it gets the code, nothing else of the failure.
    if (code === 'internal-error') {
      // The detail is on the Host's own stderr only, on one bounded line.
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('SYNTHETIC-PRIVATE');
      expect(errors[0]!.length).toBeLessThan(320);
      expect(errors[0]).not.toContain('\n');
    }
  }, 15_000);

  test('the two fixed tables agree: every strategy code has the same sentence in the route\'s table', () => {
    const { 'internal-error': _i, unclassified: _u, ...shared } = MEMORY_REVIEW_RECONCILE_TEXT;
    expect(shared).toEqual({ ...REVIEW_WRITE_RECONCILE_TEXT });
  });

  test('discovery: a basicAuth operator lists the current hold with the exact binding; nothing is logged and no reconciliation runs', async () => {
    const h = await host({ basicAuth: true });
    expect(await h.holds()).toEqual({ status: 200, body: {
      truncated: false,
      holds: [{
        agent: AGENT, bundleDnaSha256: DNA, readable: true, openOperationId: OPERATION, planId: PLAN, state: 'blocked',
        blockedReason: 'uncertain-effect', writerOfThisHost: true, activeGeneration: 'gen.0', pendingGeneration: null,
        reviewedThroughSequence: 7,
        ops: [{ conceptId: 'notes/meetings', operationId: OPERATION, mode: 'update', status: 'uncertain' }],
      }],
    } });
    expect(h.calls).toEqual([]);
    expect(h.operatorLog).toEqual([]);
  }, 15_000);

  test('discovery: no hold lists nothing; a record that does not fit its exact shape is listed as not readable, with no operation and none of its text', async () => {
    const none = await host({ basicAuth: true, view: null });
    expect((await none.holds()).body).toEqual({ holds: [], truncated: false });
    for (const view of [
      holdView({ readable: false, ops: [] }),
      holdView({ openOperationId: PRIVATE }),
      holdView({ openOperationId: '2222aaaa-2222-4333-8444-555555555555' }),
      holdView({ planId: PRIVATE }),
      holdView({ state: PRIVATE }),
      holdView({ blockedReason: PRIVATE }),
      holdView({ ops: [{ conceptId: PRIVATE, operationId: OPERATION, mode: 'update', status: 'uncertain' }] }),
      holdView({ ops: Array.from({ length: 9 }, () => ({ conceptId: 'notes/a', operationId: OPERATION, mode: 'update', status: 'planned' })) }),
      holdView({ ops: [{ conceptId: 'notes/meetings', operationId: OPERATION, mode: 'update', status: 'uncertain', content: PRIVATE }], coreBefore: [PRIVATE], extra: PRIVATE, writerOfThisHost: PRIVATE }),
    ]) {
      const h = await host({ basicAuth: true, view });
      const answer = (await h.holds()).body;
      expect(answer.holds).toEqual([{
        agent: AGENT, bundleDnaSha256: DNA, readable: false, activeGeneration: 'gen.0', pendingGeneration: null,
        reviewedThroughSequence: 7, ops: [],
      }]);
      expect(JSON.stringify(answer)).not.toContain('SYNTHETIC-PRIVATE');
      await cleanups.pop()!();
    }
    // A hold that exists is never hidden: a description naming another agent, or without a digest, is listed as not readable.
    for (const [view, digest] of [
      [holdView({ agentName: 'SomeoneElse' }), DNA], [holdView({ bundleDnaSha256: PRIVATE }), 'unknown'], [PRIVATE, 'unknown'],
    ] as const) {
      const h = await host({ basicAuth: true, view });
      const answer = (await h.holds()).body;
      expect(answer.holds).toMatchObject([{ agent: AGENT, bundleDnaSha256: digest, readable: false, ops: [] }]);
      expect(JSON.stringify(answer)).not.toContain('SYNTHETIC-PRIVATE');
      await cleanups.pop()!();
    }
  }, 30_000);

  test('discovery is the operator\'s alone: a request without the credentials and an uncredentialed loopback Web UI are refused', async () => {
    const h = await host({ basicAuth: true });
    const anonymous = await h.holds(false);
    expect(anonymous.status).toBe(401);
    expect(JSON.stringify(anonymous)).not.toContain(OPERATION);
    await cleanups.pop()!();
    const open = await host({ basicAuth: false });
    const loopback = await open.holds();
    expect(loopback.status).toBe(403);
    expect(String(loopback.body.error)).toContain('basicAuth');
    expect(JSON.stringify(loopback)).not.toContain(OPERATION);
  }, 15_000);

  test('operator client: list shows the exact binding; reconcile sends only for the hold the Host reports now, named exactly, and renders the fixed result', async () => {
    const h = await host({ basicAuth: true });
    const listed = await h.cli(['list']);
    expect(listed.status).toBe(0);
    expect(listed.text).toContain(`agent ${AGENT}`);
    expect(listed.text).toContain(`bundle DNA sha256  ${DNA}`);
    expect(listed.text).toContain(`open operation     ${OPERATION}`);
    expect(listed.text).toContain('launched by this running Host process');
    expect(h.calls).toEqual([]);

    // Anything but the exact current hold is not sent at all.
    for (const [argv, why] of [
      [['--agent', 'SomeoneElse', '--bundle-dna-sha256', DNA, '--operation', OPERATION], 'no durable hold for that exact agent name'],
      [['--agent', AGENT, '--bundle-dna-sha256', 'b'.repeat(64), '--operation', OPERATION], 'bundle DNA digest is not the one given'],
      [['--agent', AGENT, '--bundle-dna-sha256', DNA, '--operation', PLAN], 'not the open operation'],
    ] as const) {
      const refused = await h.cli(['reconcile', ...argv]);
      expect([refused.status, refused.lines[0]]).toEqual([3, expect.stringContaining('NOT SENT')]);
      expect(refused.text).toContain(why);
    }
    expect(h.calls).toEqual([]);
    expect(h.operatorLog).toEqual([]);

    const done = await h.cli(['reconcile', '--agent', AGENT, '--bundle-dna-sha256', DNA, '--operation', OPERATION]);
    expect(done.status).toBe(0);
    expect(done.lines[0]).toBe('RECONCILED (reconciled)');
    expect(done.text).toContain(MEMORY_REVIEW_RECONCILE_TEXT.reconciled);
    expect(done.text).toContain('reviewed frontier unchanged at 7');
    expect(done.text).toContain('landed core staged as gen.1 (not active, not credited)');
    expect(done.text).toContain(`op ${OPERATION}  recorded=uncertain  outcome=landed  core/standing`);
    expect(h.calls).toEqual([{ agentName: AGENT, bundleDnaSha256: DNA, operationId: OPERATION }]);
    expect(h.operatorLog).toHaveLength(1);
  }, 30_000);

  test('operator client: a kept hold exits 3 with its fixed sentence; wrong credentials, a bad command line or missing environment never reach the Host', async () => {
    const h = await host({ basicAuth: true, resolved: false });
    const kept = await h.cli(['reconcile', '--agent', AGENT, '--bundle-dna-sha256', DNA, '--operation', OPERATION]);
    expect(kept.status).toBe(3);
    expect(kept.lines[0]).toBe('NOT RECONCILED, the hold stays (writer-unsettled)');
    expect(kept.text).toContain(MEMORY_REVIEW_RECONCILE_TEXT['writer-unsettled']);
    expect(kept.text).not.toContain('SYNTHETIC-PRIVATE');
    expect(h.calls).toHaveLength(1);

    const wrong = await h.cli(['list'], { pass: 'not-the-password' });
    expect(wrong.status).toBe(4);
    expect(wrong.text).toContain('ERROR:');
    for (const argv of [
      [], ['settle'], ['list', '--agent', AGENT],
      ['reconcile', '--agent', AGENT, '--bundle-dna-sha256', DNA],
      ['reconcile', '--agent', AGENT, '--bundle-dna-sha256', DNA.toUpperCase(), '--operation', OPERATION],
      ['reconcile', '--agent', AGENT, '--bundle-dna-sha256', DNA, '--operation', OPERATION, '--force', 'yes'],
    ]) {
      expect([argv, (await h.cli(argv)).status]).toEqual([argv, 2]);
    }
    const lines: string[] = [];
    expect(await runMemoryReviewHoldCli(['list'], { WEBUI_URL: `http://127.0.0.1:${h.observed.port}` }, (l) => lines.push(l))).toBe(2);
    expect(h.calls).toHaveLength(1);
  }, 30_000);

  test('operator client: a Web UI without the configured basicAuth is refused by the Host and nothing is sent', async () => {
    const h = await host({ basicAuth: false });
    const refused = await h.cli(['reconcile', '--agent', AGENT, '--bundle-dna-sha256', DNA, '--operation', OPERATION]);
    expect(refused.status).toBe(4);
    expect(refused.text).toContain('basicAuth');
    expect(h.calls).toEqual([]);
  }, 15_000);

  test('another agent name is refused without a call', async () => {
    const h = await host({ basicAuth: true });
    const other = await h.reconcile({ agent: 'SomeoneElse' });
    expect(other.status).toBe(404);
    expect(String(other.body.error)).toContain('memory-review-reconcile refused');
    expect(h.calls).toEqual([]);
    expect(h.operatorLog).toEqual([]);
  }, 15_000);

  test('an agent without the bundle-memory strategy is refused without a call', async () => {
    const bare = await host({ basicAuth: true, strategy: false });
    expect((await bare.reconcile()).status).toBe(404);
    expect(bare.calls).toEqual([]);
  }, 15_000);

  test('a request without the operator\'s credentials, or a write from another origin, cannot send it', async () => {
    const h = await host({ basicAuth: true });
    expect((await h.reconcile({}, false)).status).toBe(401);
    const foreign = await fetch(`http://127.0.0.1:${h.observed.port}/ext/${REVIEW_RECONCILE_ROUTE}`, {
      method: 'POST', headers: { authorization: BASIC, origin: 'https://elsewhere.example', 'content-type': 'application/json' },
      body: JSON.stringify(request()),
    });
    expect(foreign.status).toBe(403);
    expect(h.calls).toEqual([]);
    expect(h.operatorLog).toEqual([]);
  }, 15_000);

  test('an uncredentialed loopback Web UI is refused: the action needs the configured basicAuth credentials', async () => {
    const h = await host({ basicAuth: false });
    const answer = await h.reconcile();
    expect(answer.status).toBe(403);
    expect(String(answer.body.error)).toContain('basicAuth');
    expect(h.calls).toEqual([]);
    expect(h.operatorLog).toEqual([]);
  }, 15_000);

  test('the request shape is exact: agent, a 64-hex bundle digest and one lowercase operation UUID; a GET does not reconcile', async () => {
    const h = await host({ basicAuth: true });
    for (const bad of [
      { agent: '' }, { agent: undefined },
      { bundleDnaSha256: 'A'.repeat(64) }, { bundleDnaSha256: 'a'.repeat(63) }, { bundleDnaSha256: undefined },
      { operationId: OPERATION.toUpperCase() }, { operationId: `${OPERATION},${OPERATION}` }, { operationId: undefined },
      { agent: 'a'.repeat(129) },
    ]) {
      const answer = await h.reconcile(bad);
      expect([bad, answer.status]).toEqual([bad, 400]);
    }
    expect((await h.http(REVIEW_RECONCILE_ROUTE, { body: 'not json' })).status).toBe(400);
    expect((await h.http(REVIEW_RECONCILE_ROUTE)).status).toBe(405);
    expect(h.calls).toEqual([]);
    expect(h.operatorLog).toEqual([]);
  }, 15_000);

  test('it is not a slash command: the command layer a fleet parent or console can reach has no such action', () => {
    const app = { framework: { getAllAgents: () => [], getAgent: () => undefined } } as never;
    for (const command of ['/memory-review-reconcile', `/memory-review-reconcile ${AGENT} ${DNA} ${OPERATION}`, '/reconcile',
      '/memory-review-holds', '/request-memory-review-holds']) {
      const result = handleCommand(command, app);
      expect(result.asyncWork).toBeUndefined();
      expect(result.lines.map((l) => l.text).join('\n')).toMatch(/unknown command/i);
    }
  });
});
