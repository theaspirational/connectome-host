import { expect, test } from 'bun:test';
import { RestartChildren, type RestartFleet } from '../src/restart-children.js';
import { lookAtChild, type SwitchFleet, type SwitchRequest } from '../src/update/quiesce.js';

const REQUEST = '2026-10-20T12:00:00.000Z';
type Answer = { ok: boolean; data?: unknown; error?: string };
const says = (data: object = {}): Answer => ({ ok: true, data: { drained: true, activeTurnAgents: [], backgroundScripts: 0, ...data } });
const IDLE = says();
const MID_TURN = says({ drained: false, activeTurnAgents: ['clerk'] });
const MUTE: Answer = { ok: false, error: 'no answer in 10 s' };
const OLDER: Answer = { ok: false, error: "This fleet child can't read the switch's request" };

function setup(answers: Record<string, Answer | (() => Answer | Promise<Answer>)>) {
  const asked: string[] = [];
  const requests: SwitchRequest[] = [];
  const limits: number[] = [];
  const waited: string[] = [];
  const sinces: string[] = [];
  const unanswered: string[] = [];
  let clock = 1_000;
  let standing = true;
  const launched = new Map<string, { startedAt: number; status: string }>();
  const fleet: RestartFleet = {
    runningChildren: () => Object.keys(answers).map((name) => ({ name })),
    getChildren: () => launched,
    requestSwitch: async (name, request, limit) => {
      asked.push(name);
      limits.push(limit);
      requests.push(request);
      const answer = answers[name]!;
      return typeof answer === 'function' ? answer() : answer;
    },
  };
  const children = new RestartChildren({
    fleet: () => fleet,
    standing: () => standing,
    waits: (_request, { since, children: busy }) => {
      waited.push(busy.map(({ host }) => host).join(','));
      sinces.push(since);
    },
    unanswered: (name) => unanswered.push(name),
    monotonic: () => clock,
  });
  return {
    answers, asked, requests, limits, waited, sinces, unanswered, children, launched,
    pass: (ms: number) => { clock += ms; },
    stand: (now: boolean) => { standing = now; },
    poll: async (quietSince = 1, request = REQUEST): Promise<boolean> => {
      const go = children.letGo(request, quietSince);
      await Bun.sleep(0);
      return go;
    },
  };
}

test('a host with no fleet, or no child running, goes at once', () => {
  const none = { standing: () => true, waits: () => {}, unanswered: () => {} };
  expect(new RestartChildren({ ...none, fleet: () => null }).letGo(REQUEST, 1)).toBe(true);
  expect(setup({}).children.letGo(REQUEST, 1)).toBe(true);
});

test('idle children let the restart go after two looks 500 ms apart, and are asked only to say what is going there', async () => {
  const run = setup({ kid: IDLE });
  expect(await run.poll()).toBe(false);
  run.pass(499);
  expect(await run.poll()).toBe(false);
  expect(run.asked).toEqual(['kid']);
  run.pass(1);
  expect(await run.poll()).toBe(false);
  expect(await run.poll()).toBe(true);
  expect(run.requests).toEqual([{ op: 'look', since: REQUEST }, { op: 'look', since: REQUEST }]);
});

for (const [what, busy] of [
  ['a turn', MID_TURN], ['a wake before its turn', says({ drained: false })], ['a background script', says({ backgroundScripts: 1 })],
  ['work it names', says({ inFlight: ['subagent runs'] })],
] as const) {
  test(`a child with ${what} holds the restart past any quiet, is named, and lets it go once it is idle`, async () => {
    const run = setup({ kid: busy, tot: IDLE });
    for (let polls = 0; polls < 200; polls++) {
      expect(await run.poll()).toBe(false);
      if (polls === 0) await Bun.sleep(5);
      run.pass(100);
    }
    expect(run.asked.filter((name) => name === 'kid')).toHaveLength(4);
    expect(new Set(run.waited)).toEqual(new Set(['kid']));
    expect(run.children.heldBy(REQUEST)?.children.map(({ host }) => host)).toEqual(['kid']);
    expect(run.children.heldBy('another request')).toBeNull();
    expect(new Set(run.sinces).size).toBe(1);
    run.answers.kid = IDLE;
    run.pass(5_000);
    expect(await run.poll()).toBe(false);
    expect(run.children.heldBy(REQUEST)).toBeNull();
    run.pass(500);
    await run.poll();
    expect(await run.poll()).toBe(true);
  });
}

test('a child busy at the second look holds the restart, and the two looks start over', async () => {
  const run = setup({ kid: IDLE });
  await run.poll();
  run.answers.kid = MID_TURN;
  run.pass(500);
  await run.poll();
  expect(await run.poll()).toBe(false);
  expect(run.waited).toEqual(['kid']);
  run.answers.kid = IDLE;
  run.pass(5_000);
  await run.poll();
  expect(await run.poll()).toBe(false);
});

