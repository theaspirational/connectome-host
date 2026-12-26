// Native Memory Review pass-failure notices: the fixed classifier, the
// coordinator's bounded raising/clearing, and one offline fixture where the
// real Review runner (native branch, fake private-round seam) and the real
// coordinator emit through a stock AgentFramework's notifyOps; the real
// NoticesModule service home posts through ctx.callTool to a mock Zulip
// connector module; the real WebUiModule fans the same trace out to an
// operator (ops) socket and an observer without ops. No network beyond
// 127.0.0.1, no provider, credentials or Zulip. Fault categories and values are synthetic.
//
// Limits: the strategy's mapping of a settled pass to its outcome code (and
// which outcomes are withdrawals) needs the AF shared private main-round
// opener; it is covered by the gated strategy tests in
// bundle-memory-native-review.test.ts. Here the runner's own failure code is
// handed to the coordinator as the strategy does for a non-withdrawn failure.
// The browser's Solid strip is not rendered: App.tsx's generic ops path shows
// the frame's message, which the server has already replaced.
import { bundleMemoryNotices } from './bundle-memory-host.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentFramework, type Module, type ToolCall, type ToolResult } from '@animalabs/agent-framework';
import { Membrane, MockAdapter } from '@animalabs/membrane';
import {
  BundleMemoryCoordinator,
  BundleMemoryModule,
  DEFAULT_REVIEW_WRITE_ALERT_KIND,
  resolveBundleMemoryConfig,
  runMemoryReview,
} from '../extensions/bundle-memory/index.js';
import type { NativeReviewPassCode } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { NoticesModule } from '../src/modules/notices-module.js';
import type { NoticeHomeConfig } from '../src/notice-home-config.js';
import { applyTrace } from '../src/web/agent-streams.js';
import {
  REVIEW_PASS_CATEGORIES,
  REVIEW_PASS_FAILED_CLEAR_KIND,
  REVIEW_PASS_FAILED_KIND,
  REVIEW_WRITE_UNCERTAIN_CLEAR_KIND,
  REVIEW_WRITE_UNCERTAIN_KIND,
  REVIEW_WRITE_STOP_CAUSES,
  reviewPassCategory,
  reviewPassNotice,
  reviewPassText,
  withReviewPassText,
} from '../extensions/bundle-memory/notices/review-pass-notice.js';
import { reviewBudgetNotice } from '../extensions/bundle-memory/notices/review-budget-notice.js';
import { startObservedHost, type ObservedHost } from './web-ui-observed-host.js';

const AGENT = 'PilotAgent';
const CANARY = 'PRIVATE-CANARY-91d2';
const SECRET = 'sk-synthetic-SECRET-0000';
const PREFIX = 'zulipops';
const binding: NoticeHomeConfig = {
  connector: 'zulip', logicalAgent: 'pilot', serverId: 'chat-ops', toolPrefix: PREFIX,
  declaredRealm: 'https://example.invalid', stream: 'private-ops', statusTopic: 'agent status',
  incidentsTopic: 'agent incidents', trustMode: 'operator-attested-unverified', selfEchoPreflight: 'operator-attested',
};

/** Every pass outcome code the strategy can settle on, with the category it is raised under (null: not raised). */
const RAISED: Record<NativeReviewPassCode, string | null> = {
  'credited': null,
  'withdrawn': null,
  'round-exceeds-ceiling': null,
  'credit-unproven': null,
  'write-unconfirmed': null,
  'round-failed': 'reply-unusable',
  'completion-unproven': 'reply-unusable',
  'answer-shape-refused': 'reply-unusable',
  'input-accounting-refused': 'reply-unusable',
  'tool-refused': 'reply-unusable',
  'invalid-decision': 'reply-unusable',
  'itinerary-decision-refused': 'reply-unusable',
  'lookup-limit': 'lookup-failed',
  'lookup-unavailable': 'lookup-failed',
  'lookup-failed': 'lookup-failed',
  'candidate-search-required': 'plan-refused',
  'plan-scope-refused': 'plan-refused',
  'plan-read-context-unproven': 'plan-refused',
  'plan-search-required': 'plan-refused',
  'plan-target-unread': 'plan-refused',
  'plan-target-truncated': 'plan-refused',
  'plan-base-mismatch': 'plan-refused',
  'plan-write-preflight-failed': 'plan-refused',
  'write-refused': 'write-refused',
  'dna-unavailable': 'state-check-refused',
  'revalidation-refused': 'state-check-refused',
  'credit-revalidation-refused': 'state-check-refused',
  'persistence-failed': 'credit-not-saved',
  'pass-failed': 'unclassified',
  'internal-failure': 'unclassified',
};

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function bundle(): string {
  const dir = mkdtempSync(join(process.cwd(), 'tmp-review-pass-notices-'));
  dirs.push(dir);
  const bundlePath = join(dir, 'bundle');
  for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
  writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Synthetic DNA.\n');
  writeFileSync(join(bundlePath, 'core/standing.md'),
    '---\ntype: Memory\ntitle: Standing context\ndescription: Synthetic core.\n---\nSynthetic core.\n');
  return dir;
}

