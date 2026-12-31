import { afterEach, expect, test } from 'bun:test';
import { answerQuarantineRequest } from '../src/quarantine-operator.js';
import { operatorWorkRunning } from '../src/session-switch.js';
import { mergeQuarantinedFramework, SUMMARY_TEXT } from './quarantine-fixture.js';

// connectome quarantine's requests about the merges a strategy gave up on (docs/fleet-protocol.md §1.1).

type Fixture = Awaited<ReturnType<typeof mergeQuarantinedFramework>>;
type MergeRecord = { key: string; level: number; sourceIds: string[] } & Record<string, unknown>;
const open: Fixture[] = [];
afterEach(async () => {
  for (const fx of open.splice(0)) await fx.close();
});

async function held() {
  const fx = await mergeQuarantinedFramework();
  open.push(fx);
  const app = { framework: fx.framework };
  const view = await answerQuarantineRequest(app, { op: 'inspect-merges', agent: 'resident' });
  expect(view.status).toBe('ok');
  const records = view.records as MergeRecord[];
  expect(records.length).toBeGreaterThanOrEqual(2);
  return { fx, app, view, records, keys: records.map((record) => record.key) };
}

const heldKeys = (fx: Fixture) => fx.strategy.getMergeQuarantineStatus().records.map((record) => record.key);

test('inspect-merges lists each merge given up on, with its metadata and no summary text', async () => {
  const { fx, app, view, records, keys } = await held();
  expect(keys).toEqual(heldKeys(fx));
  expect(view.totalRecords).toBe(records.length);
  expect(records[0]).toEqual({
    key: expect.stringMatching(/^[a-f0-9]{64}$/), level: 2, sourceIds: expect.any(Array), attempts: 1,
    lastOutcome: 'refusal', lastStopReason: 'refusal', lastErrorType: null, lastRefusalCategory: null,
    lastRequestHash: expect.any(String), quarantinedAt: expect.any(Number),
  });
  expect(records[0]!.sourceIds.length).toBeGreaterThanOrEqual(2);
  const source = fx.strategy.getSummary(records[0]!.sourceIds[0]!);
  expect(source?.content).toContain(SUMMARY_TEXT);
  expect(JSON.stringify(view)).not.toContain(SUMMARY_TEXT);
  // A field a later context-manager may add to a record isn't passed on unread.
  const native = fx.strategy.getMergeQuarantineStatus.bind(fx.strategy);
  fx.strategy.getMergeQuarantineStatus = () => {
    const status = native();
    return { ...status, records: status.records.map((record) => ({ ...record, preview: SUMMARY_TEXT })) };
  };
  expect(JSON.stringify(await answerQuarantineRequest(app, { op: 'inspect-merges', agent: 'resident' }))).not.toContain(SUMMARY_TEXT);
  fx.strategy.getMergeQuarantineStatus = native;
  const one = await answerQuarantineRequest(app, { op: 'inspect-merges', agent: 'resident', key: keys[1] });
  expect(one).toEqual({ status: 'ok', records: [records[1]!], totalRecords: records.length });
  expect(await answerQuarantineRequest(app, { op: 'inspect-merges', agent: 'resident', key: 'c'.repeat(64) }))
    .toEqual({ status: 'ok', records: [], totalRecords: records.length });
  expect(heldKeys(fx)).toEqual(keys);
});

test('clear-merges clears the one key named, sends nothing itself, and the strategy\'s next ticks try that merge again', async () => {
  const { fx, app, keys, records } = await held();
  const sent = fx.merges();
  const manager = fx.framework.getAgent('resident')!.getContextManager();
  const native = manager.sync.bind(manager);
  const heldAtSync: string[][] = [];
  manager.sync = () => { heldAtSync.push(heldKeys(fx)); native(); };
  expect(await answerQuarantineRequest(app, { op: 'clear-merges', agent: 'resident', key: keys[0] }))
    .toEqual({ status: 'cleared', keys: [keys[0]], remainingRecords: keys.length - 1 });
  expect(heldKeys(fx)).toEqual(keys.slice(1));
  // Synced after the clear, and before the answer.
  expect(heldAtSync).toEqual([keys.slice(1)]);
  expect(fx.merges()).toBe(sent);
  expect(operatorWorkRunning(app)).toBe(false);
  expect(await answerQuarantineRequest(app, { op: 'clear-merges', agent: 'resident', key: keys[0] })).toEqual({ status: 'not-held' });
  fx.refuse(false);
  await fx.tick(5);
  expect(fx.merges()).toBeGreaterThan(sent);
  const parents = records[0]!.sourceIds.map((id) => {
    const summary = fx.strategy.getSummary(id) as { mergedInto?: string; parentId?: string } | null;
    return summary?.mergedInto ?? summary?.parentId;
  });
  expect(parents[0]).toBeString();
  expect(new Set(parents).size).toBe(1);
  expect(heldKeys(fx)).toEqual(keys.slice(1));
});

