import { expect, setSystemTime, test } from 'bun:test';
import { RestartChildren, type RestartFleet } from '../src/restart-children.js';
import type { SwitchRequest } from '../src/update/quiesce.js';

const REQUEST = '2026-10-20T12:00:00.000Z';
type Answer = { ok: boolean; data?: unknown; error?: string };
const says = (data: object = {}): Answer => ({ ok: true, data: { drained: true, activeTurnAgents: [], backgroundScripts: 0, ...data } });
const IDLE = says();
const MID_TURN = says({ drained: false, activeTurnAgents: ['clerk'] });
const OLDER: Answer = { ok: false, error: "This fleet child can't read the switch's request" };

type Reply = { answer: Answer | null; after?: number };
interface Fleet {
  names?: (at: number) => string[];
  startedAt?: (at: number) => number;
  /** Undefined for an extension's older copy of the fleet. */
  connection?: (at: number) => number | undefined;
  /** Undefined for an extension's older copy of the fleet. */
  seenDead?: (name: string, at: number) => boolean;
}

/** A parent and its fleet on a fake clock. `reply` says what a look sent at a
 *  time is answered, and how long after; `null` is never answered. */
function fakeHost(reply: (name: string, at: number) => Reply, { names = () => ['kid'], startedAt = () => 1, connection = () => 1, seenDead }: Fleet = {}) {
  let clock = 0;
  let quietSince: number | null = null;
  let armed: string | null = null;
  const asked: Array<{ name: string; at: number; request: SwitchRequest; timeoutMs: number }> = [];
  const waits: Array<{ at: number; since: string; names: string[] }> = [];
  const unanswered: Array<{ name: string; why: string; at: number }> = [];
  let due: Array<{ at: number; settle: () => void }> = [];
  const fleet: RestartFleet = {
    runningChildren: () => names(clock).map((name) => ({ name })),
    getChildren: () => new Map(names(clock).map((name) => [name, { startedAt: startedAt(clock), connection: connection(clock) }])),
    ...(seenDead ? { seenDead: (name: string) => seenDead(name, clock) } : {}),
    requestSwitch: (name, request, timeoutMs) => new Promise((resolve) => {
      asked.push({ name, at: clock, request, timeoutMs });
      due.push({ at: clock + timeoutMs, settle: () => resolve({ ok: false, error: 'timed out' }) });
      const { answer, after = 0 } = reply(name, clock);
      if (answer !== null) due.push({ at: clock + after, settle: () => resolve(answer) });
    }),
  };
  const children = new RestartChildren({
    fleet: () => fleet,
    waits: (_request, { since, children: busy }) => { waits.push({ at: clock, since, names: busy.map(({ host }) => host) }); },
    unanswered: (name, why) => { unanswered.push({ name, why, at: clock }); },
    monotonic: () => clock,
  });
  return {
    asked, waits, unanswered, children,
    askedAt: (name = 'kid') => asked.filter((look) => look.name === name).map(({ at }) => at),
    standStill: (ms: number) => { clock += ms; },
    /** Polls every 100 ms as the host does: it may go once it has been quiet for 500 ms. */
    async goesAt(quiet: (at: number) => boolean, until: number, request: string | null = REQUEST): Promise<number | null> {
      if (request !== armed) quietSince = null;
      armed = request;
      for (; clock < until; clock += 50) {
        if (clock % 100 === 0) {
          children.poll(request);
          if (!quiet(clock)) quietSince = null;
          else if (clock - (quietSince ??= clock) >= 500 && request !== null && children.letGo()) return clock;
        }
        await Bun.sleep(0);
        const now = due.filter(({ at }) => at <= clock);
        due = due.filter(({ at }) => at > clock);
        for (const { settle } of now) settle();
        await Bun.sleep(0);
      }
      return null;
    },
  };
}
const always = (): boolean => true;
const never = (): boolean => false;
const from = (start: number) => (at: number): boolean => at >= start;
const windows = (quietMs: number, everyMs: number) => (at: number): boolean => at % everyMs < quietMs;

test('a host with no fleet, no child running or only idle children goes at its own 500 ms, and an idle child is only asked what is going there', async () => {
  const none = new RestartChildren({ fleet: () => null, waits: () => {}, unanswered: () => {} });
  none.poll(REQUEST);
  expect(none.letGo()).toBe(true);
  expect(await fakeHost(() => ({ answer: IDLE }), { names: () => [] }).goesAt(always, 5_000)).toBe(500);
  const run = fakeHost(() => ({ answer: IDLE }), { names: () => ['kid', 'tot'] });
  expect(await run.goesAt(always, 5_000)).toBe(500);
  expect(run.asked.map(({ name, request }) => ({ name, request }))).toEqual(['kid', 'tot'].map((name) => ({ name, request: { op: 'look', since: REQUEST } })));
});