function coordinatorFor(dir: string): BundleMemoryCoordinator {
  const bundlePath = join(dir, 'bundle');
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath,
    dnaSha256: readDnaManifest(bundlePath).sha256,
    readBeforeWrite: { enabled: true },
    nativeReview: { enabled: true },
  }));
  const dna = coordinator.refreshAndVerifyDna();
  if (!dna.ok) throw new Error(dna.reason);
  const core = coordinator.loadDiskCore(dna.text);
  coordinator.installActiveCore(core, dna.sha256);
  coordinator.setActiveGeneration({ ...coordinator.getActiveGeneration(), coreSha256: core.sha256 });
  return coordinator;
}

describe('review pass notice classifier', () => {
  test('every settled code: raised codes map to one fixed category; the rest (and unknown values) are never classified', () => {
    for (const [code, category] of Object.entries(RAISED)) {
      expect(reviewPassCategory(code)).toBe(category as never);
      const notice = reviewPassNotice(REVIEW_PASS_FAILED_KIND, { code, detail: CANARY });
      if (category === null) {
        expect(notice).toBeNull();
        continue;
      }
      expect(notice).toEqual({ outcome: 'failed', category: category as never, code });
      expect(REVIEW_PASS_CATEGORIES).toContain(category as never);
      const text = reviewPassText(notice!);
      expect(text).toStartWith(`Native Memory Review pass failed (${code}): `);
      expect(text).toContain('Nothing was credited; the reviewed frontier is unchanged and raw history is kept.');
      if (category === 'credit-not-saved') {
        // A save failure is a storage fault: newer history does not resume Review, so no reassessment is promised.
        expect(text).toContain('stays stopped in this host process after this storage fault; newer history does not resume it.');
        expect(text).toContain('restart the host');
        expect(text).not.toContain('eligible for reassessment');
        expect(text).not.toContain('once newer history becomes reviewable');
      } else {
        expect(text).toContain('This backlog is not retried automatically in this host process; once newer history becomes ' +
          'reviewable, a later native pass is eligible for reassessment, subject to the remaining Review gates');
        expect(text).not.toContain('storage fault');
      }
      // Retry is never promised outright.
      expect(text).not.toContain('the next native pass runs');
      // Only the categories whose codes all stop before any write say so.
      expect(text.includes('No memory write was sent')).toBe(!['write-refused', 'unclassified'].includes(category!));
    }
    for (const code of [SECRET, CANARY, '__proto__', 'constructor', 'toString', '', 7, null, undefined, { code: 'round-failed' }]) {
      expect(reviewPassCategory(code)).toBeNull();
      expect(reviewPassNotice(REVIEW_PASS_FAILED_KIND, { code })).toBeNull();
    }
    expect(reviewPassNotice(REVIEW_PASS_FAILED_KIND, null)).toBeNull();
    expect(reviewPassNotice(REVIEW_PASS_FAILED_CLEAR_KIND, { code: 'round-failed' })).toBeNull();
    expect(reviewPassNotice('bundle-native-review-budget', { code: 'round-failed' })).toBeNull();
    // The two classifiers never claim each other's selectors.
    expect(reviewBudgetNotice(REVIEW_PASS_FAILED_KIND, { code: 'round-exceeds-ceiling' })).toBeNull();
  });

  test('uncertain-write stop: fixed text with only an allowlisted frontier; ids and producer text omitted', () => {
    const notice = reviewPassNotice(REVIEW_WRITE_UNCERTAIN_KIND, {
      conceptId: `notes/${CANARY}`, operationId: '00000000-0000-4000-8000-000000000000', reviewedThroughSequence: 12, extra: SECRET,
    });
    expect(notice).toEqual({ outcome: 'write-uncertain', reviewedThroughSequence: 12 });
    const text = reviewPassText(notice!);
    expect(text).toContain('last saved reviewed position (12) are kept');
    expect(text).toContain('Reconcile the bundle');
    // The untyped producer raises this for a truly unknown effect and for a confirmed write whose credit or
    // persistence failed: the text covers both, asserts neither, and implies no derived phase.
    expect(text).toContain('either its outcome is unknown, or it was confirmed and a later step');
    expect(text).toContain('This notice does not say which.');
    expect(text).toContain('do not repeat it if it did');
    expect(text).not.toContain('could not be confirmed');
    expect(text).not.toMatch(/\b(phase|effect)\b/i);
    expect(text).not.toContain('WebUI');
    expect(text).toContain('held in memory only and is not kept across a restart');
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain('00000000-0000');
    expect(reviewPassNotice(REVIEW_WRITE_UNCERTAIN_KIND, { reviewedThroughSequence: -1 })).toEqual({ outcome: 'write-uncertain' });
    expect(reviewPassNotice(REVIEW_WRITE_UNCERTAIN_KIND, { reviewedThroughSequence: 1.5 })).toEqual({ outcome: 'write-uncertain' });
    // The kind the coordinator raises is the one classified.
    expect(DEFAULT_REVIEW_WRITE_ALERT_KIND).toBe(REVIEW_WRITE_UNCERTAIN_KIND);
  });

  test('typed stop: one fixed sentence per cause, truthful about what is known and whether the stop is saved', () => {
    const opId = '12345678-1234-4123-8123-123456789abc';
    const data = (cause: unknown, inMemoryOnly: unknown) => ({
      conceptId: `core/${CANARY}`, operationId: opId, reviewedThroughSequence: 9, reconciliationRequired: true, inMemoryOnly, cause, extra: SECRET,
    });
    const texts = new Map<string, string>();
    for (const cause of REVIEW_WRITE_STOP_CAUSES) {
      const notice = reviewPassNotice(REVIEW_WRITE_UNCERTAIN_KIND, data(cause, false));
      expect(notice).toEqual({ outcome: 'write-uncertain', reviewedThroughSequence: 9, cause, durable: true });
      const text = reviewPassText(notice!);
      texts.set(cause, text);
      expect(text).toContain('Nothing was credited.');
      expect(text).toContain('last saved reviewed position (9) are kept');
      expect(text).toContain('This stop is saved and is kept across a restart; nothing is replayed.');
      expect(text).toContain('scripts/memory-review-hold.ts');
      expect(text).not.toContain('held in memory only');
      expect(text).not.toContain('This notice does not say which');
      for (const leak of [CANARY, SECRET, opId, 'core/']) expect(text).not.toContain(leak);
      const frame = withReviewPassText({ type: 'ops:alert', kind: REVIEW_WRITE_UNCERTAIN_KIND, message: `${SECRET} ${opId}`, data: data(cause, false) });
      expect(frame.message).toBe(text);
      expect(frame.data).toEqual({ reviewedThroughSequence: 9, reconciliationRequired: true, inMemoryOnly: false, cause });
    }
    expect(new Set(texts.values()).size).toBe(REVIEW_WRITE_STOP_CAUSES.length);
    // Genuinely unknown: says so, and does not claim a landed or a not-landed write.
    expect(texts.get('uncertain-effect')).toContain('whose outcome is unknown: it may or may not have landed');
    expect(texts.get('process-lost')).toContain('whether its open write landed is not known');
    // Known not landed for the stopping write; what was confirmed earlier is kept.
    expect(texts.get('incomplete-plan')).toContain('was refused or never sent and did not land');
    expect(texts.get('incomplete-plan')).toContain('any earlier write of that plan that was confirmed is kept');
    expect(texts.get('incomplete-plan')).not.toContain('unknown');
    // Committed, not credited.
    expect(texts.get('credit-not-finalized')).toContain('the write was confirmed, but the reviewed position could not be credited or saved');
    expect(texts.get('credit-not-finalized')).not.toContain('unknown');
    // A typed stop the host could not confirm saved promises neither persistence nor its absence.
    const unsaved = reviewPassNotice(REVIEW_WRITE_UNCERTAIN_KIND, data('uncertain-effect', true));
    expect(unsaved).toEqual({ outcome: 'write-uncertain', reviewedThroughSequence: 9, cause: 'uncertain-effect' });
    expect(reviewPassText(unsaved!)).toContain('could not confirm that this stop was saved: do not rely on it being kept across a restart');
    expect(reviewPassText(unsaved!)).not.toContain('kept across a restart; nothing is replayed');
    // Durability is read from the exact boolean only; an unknown cause is dropped, never echoed.
    for (const loose of [undefined, null, 0, 'false', '']) {
      expect(reviewPassNotice(REVIEW_WRITE_UNCERTAIN_KIND, data('uncertain-effect', loose))).not.toHaveProperty('durable');
    }
    for (const cause of [SECRET, CANARY, 'toString', '__proto__', 7, null, { cause: 'process-lost' }]) {
      const notice = reviewPassNotice(REVIEW_WRITE_UNCERTAIN_KIND, data(cause, true));
      expect(notice).toEqual({ outcome: 'write-uncertain', reviewedThroughSequence: 9 });
      expect(reviewPassText(notice!)).toBe(reviewPassText({ outcome: 'write-uncertain', reviewedThroughSequence: 9 }));
    }
  });

  test('stop clear: fixed text and frontier only; says reconciled, not credited or replayed', () => {
    const opId = '12345678-1234-4123-8123-123456789abc';
    const clear = {
      type: 'ops:alert', kind: REVIEW_WRITE_UNCERTAIN_CLEAR_KIND, agentName: AGENT,
      message: `Review write stop reconciled explicitly (1 of 2 recorded writes landed) core/${CANARY} ${opId} ${SECRET}`,
      data: { conceptId: `core/${CANARY}`, operationId: opId, activeGeneration: 'gen.0', reviewedThroughSequence: 4 },
    };
    expect(reviewPassNotice(clear.kind, clear.data)).toEqual({ outcome: 'write-uncertain-clear', reviewedThroughSequence: 4 });
    const fixed = withReviewPassText(clear);
    expect(fixed).toEqual({ type: 'ops:alert', kind: REVIEW_WRITE_UNCERTAIN_CLEAR_KIND, agentName: AGENT,
      message: reviewPassText({ outcome: 'write-uncertain-clear', reviewedThroughSequence: 4 }), data: { reviewedThroughSequence: 4 } });
    expect(String(fixed.message)).toContain('explicit operator reconciliation');
    expect(String(fixed.message)).toContain('No write was repeated and nothing was credited: the reviewed position (4) is unchanged');
    for (const leak of [CANARY, SECRET, opId, 'core/', 'conceptId', 'operationId']) expect(JSON.stringify(fixed)).not.toContain(leak);
    expect(withReviewPassText({ ...clear, data: { reviewedThroughSequence: SECRET } }).data).toEqual({});
    // The pass-failure clear is a different selector and is left as given.
    expect(reviewPassNotice(REVIEW_PASS_FAILED_CLEAR_KIND, clear.data)).toBeNull();
  });

  test('stop clear: says who settled it and what became of the stretch, from closed flags only', () => {
    const clear = (data: object) => withReviewPassText({ type: 'ops:alert', kind: REVIEW_WRITE_UNCERTAIN_CLEAR_KIND, message: CANARY,
      data: { reviewedThroughSequence: 4, operationId: SECRET, ...data } });
    const credited = clear({ byHost: true, stretch: 'credited', pressureStillHeld: true });
    expect(credited.data).toEqual({ reviewedThroughSequence: 4, pressureStillHeld: true, byHost: true, stretch: 'credited' } as never);
    expect(credited.message).toBe('The Native Memory Review write stop was settled by the host itself from committed bundle evidence. ' +
      'No write was repeated and no new Review was made: all writes of the plan are proven published, so the timeline credits exactly the ' +
      'stretch its Review had read. The reviewed position (4) is unchanged. The ordinary turn remains held by v1 pressure recovery.');
    const gap = clear({ stretch: 'gap' });
    expect(gap.message).toContain('settled by an explicit operator reconciliation');
    expect(gap.message).toContain('nothing was credited');
    expect(gap.message).toContain('stays stored as a recorded gap');
    for (const data of [{ byHost: 'true' }, { byHost: 1 }, { stretch: SECRET }, { stretch: true }]) expect(clear(data)).toEqual(clear({}));
    const stop = reviewPassText({ outcome: 'write-uncertain', cause: 'process-lost', durable: true });
    expect(stop).toContain("the host's own for an interrupted Git publication");
    expect(stop).not.toContain('credits nothing');
  });

  test('pressure guidance accepts only the exact true flag on its own notice kind', () => {
    const failed = { type: 'ops:alert', kind: REVIEW_PASS_FAILED_KIND, message: CANARY,
      data: { code: 'invalid-decision', operationId: SECRET } };
    const clear = { type: 'ops:alert', kind: REVIEW_WRITE_UNCERTAIN_CLEAR_KIND, message: CANARY,
      data: { reviewedThroughSequence: 4, operationId: SECRET } };
    const pressureFailure = withReviewPassText({
      ...failed, data: { ...failed.data, pressureRecovery: true, pressureStillHeld: true },
    });
    const heldClear = withReviewPassText({
      ...clear, data: { ...clear.data, pressureStillHeld: true, pressureRecovery: true },
    });
    expect(pressureFailure.data).toEqual({ code: 'invalid-decision', category: 'reply-unusable', pressureRecovery: true });
    expect(heldClear.data).toEqual({ reviewedThroughSequence: 4, pressureStillHeld: true });
    for (const frame of [pressureFailure, heldClear]) {
      expect(JSON.stringify(frame)).not.toContain(CANARY);
      expect(JSON.stringify(frame)).not.toContain(SECRET);
    }
    for (const value of [false, 'true', 1, null, { detail: SECRET }]) {
      expect(withReviewPassText({ ...failed, data: { ...failed.data, pressureRecovery: value } }))
        .toEqual(withReviewPassText(failed));
      expect(withReviewPassText({ ...clear, data: { ...clear.data, pressureStillHeld: value } }))
        .toEqual(withReviewPassText(clear));
    }
  });

  test('withReviewPassText replaces a pass-failure frame\'s producer message and data; other frames untouched', () => {
    const raw = { type: 'ops:alert', kind: REVIEW_PASS_FAILED_KIND, agentName: AGENT, message: `${CANARY} ${SECRET}`,
      data: { code: 'lookup-failed', category: 'write-refused', detail: CANARY } };
    const fixed = withReviewPassText(raw);
    expect(fixed.message).toBe(reviewPassText({ outcome: 'failed', category: 'lookup-failed', code: 'lookup-failed' }));
    expect(fixed.data).toEqual({ code: 'lookup-failed', category: 'lookup-failed' });
    expect(JSON.stringify(fixed)).not.toContain(CANARY);
    expect(JSON.stringify(fixed)).not.toContain(SECRET);
    // Unknown code: not classified, left as given (the producer is the coordinator, which never raises one).
    const unknown = { ...raw, data: { code: SECRET } };
    expect(withReviewPassText(unknown)).toBe(unknown);
    const other = { type: 'inference:completed', kind: REVIEW_PASS_FAILED_KIND, data: { code: 'round-failed' } };
    expect(withReviewPassText(other)).toBe(other);
  });

  test('withReviewPassText sanitizes the uncertain-write stop frame too: secret-like message and ids dropped', () => {
    const opId = '12345678-1234-4123-8123-123456789abc';
    const stop = {
      type: 'ops:alert', kind: REVIEW_WRITE_UNCERTAIN_KIND, agentName: AGENT, timestamp: 1,
      message: `Memory Review and rollover stopped: ambiguous OKFy write outcome for notes/${CANARY} (op=${opId}) ${SECRET}`,
      data: { conceptId: `notes/${CANARY}`, operationId: opId, activeGeneration: `gen-${SECRET}`, reviewedThroughSequence: 7,
        anchor: 2, reconciliationRequired: true, inMemoryOnly: true, extra: SECRET },
    };
    const fixed = withReviewPassText(stop);
    expect(fixed).toEqual({ type: 'ops:alert', kind: REVIEW_WRITE_UNCERTAIN_KIND, agentName: AGENT, timestamp: 1,
      message: reviewPassText({ outcome: 'write-uncertain', reviewedThroughSequence: 7 }),
      data: { reviewedThroughSequence: 7, reconciliationRequired: true, inMemoryOnly: true } });
    for (const leak of [CANARY, SECRET, opId, '12345678', 'notes/', 'conceptId', 'operationId']) {
      expect(JSON.stringify(fixed)).not.toContain(leak);
    }
    // A malformed frontier is dropped rather than echoed.
    const bare = withReviewPassText({ ...stop, data: { reviewedThroughSequence: SECRET } });
    expect(bare.data).toEqual({ reconciliationRequired: true, inMemoryOnly: true });
    expect(bare.message).toBe(reviewPassText({ outcome: 'write-uncertain' }));
  });
});

