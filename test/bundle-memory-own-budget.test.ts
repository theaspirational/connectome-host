// The agent's own context budget (context_budget_tokens of agent_settings) under Bundle Memory: it is in force from the next
// turn and after a restart, and no value of it leaves the agent without an answer.
import { afterEach, describe, expect, test } from 'bun:test';
import { MembraneError, type ContentBlock } from '@animalabs/membrane';
import { contextBudgetFault } from '../extensions/bundle-memory/own-budget.js';
import { AGENT, clockedHost, closeHosts, noChange, prose, until, type Reply, type V1Host } from './fixtures/v1-host.js';

afterEach(closeHosts);

const LIMIT = 160_000;
const REPLY = 16_384;
const OPTIONS = { contextBudgetTokens: LIMIT, maxTokens: REPLY, nativeReview: { v1EarlyStartPercent: 50, v1PressureStartPercent: 60, reviewCeilingTokens: 1_000_000 } };
const RECORD = 'Decided: RECORD-ONE.\nOpen: nothing.\nLast: the user was told.';

const budget = (h: V1Host) => {
  const s = h.fw.getAgentRuntimeSettings(AGENT);
  return [s.contextBudgetTokens, s.effectiveContextBudgetTokens, s.transition];
};
/** agent_settings called by the agent itself: the text of its result. */
async function agentSets(h: V1Host, input: Record<string, unknown>): Promise<string> {
  const call: Reply = () => [{ type: 'tool_use', id: `call-${h.requests('stream').length}`, name: 'agent_settings', input } as ContentBlock];
  h.scripted.ordinary.push(call);
  await h.turn('Set it.');
  const results = h.cm.getAllMessages().flatMap((m) => m.content).filter((block) => block.type === 'tool_result');
  return JSON.stringify(results.at(-1));
}
const answered = (h: V1Host, marker: string) => until(() => h.sent(marker) && !h.coordinator.isTurnActiveOrParked(), `${marker} was not answered`);

describe('a budget that works', () => {
  test('a smaller one is in force at the next turn, without "immediate", and at once after a restart; a reset gives the recipe\'s back', async () => {
    const { h, reopen } = await clockedHost(OPTIONS);
    await h.turn('Hello.');
    expect(await agentSets(h, { action: 'update', context_budget_tokens: 60_000 })).toContain('60000');
    await h.turn('Next.');
    expect(budget(h)).toEqual([60_000, 60_000, 'stable']);
    expect(h.strategy.getLastOrdinaryAdmission()).toMatchObject({ configuredLimitTokens: 60_000, capTokens: 60_000 - REPLY - 3_000 });
    const again = await reopen(h);
    expect(budget(again)).toEqual([60_000, 60_000, 'stable']);
    await agentSets(again, { action: 'reset', settings: ['context_budget_tokens'] });
    expect(budget(again)).toEqual([LIMIT, LIMIT, 'stable']);
  });

  test('a larger one is in force at once, and a reset lowers it again', async () => {
    const { h } = await clockedHost(OPTIONS);
    await h.turn('Hello.');
    await agentSets(h, { action: 'update', context_budget_tokens: 200_000 });
    expect(budget(h)).toEqual([200_000, 200_000, 'stable']);
    await agentSets(h, { action: 'reset', settings: ['context_budget_tokens'] });
    await h.turn('Next.');
    expect(budget(h)).toEqual([LIMIT, LIMIT, 'stable']);
  });

  test('a window over a new smaller budget waits for its Review, and its message is answered', async () => {
    const { h } = await clockedHost(OPTIONS);
    await h.turn('OLD: ' + prose(50_000));
    await agentSets(h, { action: 'update', context_budget_tokens: 60_000 });
    h.scripted.reviews.push(noChange(RECORD));
    h.push('WAITING: hello');
    for (let i = 0; i < 40 && !h.sent('WAITING:'); i++) { await h.tick(); await new Promise((r) => setTimeout(r, 10)); }
    await answered(h, 'WAITING:');
    expect(budget(h)).toEqual([60_000, 60_000, 'stable']);
  });
});