test('an idle child is asked once a second while this host is at work itself, and doesn\'t delay it once it is quiet', async () => {
  const run = fakeHost(() => ({ answer: IDLE, after: 50 }));
  expect(await run.goesAt(from(3_700), 10_000)).toBe(4_200);
  expect(run.askedAt()).toEqual([0, 1_000, 2_000, 3_000, 4_000]);
});

for (const [what, atWork] of [
  ['a turn', MID_TURN], ['a wake before its turn', says({ drained: false })], ['a background script', says({ backgroundScripts: 1 })],
  ['work it names', says({ inFlight: ['subagent runs'] })],
] as const) {
  test(`a child with ${what} holds the restart past any quiet, is named and asked every 5 s, and lets it go once it is idle`, async () => {
    const run = fakeHost((name, at) => ({ answer: name === 'kid' && at < 60_000 ? atWork : IDLE }), { names: () => ['kid', 'tot'] });
    expect(await run.goesAt(always, 60_000)).toBeNull();
    expect(run.askedAt()).toEqual(Array.from({ length: 12 }, (_, i) => i * 5_000));
    expect(new Set(run.waits.map(({ names }) => names.join()))).toEqual(new Set(['kid']));
    expect(new Set(run.waits.map(({ since }) => since)).size).toBe(1);
    expect(run.children.heldBy(REQUEST)?.children.map(({ host }) => host)).toEqual(['kid']);
    expect(run.children.heldBy('another request')).toBeNull();
    expect(await run.goesAt(always, 70_000)).toBe(60_100);
    expect(run.children.heldBy(REQUEST)).toBeNull();
  });
}

test('the hold\'s time is that of the newest report, where one busy child goes on answering and another fell silent', async () => {
  for (const speaks of ['kid', 'tot']) {
    const run = fakeHost((name, at) => ({ answer: name === speaks || at === 0 ? MID_TURN : null }), { names: () => ['kid', 'tot'] });
    await run.goesAt(never, 200);
    const { since, at: first } = run.children.heldBy(REQUEST)!;
    await Bun.sleep(5);
    await run.goesAt(never, 6_000);
    const hold = run.children.heldBy(REQUEST)!;
    expect(hold.children.map(({ host }) => host)).toEqual(['kid', 'tot']);
    expect(hold.since).toBe(since);
    expect(hold.at > first).toBe(true);
  }
});

test('the newest report is the one that came last, though the wall clock was set back before it', async () => {
  try {
    const run = fakeHost((name, at) => ({ answer: name === 'tot' || at === 0 ? MID_TURN : null }), { names: () => ['kid', 'tot'] });
    setSystemTime(new Date('2026-10-20T12:00:00.000Z'));
    await run.goesAt(never, 1_000);
    setSystemTime(new Date('2026-10-20T11:59:00.000Z'));
    await run.goesAt(never, 6_000);
    expect(run.children.heldBy(REQUEST)!.at).toStartWith('2026-10-20T11:59:');
  } finally {
    setSystemTime();
  }
});

test('a child quiesced by its operator holds nothing by that alone', async () => {
  expect(await fakeHost(() => ({ answer: says({ operatorHold: { reason: 'maintenance' } }) })).goesAt(always, 5_000)).toBe(500);
});

test('children that can\'t be reached, throw, don\'t know the request or stay silent hold the restart for 10 s, and each is named once with why', async () => {
  const run = fakeHost((name) => {
    if (name === 'broken') throw new Error('gone');
    return { answer: name === 'silent' ? null : name === 'older' ? OLDER : { ok: false, error: 'no connection' } };
  }, { names: () => ['mute', 'older', 'broken', 'silent'] });
  expect(await run.goesAt(never, 20_000)).toBeNull();
  expect(run.unanswered).toEqual([
    { name: 'mute', why: 'no connection', at: 10_000 }, { name: 'older', why: OLDER.error!, at: 10_000 },
    { name: 'broken', why: 'gone', at: 10_000 }, { name: 'silent', why: 'it gave no answer in 10 s', at: 10_000 },
  ]);
  expect(await run.goesAt(always, 30_000)).toBe(20_500);
});

for (const [quietMs, everyMs] of [[600, 1_000], [760, 1_000], [900, 2_500]] as const) {
  for (const [beside, others] of [['', []], [' beside an idle one', ['idle']], [' beside a slow one', ['slow']], [' beside another', ['hung too']]] as const) {
    test(`a child that never answers${beside} holds a host that is quiet for only ${quietMs} ms of every ${everyMs} no longer than 10 s and its next quiet`, async () => {
      const run = fakeHost((name) => ({ answer: name === 'idle' || name === 'slow' ? IDLE : null, after: name === 'slow' ? 4_000 : 0 }), { names: () => ['hung', ...others] });
      const went = await run.goesAt(windows(quietMs, everyMs), 60_000);
      expect(went).toBeGreaterThanOrEqual(10_000);
      expect(went).toBeLessThanOrEqual(10_500 + everyMs);
    });
  }
}

