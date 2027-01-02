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
    /** `by`'s attempt launches the run, whose first attempt waits on its name and its second on '<name>-2'. */
    launchRetried: async (name: string, by = first, kind: 'spawn' | 'fork' = 'spawn') => {
      h.adapter.script(name, { wait: name }, { wait: `${name}-2` }, { text: `${name} done` });
      expect((await launch(kind, name, by)).success).toBe(true);
      await until(() => h.gates.entered.has(name), `${name}'s run`);
    },
    /** Start the run's second attempt, which waits on '<name>-2'. */
    second: async (name: string) => {
      retry();
      await until(() => h.gates.entered.has(`${name}-2`), `${name}'s second attempt`);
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

  test('that came while a later attempt ran is copied to it, stays held, and is given to the attempt after that one', async () => {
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
});

describe("a result that comes while the launcher's run has a later attempt running", () => {
  const COPY = "[A copy, since an earlier attempt at your task launched or resumed 'kid'. The original was sent to another agent, or is held.]";
  type Booted = Awaited<ReturnType<typeof boot>>;
  const rowsOf = (t: Booted, name: string) =>
    JSON.stringify(t.h.framework.getAgent(t.records(name).at(-1)!.name)!.getContextManager().getAllMessages());
  const copied = (t: Booted) => until(() => rowsOf(t, 'lead').includes(COPY), "lead's copy");
  const leadEnds = async (t: Booted) => {
    t.h.adapter.script('lead', { text: 'lead done' });
    t.h.gates.release('lead-2');
    await t.leadReturns();
  };
  /** Lead has failed, and then kid, whose second attempt reports to the parent; both second attempts run. */
  const bothRetried = async (t: Booted, kind: 'spawn' | 'fork' = 'spawn', between = async () => {}) => {
    await t.launchRetried('kid', t.first, kind);
    await t.failLead();
    await between();
    await t.fail('kid', 1, 'kid');
    t.h.adapter.script('lead', { wait: 'lead-2' });
    await t.second('lead');
    await t.second('kid');
  };
  const expectOneCopyRead = (t: Booted) => {
    const request = t.h.adapter.wireOf('lead').at(-1);
    expect(timesIn(request, COPY)).toBe(1);
    expect(timesIn(request, 'kid done')).toBe(1);
  };

  for (const kind of ['spawn', 'fork'] as const) {
    test(`is copied to the running attempt of a ${kind}, and stays held`, async () => {
      const t = await boot(kind);
      try {
        await t.spawnKid();
        await t.failLead();
        t.h.adapter.script('lead', { wait: 'lead-2' });
        await t.second('lead');
        await t.kidEnds();
        await copied(t);
        await leadEnds(t);
        expectOneCopyRead(t);
        expect(t.h.framework.listHeldMail().map((m) => m.to)).toEqual([t.first]);
        expect(((await t.call('adopt', { name: 'kid' })).data as { collected: number }).collected).toBe(1);
        await until(() => parentWas(t.h).includes('kid done'), 'the adopted result');
        expect(timesIn(parentWas(t.h), 'kid done')).toBe(1);
      } finally { await t.h.cleanup(); }
    }, 20_000);

    test(`from a retried ${kind} is copied to the running attempt, and reaches the agent above as before`, async () => {
      const t = await boot();
      try {
        await bothRetried(t, kind);
        expect(t.records('kid')[1]!.relationships).toMatchObject({ spawnedBy: 'parent', resultTo: { to: 'parent', as: 'message' } });
        t.h.gates.release('kid-2');
        await copied(t);
        await leadEnds(t);
        expectOneCopyRead(t);
        expect(timesIn(parentWas(t.h), "[Subagent 'kid' returned, for 'lead', which has ended]\\n\\nkid done")).toBe(1);
        expect(timesIn(parentWas(t.h), 'kid done')).toBe(1);
      } finally { await t.h.cleanup(); }
    }, 20_000);
  }

  test('of a sync launch is copied too', async () => {
    const t = await boot();
    try {
      t.h.adapter.script('kid', { wait: 'kid' }, { text: 'kid done' });
      const returned = t.call('spawn', { name: 'kid', task: 'answer', model: modelOf('kid'), systemPrompt: 'p', sync: true }, t.first);
      await until(() => t.h.gates.entered.has('kid'), "kid's run");
      await t.failLead();
      t.h.adapter.script('lead', { wait: 'lead-2' });
      await t.second('lead');
      await t.kidEnds();
      await returned;
      await copied(t);
      await leadEnds(t);
      expectOneCopyRead(t);
      expect(heldFor(t.h, t.first)).toHaveLength(1);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('from a run that was waiting for a slot as its launcher failed is copied too', async () => {
    const t = await boot();
    try {
      t.subagent.setConcurrency(1);
      await t.spawnKid();
      await t.failLead();
      t.h.adapter.script('lead', { wait: 'lead-2' });
      await t.second('lead');
      expect(t.records('kid')).toHaveLength(0);
      t.subagent.setConcurrency(2);
      await t.kidEnds();
      await copied(t);
      await leadEnds(t);
      expectOneCopyRead(t);
      expect(timesIn(parentWas(t.h), 'kid done')).toBe(1);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test("isn't copied to the attempt that launched the run itself", async () => {
    const t = await boot();
    try {
      await t.failLead();
      t.h.adapter.script('lead', { wait: 'lead-2' });
      await t.second('lead');
      t.h.adapter.script('kid', { text: 'kid done' });
      expect((await t.launch('spawn', 'kid', t.records('lead')[1]!.name)).success).toBe(true);
      await until(() => rowsOf(t, 'lead').includes('kid done'), "kid's result");
      await leadEnds(t);
      const request = t.h.adapter.wireOf('lead').at(-1);
      expect(timesIn(request, 'kid done')).toBe(1);
      expect(request).not.toContain(COPY);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('stays with the agent above when the attempt that read the copy fails for good', async () => {
    const t = await boot();
    try {
      await bothRetried(t);
      t.h.gates.release('kid-2');
      await copied(t);
      const stream = t.h.adapter.stream;
      t.h.adapter.stream = async (req, cb) => {
        if (req.model !== modelOf('lead')) return stream(req, cb);
        t.h.adapter.requests.push({ agent: 'lead', request: req });
        throw new Error('invalid request');
      };
      t.h.gates.release('lead-2');
      await until(() => t.h.rowWith('parent', "[Subagent 'lead' failed]") !== undefined, "lead's failure");
      expectOneCopyRead(t);
      expect(timesIn(parentWas(t.h), 'kid done')).toBe(1);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test("goes to the manager between launcher and resident, and an unread copy to nobody", async () => {
    const t = await boot();
    try {
      // 'lead' is the manager: it launched 'mid', which launched 'kid'.
      t.h.adapter.script('mid', { wait: 'mid' }, { wait: 'mid-2' });
      expect((await t.launch('spawn', 'mid', t.first)).success).toBe(true);
      await until(() => t.h.gates.entered.has('mid'), "mid's run");
      await t.launchRetried('kid', t.records('mid')[0]!.name);
      await t.fail('mid', 1, 'mid');
      await t.fail('kid', 1, 'kid');
      await t.second('mid');
      await t.second('kid');
      t.h.gates.release('kid-2');
      await until(() => rowsOf(t, 'mid').includes(COPY), "mid's copy");
      t.subagent.cancelSubagent('mid');
      await until(() => t.records('mid')[1]!.ended !== undefined, "mid's end");
      await until(() => rowsOf(t, 'lead').includes("[Subagent 'mid' "), "mid's outcome");
      expect(timesIn(rowsOf(t, 'lead'), 'kid done')).toBe(1);
      expect(parentWas(t.h)).not.toContain('kid done');
      expect(t.h.framework.listHeldMail()).toEqual([]);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('goes to the agent that adopted the run, and a copy to the launcher', async () => {
    const t = await boot();
    try {
      await bothRetried(t, 'spawn', async () => { expect((await t.call('adopt', { name: 'kid' })).success).toBe(true); });
      t.h.gates.release('kid-2');
      await copied(t);
      await leadEnds(t);
      expectOneCopyRead(t);
      expect(timesIn(parentWas(t.h), 'kid done')).toBe(1);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test("isn't copied to the running attempt that adopted the run, which has the result itself", async () => {
    const t = await boot();
    try {
      await t.spawnKid();
      await t.failLead();
      t.h.adapter.script('lead', { wait: 'lead-2' });
      await t.second('lead');
      const second = t.records('lead')[1]!.name;
      t.h.framework.reparentAgent(t.records('kid')[0]!.name, second);
      await t.kidEnds();
      await until(() => rowsOf(t, 'lead').includes('kid done'), "kid's result");
      await leadEnds(t);
      const request = t.h.adapter.wireOf('lead').at(-1);
      expect(timesIn(request, 'kid done')).toBe(1);
      expect(request).not.toContain(COPY);
    } finally { await t.h.cleanup(); }
  }, 20_000);

  /** mid launches kid, which fails for good, and lead's first attempt resumes it, told that its result goes to mid. Kid waits. */
  const resumedForMid = async (t: Booted) => {
    t.h.adapter.script('mid', { wait: 'mid' });
    expect((await t.launch('spawn', 'mid', t.first)).success).toBe(true);
    await until(() => t.h.gates.entered.has('mid'), "mid's run");
    const mid = t.records('mid')[0]!.name;
    const stream = t.h.adapter.stream;
    t.h.adapter.stream = async (req, cb) => {
      if (req.model === modelOf('kid')) throw new Error('invalid request');
      return stream(req, cb);
    };
    expect((await t.launch('spawn', 'kid', mid)).success).toBe(true);
    await until(() => rowsOf(t, 'mid').includes("[Subagent 'kid' failed]"), "kid's failure");
    t.h.adapter.stream = stream;
    t.h.adapter.script('kid', { wait: 'kid' }, { text: 'kid done' });
    const resumed = await t.call('resume', { name: 'kid' }, t.first);
    expect((resumed.data as { resultTo: string }).resultTo).toBe(mid);
    await until(() => t.h.gates.entered.has('kid'), "kid's resumed run");
    return mid;
  };

  for (const retried of [false, true]) {
    test(`isn't copied to ${retried ? 'a later attempt of a run whose earlier one' : 'an attempt that'} resumed the run, and was told that its result goes elsewhere`, async () => {
      const t = await boot();
      try {
        await resumedForMid(t);
        if (retried) {
          await t.failLead();
          t.h.adapter.script('lead', { wait: 'lead-2' });
          await t.second('lead');
        }
        await t.kidEnds();
        await until(() => rowsOf(t, 'mid').includes('kid done'), "kid's result");
        t.h.adapter.script('lead', { text: 'lead done' });
        t.h.gates.release(retried ? 'lead-2' : 'lead-1');
        await t.leadReturns();
        expect(t.h.adapter.wireOf('lead').at(-1)).not.toContain('kid done');
      } finally { await t.h.cleanup(); }
    }, 20_000);
  }

  test('from a run that another agent resumed is copied to the running attempt of the launcher it reports to', async () => {
    const t = await boot();
    try {
      const mid = await resumedForMid(t);
      await t.fail('mid', 1, 'mid');
      t.h.adapter.script('mid', { wait: 'mid-2' });
      await t.second('mid');
      await t.kidEnds();
      await until(() => rowsOf(t, 'mid').includes(COPY), "mid's copy");
      expect(heldFor(t.h, mid)).toEqual([expect.stringContaining('kid done')]);
      expect(rowsOf(t, 'lead')).not.toContain('kid done');
    } finally { await t.h.cleanup(); }
  }, 20_000);

  test('is delivered once, as before, where the copy fails to store', async () => {
    const t = await boot();
    try {
      await bothRetried(t);
      const cm = t.h.framework.getAgent(t.records('lead')[1]!.name)!.getContextManager();
      const addMessage = cm.addMessage.bind(cm);
      let refused = 0;
      cm.addMessage = ((...args: Parameters<typeof addMessage>) => {
        if (JSON.stringify(args[1]).includes(COPY)) { refused++; throw new Error('store refused'); }
        return addMessage(...args);
      }) as typeof cm.addMessage;
      t.h.gates.release('kid-2');
      await until(() => refused > 0, 'the copy to be refused');
      await leadEnds(t);
      expect(t.h.adapter.wireOf('lead').at(-1)).not.toContain('kid done');
      expect(timesIn(parentWas(t.h), 'kid done')).toBe(1);
    } finally { await t.h.cleanup(); }
  }, 20_000);
});
