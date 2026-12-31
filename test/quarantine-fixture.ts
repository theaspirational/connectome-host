/** A real framework whose compression model refuses each summary, so its strategy quarantines a span. No provider. */
import { AgentFramework } from '@animalabs/agent-framework';
import { AutobiographicalStrategy, PassthroughStrategy } from '@animalabs/context-manager';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** With `shared`, `plain` holds the resident's strategy too, in a context manager of its own. */
export async function quarantinedFramework({ shared = false }: { shared?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'host-keyed-quarantine-'));
  const strategy = new AutobiographicalStrategy({
    compressionModel: 'fake-model', targetChunkTokens: 100, recentWindowTokens: 0, headWindowTokens: 0,
    autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 99, compressionRefusalCurveFallbacks: 0,
    quarantineAlarmIntervalMs: 3_600_000,
  });
  const membrane = new Membrane(new MockAdapter(), { formatter: new NativeFormatter() });
  let calls = 0;
  let stopReason = 'refusal';
  membrane.complete = (async () => {
    calls++;
    return stopReason === 'refusal'
      ? { content: [], stopReason, usage: { inputTokens: 100, outputTokens: 0 } }
      : { content: [{ type: 'text', text: 'The synthetic conversation discussed tests.' }], stopReason, usage: { inputTokens: 100, outputTokens: 20 } };
  }) as never;
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'), membrane, modules: [],
    agents: [
      { name: 'resident', model: 'fake', systemPrompt: 'unused', strategy },
      { name: 'plain', model: 'fake', systemPrompt: 'unused', strategy: shared ? strategy : new PassthroughStrategy() },
    ],
  });
  const manager = framework.getAgent('resident')!.getContextManager();
  for (let i = 0; i < 16; i++) {
    manager.presentRows([manager.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `synthetic ${i} ${'substantive '.repeat(12)}` }])]);
  }
  await manager.compile();
  await manager.tick();
  return {
    framework, strategy, calls: () => calls,
    /** What the compression model answers from now on: `refusal`, or `end_turn` with a summary. */
    answer(next: 'refusal' | 'end_turn') { stopReason = next; },
    async close() { await framework.stop(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** What the fake model answers each summary it writes, which no quarantine answer may show. */
export const SUMMARY_TEXT = 'synthetic-summary-text';

/** A real framework whose compression model writes each first summary and refuses each merge of them while `refuse(true)`
 *  holds, as it does at first, so its strategy gives up on `held` merges at least. No provider. */
export async function mergeQuarantinedFramework(held = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'host-merge-quarantine-'));
  const strategy = new AutobiographicalStrategy({
    compressionModel: 'fake-model', targetChunkTokens: 20, recentWindowTokens: 5, headWindowTokens: 0, l1HoldbackChunks: 0,
    autoTickOnNewMessage: false, minChunkCharsForLLM: 0, mergeThreshold: 3, mergeAttemptLimit: 1, quarantineAlarmIntervalMs: 0,
  });
  const membrane = new Membrane(new MockAdapter(), { formatter: new NativeFormatter() });
  let merges = 0;
  let refusing = true;
  membrane.complete = (async (request: unknown) => {
    const merge = JSON.stringify(request).includes('You have just reviewed');
    if (merge) merges++;
    return merge && refusing
      ? { content: [], stopReason: 'refusal', usage: { inputTokens: 100, outputTokens: 0 } }
      : { content: [{ type: 'text', text: SUMMARY_TEXT }], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } };
  }) as never;
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'), membrane, modules: [],
    agents: [
      { name: 'resident', model: 'fake', systemPrompt: 'unused', strategy },
      { name: 'plain', model: 'fake', systemPrompt: 'unused', strategy: new PassthroughStrategy() },
    ],
  });
  const manager = framework.getAgent('resident')!.getContextManager();
  /** A refused merge can make its tick throw. */
  const tick = async (times: number) => {
    for (let i = 0; i < times; i++) await manager.tick().catch(() => {});
  };
  for (let batch = 0; batch < 40 && strategy.getMergeQuarantineStatus().count < held; batch++) {
    for (let i = 0; i < 5; i++) {
      manager.presentRows([manager.addMessage('User', [{ type: 'text', text: `m-${batch * 5 + i} hello world` }])]);
    }
    await manager.compile();
    await tick(5);
  }
  return {
    framework, strategy, tick, merges: () => merges,
    refuse(next: boolean) { refusing = next; },
    async close() { await framework.stop(); rmSync(dir, { recursive: true, force: true }); },
  };
}