test('a child quiesced by its operator holds nothing by that alone', async () => {
  const run = setup({ kid: says({ operatorHold: { reason: 'maintenance' } }) });
  await run.poll();
  run.pass(500);
  await run.poll();
  expect(await run.poll()).toBe(true);
});

test('children that can\'t be reached, throw or don\'t know the request don\'t hold the restart, and each is named once', async () => {
  const run = setup({ mute: MUTE, older: OLDER, broken: () => { throw new Error('gone'); } });
  await run.poll();
  run.pass(500);
  await run.poll();
  expect(await run.poll()).toBe(true);
  expect(run.asked).toEqual(['mute', 'older', 'broken', 'mute', 'older', 'broken']);
  expect(run.unanswered).toEqual(['mute', 'older', 'broken']);
});

test('after waiting out a child that doesn\'t answer the second look, the others are asked again, so a turn begun meanwhile holds the restart', async () => {
  let give = (_answer: Answer): void => {};
  const run = setup({ kid: IDLE, mute: IDLE });
  await run.poll();
  run.answers.mute = () => new Promise<Answer>((resolve) => { give = resolve; });
  run.pass(500);
  await run.poll();
  run.pass(10_000);
  expect(await run.poll()).toBe(false);
  run.answers.kid = MID_TURN;
  give(MUTE);
  await Bun.sleep(0);
  run.answers.mute = MUTE;
  run.pass(500);
  await run.poll();
  expect(await run.poll()).toBe(false);
  expect(run.asked).toEqual(['kid', 'mute', 'kid', 'mute', 'kid', 'mute']);
  expect(run.waited).toEqual(['kid']);
});

test('a child whose first answer was lost is asked again, and holds the restart if it is at work', async () => {
  const run = setup({ kid: MUTE });
  await run.poll();
  run.answers.kid = MID_TURN;
  run.pass(500);
  await run.poll();
  expect(await run.poll()).toBe(false);
  expect(run.waited).toEqual(['kid']);
});

/** A fleet whose looks take time on the fake clock: `null` never answers. */
function timed(answer: (name: string, at: number) => { answer: Answer | null; after?: number }, names: string[], startedAt = (_at: number): number => 1) {
  let clock = 1_000;
  const waited: Array<{ at: number; since: string; names: string[] }> = [];
  const asked: Array<{ name: string; at: number }> = [];
  const due: Array<{ at: number; settle: () => void }> = [];
  const children = new RestartChildren({
    fleet: () => ({
      runningChildren: () => names.map((name) => ({ name })),
      getChildren: () => new Map(names.map((name) => [name, { startedAt: startedAt(clock), status: 'ready' }])),
      requestSwitch: (name, _request, limit) => new Promise((resolve) => {
        asked.push({ name, at: clock });
        const { answer: given, after = 0 } = answer(name, clock);
        const lost = given === null || after > limit;
        due.push({ at: clock + (lost ? limit : after), settle: () => resolve(lost ? { ok: false, error: 'no answer' } : given) });
      }),
    }),
    standing: () => true, unanswered: () => {}, monotonic: () => clock,
    waits: (_request, { since, children: busy }) => { waited.push({ at: clock, since, names: busy.map(({ host }) => host) }); },
    wait: (ms) => new Promise((settle) => { due.push({ at: clock + ms, settle }); }),
  });
  return {
    asked, waited, children,
    /** Polls every 100 ms. `quietSince` gives the stretch of quiet at a time, or null while this host is at work. */
    async goesAt(quietSince: (at: number) => number | null, until: number, request = REQUEST): Promise<number | null> {
      for (; clock < until; clock += 50) {
        for (const look of due.splice(0)) {
          if (look.at <= clock) look.settle(); else due.push(look);
        }
        await Bun.sleep(0);
        const quiet = quietSince(clock);
        if (clock % 100 === 0 && quiet !== null && children.letGo(request, quiet)) return clock;
      }
      return null;
    },
  };
}
const windows = (quietMs: number, everyMs: number) => (at: number): number | null => (at % everyMs < quietMs ? 1 + Math.floor(at / everyMs) : null);

