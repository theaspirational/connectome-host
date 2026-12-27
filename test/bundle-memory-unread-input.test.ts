// A message that comes while the resident writes its answer is stored before that answer and read by no request. The window of
// a Pressure Review must not move past it, and after a restart it is asked for again (v1HeldBoundary, v1UnreadInput, v1WakeLostTurn).
// The real framework, Chronicle and a channel server; a scripted provider. Fictional data only.
import { afterEach, expect, test } from 'bun:test';
import { channelServer } from './fixtures/channel-server.js';
import { clockedHost, closeHosts, noChange, prose, until, type V1Host } from './fixtures/v1-host.js';

const channels: Array<ReturnType<typeof channelServer>> = [];
afterEach(async () => { await closeHosts(); for (const channel of channels.splice(0)) channel.stop(); });
const open = async (nativeReview: Record<string, unknown> = {}) => {
  const channel = channelServer(['team', 'other']);
  channels.push(channel);
  return clockedHost({ channel, nativeReview });
};
const RECORD = 'RECORD-ONE: the user was told.';
/** `second` comes while the answer to FIRST is written. */
const crossing = async (h: V1Host, second: string, answer: number) => {
  h.scripted.ordinary.push(async () => {
    h.push(second);
    await until(() => !!h.row('SECOND: '), 'SECOND was not stored');
    return [{ type: 'text', text: 'LONG-ANSWER: ' + prose(answer) }];
  });
  h.push('FIRST: tell me everything');
  await until(() => !!h.row('LONG-ANSWER'), 'FIRST was not answered');
};
const passing = async (h: V1Host, clock: { now: number }, times = 12) => {
  for (let i = 0; i < times; i++) { await h.tick(); clock.now += 61_000; await new Promise((r) => setTimeout(r, 30)); }
};
const last = (h: V1Host) => JSON.stringify(h.requests('stream').at(-1)!.messages);

for (const snapshot of [true, false]) for (const answer of [24_000, 6_000]) for (const credited of [true, false])
  test(`an answer of ${answer} tokens, its Review ${credited ? 'credited' : 'failed'}${snapshot ? '' : ', no Review in the background'}: the next window holds the message that crossed it`, async () => {
    const { h, clock } = await open({ v1Snapshot: snapshot });
    await h.turn('OLD: ' + prose(70_000 - answer - 2_500));
    for (let i = 0; i < 3; i++) h.scripted.reviews.push(credited ? noChange(RECORD) : () => { throw new Error('synthetic'); });
    await crossing(h, 'SECOND: please cancel the order', answer);
    await passing(h, clock);
    expect([last(h).includes('SECOND: '), last(h).includes('LONG-ANSWER: '), last(h).includes('FIRST: '), last(h).includes('OLD: ')])
      .toEqual([true, true, true, false]);
    expect(last(h).includes('RECORD-ONE')).toBe(credited);
    expect(JSON.stringify(h.requests('review')[0]!.messages)).not.toContain('SECOND: ');
    // Read and answered once.
    expect([h.requests('stream').length, h.strategy.getV1PressureRecovery(), h.inferenceErrors]).toEqual([3, null, []]);
  }, 60_000);

test('a message and the answer after it that fit no window: the Review reads it, and the turn goes on', async () => {
  const { h, clock } = await open();
  await h.turn('OLD: ' + prose(2_000));
  for (let i = 0; i < 3; i++) h.scripted.reviews.push(noChange(RECORD));
  await crossing(h, 'SECOND: ' + prose(46_000), 24_000);
  await passing(h, clock);
  expect(h.requests('review').some((r) => JSON.stringify(r.messages).includes('SECOND: '))).toBe(true);
  expect([h.requests('stream').length, h.strategy.getV1PressureRecovery()]).toEqual([3, null]);
  expect(last(h)).toContain('RECORD-ONE');
}, 60_000);

test('a message that a tool round of the same turn carried was read: the window moves past it', async () => {
  const { h, clock } = await open();
  await h.turn('OLD: ' + prose(40_000));
  for (let i = 0; i < 3; i++) h.scripted.reviews.push(noChange(RECORD));
  h.scripted.ordinary.push(async () => {
    h.push('SECOND: and the ferry?');
    await until(() => !!h.row('SECOND: '), 'SECOND was not stored');
    return [{ type: 'tool_use', id: 'call-1', name: 'memory--okfy_overview', input: {} }];
  }, () => [{ type: 'text', text: 'LONG-ANSWER: ' + prose(26_000) }]);
  h.push('FIRST: tell me everything');
  await until(() => !!h.row('LONG-ANSWER'), 'FIRST was not answered');
  expect(h.sent('SECOND: ')).toBe(true);
  h.push('THIRD: ' + prose(4_000));
  await until(() => h.strategy.getV1PressureRecovery() !== null, 'THIRD was not held');
  expect(h.state().v1Pressure).toMatchObject({ boundary: h.row('LONG-ANSWER')!.sequence, wakeRows: [h.row('THIRD: ')!.id] });
  await passing(h, clock);
  expect([last(h).includes('THIRD: '), last(h).includes('SECOND: ')]).toEqual([true, false]);
}, 60_000);

for (const crossed of [true, false])
  test(`held, and the Host ends: the message that ${crossed ? 'crossed the answer' : 'came after it'} is asked for again, once`, async () => {
    const { h, clock, reopen } = await open();
    await h.turn('OLD: ' + prose(46_000));
    let end!: () => void;
    const ended = new Promise<void>((r) => { end = r; });
    for (let i = 0; i < 2; i++) h.scripted.reviews.push(async () => { await ended; throw new Error('the process ends'); });
    if (crossed) await crossing(h, 'SECOND: ' + prose(300), 24_000);
    else {
      h.scripted.ordinary.push(() => [{ type: 'text', text: 'LONG-ANSWER: ' + prose(24_000) }]);
      h.push('FIRST: tell me everything');
      await until(() => !!h.row('LONG-ANSWER'), 'FIRST was not answered');
      h.push('SECOND: ' + prose(300));
    }
    await until(() => h.strategy.getV1PressureRecovery() !== null, 'the turn was not held');
    await until(() => h.requests('review').length > 0 || (void h.tick(), false), 'no Review began');
    expect(h.state().v1Pressure.wakeRows).toEqual([h.row('SECOND: ')!.id]);
    const reopened = reopen(h);
    end();
    const r = await reopened;
    r.scripted.reviews.push(noChange(RECORD), noChange(RECORD));
    await passing(r, clock);
    expect([last(r).includes('SECOND: '), last(r).includes('RECORD-ONE')]).toEqual([true, true]);
    expect([r.requests('stream').length, r.strategy.getV1PressureRecovery()]).toEqual([1, null]);
  }, 60_000);