describe('a budget that can\'t work', () => {
  test('is refused with the reason and the least that works, and changes nothing', async () => {
    const { h } = await clockedHost(OPTIONS);
    await h.turn('Hello.');
    const refused = await agentSets(h, { action: 'update', context_budget_tokens: 18_000 });
    expect(refused).toContain('A context budget of 18000 tokens can\'t work: it leaves 716 tokens for a request beside your longest reply (16384) and a margin');
    const least = Number(/The least that works now is (\d+)\./.exec(refused)![1]);
    expect(refused).toContain('No setting reads differently after this call.');
    expect(await agentSets(h, { action: 'update', context_budget_tokens: 5_000 })).toContain('greater than max response tokens (16384)');
    expect(await agentSets(h, { action: 'update', context_budget_tokens: 18_000, immediate: true })).toContain('would NOT fit');
    expect(await agentSets(h, { action: 'update', context_budget_tokens: least - 1 })).toContain('can\'t work');
    expect(budget(h)).toEqual([LIMIT, LIMIT, 'stable']);
    await agentSets(h, { action: 'update', context_budget_tokens: least });
    await h.turn('Next.');
    expect(budget(h)).toEqual([least, least, 'stable']);
  });

  test('the least that works passes the checks of the recipe\'s budget too', () => {
    const at = (budgetTokens: number) => contextBudgetFault({ budgetTokens, replyTokens: REPLY, fixedTokens: 1_000,
      reserves: { suffixReserveTokens: 2_048, lookupReserveTokens: 0, reviewCeilingTokens: 1_000_000 },
      config: { nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, v1Snapshot: true, v1EarlyStartPercent: 50, v1PressureStartPercent: 60,
        reviewCeilingTokens: 1_000_000, lookupReserveTokens: 0 } } });
    expect(at(40_000)).toContain('v1PressureStartPercent: 60% of the conversation, 24000 tokens, is not below the hold');
    const least = Number(/The least that works now is (\d+)\./.exec(at(40_000)!)![1]);
    expect([at(least - 1) === undefined, at(least)]).toEqual([false, undefined]);
  });

  test('one that an update with longer replies leaves no room is not in force at the start, and the agent answers', async () => {
    const { h, reopen } = await clockedHost(OPTIONS);
    await h.turn('Hello.');
    await agentSets(h, { action: 'update', context_budget_tokens: 50_000 });
    await h.turn('Next.');
    for (const maxTokens of [47_000, 60_000]) {
      const updated = await reopen(h, { maxTokens });
      expect(updated.fw.getAgentRuntimeSettings(AGENT).effectiveContextBudgetTokens).toBe(LIMIT);
      await updated.turn(`After ${maxTokens}.`);
      expect(updated.inferenceErrors).toEqual([]);
      Object.assign(h, updated);
    }
  });

  // The first fits the request without the free margin (the admission refuses it); the second doesn't fit at all (the compile does).
  for (const size of [28_000, 40_000]) test(`one with no room for the message of ${size} tokens that waits gives way to the recipe\'s, the message is answered, and the agent is told`, async () => {
    const { h } = await clockedHost(OPTIONS);
    await h.turn('Hello.');
    await agentSets(h, { action: 'update', context_budget_tokens: 47_000 });
    await h.turn('Next.');
    expect(budget(h)).toEqual([47_000, 47_000, 'stable']);
    h.push('LONG: ' + prose(size));
    await answered(h, 'LONG:');
    expect(budget(h)).toEqual([LIMIT, LIMIT, 'stable']);
    await until(() => h.row('left no room for the messages that waited for you') !== undefined, 'the agent was not told');
    await h.turn('And now?');
    expect(h.sent('Your context_budget_tokens of 47000 left no room')).toBe(true);
  });

  test('one above the model\'s window: the request that the provider refuses as too long gives the recipe\'s back, and is answered after a Review', async () => {
    const { h, clock } = await clockedHost(OPTIONS);
    await h.turn('Hello.');
    await agentSets(h, { action: 'update', context_budget_tokens: 3_000_000 });
    for (let i = 0; i < 3; i++) await h.turn(`OLD ${i}: ` + prose(60_000));
    h.scripted.ordinary.push(() => { throw new MembraneError({ type: 'context_length', message: 'too long', retryable: false, httpStatus: 400 } as never); });
    h.scripted.reviews.push(noChange(RECORD));
    h.push('BIG: hello');
    const before = h.requests('stream').length;
    for (let i = 0; i < 60 && h.requests('stream').length < before + 2; i++) {
      await h.tick();
      await new Promise((r) => setTimeout(r, 10));
      clock.now += 1_000;
    }
    await until(() => h.requests('stream').length >= before + 2 && !h.coordinator.isTurnActiveOrParked(), 'the message was not answered');
    expect(budget(h)).toEqual([LIMIT, LIMIT, 'stable']);
    expect(JSON.stringify(h.requests('stream').at(-1)!.messages)).toContain('BIG: hello');
    expect(h.sent('The provider refused your last request as too long')).toBe(true);
    expect(h.inferenceErrors).toEqual(['too long']);
  });

  test('there is no tail to set', async () => {
    const { h } = await clockedHost(OPTIONS);
    await h.turn('Hello.');
    expect(await agentSets(h, { action: 'update', tail_tokens: 100 })).toContain('tail_tokens does nothing here');
    expect(JSON.stringify(h.fw.getAgentRuntimeSettings(AGENT))).not.toContain('tailTokens');
  });
});