describe('coordinator: bounded pass-failure notices', () => {
  type Sent = { kind: string; message: string; data?: Record<string, unknown> };
  const bound = () => {
    const coordinator = coordinatorFor(bundle());
    const sent: Sent[] = [];
    coordinator.bindRuntime(AGENT, (kind, _agent, message, data) => { sent.push({ kind, message, ...(data ? { data } : {}) }); });
    return { coordinator, sent };
  };

  test('successful, yielding and separately-reported outcomes raise nothing', () => {
    const { coordinator, sent } = bound();
    for (const code of ['credited', 'withdrawn', 'credited', 'round-exceeds-ceiling', 'credit-unproven', 'write-unconfirmed', 'withdrawn', 'credited'] as const) {
      coordinator.recordNativeReviewPass(code);
    }
    expect(sent).toEqual([]);
  });

  test('one notice per category until credited; repeats coalesce; a credited pass clears once', () => {
    const { coordinator, sent } = bound();
    coordinator.recordNativeReviewPass('invalid-decision');
    expect(sent).toEqual([{
      kind: REVIEW_PASS_FAILED_KIND,
      message: reviewPassText({ outcome: 'failed', category: 'reply-unusable', code: 'invalid-decision' }),
      data: { code: 'invalid-decision', category: 'reply-unusable' },
    }]);
    // Same category (another code too), withdrawals and budget stops in between: no further notice.
    for (const code of ['invalid-decision', 'round-failed', 'withdrawn', 'round-exceeds-ceiling', 'tool-refused'] as const) {
      coordinator.recordNativeReviewPass(code);
    }
    expect(sent).toHaveLength(1);
    coordinator.recordNativeReviewPass('plan-base-mismatch');
    expect(sent.map((s) => s.data?.category)).toEqual(['reply-unusable', 'plan-refused']);
    coordinator.recordNativeReviewPass('credited');
    expect(sent.at(-1)).toEqual({ kind: REVIEW_PASS_FAILED_CLEAR_KIND, message: 'A later Native Memory Review pass was credited' });
    coordinator.recordNativeReviewPass('credited');
    expect(sent).toHaveLength(3);
    // After the clear, a fresh failure of the same category is raised again.
    coordinator.recordNativeReviewPass('round-failed');
    expect(sent.at(-1)).toMatchObject({ kind: REVIEW_PASS_FAILED_KIND, data: { code: 'round-failed', category: 'reply-unusable' } });
  });

  test('bounded: every code many times raises at most one notice per category', () => {
    const { coordinator, sent } = bound();
    for (let i = 0; i < 50; i++) {
      for (const code of Object.keys(RAISED) as NativeReviewPassCode[]) if (code !== 'credited') coordinator.recordNativeReviewPass(code);
    }
    expect(sent.length).toBe(REVIEW_PASS_CATEGORIES.length);
    expect(new Set(sent.map((s) => s.data?.category)).size).toBe(REVIEW_PASS_CATEGORIES.length);
    for (const s of sent) expect(Object.keys(s.data!).sort()).toEqual(['category', 'code']);
  });

  test('an uncertain write keeps its own reconciliation notice; no mirrored pass-failure notice follows', () => {
    const { coordinator, sent } = bound();
    coordinator.recordUnreconciledWrite({ conceptId: 'notes/fixture', reviewedThroughSequence: 4 });
    for (const code of ['credit-revalidation-refused', 'persistence-failed', 'internal-failure', 'write-unconfirmed'] as const) {
      coordinator.recordNativeReviewPass(code);
    }
    expect(sent.map((s) => s.kind)).toEqual([DEFAULT_REVIEW_WRITE_ALERT_KIND]);
  });

  test('a failing notifier does not change the outcome path', () => {
    const coordinator = coordinatorFor(bundle());
    coordinator.bindRuntime(AGENT, () => { throw new Error('sink down'); });
    expect(() => coordinator.recordNativeReviewPass('round-failed')).not.toThrow();
    expect(() => coordinator.recordNativeReviewPass('credited')).not.toThrow();
  });
});

