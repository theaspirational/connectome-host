// The agent's context in two numbers (agent.contextSoftLimit, agent.contextHardLimit) under Bundle Memory, with a scripted
// provider: where a Review starts, what never goes past the hard limit, and what may once the person allowed it.
import { afterEach, describe, expect, test } from 'bun:test';
import type { Module } from '@animalabs/agent-framework';
import type { ContentBlock } from '@animalabs/membrane';
import { AGENT, clockedHost, closeHosts, noChange, prose, until, type Reply, type V1Host } from './fixtures/v1-host.js';

afterEach(closeHosts);

// The fixture's reply leaves the hold at 80% of the hard limit: 70,000.
const LIMITS = { contextSoftLimit: 52_500, contextHardLimit: 87_500, providerModelLimit: 200_000 };
const MAY = { ...LIMITS, mayPassHardLimit: true };
const RECORD = 'Decided: RECORD-ONE.\nOpen: nothing.\nLast: the user was told.';
const PASSED = 'let go past the hard limit';

const sizes = (h: V1Host) => h.requests('stream').map((r) => Math.round(JSON.stringify(r.messages).length / 2.9));
const passed = (h: V1Host) => h.notices.filter((n) => n.message.includes(PASSED));
async function answered(h: V1Host, clock: { now: number }, marker: string): Promise<void> {
  for (let i = 0; i < 60 && !h.sent(marker); i++) { await h.tick(); await new Promise((r) => setTimeout(r, 10)); clock.now += 61_000; }
  await until(() => h.sent(marker) && !h.coordinator.isTurnActiveOrParked(), `${marker} was not answered`);
}

describe('where a Review starts', () => {
  test('in the background at the soft limit, and at five sixths of it in a pause', async () => {
    const { h, clock } = await clockedHost({ limits: LIMITS });
    await h.turn('OLD: ' + prose(40_000));
    clock.now += 31_000;
    await h.tick();
    expect(h.requests('review')).toHaveLength(0);
    await h.turn('MORE: ' + prose(4_000));
    await h.tick();
    expect(h.requests('review')).toHaveLength(0);
    h.scripted.reviews.push(noChange(RECORD));
    clock.now += 31_000;
    await h.tick(2);
    expect(h.requests('review')).toHaveLength(1);

    const next = await clockedHost({ limits: LIMITS });
    await next.h.turn('OLD: ' + prose(53_000));
    next.h.scripted.reviews.push(noChange(RECORD));
    await next.h.tick();
    expect(next.h.requests('review')).toHaveLength(1);
  }, 60_000);

  test('at the same share of a smaller budget that the agent set, and one over the hard limit is refused', async () => {
    const { h } = await clockedHost({ limits: MAY });
    await h.turn('Hello.');
    const set = (tokens: number) => {
      h.scripted.ordinary.push(() => [{ type: 'tool_use', id: `set-${tokens}`, name: 'agent_settings', input: { action: 'update', context_budget_tokens: tokens } } as ContentBlock]);
      return h.turn('Set it.').then(() => JSON.stringify(h.cm.getAllMessages().flatMap((m) => m.content).filter((b) => b.type === 'tool_result').at(-1)));
    };
    expect(await set(100_000)).toContain('contextBudgetTokens can be 87500 at most: that is the hard limit set for the context');
    expect(await set(70_000)).toContain('70000');
    await h.turn('OLD: ' + prose(41_500));
    h.scripted.reviews.push(noChange(RECORD));
    await h.tick();
    expect(h.requests('review')).toHaveLength(1);
  }, 60_000);

  test("a budget that the agent had set before its person set a lower hard limit gives way to it, and the agent is told", async () => {
    const { h, reopen } = await clockedHost({ contextBudgetTokens: 87_500 });
    await h.turn('Hello.');
    h.scripted.ordinary.push(() => [{ type: 'tool_use', id: 'set', name: 'agent_settings', input: { action: 'update', context_budget_tokens: 120_000 } } as ContentBlock]);
    await h.turn('Set it.');
    expect(h.fw.getAgentRuntimeSettings(AGENT).effectiveContextBudgetTokens).toBe(120_000);
    const updated = await reopen(h, { contextBudgetTokens: undefined, limits: LIMITS });
    await updated.turn('After.');
    expect(updated.fw.getAgentRuntimeSettings(AGENT).effectiveContextBudgetTokens).toBe(87_500);
    await until(() => updated.row('is over the hard limit that is set for your context') !== undefined, 'the agent was not told');
  }, 60_000);
});