test('clear-merges clears every record only when all are asked for', async () => {
  const { fx, app, keys } = await held();
  for (const selection of [{}, { key: undefined }, { key: '' }, { key: 'all' }, { key: keys[0]!.slice(0, 12) }, { key: null },
    { all: false }, { all: 'yes' }, { key: keys[0], all: true }]) {
    expect((await answerQuarantineRequest(app, { op: 'clear-merges', agent: 'resident', ...selection })).status).toBe('invalidSelection');
  }
  expect(heldKeys(fx)).toEqual(keys);
  expect(await answerQuarantineRequest(app, { op: 'clear-merges', agent: 'resident', all: true }))
    .toEqual({ status: 'cleared', keys, remainingRecords: 0 });
  expect(heldKeys(fx)).toEqual([]);
  expect(await answerQuarantineRequest(app, { op: 'clear-merges', agent: 'resident', all: true })).toEqual({ status: 'not-held' });
});

test('a strategy that keeps no merge quarantine is said to keep none', async () => {
  const { app } = await held();
  for (const asked of [{ op: 'inspect-merges' }, { op: 'clear-merges', all: true }]) {
    expect(await answerQuarantineRequest(app, { ...asked, agent: 'plain' }))
      .toEqual({ status: 'refused', reason: "plain's strategy keeps no merge quarantine" });
  }
});

test('a clear is refused while the host stops or switches sessions, with no branch loaded, and when the strategy reads another namespace', async () => {
  const { fx, app, keys } = await held();
  const clear = { op: 'clear-merges', agent: 'resident', all: true };
  expect(await answerQuarantineRequest({ ...app, stopping: true }, clear))
    .toEqual({ status: 'refused', reason: "resident's merge quarantine clear refused: the host is stopping. Nothing changed." });
  expect((await answerQuarantineRequest({ ...app, switching: true }, clear)).reason)
    .toStartWith("resident's merge quarantine clear refused: a session switch is under way.");
  expect((await answerQuarantineRequest({ ...app, switching: true }, { op: 'inspect-merges', agent: 'resident' })).status).toBe('ok');
  const native = fx.strategy.inspectCompressionRefusalQuarantine.bind(fx.strategy);
  for (const [answer, status] of [['branchUnavailable', 'branchUnavailable'], ['elsewhere', 'refused']]) {
    fx.strategy.inspectCompressionRefusalQuarantine = (options) => {
      const read = native(options);
      if (answer === 'branchUnavailable' || read.status !== 'ok') return { status: 'branchUnavailable' };
      return { ...read, binding: { ...read.binding, namespace: 'agents/plain' } };
    };
    for (const asked of [clear, { op: 'inspect-merges', agent: 'resident' }]) {
      const refused = await answerQuarantineRequest(app, asked);
      expect(refused.status).toBe(status!);
      expect(refused.records).toBeUndefined();
    }
  }
  expect(heldKeys(fx)).toEqual(keys);
});

test('a clear that throws, or leaves its record held, is uncertain, and a read that throws failed, with their text in the log only', async () => {
  const { fx, app, keys } = await held();
  const logged: string[] = [];
  fx.strategy.clearMergeQuarantine = () => {};
  expect((await answerQuarantineRequest(app, { op: 'clear-merges', agent: 'resident', key: keys[0] })).status).toBe('uncertain');
  fx.strategy.clearMergeQuarantine = () => { throw new Error('write failed at /private/store/path'); };
  const answer = await answerQuarantineRequest(app, { op: 'clear-merges', agent: 'resident', all: true }, (line) => logged.push(line));
  expect(answer).toEqual({
    status: 'uncertain',
    reason: 'the clear failed after it may have written, so whether those merges are still held is unknown: ' +
      'inspecting them again says. Nothing was retried.',
  });
  expect(operatorWorkRunning(app)).toBe(false);
  fx.strategy.getMergeQuarantineStatus = () => { throw new Error('read failed at /private/store/path'); };
  const read = await answerQuarantineRequest(app, { op: 'inspect-merges', agent: 'resident' }, (line) => logged.push(line));
  expect(read.status).toBe('failed');
  expect(String(read.reason)).not.toContain('/private/store/path');
  expect(logged).toEqual([
    "resident's merge quarantine clear failed after it may have written: write failed at /private/store/path",
    "resident's quarantine inspect-merges failed before any clear: read failed at /private/store/path",
  ]);
});
