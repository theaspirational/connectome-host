/**
 * The provider-wait IPC handler against the pinned agent-framework (0.32.0),
 * a real Chronicle store, and waits the framework recorded itself from a
 * provider's 429 with a four-day retry-after.
 */
import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentFramework } from '@animalabs/agent-framework';
import { providerWaitIpc, type ProviderWaitResult, type ProviderWaitRow } from '../src/provider-wait-ipc.js';
import { heldFramework, wake, MODEL, FOUR_DAYS_MS } from './fixtures/provider-wait-real.js';

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  while (!check()) { if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`); await Bun.sleep(10); }
}
const waitsOf = (r: ProviderWaitResult): ProviderWaitRow[] => (r as { waits: ProviderWaitRow[] }).waits;
const ask = (framework: AgentFramework) => providerWaitIpc({ framework });
const release = (agent: string, model: string, deadline: string | null) =>
  ({ type: 'provider-wait-request' as const, action: 'release' as const, agent, model, until: deadline });
const list = { type: 'provider-wait-request' as const, action: 'list' as const };

test('a recorded four-day wait: listed, released for one agent only, kept released across a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'provider-wait-real-'));
  let h = await heldFramework(dir);
  try {
    const completed: string[] = [];
    h.framework.onTrace((e) => { if (e.type === 'inference:completed') completed.push(String((e as { agentName?: string }).agentName)); });
    h.framework.start();
    wake(h.framework);
    await until(() => h.framework.providerWaitSnapshot().length === 2, 'both agents to be held');

    const listed = ask(h.framework).run(list);
    expect(listed.outcome).toBe('listed');
    const rows = waitsOf(listed);
    expect(rows.map(w => [w.agent, w.model]).sort()).toEqual([['neighbour', MODEL], ['resident', MODEL]]);
    const mine = rows.find(w => w.agent === 'resident')!;
    const theirs = rows.find(w => w.agent === 'neighbour')!;
    expect(Date.parse(mine.until!) - Date.parse(mine.setAt)).toBe(FOUR_DAYS_MS);
    expect(JSON.stringify(listed)).not.toContain('SECRET');

    // Requests that name no listed wait leave the record as it was, and call no provider.
    const callsHeld = h.calls();
    expect(ask(h.framework).run(release('nobody', MODEL, mine.until))).toEqual({ outcome: 'absent', reason: 'unknown-agent', waits: rows });
    expect(ask(h.framework).run(release('resident', 'mock-sonnet', mine.until))).toEqual({ outcome: 'absent', reason: 'no-such-wait', waits: rows });
    expect(ask(h.framework).run(release('resident', '*', mine.until))).toEqual({ outcome: 'refused', reason: 'invalid-target' });
    expect(ask(h.framework).run(release('resident', MODEL, theirs.until === mine.until ? 'other' : theirs.until))).toMatchObject({ outcome: 'stale', wait: mine });
    expect(waitsOf(ask(h.framework).run(list))).toEqual(rows);
    expect(h.calls()).toBe(callsHeld);
    expect(completed).toEqual([]);

    // The provider still answers 429: the release needs no call to succeed, and claims nothing about one.
    const released = ask(h.framework).run(release('resident', MODEL, mine.until));
    expect(released).toEqual({
      outcome: 'released', agent: 'resident',
      released: [{ model: MODEL, until: mine.until, release: 'recorded' }],
      waits: [theirs],
    });
    // The held turn runs again, the provider states its wait again, and the framework records a NEW wait.
    await until(() => h.framework.providerWaitSnapshot('resident').length === 1, 'the retried turn to be held again');
    expect(h.calls()).toBeGreaterThan(callsHeld);
    const again = waitsOf(ask(h.framework).run(list)).find(w => w.agent === 'resident')!;
    expect(again.until).not.toBe(mine.until);
    // The first release, replayed, does not lift the new wait.
    expect(ask(h.framework).run(release('resident', MODEL, mine.until))).toMatchObject({ outcome: 'stale', wait: again });
    expect(h.framework.providerWaitSnapshot('resident')).toHaveLength(1);

    // Quota restored: releasing the wait now listed lets the held turn complete.
    writeFileSync(join(dir, 'quota-restored'), '');
    expect(ask(h.framework).run(release('resident', MODEL, again.until))).toMatchObject({
      outcome: 'released', released: [{ model: MODEL, until: again.until, release: 'recorded' }], waits: [theirs],
    });
    await until(() => completed.includes('resident'), "the released agent's turn to complete");
    expect(completed).not.toContain('neighbour');
    expect(h.framework.providerWaitSnapshot().map(({ agent, model, until: at }) => ({ agent, model, until: at })))
      .toEqual([{ agent: 'neighbour', model: MODEL, until: theirs.until }]);

    // A restart on the same store: the release was recorded, and the other agent's wait still binds.
    await h.framework.stop();
    h = await heldFramework(dir);
    expect(waitsOf(ask(h.framework).run(list))).toEqual([theirs]);
  } finally {
    await h.framework.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);
