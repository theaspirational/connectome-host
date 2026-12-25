import { describe, expect, test } from 'bun:test';
import { opsAlertLine, opsAlertOf, type OpsAlertEntry } from '../src/state/ops-alerts.js';

const line = (active: Map<string, OpsAlertEntry>, event: Record<string, unknown>) => {
  const alert = opsAlertOf(event);
  return opsAlertLine(active, alert.kind, alert.agent, alert.message, alert.routine);
};

describe('a routine ops alert in the terminal', () => {
  test('is told in its words alone, and no alert stands for it', () => {
    const active = new Map<string, OpsAlertEntry>();
    const started = { kind: 'bundle-native-review-started', agentName: 'Agent', message: 'Memory Review started.', data: { routine: true } };
    expect(line(active, started)).toEqual({ text: '· Memory Review started.', cleared: true });
    expect(active.size).toBe(0);
  });

  test('any other alert stands until it clears', () => {
    const active = new Map<string, OpsAlertEntry>();
    const failed = { kind: 'bundle-native-review-failed', agentName: 'Agent', message: 'It failed.', data: { reason: 'context-limit' } };
    expect(line(active, failed)).toEqual({ text: '⚠ [Agent] bundle-native-review-failed: It failed.', cleared: false });
    expect(active.size).toBe(1);
    expect(line(active, { ...failed, kind: `${failed.kind}-clear` })?.cleared).toBe(true);
    expect(active.size).toBe(0);
  });
});
