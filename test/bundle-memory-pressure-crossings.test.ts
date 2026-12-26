// The background Pressure Review, the turns the next window keeps and a held message, where they cross each other and a
// restart (nativeReview.v1Snapshot, v1CarryTurnsPercent). LIMIT_70K: the background start is at 52_500 tokens, a turn
// is held over 70_000.
import { afterEach, describe, expect, test } from 'bun:test';
import { channelServer } from './fixtures/channel-server.js';
import { clockedHost, closeHosts, json, noChange, prose, until, LIMIT_70K, type Reply, type V1Host } from './fixtures/v1-host.js';

const channels: Array<ReturnType<typeof channelServer>> = [];
afterEach(async () => {
  await closeHosts();
  for (const channel of channels.splice(0)) channel.stop();
});

const ONE = 'Decided: RECORD-ONE.\nOpen: nothing.\nLast: the user was told.';
const TWO = 'Decided: RECORD-TWO.\nOpen: nothing.\nLast: the user was told.';
const lookup = json({ action: 'lookup', candidates: ['the plan'], queries: [{ text: 'meetings' }] });

/** A reply that comes only when it is let go. */
function held(reply: Reply): { reply: Reply; began: () => boolean; go: () => void } {
  let go!: () => void;
  let began = false;
  const gate = new Promise<void>((r) => { go = r; });
  return { reply: async (request) => { began = true; await gate; return reply(request); }, began: () => began, go: () => go() };
}
/** A background Pressure Review in flight, waiting for its first reply. */
async function reviewInFlight(h: V1Host, reply: Reply) {
  const first = held(reply);
  h.scripted.reviews.push(first.reply);
  const ticked = h.fw.maintenanceTick();
  await until(first.began, 'the background Review did not start');
  return { go: first.go, ticked };
}
const messages = (request: { messages: unknown }) => JSON.stringify(request.messages);
const waitsNow = (h: V1Host) => until(() => h.strategy.getV1PressureRecovery() !== null, 'the message was not held');

