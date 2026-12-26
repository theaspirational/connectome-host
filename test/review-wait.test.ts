import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createBranchState, handleCommand } from '../src/commands.js';
import { createReviewWaits, REVIEW_WAIT_EVENT, type ReviewWait, type ReviewWaitEvent } from '../src/review-wait.js';
import { formatWireEvent } from '../src/tui.js';
import { agentActivity } from '../src/web/agent-activity.js';
import { buildHealthSnapshot } from '../src/web/panel-data.js';

const RUNNING = 'Memory Review is running. Your message is queued; no need to send it again.';

/** A framework whose agent's strategy says what its held turn waits for; `undefined`: a strategy without Reviews. */
const host = (wait: { now: ReviewWait | null | undefined }) => {
  const agent = { name: 'main', model: 'm', state: { status: 'idle' }, getContextManager: () => ({
    getStrategy: () => (wait.now === undefined ? {} : { getV1ReviewWait: () => wait.now }),
    currentBranch: () => ({ name: 'main', head: 1 }) }) };
  return { getAgent: (name: string) => (name === 'main' ? agent : null), getAllAgents: () => [agent], getQueueDepth: () => 0, getAllModules: () => [],
    healthSnapshot: () => ({ at: new Date(0).toISOString(), agents: [{ name: 'main', status: 'idle', budgetHold: { errorType: 'over_budget' } }] }) } as never;
};
const trace = (type: string, agentName = 'main') => ({ type: `inference:${type}`, agentName });

describe('a held turn that waits for a Memory Review', () => {
  let logged: string[];
  let log: ReturnType<typeof spyOn>;
  beforeEach(() => { logged = []; log = spyOn(console, 'error').mockImplementation((line: string) => { logged.push(line); }); });
  afterEach(() => { log.mockRestore(); });
  const follow = (wait: { now: ReviewWait | null | undefined }) => {
    const said: ReviewWaitEvent[] = [];
    const waits = createReviewWaits((event) => said.push(event));
    const fw = host(wait);
    return { said, fw, on: (type: string, agentName?: string) => waits.onTrace(fw, trace(type, agentName)), told: () => said.map((e) => e.state) };
  };

  test('is told once while the Review runs, however often it is held, and once when its request was admitted; the log has the same two lines', () => {
    const wait: { now: ReviewWait | null } = { now: { state: 'running' } };
    const { on, told, said } = follow(wait);
    on('failed'); on('held'); on('held');
    expect(told()).toEqual(['running']);
    wait.now = { state: 'held' };
    on('hold_ended'); on('started');
    // The start was refused again: it is still the same wait.
    on('failed'); on('held');
    wait.now = { state: 'running' };
    on('held');
    wait.now = { state: 'held' };
    on('hold_ended'); on('started');
    expect(told()).toEqual(['running']);
    wait.now = null;
    on('tokens'); on('tokens'); on('completed');
    expect(told()).toEqual(['running', 'started']);
    expect(said[0]).toEqual({ type: REVIEW_WAIT_EVENT, agentName: 'main', state: 'running' });
    expect(logged).toEqual([`[memory-review] agent=main: ${RUNNING}`,
      '[memory-review] agent=main: Memory Review has ended. Your message is being answered now.']);
  });

  test('a Review that starts after the hold is seen without a trace of its own', async () => {
    const wait: { now: ReviewWait | null } = { now: { state: 'held' } };
    const { on, told } = follow(wait);
    on('held');
    expect(told()).toEqual([]);
    wait.now = { state: 'running' };
    await Bun.sleep(1_200);
    expect(told()).toEqual(['running']);
    on('aborted');
  });

  test('a wait that ends blocked says so with its cause; a stopped turn ends the wait silently', () => {
    const wait: { now: ReviewWait | null } = { now: { state: 'running' } };
    const { on, told, said } = follow(wait);
    on('held');
    wait.now = { state: 'blocked', cause: 'held-input-exceeds-room' };
    on('aborted'); on('hold_ended');
    expect(told()).toEqual(['running', 'blocked']);
    expect(formatWireEvent(said[1]!)!.text).toContain("your message can't be answered yet (held-input-exceeds-room)");
    wait.now = { state: 'running' };
    on('held'); on('aborted');
    wait.now = null;
    on('started'); on('completed');
    expect(told()).toEqual(['running', 'blocked', 'running']);
  });

  test('any other wait is never called a Review: another strategy, a hold with no Review running, another agent, a turn that was not held', () => {
    for (const now of [undefined, null, { state: 'held' }, { state: 'blocked', cause: 'no-coherent-cut' }] as const) {
      const { on, told } = follow({ now });
      on('held'); on('hold_ended'); on('started'); on('completed');
      expect(told()).toEqual([]);
    }
    const running = follow({ now: { state: 'running' } });
    running.on('started'); running.on('tokens'); running.on('held', 'other');
    expect(running.told()).toEqual([]);
    expect(logged).toEqual([]);
  });

  test('the terminal, /status and the health panel use the same words, and the generic ones for other holds', () => {
    const line = formatWireEvent({ type: REVIEW_WAIT_EVENT, agentName: 'main', state: 'running' })!;
    expect(line.text).toBe(`─ main: ${RUNNING} ─`);
    expect(formatWireEvent({ type: REVIEW_WAIT_EVENT, agentName: 'main', state: 'later' })).toBeNull();
    for (const [now, word] of [[{ state: 'running' }, 'waiting for Memory Review'], [{ state: 'held' }, 'waiting for compression'], [undefined, 'waiting for compression']] as const) {
      const framework = host({ now });
      const status = handleCommand('/status', { framework, branchState: createBranchState() } as never).lines.map((l) => l.text).join('\n');
      expect(status).toContain(`main: ${word}`);
      const health = buildHealthSnapshot({ framework, recipe: {} } as never) as { at: string; agents: Array<Parameters<typeof agentActivity>[0]> };
      expect(agentActivity(health.agents[0]!, health.at).word).toBe(word);
    }
  });
});