test('an idle answer counts for 2 s, and a child silent after it has 10 s from its first unanswered look', async () => {
  const run = fakeHost((_name, at) => ({ answer: at < 1_000 ? { ok: false, error: 'no connection' } : at < 5_000 ? IDLE : null }));
  expect(await run.goesAt(from(5_600), 30_000)).toBe(15_000);
  expect(run.unanswered).toEqual([{ name: 'kid', why: 'it gave no answer in 10 s', at: 15_000 }]);
});

test('an idle answer 2 s old still counts, though the looks after it are unanswered, and an older one doesn\'t', async () => {
  const run = fakeHost((_name, at) => ({ answer: at === 0 ? IDLE : null }));
  expect(await run.goesAt(from(1_500), 30_000)).toBe(2_000);
  expect(run.askedAt()).toEqual([0, 1_000, 2_000]);
  const older = fakeHost((_name, at) => ({ answer: at === 0 ? IDLE : null, after: 50 }));
  expect(await older.goesAt(from(1_600), 30_000)).toBe(11_000);
});

test('a child that falls silent again after an answer is named again', async () => {
  const run = fakeHost((_name, at) => ({ answer: at === 0 ? IDLE : null, after: 11_000 }));
  expect(await run.goesAt(never, 40_000)).toBeNull();
  expect(run.unanswered.map(({ at }) => at)).toEqual([10_000, 21_100]);
});

test('a look stays open: the answer to the first one holds the restart 14 s later, though no other is answered', async () => {
  const run = fakeHost((_name, at) => ({ answer: at === 0 ? MID_TURN : null, after: 14_000 }));
  expect(await run.goesAt(from(13_900), 19_000)).toBeNull();
  expect(run.waits[0]).toMatchObject({ at: 14_400, names: ['kid'] });
  expect(new Set(run.asked.map(({ timeoutMs }) => timeoutMs))).toEqual(new Set([3_600_000]));
});

test('a busy answer holds the restart however late it comes, until a later idle one', async () => {
  // Hung until 14 s, then it answers every look sent till then; this host is at work itself until 13.9 s.
  const run = fakeHost((_name, at) => ({ answer: at < 20_000 ? MID_TURN : IDLE, after: Math.max(0, 14_000 - at) }));
  expect(await run.goesAt(from(13_900), 19_000)).toBeNull();
  expect(run.waits[0]).toMatchObject({ at: 14_400, names: ['kid'] });
  expect(await run.goesAt(always, 40_000)).toBe(24_200);
});

test('a busy answer that comes after the idle one that would have let the restart go holds it', async () => {
  const run = fakeHost((_name, at) => ({ answer: at < 1_000 ? IDLE : MID_TURN }));
  expect(await run.goesAt(from(600), 10_000)).toBeNull();
  expect(run.waits[0]!.at).toBe(1_100);
});

test('a child that said it was busy and then falls silent holds the restart', async () => {
  const run = fakeHost((_name, at) => ({ answer: at < 1_000 ? MID_TURN : null }));
  expect(await run.goesAt(always, 60_000)).toBeNull();
  expect(run.unanswered).toEqual([]);
});

test('a child that said it was busy and is then seen dead holds nothing, though the fleet still lists it', async () => {
  const run = fakeHost((_name, at) => ({ answer: at < 1_000 ? MID_TURN : null }), { seenDead: (_name, at) => at >= 20_000 });
  expect(await run.goesAt(always, 40_000)).toBe(20_000);
  expect(run.children.heldBy(REQUEST)).toBeNull();
});

test('a hung child is sent ten looks and no more until it answers', async () => {
  const run = fakeHost((_name, at) => ({ answer: IDLE, after: Math.max(0, 60_000 - at) }));
  expect(await run.goesAt(never, 60_000)).toBeNull();
  expect(run.askedAt()).toHaveLength(10);
  expect(await run.goesAt(never, 62_000)).toBeNull();
  expect(run.askedAt().length).toBeGreaterThan(10);
});

for (const [what, fleet] of [
  ['is connected to again', { connection: (at: number) => (at < 20_000 ? 1 : 2) }],
  ['is connected to for the first time', { connection: (at: number) => (at < 20_000 ? undefined : 1) }],
  ['is started again', { startedAt: (at: number) => (at < 20_000 ? 1 : 2), connection: () => undefined }],
] as const) {
  test(`a silent child that ${what} gets its 10 s anew, so a slow busy answer holds the restart`, async () => {
    const run = fakeHost((_name, at) => (at < 20_000 ? { answer: null } : { answer: MID_TURN, after: 8_000 }), fleet);
    expect(await run.goesAt(from(20_000), 40_000)).toBeNull();
    expect(run.waits[0]!.at).toBe(28_100);
  });
}

