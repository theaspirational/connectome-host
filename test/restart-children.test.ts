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
    disarm: () => { standing = false; },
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
function timed(answer: (name: string, at: number) => { answer: Answer | null; after?: number }, names: string[]) {
  let clock = 1_000;
  const asked: Array<{ name: string; at: number }> = [];
  const due: Array<{ at: number; settle: () => void }> = [];
  const children = new RestartChildren({
    fleet: () => ({
      runningChildren: () => names.map((name) => ({ name })),
      requestSwitch: (name, _request, limit) => new Promise((resolve) => {
        asked.push({ name, at: clock });
        const { answer: given, after = 0 } = answer(name, clock);
        const lost = given === null || after > limit;
        due.push({ at: clock + (lost ? limit : after), settle: () => resolve(lost ? { ok: false, error: 'no answer' } : given) });
      }),
    }),
    standing: () => true, waits: () => {}, unanswered: () => {}, monotonic: () => clock,
    wait: (ms) => new Promise((settle) => { due.push({ at: clock + ms, settle }); }),
  });
  return {
    asked,
    /** Polls every 100 ms. `quietSince` gives the stretch of quiet at a time, or null while this host is at work. */
    async goesAt(quietSince: (at: number) => number | null, until: number): Promise<number | null> {
      for (; clock < until; clock += 50) {
        for (const look of due.splice(0)) {
          if (look.at <= clock) look.settle(); else due.push(look);
        }
        await Bun.sleep(0);
        const quiet = quietSince(clock);
        if (clock % 100 === 0 && quiet !== null && children.letGo(REQUEST, quiet)) return clock;
      }
      return null;
    },
  };
}
/** Quiet for `quietMs` of every 2.5 s. */
const windows = (quietMs: number) => (at: number): number | null => (at % 2_500 < quietMs ? 1 + Math.floor(at / 2_500) : null);

test('a child that never answers doesn\'t hold the restart of a host that is quiet for only 900 ms at a time, once it has used up its 10 s', async () => {
  const run = timed(() => ({ answer: null }), ['hung', 'hung too']);
  const went = await run.goesAt(windows(900), 60_000);
  expect(went).not.toBeNull();
  expect(went!).toBeLessThan(17_000);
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

for (const after of [50, 400]) {
  test(`a child that hung once and then reports work, each time after ${after} ms, holds the restart until it is idle`, async () => {
    const run = timed((_name, at) => (at < 5_000 ? { answer: null } : { answer: at < 40_000 ? MID_TURN : IDLE, after }), ['kid']);
    expect(await run.goesAt(() => 1, 100_000)).toBeGreaterThan(40_000);
  });
}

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
  run.disarm();
  give(MID_TURN);
  await Bun.sleep(0);
  expect([run.waited, run.children.heldBy(REQUEST)]).toEqual([[], null]);
  expect(await run.poll(1, 'armed again')).toBe(false);
  expect(run.asked).toHaveLength(2);
});