describe('background Pressure Review: crossings', () => {
  test('a window that was credited and is not opened yet is not reviewed again, though the turn beside the Review took it over 80%: the next message opens the new window at once, with the record', async () => {
    const { h } = await clockedHost();
    await h.turn('OLD: ' + prose(52_000));
    const { go, ticked } = await reviewInFlight(h, noChange(ONE));
    h.scripted.ordinary.push(async () => {
      go();
      await until(() => h.strategy.getReviewedThroughSequence() > 0, 'the Review was not credited beside the turn');
      return [{ type: 'text', text: 'LONG-ANSWER: ' + prose(18_000) }];
    });
    await h.turn('BESIDE: tell me everything.');
    await ticked;
    h.scripted.reviews.push(noChange(TWO));
    await h.tick(3);
    expect(h.requests('review')).toHaveLength(1);
    const next = messages(await h.turn('NEXT: thanks.'));
    expect(next).toContain('RECORD-ONE');
    expect(next).toContain('BESIDE: tell me everything.');
    expect(next).toContain('LONG-ANSWER');
    expect(next).not.toContain('OLD: ');
    expect(h.traces.filter((t) => t.type === 'inference:held')).toEqual([]);
    expect(h.strategy.getV1Gaps()).toEqual([]);
  }, 60_000);

  for (const beside of [false, true]) {
    test(`a held message waits for a Review of several rounds, which goes on and is credited (v1SnapshotBeside ${beside})`, async () => {
      const { h } = await clockedHost({ nativeReview: { v1SnapshotBeside: beside } });
      await h.turn('OLD: ' + prose(52_000));
      const { go, ticked } = await reviewInFlight(h, lookup);
      h.scripted.reviews.push(noChange(ONE));
      h.push('WAITING: ' + prose(20_000));
      await waitsNow(h);
      go();
      await until(() => h.sent('WAITING: '), 'the held message was not answered');
      await ticked;
      const sent = messages(h.requests('stream').at(-1)!);
      expect(sent).toContain('RECORD-ONE');
      expect(sent).not.toContain('OLD: ');
      expect(h.requests('review')).toHaveLength(2);
      expect(h.strategy.getV1PressureRecovery()).toBeNull();
      expect(h.strategy.getV1Gaps()).toEqual([]);
    }, 60_000);
  }

  test('a held message does not wait without end: once it has waited as long as a pass may hold a turn (v1HoldTimeoutMs), the background Review ends and its own Review takes the window', async () => {
    const { h, clock } = await clockedHost({ nativeReview: { v1HoldTimeoutMs: 600_000 } });
    await h.turn('OLD: ' + prose(52_000));
    let rounds = 0;
    let waiting = false;
    // A Review that never decides: every round is a new search, a minute each. A window sent for the held message is reviewed at once.
    for (let i = 0; i < 40; i++) h.scripted.reviews.push(async (request) => {
      if (h.strategy.getV1PressureRecovery()?.attempts === 1) return noChange(ONE)(request);
      rounds++;
      clock.now += 60_000;
      if (rounds === 3 && !waiting) {
        waiting = true;
        h.push('WAITING: ' + prose(20_000));
        await waitsNow(h);
      }
      return json({ action: 'lookup', candidates: ['the plan'], queries: [{ text: `meetings ${rounds}` }] })(request);
    });
    const ticked = h.fw.maintenanceTick();
    await until(() => h.sent('WAITING: '), 'the held message was not answered', 30_000);
    await ticked;
    // Three rounds before the message, and the ten minutes after it.
    expect(rounds).toBe(13);
    expect(messages(h.requests('stream').at(-1)!)).toContain('RECORD-ONE');
    expect(h.strategy.getV1Gaps()).toEqual([]);
  }, 60_000);

  test('a background Review that fails beside a held message: the message\'s own Review starts at once with all its attempts, and the message is answered', async () => {
    const { h } = await clockedHost();
    await h.turn('OLD: ' + prose(52_000));
    const { go, ticked } = await reviewInFlight(h, () => { throw new Error('synthetic provider failure'); });
    h.push('WAITING: ' + prose(20_000));
    await waitsNow(h);
    h.scripted.reviews.push(noChange(ONE));
    go();
    await until(() => h.sent('WAITING: '), 'the held message was not answered');
    await ticked;
    expect(messages(h.requests('stream').at(-1)!)).toContain('RECORD-ONE');
    expect(h.requests('review')).toHaveLength(2);
    expect(h.strategy.getV1Gaps()).toEqual([]);
  }, 60_000);

  test('a restart while a message waits for the background Review: the state goes on from there, nothing is lost or reviewed twice, and the message is answered in its channel without another one', async () => {
    for (const credited of [true, false]) {
      const channel = channelServer(['team', 'other']);
      channels.push(channel);
      const { h, reopen } = await clockedHost({ channel });
      await h.turn('OLD: ' + prose(52_000));
      const { go, ticked } = await reviewInFlight(h, credited ? noChange(ONE) : () => { throw new Error('the process ends'); });
      h.push('WAITING: ' + prose(20_000));
      await waitsNow(h);
      const reopened = reopen(h);
      go();
      const r = await reopened;
      await ticked.catch(() => {});
      expect(r.strategy.getReviewedThroughSequence() > 0).toBe(credited);
      if (!credited) r.scripted.reviews.push(noChange(ONE));
      const before = channel.published.length;
      r.scripted.ordinary.push(() => [{ type: 'text', text: 'HERE: I read what you wrote.' }]);
      await r.tick();
      await until(() => channel.published.length > before, 'the message was not answered after the restart');
      expect(channel.published.slice(before)).toEqual([{ channelId: 'team', text: expect.stringContaining('HERE: I read what you wrote.') }]);
      const next = messages(r.requests('stream').at(-1)!);
      expect(next).toContain('RECORD-ONE');
      expect(next).toContain('WAITING: ');
      expect(next).not.toContain('OLD: ');
      await until(() => !r.coordinator.isTurnActiveOrParked(), 'the turn did not end');
      await r.tick(3);
      expect(r.requests('stream')).toHaveLength(1);
      expect(r.requests('review')).toHaveLength(credited ? 0 : 1);
      expect(r.strategy.getV1PressureRecovery()).toBeNull();
      expect(r.strategy.getV1Gaps()).toEqual([]);
    }
  }, 60_000);

  test('a restart after a held message opened its window, before the end of the wait was saved: the window keeps its record, and nothing is moved, reviewed or reported again', async () => {
    // Without kept turns and with them: what tells that the window is open is where it starts.
    for (const v1CarryTurnsPercent of [undefined, 10]) {
      const { h, clock, reopen } = await clockedHost({ nativeReview: { v1CarryTurnsPercent } });
      await h.turn('OLD: ' + prose(51_000));
      await h.turn('SMALL: ' + prose(1_000));
      h.scripted.reviews.push(noChange(ONE));
      await h.tick();
      const through = h.strategy.getReviewedThroughSequence();
      await h.turn('NEXT: hello.');
      const opened = h.strategy.getAnchor();
      expect(h.state().v1CarriedThrough).toBe(v1CarryTurnsPercent === undefined ? undefined : through);
      h.save((raw) => { raw.v1Pressure = { boundary: through, attempts: 1, actualTokens: 76_000, capTokens: 70_000,
        limitTokens: LIMIT_70K, startedAt: new Date(clock.now).toISOString() }; });
      const r = await reopen(h);
      await r.tick(2);
      expect([r.strategy.getV1PressureRecovery(), r.state().v1Pressure]).toEqual([null, null]);
      expect(messages(await r.turn('AFTER: hello again.'))).toContain('RECORD-ONE');
      expect(r.strategy.getAnchor()).toBe(opened);
      expect(r.strategy.getV1PressureRecovery()).toBeNull();
      expect(r.requests('review')).toEqual([]);
      expect(r.strategy.getV1Gaps()).toEqual([]);
    }
  }, 60_000);
});