test('an idle or busy answer on a connection that is gone doesn\'t count', async () => {
  const reconnected = { connection: (at: number) => (at < 5_000 ? 1 : 2) };
  const idle = fakeHost((_name, at) => ({ answer: at < 5_000 ? IDLE : null }), reconnected);
  expect(await idle.goesAt(from(4_600), 30_000)).toBe(15_000);
  const atWork = fakeHost((_name, at) => ({ answer: at < 5_000 ? MID_TURN : null }), reconnected);
  expect(await atWork.goesAt(always, 30_000)).toBe(15_000);
});

test('where another client takes the child\'s socket after each answer, the answer to the look that connected again counts', async () => {
  for (const [answer, went, every] of [[IDLE, 3_500, 1_000], [MID_TURN, null, 5_000]] as const) {
    let connection = 1;
    const run = fakeHost(() => { connection++; return { answer }; }, { connection: () => connection });
    expect(await run.goesAt(from(3_000), 21_000)).toBe(went);
    const gaps = run.askedAt().slice(1).map((at, i) => at - run.askedAt()[i]!);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(every);
  }
});

test('a child that turns up is asked before the restart goes, and a busy one that is gone holds nothing', async () => {
  const run = fakeHost((name) => ({ answer: name === 'late' ? MID_TURN : IDLE }), {
    names: (at) => (at < 500 ? ['kid'] : at < 9_000 ? ['kid', 'late'] : ['kid']),
  });
  expect(await run.goesAt(always, 20_000)).toBe(9_000);
  expect(run.waits[0]).toMatchObject({ at: 600, names: ['late'] });
});

test('time that this process stood still isn\'t taken for a child\'s silence, since its answer may wait to be read', async () => {
  const run = fakeHost((_name, at) => ({ answer: MID_TURN, after: Math.max(0, 9_900 - at) }));
  expect(await run.goesAt(always, 9_500)).toBeNull();
  run.standStill(1_500);
  expect(await run.goesAt(always, 14_000)).toBeNull();
  expect(run.waits[0]!.at).toBe(11_100);
  const silent = fakeHost(() => ({ answer: null }));
  expect(await silent.goesAt(always, 5_000)).toBeNull();
  silent.standStill(1_500);
  expect(await silent.goesAt(always, 30_000)).toBe(11_600);
});

test('up to a second between two polls counts as a child\'s silence, and more doesn\'t', async () => {
  for (const [stoodStill, went] of [[900, 10_000], [1_000, 11_100]] as const) {
    const run = fakeHost(() => ({ answer: null }));
    expect(await run.goesAt(always, 5_000)).toBeNull();
    run.standStill(stoodStill); // The last poll was 100 ms before.
    expect(await run.goesAt(always, 30_000)).toBe(went);
  }
});

test('a cancelled restart drops what was known, and one armed again asks at once and hears no answer to the one before', async () => {
  const run = fakeHost((_name, at) => (at < 1_050 ? { answer: MID_TURN, after: at === 0 ? 0 : 2_000 } : { answer: IDLE }));
  expect(await run.goesAt(always, 1_000)).toBeNull();
  expect(run.children.heldBy(REQUEST)).not.toBeNull();
  expect(await run.goesAt(never, 1_100, null)).toBeNull();
  expect(run.children.heldBy(REQUEST)).toBeNull();
  expect(await run.goesAt(always, 5_000, 'armed again')).toBe(1_600);
  const unread = fakeHost((_name, at) => ({ answer: at === 0 ? MID_TURN : IDLE, after: at === 0 ? 1_300 : 0 }));
  expect(await unread.goesAt(always, 1_000)).toBeNull();
  expect(await unread.goesAt(always, 5_000, 'armed again')).toBe(1_500);
  expect(unread.waits).toEqual([]);
});

test('a restart armed again between two polls asks at once, though the child said it was busy less than 5 s before, and isn\'t held by that', async () => {
  const run = fakeHost((_name, at) => ({ answer: at < 1_000 ? MID_TURN : IDLE }));
  expect(await run.goesAt(never, 1_000)).toBeNull();
  expect(run.children.heldBy(REQUEST)).not.toBeNull();
  expect(await run.goesAt(always, 5_000, 'armed again')).toBe(1_500);
  expect(run.askedAt()).toEqual([0, 1_000]);
  expect(run.waits).toEqual([]);
});
