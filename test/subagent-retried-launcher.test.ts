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
    spawnKid: async (name = 'kid', says = 'kid done', kind: 'spawn' | 'fork' = 'spawn') => {
      h.adapter.script(name, { wait: name }, { text: says });
      expect((await launch(kind, name, first)).success).toBe(true);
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

  test('that came while a later attempt ran is given to it, and to the attempt after that one', async () => {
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
      expect(timesIn(t.h.adapter.wireOf('lead').at(-1), 'kid done')).toBe(1);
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

  test('is given once to the next attempt, where the copy for the one before it never landed', async () => {
    const t = await boot();
    try {
      await t.spawnKid();
      await t.failLead();
      t.h.adapter.script('lead', { wait: 'lead-2' });
      t.retry();
      await until(() => t.h.gates.entered.has('lead-2'), "lead's second attempt");
      const second = t.records('lead')[1]!.name;
      // As agent-framework keeps a write in memory while the window is being changed.
      const fw = t.h.framework as unknown as { addMessage(...args: unknown[]): unknown };
      const addMessage = fw.addMessage.bind(fw);
      fw.addMessage = (...args) => (args[3] as { forAgent?: string } | undefined)?.forAgent === second ? 'held:test' : addMessage(...args);
      await t.kidEnds();
      await until(() => heldFor(t.h, second).length === 1, 'the copy to be held');
      await t.fail('lead', 2, 'lead-2');
      t.h.adapter.script('lead', { text: 'lead done' });
      t.retry();
      await t.leadReturns();
      expect(timesIn(t.h.adapter.wireOf('lead').at(-1), 'kid done')).toBe(1);
    } finally { await t.h.cleanup(); }
  }, 20_000);
});

describe("a result for a run whose launching attempt has ended", () => {
  /** Lead's second attempt has the result in its next request, once, and the agent above it has none. */
  const reachesLead = async (t: Awaited<ReturnType<typeof boot>>) => {
    await until(() => heldFor(t.h, t.first).length === 1, "kid's result to be held");
    t.h.adapter.script('lead', { text: 'lead done' });
    t.h.gates.release('lead-2');
    await t.leadReturns();
    const request = t.h.adapter.wireOf('lead').at(-1);
    expect(timesIn(request, HEAD)).toBe(1);
    expect(timesIn(request, "[Subagent 'kid' returned]")).toBe(1);
    expect(timesIn(request, 'kid done')).toBe(1);
    expect(t.records('lead')).toHaveLength(2);
    expect(parentWas(t.h)).not.toContain('kid done');
  };
  const secondAttempt = async (t: Awaited<ReturnType<typeof boot>>) => {
    t.h.adapter.script('lead', { wait: 'lead-2' });
    t.retry();
    await until(() => t.h.gates.entered.has('lead-2'), "lead's second attempt");
  };

  for (const kind of ['spawn', 'fork'] as const) {
    test(`reaches the running attempt of a ${kind}`, async () => {
      const t = await boot(kind);
      try {
        await t.spawnKid();
        await t.failLead();
        await secondAttempt(t);
        await t.kidEnds();
        await reachesLead(t);
      } finally { await t.h.cleanup(); }
    }, 20_000);

    test(`reaches the running attempt when the ${kind} that returns it was retried between the launcher's attempts`, async () => {
      const t = await boot();
      try {
        await t.spawnKid('kid', 'kid done', kind);
        await until(() => t.h.gates.entered.has('kid'), "kid's run");
        await t.failLead();
        await t.fail('kid', 1, 'kid');
        await secondAttempt(t);
        t.retry();
        await until(() => t.records('kid')[1]?.ended !== undefined, "kid's second attempt");
        await reachesLead(t);
      } finally { await t.h.cleanup(); }
    }, 20_000);
  }

  test('reaches the next attempt when the run that returns it was retried and ended between two', async () => {
    const t = await boot();
    try {
      await t.spawnKid();
      await until(() => t.h.gates.entered.has('kid'), "kid's run");
      await t.fail('kid', 1, 'kid');
      await t.failLead();
      t.retry(); // kid's, the first to wait.
      await until(() => heldFor(t.h, t.first).length === 1, "kid's result to be held");
      await secondAttempt(t);
      await reachesLead(t);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('reaches the running attempt when the run that returns it was still waiting for a slot as its launcher failed', async () => {
    const t = await boot();
    try {
      t.subagent.setConcurrency(1);
      await t.spawnKid();
      expect(t.records('kid')).toHaveLength(0);
      await t.failLead();
      await secondAttempt(t);
      t.subagent.setConcurrency(2);
      await t.kidEnds();
      await reachesLead(t);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('goes to the agent above, woken, when the launching run ends before the retried run that returns it', async () => {
    const t = await boot();
    try {
      t.h.adapter.script('kid', { wait: 'kid' }, { wait: 'kid-2' }, { text: 'kid done' });
      expect((await t.launch('spawn', 'kid', t.first)).success).toBe(true);
      await until(() => t.h.gates.entered.has('kid'), "kid's run");
      await t.failLead();
      await t.fail('kid', 1, 'kid');
      await secondAttempt(t);
      t.retry();
      await until(() => t.h.gates.entered.has('kid-2'), "kid's second attempt");
      t.h.adapter.script('lead', { text: 'lead done' });
      t.h.gates.release('lead-2');
      await t.leadReturns();
      t.h.gates.release('kid-2');
      const last = () => t.h.adapter.wireOf('parent').at(-1);
      await until(() => timesIn(last(), 'kid done') > 0, "the parent's wake for it");
      expect(timesIn(last(), "[Subagent 'kid' returned, for 'lead', which has ended]\\n\\nkid done")).toBe(1);
      expect(t.h.framework.listHeldMail()).toEqual([]);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('of a sync launch that was retried reaches the running attempt', async () => {
    const t = await boot();
    try {
      t.h.adapter.script('kid', { wait: 'kid' }, { text: 'kid done' });
      const returned = t.call('spawn', { name: 'kid', task: 'answer', model: modelOf('kid'), systemPrompt: 'p', sync: true }, t.first);
      await until(() => t.h.gates.entered.has('kid'), "kid's run");
      await t.failLead();
      await t.fail('kid', 1, 'kid');
      await secondAttempt(t);
      t.retry();
      await returned;
      await reachesLead(t);
    } finally { await t.h.cleanup(); }
  }, 20_000);
});