describe('a message that no window under the hard limit can carry', () => {
  test('without the permission it never goes out over the limit', async () => {
    const { h, clock } = await clockedHost({ limits: LIMITS });
    await h.turn('Hello.');
    for (let i = 0; i < 4; i++) h.scripted.reviews.push(noChange(RECORD));
    h.push('HUGE: ' + prose(80_000));
    for (let i = 0; i < 20; i++) { await h.tick(); clock.now += 61_000; await new Promise((r) => setTimeout(r, 5)); }
    expect(Math.max(...sizes(h))).toBeLessThan(70_000);
    expect(passed(h)).toHaveLength(0);
  }, 60_000);

  test('with it the message goes out whole, once and said so, and the Review after its answer brings the window back under', async () => {
    const { h, clock } = await clockedHost({ limits: MAY });
    await h.turn('Hello.');
    h.push('HUGE: ' + prose(80_000));
    await answered(h, clock, 'HUGE: ');
    expect(passed(h)).toHaveLength(1);
    expect(h.strategy.getV1Gaps()).toEqual([]);
    h.scripted.reviews.push(noChange(RECORD));
    h.push('NEXT: thanks.');
    await answered(h, clock, 'NEXT: ');
    expect(sizes(h).at(-1)).toBeLessThan(30_000);
    expect(passed(h)).toHaveLength(1);
    expect(h.strategy.getV1Gaps()).toEqual([]);
  }, 60_000);

  test('a turn that ends by a tool ends the pass too: the next one is held at the limit, and the Review moves the window', async () => {
    const ender: Module = { name: 'quiet', async start() {}, async stop() {}, async onProcess() { return {}; },
      getTools: () => [{ name: 'done', description: 'End the turn.', inputSchema: { type: 'object', properties: {} } }],
      async handleToolCall() { return { success: true, data: 'ok', endTurn: true }; } };
    const { h, clock } = await clockedHost({ limits: MAY, modules: [ender] });
    await h.turn('Hello.');
    h.scripted.ordinary.push(() => [{ type: 'tool_use', id: 'end-1', name: 'quiet--done', input: {} } as ContentBlock]);
    h.push('HUGE: ' + prose(80_000));
    await answered(h, clock, 'HUGE: ');
    h.scripted.reviews.push(noChange(RECORD));
    h.push('NEXT: ' + prose(8_000));
    await answered(h, clock, 'NEXT: ');
    expect(passed(h)).toHaveLength(1);
    expect(sizes(h).at(-1)).toBeLessThan(30_000);
  }, 60_000);

  test("one that the provider refuses as too long is not let go again: the window goes on without it, as without the permission", async () => {
    const { h, clock } = await clockedHost({ limits: MAY });
    await h.turn('Hello.');
    for (let i = 0; i < 4; i++) h.scripted.reviews.push(noChange(RECORD));
    for (let i = 0; i < 8; i++) h.scripted.ordinary.push((r) => {
      if (JSON.stringify(r.messages).length / 2.9 > 75_000) throw Object.assign(new Error('context_length_exceeded: too long'), { type: 'context_length' });
      return [{ type: 'text', text: 'FINE' }];
    });
    h.push('HUGE: ' + prose(80_000));
    for (let i = 0; i < 20; i++) { await h.tick(); clock.now += 61_000; await new Promise((r) => setTimeout(r, 5)); }
    h.push('AGAIN: are you there?'); // Finds the window as it was, and ends it.
    for (let i = 0; i < 12; i++) { await h.tick(); clock.now += 61_000; await new Promise((r) => setTimeout(r, 5)); }
    h.push('NEXT: are you there?');
    await answered(h, clock, 'NEXT: ');
    expect(passed(h)).toHaveLength(1);
    expect(sizes(h).at(-1)).toBeLessThan(30_000);
  }, 60_000);

  test('a second message that makes it too much for the model as well ends the pass, and a later message is answered', async () => {
    const { h, clock } = await clockedHost({ limits: { ...MAY, providerModelLimit: 130_000 } });
    await h.turn('Hello.');
    for (let i = 0; i < 4; i++) h.scripted.reviews.push(noChange(RECORD));
    h.push('HUGE: ' + prose(80_000));
    await until(() => h.strategy.getV1PressureRecovery() !== null, 'not held');
    h.push('SECOND: ' + prose(60_000));
    for (let i = 0; i < 20; i++) { await h.tick(); clock.now += 61_000; await new Promise((r) => setTimeout(r, 5)); }
    h.push('NEXT: are you there?');
    await answered(h, clock, 'NEXT: ');
    expect(Math.max(...sizes(h))).toBeLessThan(70_000);
  }, 60_000);

  for (const [what, limits] of [
    ["that the model doesn't take either", { ...MAY, providerModelLimit: 95_000 }],
    ["whose model's limit nobody knows", { ...MAY, providerModelLimit: undefined }],
  ] as const) test(`one ${what} changes nothing about the limit`, async () => {
    const { h, clock } = await clockedHost({ limits });
    await h.turn('Hello.');
    for (let i = 0; i < 4; i++) h.scripted.reviews.push(noChange(RECORD));
    h.push('HUGE: ' + prose(80_000));
    for (let i = 0; i < 20; i++) { await h.tick(); clock.now += 61_000; await new Promise((r) => setTimeout(r, 5)); }
    expect(Math.max(...sizes(h))).toBeLessThan(70_000);
    expect(passed(h)).toHaveLength(0);
  }, 60_000);
});