async function fixture() {
  const dir = bundle();
  const coordinator = coordinatorFor(dir);
  const writes: string[] = [];
  const reviewMemory = {
    readNote: async () => '',
    query: async (text: string) => ({ query: text, results: [], omitted: [] }),
    show: async (id: string) => ({ id, exists: false, truncated: false }),
    write: async (id: string) => { writes.push(id); throw new Error('fixture refuses writes'); },
    close: async () => {},
  };
  const memoryModule = new BundleMemoryModule(coordinator, async () => reviewMemory as never);

  const posts: Array<{ call: ToolCall }> = [];
  const connector: Module = {
    name: PREFIX,
    async start() {},
    async stop() {},
    async onProcess() { return {}; },
    getTools: () => [{
      name: 'send_message',
      description: 'offline mock',
      inputSchema: { type: 'object', properties: { type: { type: 'string' }, to: { type: 'string' }, topic: { type: 'string' }, content: { type: 'string' },
        attachments: { type: 'array', items: { type: 'object', properties: { data: { type: 'string' }, name: { type: 'string' }, mime_type: { type: 'string' } } } } } },
    }],
    async handleToolCall(call): Promise<ToolResult> {
      posts.push({ call });
      return { success: true, data: [{ type: 'text', text: JSON.stringify({ result: 'success', id: posts.length }) }] };
    },
  };
  const notices = new NoticesModule({
    agentName: AGENT, home: binding,
    homeRuntime: { directory: join(dir, 'home'), instanceId: 'fixture-instance', sendTimeoutMs: 30_000 },
    // The extension's Memory Review classes, as its register() gives them to the host (registerNoticeHomeClass).
    homeClasses: bundleMemoryNotices().homeClasses,
  });
  const fw = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new Membrane(new MockAdapter()),
    maintenanceIntervalMs: 0,
    modules: [memoryModule, connector, notices],
    agents: [{ name: AGENT, model: 'mock', systemPrompt: '' }],
  });
  stops.push(async () => { await fw.stop(); });
  const listed = fw.listMcplServers.bind(fw);
  (fw as unknown as { listMcplServers: () => unknown[] }).listMcplServers = () => [...listed(), {
    id: binding.serverId, connected: true, toolPrefix: PREFIX,
    toolClasses: [{ tool: `${PREFIX}--send_message`, serverTool: 'send_message', class: [], source: 'none' }],
  }];
  memoryModule.setFramework(fw); // real coordinator → framework.notifyOps binding
  notices.setFramework(fw);
  const web: ObservedHost = await startObservedHost({
    grants: { watcher: ['messages'] },
    // The extension's Web UI notices, as its register() gives them to the host (registerWebNotice).
    config: { webNotices: bundleMemoryNotices().webNotices },
    framework: { onTrace: (l: (e: Record<string, unknown>) => void) => fw.onTrace(l as never) },
  });
  stops.push(() => web.stop());
  const operator = await web.operator();
  const observer = await web.observer('watcher');

  const messages = [1, 2, 3].map((sequence) => ({
    id: `m${sequence}`, sequence, participant: sequence === 2 ? AGENT : 'User',
    content: [{ type: 'text' as const, text: `turn ${sequence}: ${CANARY} private detail` }],
    timestamp: new Date(1_700_000_000_000 + sequence), metadata: {},
  }));
  /** One native pass through the real runner, every round answered by `reply`. */
  const pass = (reply: string) => runMemoryReview(coordinator, {
    messages: messages as never,
    reviewedThroughSequence: 0,
    membrane: undefined as never,
    model: 'mock',
    estimateTokens: () => 10,
    revalidateBeforeRead: () => ({ ok: true }),
    native: {
      prefix: { messages: [], system: 'synthetic', assistantParticipant: AGENT, config: { model: 'mock', maxTokens: 100 } } as never,
      ceiling: { ok: true, ceilingTokens: 1000, configuredLimitTokens: 1000, overrideActive: false },
      outputReserveTokens: 100,
      estimateRequestTokens: () => 100,
      branch: { name: 'main' },
      sendRound: (async () => ({ kind: 'response', content: [{ type: 'text', text: reply }] })) as never,
    },
  });
  const journal = () => JSON.parse(readFileSync(join(dir, 'home', 'journal.json'), 'utf8')) as {
    records: Array<{ phase: string; kind: string; count: number; reviewPass?: unknown }>;
    active: Array<{ kind: string }>;
  };
  const opsFrames = (c: typeof operator) => c.framesOf('trace')
    .map((f) => f.event as Record<string, unknown>).filter((e) => e.type === 'ops:alert');
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 30));
    await notices.homeSettled();
  };
  return { dir, coordinator, posts, operator, observer, writes, pass, journal, opsFrames, settle, fence: () => web.fence([operator, observer]) };
}

