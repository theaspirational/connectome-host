import { describe, expect, test } from 'bun:test';
import type { Module, ToolCall } from '@animalabs/agent-framework';
import { bootPresentedHost, modelOf, until, type PresentedHost } from './presented-host.js';
import { SubagentModule } from '../src/modules/subagent-module.js';

/**
 * 'lead' launches 'kid' and fails; its run goes on, and its next attempt
 * starts when `retry` is called. Nothing is listed for the run in between.
 */
async function boot(lead: 'spawn' | 'fork' = 'spawn', parentRows = 0) {
  const subagent = new SubagentModule({ provider: 'mock', parentAgentName: 'parent' });
  const h = await bootPresentedHost({ agents: ['parent'], modules: [subagent as unknown as Module], prefix: 'subagent-retried-' });
  subagent.setFramework(h.framework);
  const inner = subagent as unknown as { waitOrStop(ms: number, cancelled: Promise<never>): Promise<unknown> };
  const waitOrStop = inner.waitOrStop.bind(subagent);
  const backOffs: Array<() => void> = [];
  inner.waitOrStop = (_ms, cancelled) =>
    Promise.race([waitOrStop(60_000, cancelled), new Promise<null>((resolve) => { backOffs.push(() => resolve(null)); })]);
  /** End the back-off. */
  const retry = () => { backOffs.shift()!(); };
  const failing = new Set<string>();
  const stream = h.adapter.stream.bind(h.adapter);
  h.adapter.stream = async (req, cb) => {
    if (failing.has(req.model)) {
      h.adapter.requests.push({ agent: req.model.replace(/^model-/, ''), request: req });
      throw new Error('stream aborted');
    }
    return stream(req, cb);
  };
  const call = (name: string, input: Record<string, unknown>, callerAgentName = 'parent') =>
    subagent.handleToolCall({ id: `call-${name}-${String(input.name)}`, name, input, callerAgentName } as unknown as ToolCall);
  const launch = (kind: 'spawn' | 'fork', name: string, by?: string) =>
    call(kind, { name, task: 'answer', model: modelOf(name), ...(kind === 'spawn' ? { systemPrompt: 'p' } : {}) }, by);
  const records = (name: string) => h.framework.listAgents({ includeEnded: true })
    .filter((r) => (r.metadata as { subagent?: string } | undefined)?.subagent === name);
  /** Fail the agent's attempt, which waits on `gate` or hasn't asked anything yet. */
  const fail = async (name: string, attempt: number, gate?: string) => {
    failing.add(modelOf(name));
    if (gate) h.gates.release(gate);
    else retry();
    const pending = backOffs.length;
    await until(() => records(name)[attempt - 1]?.ended !== undefined && backOffs.length > pending, `${name}'s attempt ${attempt} to fail`);
    failing.delete(modelOf(name));
  };

  for (let row = 0; row < parentRows; row++) {
    h.framework.getAgent('parent')!.getContextManager()
      .addMessage(row % 2 ? 'parent' : 'user', [{ type: 'text', text: `row ${row} ${'some words '.repeat(600)}` }]);
  }
  h.adapter.script('lead', { wait: 'lead-1' });
  expect((await launch(lead, 'lead')).success).toBe(true);
  await until(() => h.gates.entered.has('lead-1'), "lead's first attempt");
  const first = records('lead')[0]!.name;
  return {
    h, subagent, call, launch, records, retry, fail, first,
    spawnKid: async (name = 'kid', says = 'kid done') => {
      h.adapter.script(name, { wait: name }, { text: says });
      expect((await launch('spawn', name, first)).success).toBe(true);
    },
    failLead: () => fail('lead', 1, 'lead-1'),
    kidEnds: async (name = 'kid') => {
      await until(() => h.gates.entered.has(name), `${name}'s run`);
      h.gates.release(name);
      await until(() => records(name).at(-1)?.ended !== undefined, `${name}'s end`);
    },
    leadReturns: () => until(() => h.rowWith('parent', "[Subagent 'lead' returned]") !== undefined, "lead's result"),
  };
}

/** The results held for the attempt. */
const heldFor = (h: PresentedHost, to: string) => h.framework.listHeldMail({ to }).map((m) => JSON.stringify(m.content));
const parentWas = (h: PresentedHost): string =>
  JSON.stringify(h.framework.getAgent('parent')!.getContextManager().getAllMessages().map((m) => m.content));
const HEAD = '[This came for an earlier attempt at your task, after that attempt had ended.]';
const timesIn = (request: string | undefined, text: string): number => (request ?? '').split(text).length - 1;

