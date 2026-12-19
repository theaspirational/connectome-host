/**
 * A fork launched from the parent's own turn carries the parent's history into
 * the child's first request: the message arrives through a module (as the CLI,
 * API and chat connectors deliver one), the parent's model calls subagent--fork,
 * and the child's request is read at the provider.
 *
 * The child is identified, not guessed: the fork names a model only the child
 * uses, so the child's first request is the first one for that model, and the
 * parent's next request (which carries the fork's result) must come after it
 * and carry the child's answer. A parent request never qualifies, whatever text
 * it repeats. The second case is the same turn with the tool call renamed to
 * one no module serves: no request for the child's model may appear. Without
 * it, the first case could pass on parent requests alone.
 *
 * This holds on both stacks the Host is built with: the stock lock, where a
 * context manager's window is its record, and the Bundle Memory Pilot closure
 * (extensions/bundle-memory/scripts/closure), where agent-framework presents rows into each
 * agent's window (#291). There, a row written straight into a context manager
 * with addMessage, outside the framework, stays out of the window until the
 * framework presents it, and a fork's dry compile of the parent doesn't see it.
 * Several subagent tests write their parent history that way; their failures on
 * the closure are listed in its pins.json hostCompatibility, not covered here.
 * What this shows is inheritance of a turn-delivered message by one sync fork;
 * not arbitrary history, queued forks or direct context-manager writes.
 */
import { describe, test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import type { Module, ProcessEvent } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import type { ProviderAdapter, ProviderRequest } from '@animalabs/membrane';
import { SubagentModule } from '../src/modules/subagent-module.js';

const HISTORY = 'please look into it: the ledger total is 4,212';
const TASK = 'say done';
const PARENT_MODEL = 'mock';
const CHILD_MODEL = 'mock-fork-child';
const CALL_ID = 'toolu_turn_fork';
/** Every mock answer; the parent sees it only as the fork's result. */
const ANSWER = 'fork-child-answer-58c1';

/** The parent's first stream call answers with one call to `tool`; every other call is the mock's. */
class ForkingAdapter implements ProviderAdapter {
  readonly name = 'mock-forking';
  readonly requests: ProviderRequest[] = [];
  private forked = false;
  constructor(private readonly inner: MockAdapter, private readonly tool: string) {}
  get usageCacheConvention() { return this.inner.usageCacheConvention; }
  get reportsContentAlterations() { return true; }
  supportsModel(model: string) { return this.inner.supportsModel(model); }
  async complete(request: ProviderRequest, options?: Parameters<ProviderAdapter['complete']>[1]) {
    this.requests.push(structuredClone(request));
    return this.inner.complete(request, options);
  }
  async stream(request: ProviderRequest, callbacks: Parameters<ProviderAdapter['stream']>[1],
               options?: Parameters<ProviderAdapter['stream']>[2]) {
    this.requests.push(structuredClone(request));
    if (this.forked) return this.inner.stream(request, callbacks, options);
    this.forked = true;
    options?.onRequest?.(request);
    const block = { type: 'tool_use' as const, id: CALL_ID, name: this.tool,
      input: { name: 'probe', task: TASK, model: CHILD_MODEL, sync: true } };
    callbacks.onContentBlock?.(0, block);
    return { content: [block], stopReason: 'tool_use', model: request.model,
      usage: { inputTokens: 10, outputTokens: 5 }, rawRequest: request, raw: {} } as unknown as Awaited<ReturnType<ProviderAdapter['stream']>>;
  }
}

const inbox = {
  name: 'turn-inbox', start: async () => {}, stop: async () => {}, getTools: () => [],
  handleToolCall: async () => ({ success: false, isError: true, error: 'no tools' }),
  onProcess: async (event: ProcessEvent) => event.type !== 'external-message' ? {} : {
    addMessages: [{ participant: 'User', content: [{ type: 'text' as const, text: String((event as { content?: unknown }).content) }] }],
    requestInference: true,
  },
} as unknown as Module;

const text = (r: ProviderRequest | undefined) => JSON.stringify(r ?? null);

/**
 * One parent turn whose model calls `tool`. Returns once the parent's next request
 * (the one carrying the call's result) has been sent: a sync fork's child has
 * answered by then, so a child request that hasn't appeared won't.
 */
async function parentTurn(tool: string) {
  const dir = mkdtempSync(join(tmpdir(), 'fork-turn-'));
  const adapter = new ForkingAdapter(new MockAdapter({ defaultResponse: ANSWER }), tool);
  const subagent = new SubagentModule({ provider: 'mock', parentAgentName: 'parent', defaultModel: PARENT_MODEL, maxRetries: 0 });
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: new Membrane(adapter as unknown as ProviderAdapter, { formatter: new NativeFormatter() }),
    agents: [{ name: 'parent', model: PARENT_MODEL, systemPrompt: 'parent prompt', maxTokens: 256 }],
    modules: [inbox, subagent as unknown as Module],
  });
  subagent.setFramework(framework);
  framework.start();
  const { requests } = adapter;
  const followUp = () => requests.findIndex((r, i) => i > 0 && r.model === PARENT_MODEL && text(r).includes(CALL_ID));
  try {
    framework.pushEvent({ type: 'external-message', source: 'test', content: HISTORY, metadata: {}, triggerInference: true } as unknown as ProcessEvent);
    for (const end = Date.now() + 20_000; followUp() < 0 && Date.now() < end;) await new Promise(r => setTimeout(r, 25));
    return { requests: [...requests], child: requests.findIndex(r => r.model === CHILD_MODEL), followUp: followUp() };
  } finally {
    await framework.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('a fork from the parent turn', () => {
  test("carries the parent's history into the child's first request", async () => {
    const { requests, child, followUp } = await parentTurn('subagent--fork');
    expect(requests[0]!.model).toBe(PARENT_MODEL);
    expect(text(requests[0])).toContain(HISTORY);
    // The child's own request: its model, and nobody else's.
    expect(child).toBeGreaterThan(0);
    expect(text(requests[child])).toContain(HISTORY);
    // The fork ran: the parent's next request comes after the child's and carries its answer.
    expect(followUp).toBeGreaterThan(child);
    expect(text(requests[followUp])).toContain(ANSWER);
  }, 30_000);

  test('a parent turn whose tool call is no fork sends no child request', async () => {
    const { requests, child, followUp } = await parentTurn('turn-inbox--no-such-tool');
    expect(text(requests[0])).toContain(HISTORY);
    expect(followUp).toBeGreaterThan(0);
    expect(child).toBe(-1);
    expect(requests.map(r => r.model)).not.toContain(CHILD_MODEL);
    expect(text(requests[followUp])).not.toContain(ANSWER);
  }, 30_000);
});