const content = (p: { call: ToolCall }) => (p.call.input as { content: string }).content;
const topic = (p: { call: ToolCall }) => (p.call.input as { topic: string }).topic;
/** The home posts its attested observation: `<time> <phase>: <kind>; subject=<subject>` on the second line. */
const observation = (p: { call: ToolCall }) => content(p).split('\n')[1]!.replace(/^\S+ /, '');
/** A Native Memory Review record's fixed text: its own paragraphs between the observation line and the `event=` line. */
const notice = (p: { call: ToolCall }) => {
  const lines = content(p).split('\n');
  return lines.slice(2, lines.findIndex((l) => l.startsWith('event='))).join('\n').trim();
};

describe('Native Memory Review pass failures: service home and WebUI ops (offline fixture)', () => {
  test('a real runner failure → fixed-text Home warning + WebUI row; repeats coalesce; a credited pass clears; the uncertain-write stop is an error', async () => {
    const f = await fixture();
    await f.settle();
    const startup = f.posts.length;
    expect(f.posts.map(topic)).toEqual(['agent status']);

    // (a) The real runner's native branch: a reply that is not a decision (it echoes private text).
    const failed = await f.pass(`not a decision ${CANARY} ${SECRET}`);
    expect(failed).toMatchObject({ ok: false, nativeFailureCode: 'invalid-decision' });
    expect(failed.ok === false && failed.withdrawn).toBeFalsy();
    f.coordinator.recordNativeReviewPass((failed as { nativeFailureCode: NativeReviewPassCode }).nativeFailureCode);
    await f.settle();
    const first = f.posts.slice(startup);
    expect(first.map(topic)).toEqual(['agent incidents', 'agent status']);
    const expected = reviewPassText({ outcome: 'failed', category: 'reply-unusable', code: 'invalid-decision' });
    expect(notice(first[0]!)).toBe(`**Warning: Native Memory Review pass failed**\n\n**Details:** ${expected}`);
    expect(expected).toBe('Native Memory Review pass failed (invalid-decision): the private model round failed or its reply could not ' +
      'be used. No memory write was sent. Nothing was credited; the reviewed frontier is unchanged and raw history is kept. This ' +
      'backlog is not retried automatically in this host process; once newer history becomes reviewable, a later native ' +
      'pass is eligible for reassessment, subject to the remaining Review gates (budget, DNA, ordinary-work priority, ' +
      'quiescence). Check the host logs and the provider route.');
    // The status lists the warning as tracked.
    expect(observation(first[1]!)).toBe('status: status-change');
    expect(content(first[1]!)).toMatch(/^Tracked incidents: \S+ review-pass-failed subject=PilotAgent$/m);
    for (const p of f.posts) {
      expect(p.call.name).toBe('send_message');
      expect(p.call.input).toMatchObject({ type: 'stream', to: 'private-ops' });
    }
    // WebUI: the ops client gets the fixed text, code and category; the browser dispatch hands it to the strip.
    await f.operator.until('trace', (fr) => (fr.event as { kind?: string }).kind === REVIEW_PASS_FAILED_KIND);
    const [ops] = f.opsFrames(f.operator);
    expect(ops).toMatchObject({ kind: REVIEW_PASS_FAILED_KIND, agentName: AGENT, message: expected,
      data: { code: 'invalid-decision', category: 'reply-unusable' } });
    expect(Object.keys(ops!.data as object).sort()).toEqual(['category', 'code']);
    const seen: Array<Record<string, unknown>> = [];
    applyTrace(ops as never, { onOpsAlert: (e: Record<string, unknown>) => seen.push(e) } as never, () => AGENT);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.message).toBe(expected);

    // (b) The same category again (another real failure, another code): coalesced, no new post.
    const again = await f.pass('{"action":"unknown-action"}');
    expect(again.ok).toBe(false);
    const againCode = (again as { nativeFailureCode?: NativeReviewPassCode }).nativeFailureCode ?? 'pass-failed';
    expect(reviewPassCategory(againCode)).toBe('reply-unusable');
    f.coordinator.recordNativeReviewPass(againCode);
    f.coordinator.recordNativeReviewPass('withdrawn'); // yielding to ordinary work: no notice, no clear
    await f.settle();
    expect(f.posts.length).toBe(startup + 2);

    // (c) Another category: its own incident; then a credited pass closes both, and only those.
    f.coordinator.recordNativeReviewPass('lookup-unavailable');
    await f.settle();
    expect(f.posts.slice(startup + 2).map(topic)).toEqual(['agent incidents', 'agent status']);
    expect(content(f.posts[startup + 2]!)).toContain('(lookup-unavailable): a private memory lookup failed, or the Review asked for the same one again.');
    expect(content(f.posts[startup + 3]!)).toMatch(
      /^Tracked incidents: \S+ review-pass-failed subject=PilotAgent; \S+ review-pass-failed subject=PilotAgent$/m);
    // An unrelated ordinary alert stays tracked through the clear.
    f.coordinator.notice('mcpl-down', 'connector unavailable');
    await f.settle();
    expect(f.journal().active.map((a) => a.kind).sort()).toEqual(['mcpl-down', 'review-pass-failed', 'review-pass-failed']);
    const beforeClear = f.posts.length;
    f.coordinator.recordNativeReviewPass('credited');
    await f.settle();
    const cleared = f.posts.slice(beforeClear);
    expect(cleared.map(topic)).toEqual(['agent incidents', 'agent incidents', 'agent status']);
    expect(notice(cleared[0]!)).toBe('**Warning cleared:** Native Memory Review pass failed. A later Native Memory Review pass was credited.');
    expect(content(cleared[2]!)).toMatch(/^Tracked incidents: \S+ mcpl-down subject=PilotAgent$/m);
    expect(f.journal().active.map((a) => a.kind)).toEqual(['mcpl-down']);
    await f.operator.until('trace', (fr) => (fr.event as { kind?: string }).kind === REVIEW_PASS_FAILED_CLEAR_KIND);
    // A second credited pass is routine: nothing more.
    f.coordinator.recordNativeReviewPass('credited');
    await f.settle();
    expect(f.posts.length).toBe(beforeClear + 3);

    // (d) A raw alert of the pass kind with an unknown code stays an ordinary unknown kind (no fixed text claimed).
    const rawBefore = f.posts.length;
    f.coordinator.notice(REVIEW_PASS_FAILED_KIND, `raw ${CANARY}`, { code: SECRET });
    await f.settle();
    expect(observation(f.posts[rawBefore]!)).toBe('incident: unknown-alert-kind; subject=PilotAgent');
    expect(notice(f.posts[rawBefore]!)).toBe('');

    // (e) The uncertain-write stop: a Home error with fixed text, no note or operation id.
    const stopBefore = f.posts.length;
    f.coordinator.recordUnreconciledWrite({
      conceptId: `notes/${CANARY.toLowerCase()}`, operationId: '12345678-1234-4123-8123-123456789abc', reviewedThroughSequence: 3,
    });
    f.coordinator.recordNativeReviewPass('credit-revalidation-refused'); // no mirrored pass-failure notice
    await f.settle();
    const stopPosts = f.posts.slice(stopBefore);
    expect(stopPosts.map(topic)).toEqual(['agent incidents', 'agent status']);
    expect(notice(stopPosts[0]!)).toBe('**Error: Native Memory Review stopped on an unsettled memory write**\n\n**Details:** ' +
      reviewPassText({ outcome: 'write-uncertain', reviewedThroughSequence: 3 }));
    expect(observation(stopPosts[1]!)).toBe('status: status-change');
    expect(content(stopPosts[1]!)).toMatch(/^Tracked incidents: .*\S+ review-write-uncertain subject=PilotAgent$/m);
    expect(JSON.stringify(stopPosts.map((p) => p.call))).not.toContain('12345678-1234');
    expect(JSON.stringify(stopPosts.map((p) => p.call))).not.toContain(CANARY.toLowerCase());
    // The WebUI strip gets the same fixed stop text and allowlisted fields: no note or operation id.
    await f.operator.until('trace', (fr) => (fr.event as { kind?: string }).kind === REVIEW_WRITE_UNCERTAIN_KIND);
    const stopFrames = f.opsFrames(f.operator).filter((e) => e.kind === REVIEW_WRITE_UNCERTAIN_KIND);
    expect(stopFrames).toHaveLength(1);
    expect(stopFrames[0]).toMatchObject({ kind: REVIEW_WRITE_UNCERTAIN_KIND, agentName: AGENT,
      message: reviewPassText({ outcome: 'write-uncertain', reviewedThroughSequence: 3 }),
      data: { reviewedThroughSequence: 3, reconciliationRequired: true, inMemoryOnly: true } });
    expect(Object.keys(stopFrames[0]!.data as object).sort()).toEqual(['inMemoryOnly', 'reconciliationRequired', 'reviewedThroughSequence']);
    expect(JSON.stringify(stopFrames)).not.toContain('12345678-1234');
    expect(JSON.stringify(stopFrames)).not.toContain(CANARY.toLowerCase());

    // (f) The stop's clear (an explicit reconciliation): Home closes exactly the stop it tracked; the WebUI frame
    // is the fixed text without ids. It is not a credit, so no pass-failure clear is implied.
    expect(f.journal().active.map((a) => a.kind)).toContain('review-write-uncertain');
    const clearBefore = f.posts.length;
    f.coordinator.clearUnreconciledWrite(`Review write stop reconciled explicitly for notes/${CANARY.toLowerCase()} ${SECRET}`);
    await f.settle();
    const clearPosts = f.posts.slice(clearBefore);
    expect(notice(clearPosts[0]!)).toBe('**Error cleared:** Native Memory Review stopped on an unsettled memory write. ' +
      reviewPassText({ outcome: 'write-uncertain-clear' }));
    expect(f.journal().active.map((a) => a.kind)).not.toContain('review-write-uncertain');
    expect(f.journal().active.map((a) => a.kind)).toContain('mcpl-down');
    expect(JSON.stringify(clearPosts.map((p) => p.call))).not.toContain('12345678-1234');
    await f.operator.until('trace', (fr) => (fr.event as { kind?: string }).kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND);
    const clearFrames = f.opsFrames(f.operator).filter((e) => e.kind === REVIEW_WRITE_UNCERTAIN_CLEAR_KIND);
    expect(clearFrames).toHaveLength(1);
    expect(clearFrames[0]).toMatchObject({ message: reviewPassText({ outcome: 'write-uncertain-clear', reviewedThroughSequence: 3 }),
      data: { reviewedThroughSequence: 3 } });
    expect(Object.keys(clearFrames[0]!.data as object)).toEqual(['reviewedThroughSequence']);
    expect(JSON.stringify(clearFrames)).not.toContain('12345678-1234');
    // A second clear with nothing held is silent.
    f.coordinator.clearUnreconciledWrite('again');
    await f.settle();
    expect(f.posts.length).toBe(clearBefore + clearPosts.length);

    // No pass frame for the observer without ops; no private or secret-like text where pass failures reach.
    await f.fence();
    expect(f.opsFrames(f.observer)).toEqual([]);
    const passFrames = f.opsFrames(f.operator).filter((e) => reviewPassNotice(e.kind, e.data)?.outcome === 'failed');
    expect(passFrames.length).toBe(2);
    expect(JSON.stringify(passFrames)).not.toContain(CANARY);
    expect(JSON.stringify(passFrames)).not.toContain(SECRET);
    expect(JSON.stringify(f.posts.map((p) => p.call))).not.toContain(CANARY);
    expect(JSON.stringify(f.posts.map((p) => p.call))).not.toContain(SECRET);
    const journalText = readFileSync(join(f.dir, 'home', 'journal.json'), 'utf8');
    expect(journalText).not.toContain(CANARY);
    expect(journalText).not.toContain(SECRET);
    expect(f.writes).toEqual([]);
    expect(new Set(f.posts.map(topic))).toEqual(new Set(['agent status', 'agent incidents']));
  }, 30_000);
});