for (const [quietMs, everyMs] of [[760, 1_000], [900, 2_500]] as const) {
  for (const [beside, others] of [['', []], [' beside an idle one', ['idle']], [' beside another', ['hung too']]] as const) {
    test(`a child that never answers${beside} doesn't hold the restart of a host that is quiet for only ${quietMs} ms of every ${everyMs}, once it has used up its 10 s and one short try`, async () => {
      const run = timed((name) => ({ answer: name === 'idle' ? IDLE : null }), ['hung', ...others]);
      const went = await run.goesAt(windows(quietMs, everyMs), 60_000);
      expect(went).not.toBeNull();
      expect(went!).toBeLessThan(11_000 + 3 * everyMs);
      expect(run.asked.filter(({ name }) => name === 'hung').length).toBe(3);
    });
  }
}

test('a child that failed to answer after 900 ms each time doesn\'t use up each short stretch of quiet either', async () => {
  const run = timed(() => ({ answer: OLDER, after: 900 }), ['kid']);
  const went = await run.goesAt(windows(760, 1_000), 60_000);
  expect(went).not.toBeNull();
  expect(went!).toBeLessThan(6_000);
});

test('children that by turns are idle and hang, never both at once, don\'t hold the restart for good', async () => {
  const looks = new Map<string, number>();
  const run = timed((name) => {
    const nth = (looks.get(name) ?? 0) + 1;
    looks.set(name, nth);
    return { answer: (nth % 2 === 0) === (name === 'a') ? IDLE : null };
  }, ['a', 'b']);
  const went = await run.goesAt(() => 1, 120_000);
  expect(went).not.toBeNull();
  expect(went!).toBeLessThan(25_000);
});