describe('kept turns', () => {
  test('on a channel, where AF stores its delivery receipt after the reply: a message with no room beside the kept turns moves the window past all of them, the receipt too, and it opens with the record that covers them', async () => {
    const channel = channelServer(['team']);
    channels.push(channel);
    const { h, clock } = await clockedHost({ channel });
    await h.turn('OLD: ' + prose(48_000));
    await h.turn('BIG: ' + prose(6_000));
    const last = h.cm.getAllMessages().at(-1)!;
    expect(last.metadata).toMatchObject({ kind: 'delivery-receipt' });
    h.scripted.reviews.push(noChange(ONE));
    await h.tick();
    expect(h.state().v1WindowMove).toMatchObject({ throughSequence: last.sequence, startSequence: h.row('BIG: ')!.sequence });
    // What a request holds beside its rows, measured too low: the kept turns seem to fit, and the admission refuses them.
    (h.strategy as unknown as { v1RequestBeside: number }).v1RequestBeside = -60_000;
    h.push('WIDE: ' + prose(62_000));
    await until(() => h.sent('WIDE: '), 'the message was not answered');
    await h.fw.runUntilIdle();
    const sent = messages(h.requests('stream').at(-1)!);
    expect(sent).toContain('RECORD-ONE');
    expect(sent).not.toContain('BIG: ');
    expect(sent).not.toContain('[delivered]');
    expect(h.strategy.getAnchor()).toBeGreaterThan(last.sequence);
    expect(h.requests('review')).toHaveLength(1);
    // The window is reviewed later with that record before it.
    await until(() => !h.coordinator.isTurnActiveOrParked(), 'the turn did not end');
    h.scripted.reviews.push(noChange(TWO));
    clock.now += 31_000;
    await h.tick(2);
    expect(h.strategy.getReviewedThroughSequence()).toBeGreaterThan(last.sequence);
    expect(h.strategy.getV1RecoveryStatus()).toBeNull();
  }, 60_000);

  test('a kept tool turn keeps its call and its result; a turn whose call has no result yet is never cut into', async () => {
    const { h } = await clockedHost();
    await h.turn('OLD: ' + prose(52_000));
    const call: Reply = () => [{ type: 'tool_use', id: 'look-1', name: 'memory--okfy_query', input: { query: 'meetings' } }];
    h.scripted.ordinary.push(call, () => [{ type: 'text', text: 'FOUND: the note.' }]);
    await h.turn('ASK: what do we know?');
    const { go, ticked } = await reviewInFlight(h, noChange(ONE));
    // The turn beside the Review is in the middle of a tool call when the Review is credited.
    h.scripted.ordinary.push(async () => {
      go();
      await until(() => h.strategy.getReviewedThroughSequence() > 0, 'the Review was not credited beside the turn');
      return [{ type: 'tool_use', id: 'look-2', name: 'memory--okfy_query', input: { query: 'rooms' } }];
    }, () => [{ type: 'text', text: 'FOUND-TWO: the other note.' }]);
    await h.turn('BESIDE: and the rooms?');
    await ticked;
    const start = h.row('ASK: ')!.sequence;
    expect(h.strategy.getAnchor()).toBeLessThan(start);
    const next = messages(await h.turn('NEXT: thanks.'));
    expect(h.strategy.getAnchor()).toBe(start);
    const order = ['RECORD-ONE', 'ASK: ', '"id":"look-1"', '"tool_use_id":"look-1"', 'FOUND: ', 'BESIDE: ', '"id":"look-2"', '"tool_use_id":"look-2"', 'FOUND-TWO: ', 'NEXT: ']
      .map((mark) => next.indexOf(mark));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(h.inferenceErrors).toEqual([]);
  }, 60_000);
});
