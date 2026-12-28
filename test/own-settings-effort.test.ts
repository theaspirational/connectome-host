// A reasoning effort that the agent chose for itself and that its model doesn't take: refused on every request, it would leave
// the agent no turn to change it back with. LoggingProviderAdapter finds it at the first one.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MembraneError, type ProviderAdapter, type ProviderRequest, type ProviderResponse } from '@animalabs/membrane';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';

const dir = mkdtempSync(join(tmpdir(), 'chost-own-effort-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const refusal = (type = 'invalid_request', httpStatus = 400) =>
  new MembraneError({ type, message: 'refused', retryable: false, httpStatus } as never);

/** A provider that refuses the efforts in `refuses`; `fails` stands in the way of every request. */
function host(refuses: readonly string[], fails: { now?: Error } = {}) {
  const sent: unknown[] = [];
  const answer = async (request: ProviderRequest): Promise<ProviderResponse> => {
    const { effort } = (request.extra as { reasoning: { effort: string } }).reasoning;
    sent.push(effort);
    if (fails.now) throw fails.now;
    if (refuses.includes(effort)) throw refusal();
    return { content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, model: 'm', raw: {} } as never;
  };
  const inner = { name: 'fake', supportsModel: () => true, complete: answer, stream: answer } as unknown as ProviderAdapter;
  const adapter = new LoggingProviderAdapter(inner, join(dir, 'calls.jsonl'));
  const told: string[] = [];
  adapter.ownEffort = { own: 'max', recipe: 'high', refused: () => { told.push('refused'); } };
  const ask = (effort = 'max') => adapter.stream({ model: 'm', maxTokens: 10, messages: [{ role: 'user', content: 'hi' }],
    extra: { reasoning: { effort, context: 'all_turns' } } } as never, { onChunk() {} } as never);
  return { adapter, sent, told, ask };
}

describe('an effort of the agent\'s own', () => {
  test('that the provider refuses: the same request goes again with the recipe\'s, and so does each later one', async () => {
    const { sent, told, ask } = host(['max']);
    expect((await ask()).stopReason).toBe('end_turn');
    await ask();
    await ask('low');
    expect([sent, told]).toEqual([['max', 'high', 'high', 'low'], ['refused']]);
  });

  test('that the provider takes stays, whatever it refuses later', async () => {
    const fails: { now?: Error } = {};
    const { sent, told, ask } = host([], fails);
    await ask();
    fails.now = refusal();
    await expect(ask()).rejects.toThrow('refused');
    expect([sent, told]).toEqual([['max', 'max'], []]);
  });

  test('is not blamed for a request that fails with the recipe\'s too, nor for a failure of another kind', async () => {
    const fails = { now: refusal() };
    const { sent, told, ask } = host([], fails);
    await expect(ask()).rejects.toThrow('refused');
    expect(sent).toEqual(['max', 'high']);
    for (const other of [refusal('rate_limit', 429), refusal('context_length', 400), refusal('invalid_request', 404)]) {
      fails.now = other;
      await expect(ask()).rejects.toThrow('refused');
    }
    expect([sent, told]).toEqual([['max', 'high', 'max', 'max', 'max'], []]);
  });
});