describe("a result held for an attempt that has ended, while its run goes on", () => {
  for (const lead of ['spawn', 'fork'] as const) {
    test(`is in the first request of a ${lead}'s next attempt, and stays held`, async () => {
      const t = await boot(lead);
      try {
        await t.spawnKid();
        await t.failLead();
        await t.kidEnds();
        t.h.adapter.script('lead', { text: 'lead done' });
        t.retry();
        await t.leadReturns();
        const [, , second, ...more] = t.h.adapter.wireOf('lead');
        expect(timesIn(second, HEAD)).toBe(1);
        expect(timesIn(second, "[Subagent 'kid' returned]\\n\\nkid done")).toBe(1);
        expect(more).toEqual([]);
        expect(parentWas(t.h)).not.toContain('kid done');
        expect(heldFor(t.h, t.first)).toEqual([expect.stringContaining('kid done')]);
        expect((await t.call('adopt', { name: 'kid' })).success).toBe(true);
        await until(() => parentWas(t.h).includes('kid done'), 'the adopted result');
      } finally { await t.h.cleanup(); }
    }, 20_000);
  }

  test('is given to each later attempt, once', async () => {
    const t = await boot();
    try {
      await t.spawnKid();
      await t.failLead();
      await t.kidEnds();
      await t.fail('lead', 2);
      t.h.adapter.script('lead', { text: 'lead done' });
      t.retry();
      await t.leadReturns();
      expect(t.records('lead')).toHaveLength(3);
      for (const request of t.h.adapter.wireOf('lead').slice(-2)) expect(timesIn(request, 'kid done')).toBe(1);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('that an agent adopts between the attempts is the adopter\'s alone', async () => {
    const t = await boot();
    try {
      await t.spawnKid();
      await t.failLead();
      await t.kidEnds();
      expect((await t.call('adopt', { name: 'kid' })).success).toBe(true);
      await until(() => parentWas(t.h).includes('kid done'), 'the adopted result');
      t.h.adapter.script('lead', { text: 'lead done' });
      t.retry();
      await t.leadReturns();
      expect(t.h.adapter.wireOf('lead').at(-1)).not.toContain('kid done');
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('that came while a later attempt ran is held, and given to the attempt after that one', async () => {
    const t = await boot();
    try {
      await t.spawnKid();
      await t.failLead();
      t.h.adapter.script('lead', { wait: 'lead-2' });
      t.retry();
      await until(() => t.h.gates.entered.has('lead-2'), "lead's second attempt");
      await t.kidEnds();
      await until(() => heldFor(t.h, t.first).length === 1, "kid's result to be held");
      await t.fail('lead', 2, 'lead-2');
      expect(t.h.adapter.wireOf('lead').at(-1)).not.toContain('kid done');
      t.h.adapter.script('lead', { text: 'lead done' });
      t.retry();
      await t.leadReturns();
      expect(timesIn(t.h.adapter.wireOf('lead').at(-1), 'kid done')).toBe(1);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  // The scripted provider summarizes nothing, as one under a rate limit may not.
  test('is left held where the next attempt has no room for it, so a fork of a long conversation still runs with its task', async () => {
    const t = await boot('fork', 40);
    try {
      const kids = ['kid-1', 'kid-2', 'kid-3', 'kid-4'];
      for (const kid of kids) await t.spawnKid(kid, `${kid} done ${'lorem ipsum '.repeat(1_400)}`);
      await t.failLead();
      for (const kid of kids) await t.kidEnds(kid);
      await until(() => heldFor(t.h, t.first).length === kids.length, 'the results to be held');
      t.h.adapter.script('lead', { text: 'lead done' });
      t.retry();
      await until(() => t.h.rowWith('parent', "[Subagent 'lead' ") !== undefined, "lead's end");
      expect(parentWas(t.h)).toContain("[Subagent 'lead' returned]");
      const request = t.h.adapter.wireOf('lead').at(-1)!;
      expect(request).toContain('Your intention for this stream: answer');
      expect(timesIn(request, HEAD)).toBeGreaterThan(0);
      expect(timesIn(request, HEAD)).toBeLessThan(kids.length);
      expect(heldFor(t.h, t.first)).toHaveLength(kids.length);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test("isn't given to another run of the name", async () => {
    const t = await boot();
    try {
      await t.spawnKid();
      await t.failLead();
      await t.kidEnds();
      t.subagent.cancelSubagent('lead');
      await t.leadReturns();
      t.retry(); // The cancelled run's back-off, which nothing waits on now.
      t.h.adapter.script('lead', { wait: 'other' });
      expect((await t.launch('spawn', 'lead')).success).toBe(true);
      await until(() => t.h.gates.entered.has('other'), 'the other run');
      await t.fail('lead', 2, 'other');
      t.h.adapter.script('lead', { text: 'lead done' });
      t.retry();
      await until(() => t.records('lead')[2]?.ended !== undefined, "the other run's end");
      for (const request of t.h.adapter.wireOf('lead')) expect(request).not.toContain('kid done');
      expect(heldFor(t.h, t.first)).toHaveLength(1);
    } finally { await t.h.cleanup(); }
  }, 20_000);
});