for (const [silentUntil, after] of [[5_000, 50], [5_000, 400], [20_000, 50], [20_000, 400]] as const) {
  test(`a child that says nothing for ${silentUntil / 1_000} s and then reports work, each time after ${after} ms, holds the restart as any busy child does until it is idle`, async () => {
    // Work of this host's own from 11.6 s to 20 s keeps the restart from going before the child speaks.
    const run = timed((_name, at) => (at < silentUntil ? { answer: null } : { answer: at < 40_000 ? MID_TURN : IDLE, after }), ['kid']);
    expect(await run.goesAt((at) => (at < 11_600 ? 1 : at < silentUntil ? null : 2), 39_000)).toBeNull();
    expect(run.children.heldBy(REQUEST)?.children.map(({ host }) => host)).toEqual(['kid']);
    expect(new Set(run.waited.map(({ since }) => since)).size).toBe(1);
    expect(run.waited.length).toBeGreaterThanOrEqual(3);
    const gaps = run.asked.filter(({ at }) => at >= run.waited[0]!.at).map(({ at }, i) => at - run.waited[i]!.at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(5_000);
    expect(await run.goesAt(() => 2, 60_000)).toBeGreaterThan(40_000);
  });
}

test('a silent child that reports work while another child\'s answer is awaited, or after it, is named beside that one', async () => {
  for (const [kid, slow] of [[50, 300], [300, 50]] as const) {
    const run = timed((name, at) => (name === 'slow' ? { answer: at < 20_000 ? IDLE : MID_TURN, after: slow }
      : { answer: at < 20_000 ? null : MID_TURN, after: kid }), ['kid', 'slow']);
    expect(await run.goesAt((at) => (at < 11_600 ? 1 : at < 20_000 ? null : 2), 24_000)).toBeNull();
    expect(run.waited.at(-1)!.names).toEqual(['kid', 'slow']);
  }
});

test('a silent child whose busy answer comes once the last look is over, before the next poll, still holds the restart', async () => {
  const run = timed((_name, at) => (at < 20_000 ? { answer: null } : { answer: at < 20_400 ? IDLE : MID_TURN, after: 50 }), ['kid']);
  expect(await run.goesAt((at) => (at < 11_600 ? 1 : at < 20_000 ? null : 2), 24_000)).toBeNull();
  expect(run.waited[0]!.at).toBe(20_550);
});

test('a child whose first answer was lost, and that reports work at the second try, gets its 10 s anew', async () => {
  const run = timed((_name, at) => (at < 5_000 ? { answer: null } : { answer: MID_TURN, after: at < 12_000 ? 50 : 2_000 }), ['kid']);
  expect(await run.goesAt(() => 1, 40_000)).toBeNull();
});

test('a restart armed again gives a silent child its 10 s anew, and doesn\'t wait out the 5 s after an answer to the one before', async () => {
  const silent = timed((_name, at) => (at < 11_600 ? { answer: null } : { answer: MID_TURN, after: 2_000 }), ['kid']);
  expect(await silent.goesAt(() => 1, 11_600)).toBeNull();
  expect(await silent.goesAt(() => 2, 30_000, 'armed again')).toBeNull();
  const busy = timed((_name, at) => ({ answer: at < 2_000 ? MID_TURN : IDLE }), ['kid']);
  expect(await busy.goesAt(() => 1, 2_000)).toBeNull();
  expect(await busy.goesAt(() => 2, 30_000, 'armed again')).toBeLessThan(3_000);
});

test('a silent child that is started again gets its 10 s anew, so an answer that takes 2 s holds the restart', async () => {
  const run = timed((_name, at) => (at < 20_000 ? { answer: null } : { answer: MID_TURN, after: 2_000 }), ['kid'], (at) => (at < 20_000 ? 1 : 2));
  expect(await run.goesAt((at) => (at < 11_600 ? 1 : at < 20_000 ? null : 2), 40_000)).toBeNull();
  expect(run.waited[0]!.at).toBe(22_000);
});

test('a busy child is asked no sooner than 5 s after it said so, though this host has a new stretch of quiet meanwhile', async () => {
  const run = timed(() => ({ answer: MID_TURN }), ['kid']);
  expect(await run.goesAt((at) => 1 + Math.floor(at / 700), 21_000)).toBeNull();
  const gaps = run.asked.slice(1).map(({ at }, i) => at - run.asked[i]!.at);
  expect(gaps.length).toBeGreaterThanOrEqual(3);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(5_000);
});

for (const [how, before, after] of [
  ['became ready', { startedAt: 1, status: 'starting' }, { startedAt: 1, status: 'ready' }],
  ['was started again', { startedAt: 1, status: 'ready' }, { startedAt: 2, status: 'ready' }],
] as const) {
  test(`a child that ${how} while the last look waited for another child is asked before the restart goes, and holds it`, async () => {
    let give = (_answer: Answer): void => {};
    const run = setup({ late: before.status === 'starting' ? MUTE : IDLE, slow: IDLE });
    run.launched.set('late', before);
    await run.poll();
    run.answers.slow = () => new Promise<Answer>((resolve) => { give = resolve; });
    run.pass(500);
    await run.poll();
    run.launched.set('late', after);
    run.answers.late = MID_TURN;
    run.pass(2_000);
    give(IDLE);
    await Bun.sleep(0);
    run.answers.slow = IDLE;
    expect(await run.poll()).toBe(false);
    expect(run.waited).toEqual(['late']);
    run.answers.late = IDLE;
    run.pass(5_000);
    await run.poll();
    run.pass(500);
    await run.poll();
    expect(await run.poll()).toBe(true);
  });
}

test('a child that turns up once the others are cleared, before the next poll, is asked first', async () => {
  const run = setup({ kid: IDLE });
  await run.poll();
  run.pass(500);
  await run.poll();
  run.answers.fresh = MID_TURN;
  expect(await run.poll()).toBe(false);
  expect(run.waited).toEqual(['fresh']);
});

test('a look ends at its limit though the fleet never settles the request', async () => {
  const never: SwitchFleet = { runningChildren: () => [{ name: 'kid' }], requestSwitch: () => new Promise(() => {}) };
  expect(await lookAtChild(never, 'kid', REQUEST, 20)).toEqual({ host: 'kid', answered: false, why: 'it gave no answer in 20 ms' });
});

test('a new stretch of this host\'s quiet asks afresh, and a look begun before it doesn\'t count', async () => {
  let give = (_answer: Answer): void => {};
  const run = setup({ kid: IDLE });
  await run.poll(1);
  run.pass(500);
  run.answers.kid = () => new Promise<Answer>((resolve) => { give = resolve; });
  await run.poll(1);
  expect(await run.poll(2)).toBe(false);
  give(IDLE);
  await Bun.sleep(0);
  run.answers.kid = IDLE;
  expect(await run.poll(2)).toBe(false);
  expect(await run.poll(2)).toBe(false);
  expect(run.asked).toHaveLength(3);
  run.pass(500);
  await run.poll(2);
  expect(await run.poll(2)).toBe(true);
});

test('an answer that comes once the restart is cancelled names no child, and a restart armed again asks anew', async () => {
  let give = (_answer: Answer): void => {};
  const run = setup({ kid: () => new Promise<Answer>((resolve) => { give = resolve; }) });
  await run.poll();
  run.stand(false);
  give(MID_TURN);
  await Bun.sleep(0);
  expect([run.waited, run.children.heldBy(REQUEST)]).toEqual([[], null]);
  run.stand(true);
  run.answers.kid = MID_TURN;
  expect(await run.poll(1, 'armed again')).toBe(false);
  expect(run.asked).toHaveLength(2);
  expect(run.waited).toEqual(['kid']);
  expect(run.children.heldBy('armed again')?.children.map(({ host }) => host)).toEqual(['kid']);
  run.answers.kid = IDLE;
  run.pass(5_000);
  await run.poll(1, 'armed again');
  run.pass(500);
  await run.poll(1, 'armed again');
  expect(await run.poll(1, 'armed again')).toBe(true);
});
