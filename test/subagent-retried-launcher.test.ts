import { describe, expect, test } from 'bun:test';
import { AgentFramework, type Module, type ToolCall } from '@animalabs/agent-framework';
import { Membrane, NativeFormatter } from '@animalabs/membrane';
import { bootPresentedHost, modelOf, until, type PresentedHost } from './presented-host.js';
import { SubagentModule } from '../src/modules/subagent-module.js';

/**
 * 'lead' launches 'kid' and fails; its run goes on, and its next attempt
 * starts when `retry` is called. Nothing is listed for the run in between.
 */
async function boot(opts: { lead?: 'spawn' | 'fork'; maxConcurrent?: number } = {}) {
  const subagent = new SubagentModule({ provider: 'mock', parentAgentName: 'parent', ...(opts.maxConcurrent ? { maxConcurrent: opts.maxConcurrent } : {}) });
  const h = await bootPresentedHost({ agents: ['parent'], modules: [subagent as unknown as Module], prefix: 'subagent-retried-' });
  subagent.setFramework(h.framework);
  const inner = subagent as unknown as { waitOrStop(ms: number, cancelled: Promise<never>): Promise<unknown> };
  const waitOrStop = inner.waitOrStop.bind(subagent);
  const backOffs: Array<() => void> = [];
  inner.waitOrStop = (_ms, cancelled) =>
    Promise.race([waitOrStop(60_000, cancelled), new Promise<null>((resolve) => { backOffs.push(() => resolve(null)); })]);
  /** End a back-off: the oldest, or the one at `index`. */
  const retry = (index = 0) => { backOffs.splice(index, 1)[0]!(); };
  const failing = new Set<string>();
  const streaming = new Map<string, Promise<void>>();
  const stream = h.adapter.stream.bind(h.adapter);
  h.adapter.stream = async (req, cb) => {
    if (failing.has(req.model)) {
      h.adapter.requests.push({ agent: req.model.replace(/^model-/, ''), request: req });
      throw new Error('stream aborted');
    }
    const answer = await stream(req, cb);
    await streaming.get(req.model);
    return answer;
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

  h.adapter.script('lead', { wait: 'lead-1' });
  expect((await launch(opts.lead ?? 'spawn', 'lead')).success).toBe(true);
  await until(() => h.gates.entered.has('lead-1'), "lead's first attempt");
  const first = records('lead')[0]!.name;
  return {
    h, subagent, call, records, retry, fail, first, streaming,
    spawnKid: async () => {
      h.adapter.script('kid', { wait: 'kid' }, { text: 'kid done' });
      expect((await launch('spawn', 'kid', first)).success).toBe(true);
    },
    failLead: () => fail('lead', 1, 'lead-1'),
    kidEnds: async () => {
      await until(() => h.gates.entered.has('kid'), "kid's run");
      h.gates.release('kid');
      await until(() => records('kid').at(-1)?.ended !== undefined, "kid's end");
    },
    leadReturns: () => until(() => h.rowWith('parent', "[Subagent 'lead' returned]") !== undefined, "lead's result"),
  };
}

const heldFor = (h: PresentedHost, to: string) => h.framework.listHeldMail({ to });
const parentWas = (h: PresentedHost): string =>
  JSON.stringify(h.framework.getAgent('parent')!.getContextManager().getAllMessages().map((m) => m.content));

describe("a result for a run whose launching attempt has ended", () => {
  for (const lead of ['spawn', 'fork'] as const) {
    test(`that comes between a ${lead}'s attempts is in the next attempt's first request, and starts no turn after it`, async () => {
      const t = await boot({ lead });
      try {
        await t.spawnKid();
        await t.failLead();
        await t.kidEnds();
        t.h.adapter.script('lead', { text: 'lead done' });
        t.retry();
        await t.leadReturns();
        const [, , second, ...more] = t.h.adapter.wireOf('lead');
        expect(second).toContain("[Subagent 'kid' returned, for 'lead': launched by an earlier attempt]\\n\\nkid done");
        expect(more).toEqual([]);
        expect(t.h.framework.listHeldMail()).toEqual([]);
        expect(parentWas(t.h)).not.toContain('kid done');
      } finally { await t.h.cleanup(); }
    }, 20_000);
  }

  test('that comes while the next attempt runs is that attempt\'s, at its next request', async () => {
    const t = await boot();
    try {
      await t.spawnKid();
      await t.failLead();
      t.h.adapter.script('lead', { wait: 'lead-2' }, { text: 'lead done' });
      t.retry();
      await until(() => t.h.gates.entered.has('lead-2'), "lead's second attempt");
      const second = t.records('lead')[1]!.name;
      t.h.gates.release('kid');
      await until(() => t.h.rowWith(second, "[Subagent 'kid' returned") !== undefined, "kid's result in lead's window");
      t.h.gates.release('lead-2');
      await t.leadReturns();
      expect(t.h.adapter.wireOf('lead').at(-1)).toContain("[Subagent 'kid' returned, for 'lead': launched by an earlier attempt]\\n\\nkid done");
      expect(t.h.framework.listHeldMail()).toEqual([]);
      expect(parentWas(t.h)).not.toContain('kid done');
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('from a launch that never started, which agent-framework holds no mail for, waits for the next attempt too', async () => {
    const t = await boot({ maxConcurrent: 1 });
    try {
      await t.spawnKid();
      await t.failLead();
      expect(t.subagent.cancelSubagent('kid')).toBe(true);
      await Bun.sleep(0);
      expect(parentWas(t.h)).not.toContain("'kid'");
      t.h.adapter.script('lead', { text: 'lead done' });
      t.retry();
      await t.leadReturns();
      expect(t.records('kid')).toEqual([]);
      expect(t.h.adapter.wireOf('lead').at(-1)).toContain("[Subagent 'kid' returned, for 'lead': launched by an earlier attempt]");
      expect(parentWas(t.h)).not.toContain("'kid'");
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('goes where an ended run\'s results go when the run ends first: held as mail, or told to the agent above', async () => {
    const held = await boot();
    const told = await boot({ maxConcurrent: 1 });
    try {
      await held.spawnKid();
      await held.failLead();
      await held.kidEnds();
      expect(held.subagent.cancelSubagent('lead')).toBe(true);
      await until(() => held.h.rowWith('parent', "[Subagent 'lead' returned]") !== undefined, "lead's end");
      expect(heldFor(held.h, held.first)).toHaveLength(1);
      expect((await held.call('adopt', { name: 'kid' })).success).toBe(true);
      await until(() => parentWas(held.h).includes('kid done'), 'the adopted result');

      await told.spawnKid();
      await told.failLead();
      told.subagent.cancelSubagent('kid');
      await Bun.sleep(0);
      told.subagent.cancelSubagent('lead');
      await until(() => told.h.rowWith('parent', "[Subagent 'kid' returned, for 'lead', which has ended]") !== undefined, "kid's result for the parent");
    } finally { await Promise.all([held.h.cleanup(), told.h.cleanup()]); }
  }, 20_000);

  for (const started of [true, false]) {
    test(`is given again to the attempt after one that got it and failed (${started ? 'from a run' : 'from a launch that never started'})`, async () => {
      const t = await boot(started ? {} : { maxConcurrent: 1 });
      try {
        await t.spawnKid();
        await t.failLead();
        if (started) await t.kidEnds();
        else t.subagent.cancelSubagent('kid');
        await t.fail('lead', 2);
        t.h.adapter.script('lead', { text: 'lead done' });
        t.retry();
        await t.leadReturns();
        const wires = t.h.adapter.wireOf('lead').slice(-2);
        for (const wire of wires) expect(wire.split("[Subagent 'kid' returned, for 'lead': launched by an earlier attempt]")).toHaveLength(2);
        expect(t.records('lead')).toHaveLength(3);
        expect(t.h.framework.listHeldMail()).toEqual([]);
      } finally { await t.h.cleanup(); }
    }, 20_000);
  }

  test('given only to attempts that failed can still be adopted once the run has', async () => {
    const t = await boot();
    try {
      await t.spawnKid();
      await t.failLead();
      await t.kidEnds();
      await t.fail('lead', 2);
      t.subagent.cancelSubagent('lead');
      await t.leadReturns();
      expect((await t.call('adopt', { name: 'kid' })).success).toBe(true);
      await until(() => parentWas(t.h).includes('kid done'), 'the adopted result');
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('that comes too late for a later attempt\'s last request is held for an adoption, not dropped with the run', async () => {
    const t = await boot();
    try {
      await t.spawnKid();
      await until(() => t.h.gates.entered.has('kid'), "kid's run");
      await t.failLead();
      let answer!: () => void;
      t.streaming.set(modelOf('lead'), new Promise((resolve) => { answer = resolve; }));
      t.h.adapter.script('lead', { text: 'lead done' });
      const before = t.h.adapter.callsFor('lead');
      t.retry();
      await until(() => t.h.adapter.callsFor('lead') > before, "lead's last request");
      await t.kidEnds();
      answer();
      await t.leadReturns();
      expect(t.h.adapter.wireOf('lead').at(-1)).not.toContain('kid done');
      expect(heldFor(t.h, t.first)).toHaveLength(1);
      expect((await t.call('adopt', { name: 'kid' })).success).toBe(true);
      await until(() => parentWas(t.h).includes('kid done'), 'the adopted result');
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('from a child that was itself retried between the run\'s attempts is the run\'s, and the agent\'s above only if the run has ended', async () => {
    const t = await boot();
    const over = await boot();
    try {
      for (const { h, spawnKid, failLead, fail, retry, records } of [t, over]) {
        await spawnKid();
        await until(() => h.gates.entered.has('kid'), "kid's run");
        await failLead();
        await fail('kid', 1, 'kid');
        retry(1);
        await until(() => records('kid')[1]?.ended !== undefined, "kid's second attempt to end");
        expect(records('kid')[1]!.relationships.resultTo?.to).toBe('parent');
        expect(parentWas(h)).not.toContain('kid done');
      }
      t.h.adapter.script('lead', { text: 'lead done' });
      t.retry();
      await t.leadReturns();
      expect(t.h.adapter.wireOf('lead').at(-1)).toContain("[Subagent 'kid' returned, for 'lead': launched by an earlier attempt]\\n\\nkid done");
      expect(parentWas(t.h)).not.toContain('kid done');
      over.subagent.cancelSubagent('lead');
      await over.leadReturns();
      expect(parentWas(over.h)).toContain("[Subagent 'kid' returned, for 'lead', which has ended]\\n\\nkid done");
    } finally { await Promise.all([t.h.cleanup(), over.h.cleanup()]); }
  }, 20_000);

  test('outlives a host stop: held as mail, or written for the agent above', async () => {
    const t = await boot({ maxConcurrent: 2 });
    try {
      await t.spawnKid();
      await until(() => t.h.gates.entered.has('kid'), "kid's run");
      const waiting = await t.call('spawn', { name: 'queued', systemPrompt: 'p', task: 'answer', model: modelOf('queued') }, t.first);
      expect(waiting.data).toContain('waits for one to free');
      await t.failLead();
      t.subagent.cancelSubagent('queued');
      await t.kidEnds();
      await t.h.framework.stop();
      const again = await AgentFramework.create({
        storePath: t.h.storePath, membrane: new Membrane(t.h.adapter, { formatter: new NativeFormatter() }),
        agents: [{ name: 'parent', model: modelOf('parent'), systemPrompt: 'You are parent.', maxTokens: 256 }], modules: [],
      } as never);
      try {
        expect(again.listHeldMail({ to: t.first }).map((m) => JSON.stringify(m.content))).toEqual([expect.stringContaining('kid done')]);
        const rows = again.getAgent('parent')!.getContextManager().getAllMessages().map((m) => JSON.stringify(m.content));
        expect(rows.filter((row) => row.includes("[Subagent 'queued' returned, for 'lead', which has ended]"))).toHaveLength(1);
      } finally { await again.stop(); }
    } finally { await t.h.cleanup(); }
  }, 20_000);
});