/** A tool whose every result is of `tokens` tokens. */
const reader = (tokens: number): Module => ({
  name: 'pages', async start() {}, async stop() {}, async onProcess() { return {}; },
  getTools: () => [{ name: 'read', description: 'Read a page.', inputSchema: { type: 'object', properties: {} } }],
  async handleToolCall() { return { success: true, data: prose(tokens) }; },
});

describe('a long chain of tool calls', () => {
  for (const may of [false, true]) test(`meets the hard limit, ${may ? 'and may finish past it' : 'and goes no further'}`, async () => {
    const { h, clock } = await clockedHost({ limits: may ? MAY : LIMITS, modules: [reader(12_000)] });
    await h.turn('Hello.');
    // The provider counts every round of the turn.
    h.scripted.estimate = () => sizes(h).at(-1)!;
    let calls = 0;
    const call: Reply = () => { calls++; return calls > 16 ? [{ type: 'text', text: 'DONE.' }] : [{ type: 'tool_use', id: `read-${calls}`, name: 'pages--read', input: {} } as ContentBlock]; };
    for (let i = 0; i < 20; i++) h.scripted.ordinary.push(call);
    for (let i = 0; i < 6; i++) h.scripted.reviews.push(noChange(RECORD));
    h.push('READ: all of it.');
    for (let i = 0; i < 60 && !(h.row('DONE.') && !h.coordinator.isTurnActiveOrParked()); i++) { await h.tick(); clock.now += 61_000; await new Promise((r) => setTimeout(r, 10)); }
    const restarts = h.traces.filter((t) => t.type === 'inference:stream_restarted');
    expect(restarts.length).toBeGreaterThan(0);
    if (may) {
      // It is one whole piece, so no Review makes it smaller: the turn goes on over the limit with all it read.
      expect(h.row('DONE.')).toBeDefined();
      expect(Math.max(...sizes(h))).toBeGreaterThan(120_000);
      expect(JSON.stringify(h.requests('stream').at(-1)!.messages)).toContain('READ: all of it.');
      expect(passed(h)).toHaveLength(1);
      h.push('NEXT: thanks.');
      await answered(h, clock, 'NEXT: ');
      expect(sizes(h).at(-1)).toBeLessThan(75_000);
      // The Review of what that turn read could not end under the limit either.
      expect(h.strategy.getV1Gaps()).toEqual([]);
    } else {
      expect(h.row('DONE.')).toBeUndefined();
      expect(Math.max(...sizes(h))).toBeLessThan(87_500);
      expect(passed(h)).toHaveLength(0);
    }
  }, 60_000);
});
