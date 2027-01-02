import { describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, type Module, type ToolCall } from '@animalabs/agent-framework';
import { Membrane, NativeFormatter } from '@animalabs/membrane';
import { bootPresentedHost, modelOf, ScriptedAdapter, until, type PresentedHost } from './presented-host.js';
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
      const adopted = await t.call('adopt', { name: 'kid' });
      expect((adopted.data as { collected: number }).collected).toBe(1);
      await until(() => parentWas(t.h).includes('kid done'), 'the adopted result');
      expect(timesIn(parentWas(t.h), 'kid done')).toBe(1);
    } finally { await t.h.cleanup(); }
  }, 20_000);
});

describe("a result for a run whose launching attempt has ended", () => {
  /** Lead's second attempt has the result in its next request, once, and the agent above it has none. */
  const reachesLead = async (t: Awaited<ReturnType<typeof boot>>, says = "[Subagent 'kid' returned, for 'lead': launched by an earlier attempt]") => {
    const second = t.h.framework.getAgent(t.records('lead')[1]!.name)!.getContextManager();
    await until(() => JSON.stringify(second.getAllMessages()).includes('kid done'), "kid's result to reach lead's second attempt");
    t.h.adapter.script('lead', { text: 'lead done' });
    t.h.gates.release('lead-2');
    await t.leadReturns();
    const request = t.h.adapter.wireOf('lead').at(-1);
    expect(timesIn(request, says)).toBe(1);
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
        await reachesLead(t, `${HEAD}"},{"type":"text","text":"[Subagent 'kid' returned]`);
        expect(heldFor(t.h, t.first)).toHaveLength(1);
      } finally { await t.h.cleanup(); }
    }, 20_000);

    test(`reaches the running attempt when the ${kind} that returns it was retried twice since its launcher failed`, async () => {
      const t = await boot();
      try {
        await t.spawnKid('kid', 'kid done', kind);
        await until(() => t.h.gates.entered.has('kid'), "kid's run");
        await t.failLead();
        await t.fail('kid', 1, 'kid');
        await secondAttempt(t);
        await t.fail('kid', 2);
        t.retry();
        await until(() => t.records('kid')[2]?.ended !== undefined, "kid's third attempt");
        await reachesLead(t);
        expect((t.subagent as unknown as { passedOver: Map<string, unknown> }).passedOver.size).toBe(0);
        // The record names the agent above, which a restart's notice goes to.
        expect(t.records('kid')[2]!.relationships).toMatchObject({ spawnedBy: 'parent', resultTo: { to: 'parent', as: 'message' } });
      } finally { await t.h.cleanup(); }
    }, 20_000);
  }

  /** Both have failed, and kid's second attempt waits on 'kid-2'. */
  const bothRetried = async (t: Awaited<ReturnType<typeof boot>>, between = async () => {}) => {
    t.h.adapter.script('kid', { wait: 'kid' }, { wait: 'kid-2' }, { text: 'kid done' });
    expect((await t.launch('spawn', 'kid', t.first)).success).toBe(true);
    await until(() => t.h.gates.entered.has('kid'), "kid's run");
    await t.failLead();
    await between();
    await t.fail('kid', 1, 'kid');
    await secondAttempt(t);
    t.retry();
    await until(() => t.h.gates.entered.has('kid-2'), "kid's second attempt");
  };

  test("goes to the agent that adopted the run, though the launcher's run goes on", async () => {
    const t = await boot();
    try {
      await bothRetried(t, async () => { expect((await t.call('adopt', { name: 'kid' })).success).toBe(true); });
      t.h.gates.release('kid-2');
      await until(() => parentWas(t.h).includes('kid done'), "the adopter's result");
      t.h.adapter.script('lead', { text: 'lead done' });
      t.h.gates.release('lead-2');
      await t.leadReturns();
      expect(t.h.adapter.wireOf('lead').at(-1)).not.toContain('kid done');
    } finally { await t.h.cleanup(); }
  }, 20_000);

  /** lead has launched kid, and kid sub; kid and sub are retried, and then lead, the agent above kid, returns. */
  const aboveEnds = async (t: Awaited<ReturnType<typeof boot>>) => {
    t.h.adapter.script('kid', { wait: 'kid' }, { wait: 'kid-2' });
    expect((await t.launch('spawn', 'kid', t.first)).success).toBe(true);
    await until(() => t.h.gates.entered.has('kid'), "kid's run");
    t.h.adapter.script('sub', { wait: 'sub' }, { wait: 'sub-2' }, { text: 'sub done' });
    expect((await t.launch('spawn', 'sub', t.records('kid')[0]!.name)).success).toBe(true);
    await until(() => t.h.gates.entered.has('sub'), "sub's run");
    await t.fail('kid', 1, 'kid');
    await t.fail('sub', 1, 'sub');
    t.retry();
    await until(() => t.h.gates.entered.has('kid-2'), "kid's second attempt");
    t.retry();
    await until(() => t.h.gates.entered.has('sub-2'), "sub's second attempt");
    t.h.adapter.script('lead', { text: 'lead done' });
    t.h.gates.release('lead-1');
    await t.leadReturns();
  };
  const kidsRows = (t: Awaited<ReturnType<typeof boot>>) =>
    JSON.stringify(t.h.framework.getAgent(t.records('kid')[1]!.name)!.getContextManager().getAllMessages());

  test('reaches the running attempt when the run that returns it was retried again after the agent above had ended too', async () => {
    const t = await boot();
    try {
      await aboveEnds(t);
      await t.fail('sub', 2, 'sub-2');
      t.retry();
      await until(() => t.records('sub')[2]?.ended !== undefined, "sub's third attempt");
      await until(() => kidsRows(t).includes('sub done'), "sub's result to reach kid's second attempt");
      expect(parentWas(t.h)).not.toContain('sub done');
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test("goes to the agent that adopted the run once the agent above its launcher had ended, though the launcher's run goes on", async () => {
    const t = await boot();
    try {
      await aboveEnds(t);
      expect((await t.call('adopt', { name: 'sub' })).success).toBe(true);
      t.h.gates.release('sub-2');
      await until(() => parentWas(t.h).includes('sub done'), "the adopter's result");
      expect(kidsRows(t)).not.toContain('sub done');
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('is given to the next attempt too, when the running one had read it and then failed', async () => {
    const t = await boot();
    try {
      await bothRetried(t);
      const second = t.h.framework.getAgent(t.records('lead')[1]!.name)!.getContextManager();
      t.h.gates.release('kid-2');
      await until(() => JSON.stringify(second.getAllMessages()).includes('kid done'), "kid's result to reach lead's second attempt");
      await t.fail('lead', 2, 'lead-2');
      expect(timesIn(t.h.adapter.wireOf('lead').at(-1), 'kid done')).toBe(1);
      t.h.adapter.script('lead', { text: 'lead done' });
      t.retry();
      await t.leadReturns();
      expect(t.records('lead')).toHaveLength(3);
      expect(timesIn(t.h.adapter.wireOf('lead').at(-1), 'kid done')).toBe(1);
      expect(parentWas(t.h)).not.toContain('kid done');
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('goes to the launcher that failed for good and was resumed', async () => {
    const t = await boot();
    try {
      t.h.adapter.script('kid', { wait: 'kid' }, { wait: 'kid-2' }, { text: 'kid done' });
      expect((await t.launch('spawn', 'kid', t.first)).success).toBe(true);
      await until(() => t.h.gates.entered.has('kid'), "kid's run");
      const stream = t.h.adapter.stream;
      t.h.adapter.stream = async (req, cb) => {
        if (req.model === modelOf('lead')) throw new Error('invalid request');
        return stream(req, cb);
      };
      t.h.gates.release('lead-1');
      await until(() => t.h.rowWith('parent', "[Subagent 'lead' failed]") !== undefined, "lead's failure");
      t.h.adapter.stream = stream;
      await t.fail('kid', 1, 'kid');
      t.retry();
      await until(() => t.h.gates.entered.has('kid-2'), "kid's second attempt");
      t.h.adapter.script('lead', { wait: 'lead-again' }, { text: 'lead done' });
      expect((await t.call('resume', { name: 'lead' })).success).toBe(true);
      await until(() => t.h.gates.entered.has('lead-again'), "lead's resumed run");
      const resumed = t.h.framework.getAgent(t.first)!.getContextManager();
      t.h.gates.release('kid-2');
      await until(() => t.records('kid')[1]?.ended !== undefined, "kid's end");
      await until(() => JSON.stringify(resumed.getAllMessages()).includes('kid done'), "kid's result to reach lead");
      t.h.gates.release('lead-again');
      await t.leadReturns();
      expect(timesIn(t.h.adapter.wireOf('lead').at(-1), 'kid done')).toBe(1);
      expect(parentWas(t.h)).not.toContain('kid done');
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('goes to the resident when the running attempt ends before it has read it', async () => {
    const t = await boot();
    try {
      await bothRetried(t);
      const second = t.h.framework.getAgent(t.records('lead')[1]!.name)!.getContextManager();
      t.h.gates.release('kid-2');
      await until(() => JSON.stringify(second.getAllMessages()).includes('kid done'), "kid's result to reach lead's second attempt");
      t.subagent.cancelSubagent('lead');
      await until(() => parentWas(t.h).includes('kid done'), "the resident's copy");
      expect(timesIn(parentWas(t.h), 'kid done')).toBe(1);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('is not coming after a restart, and the agent above is told so', async () => {
    const t = await boot();
    const dir = mkdtempSync(join(tmpdir(), 'subagent-retried-restart-'));
    let next: AgentFramework | undefined;
    try {
      await bothRetried(t);
      const kid = t.records('kid')[1]!.name;
      // The store as a hard kill leaves it.
      (t.h.framework as unknown as { store: { sync(): void } }).store.sync();
      cpSync(t.h.storePath, join(dir, 'store'), { recursive: true });
      next = await AgentFramework.create({
        storePath: join(dir, 'store'),
        membrane: new Membrane(new ScriptedAdapter(), { formatter: new NativeFormatter() }),
        agents: [{ name: 'parent', model: modelOf('parent'), systemPrompt: 'You are parent.', maxTokens: 256 }],
        modules: [new SubagentModule({ provider: 'mock', parentAgentName: 'parent' }) as unknown as Module],
      });
      expect(next.getAgentRecord(kid)!.ended?.reason).toBe('host-restart');
      const told = next.getAgent('parent')!.getContextManager().getAllMessages()
        .filter((m) => (m.metadata as { dendrite?: { event?: string } } | undefined)?.dendrite?.event === 'interrupted');
      expect(JSON.stringify(told.map((m) => m.content))).toContain(kid);
    } finally {
      await next?.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
      await t.h.cleanup();
    }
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
      await bothRetried(t);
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
