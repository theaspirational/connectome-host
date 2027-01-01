// /newtopic with Bundle Memory (extensions/bundle-memory/new-topic.ts), given as an operator gives it: the Host's own command over a
// real framework, Chronicle and strategy, with a scripted provider. Fictional data only.
import { afterEach, describe, expect, test } from 'bun:test';
import { handleCommand, createBranchState } from '../src/commands.js';
import { clockedHost, closeHosts, json, noChange, text, until, type Reply, type V1Host, type V1HostOptions } from './fixtures/v1-host.js';
import type { ProviderRequest } from '@animalabs/membrane';

afterEach(closeHosts);

const RECORD = 'Decided: RECORD-OLD.\nOpen: nothing.\nLast: the user was told.';
type App = Parameters<typeof handleCommand>[1];
const appOf = (h: V1Host, more: Record<string, unknown> = {}): App => ({
  framework: h.fw, agentName: 'PilotAgent', branchState: createBranchState(),
  topicMemory: () => ({ end: (_name: string, topic: object) => h.coordinator.endTopic?.(topic) ?? null }), ...more,
}) as unknown as App;
/** The command, and its whole answer once it has ended. */
const command = async (h: V1Host, line: string, app = appOf(h), input: Parameters<typeof handleCommand>[2] = {}) => {
  const first = handleCommand(line, app, input);
  const more = await first.asyncWork;
  return [...first.lines, ...(more?.lines ?? [])].map((l) => l.text).join('\n');
};
const said = (request: ProviderRequest) => JSON.stringify(request.messages);
const last = (h: V1Host) => said(h.requests('stream').at(-1)!);
const rows = (h: V1Host) => h.cm.getAllMessages().map((m) => JSON.stringify(m.content));
const quiet = { v1EarlyStartPercent: undefined, v1EarlyIdleMs: undefined, v1Snapshot: undefined, cacheTtlMs: undefined, cacheTtlMarginMs: undefined };
/** Only the Reviews a test asks for. */
const scene = (more: V1HostOptions = {}) => clockedHost({ ...more, nativeReview: { ...quiet, ...more.nativeReview } });
/** A reply that waits until the test lets it go. */
function held(reply: Reply) {
  let release!: () => void;
  let asked = false;
  const gate = new Promise<void>((r) => { release = r; });
  return { reply: (async (request) => { asked = true; await gate; return await reply(request); }) as Reply, release, asked: () => asked };
}
async function topic(h: V1Host, ...marks: string[]) { for (const mark of marks) await h.turn(`${mark}: a question.`); }

describe('/newtopic', () => {
  test('reviews the old topic at once, and the next window opens with its record and without its last turns', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO', 'THREE');
    h.scripted.reviews.push(noChange(RECORD));
    const answer = await command(h, '/newtopic');
    expect(answer).toBe([
      'Writing the old topic into memory. This is a Memory Review and can take a few minutes; messages that come meanwhile wait for it...',
      'The old topic is in memory.',
      'The new window opens with the next message: with the Timeline record of the old topic, and without the last messages of the old topic.',
    ].join('\n'));
    const review = said(h.requests('review')[0]!);
    expect(review).toContain('ended this topic with the command /newtopic');
    expect(review).toContain('Your timeline record is all that the next window shows');
    expect(review).not.toContain('With the command they wrote');
    await h.turn('FOUR: something else.');
    expect(last(h)).toContain('RECORD-OLD');
    for (const mark of ['ONE', 'TWO', 'THREE']) expect(last(h)).not.toContain(`${mark}: `);
    expect(last(h)).not.toContain('The first messages after it are the last ones it covers');
    expect(rows(h).filter((r) => /ONE|TWO|THREE/.test(r))).toHaveLength(3);
    expect(h.requests('review')).toHaveLength(1);
    expect(h.state().v1NewTopic).toBeUndefined();
  });

  test('without the command the same Review keeps the last turns', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO', 'THREE');
    h.scripted.reviews.push(noChange(RECORD));
    await h.strategy.triggerMemoryReview();
    await h.turn('FOUR: something else.');
    expect(last(h)).toContain('THREE: ');
    expect(said(h.requests('review')[0]!)).not.toContain('/newtopic');
  });

  test('the words go to the Review and open the new window word for word, and wake nobody', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO');
    h.scripted.reviews.push(noChange(RECORD));
    const answer = await command(h, '/newtopic WORDS of mine:\nkeep {page} and the harbor date');
    expect(answer).toContain('with the Timeline record of the old topic and your words, and without');
    const review = said(h.requests('review')[0]!);
    expect(review).toContain('With the command they wrote the words below');
    expect(review).toContain('keep {page} and the harbor date');
    expect(h.state().reviewedThroughSequence).toBeLessThan(h.row('WORDS of mine')!.sequence);
    await h.tick(3);
    expect(h.requests('stream')).toHaveLength(2);
    await h.turn('THREE: something else.');
    expect(last(h)).toContain('[Topic Transition]\\n\\nWORDS of mine:\\nkeep {page} and the harbor date');
    expect(last(h)).toContain('RECORD-OLD');
    expect(last(h)).not.toContain('TWO: ');
  });

  test('a Review that fails cuts nothing, and the command given again does it', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO');
    h.scripted.reviews.push(() => { throw new Error('synthetic provider failure'); }, () => { throw new Error('synthetic provider failure'); }, () => { throw new Error('synthetic provider failure'); });
    const answer = await command(h, '/newtopic WORDS');
    h.scripted.reviews.length = 0;
    expect(answer).toContain('The old topic was not written into memory: ');
    expect(answer).toContain('Nothing is lost: the conversation goes on in the same window, and your words are in it.');
    expect(answer).toContain('Run /newtopic again without them, or just write on');
    await h.turn('THREE: a question.');
    for (const mark of ['ONE: ', 'TWO: ', 'WORDS', 'THREE: ']) expect(last(h)).toContain(mark);
    h.scripted.reviews.push(noChange(RECORD));
    expect(await command(h, '/newtopic')).toContain('The old topic is in memory.');
    await h.turn('FOUR: something else.');
    expect(last(h)).toContain('RECORD-OLD');
    for (const mark of ['ONE: ', 'TWO: ', 'WORDS', 'THREE: ']) expect(last(h)).not.toContain(mark);
  });

  test('a fleet parent is not told what the provider said', async () => {
    const { h } = await scene();
    await topic(h, 'ONE');
    h.coordinator.endTopic = async () => ({ failed: 'sentinel-7e1a', lines: ['Nothing is lost.'] });
    const answer = await command(h, '/newtopic', appOf(h), { requester: { via: 'fleet' } } as never);
    expect(answer).toContain('The old topic was not written into memory.\nNothing is lost.');
    expect(answer).not.toContain('sentinel');
  });

  test('a message that comes during the Review waits for it and is answered in the new window', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO');
    const slow = held(noChange(RECORD));
    h.scripted.reviews.push(slow.reply);
    const answer = command(h, '/newtopic WORDS');
    await until(slow.asked, 'the Review was not sent');
    h.push('MEANWHILE: a question.');
    await until(() => h.row('MEANWHILE') !== undefined, 'not stored');
    expect(h.sent('MEANWHILE')).toBe(false);
    slow.release();
    expect(await answer).toContain('The old topic is in memory.');
    await until(() => h.sent('MEANWHILE'), 'the message was not answered');
    expect(last(h)).toContain('RECORD-OLD');
    expect(last(h).indexOf('WORDS')).toBeGreaterThan(0);
    expect(last(h).indexOf('WORDS')).toBeLessThan(last(h).indexOf('MEANWHILE'));
    expect(last(h)).not.toContain('TWO: ');
  });

  test('given twice: the second is refused while the first works, and after it pays for no Review', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO');
    const slow = held(noChange(RECORD));
    h.scripted.reviews.push(slow.reply);
    const first = command(h, '/newtopic');
    await until(slow.asked, 'the Review was not sent');
    const second = await command(h, '/newtopic SECOND');
    expect(second).toContain('another /newtopic is still at work');
    expect(second).toContain('Your words were not stored');
    expect(h.row('SECOND')).toBeUndefined();
    slow.release();
    await first;
    expect(await command(h, '/newtopic THIRD')).toContain('The old topic was in memory already, so no Memory Review was needed.');
    expect(await command(h, '/newtopic')).toContain('no Memory Review was needed');
    expect(h.requests('review')).toHaveLength(1);
    await h.turn('FOUR: something else.');
    expect(last(h)).toContain('RECORD-OLD');
    expect(last(h)).toContain('THIRD');
    expect(last(h)).not.toContain('TWO: ');
  });

  test('over a Review that runs already: waited for, and no second one is paid for', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO', 'THREE');
    const slow = held(noChange(RECORD));
    h.scripted.reviews.push(slow.reply);
    const running = h.strategy.triggerMemoryReview();
    await until(slow.asked, 'the Review was not sent');
    const answer = command(h, '/newtopic WORDS');
    await Bun.sleep(30);
    expect(h.row('WORDS')).toBeUndefined();
    slow.release();
    expect(await running).toMatchObject({ ok: true });
    expect(await answer).toContain('The old topic was in memory already');
    await h.turn('FOUR: something else.');
    expect(last(h)).toContain('RECORD-OLD');
    expect(last(h)).toContain('WORDS');
    expect(last(h)).not.toContain('THREE: ');
  });

  test('over a Review that runs already and fails: its own Review follows', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO');
    const slow = held(json({ action: 'nonsense' }));
    h.scripted.reviews.push(slow.reply);
    const running = h.strategy.triggerMemoryReview();
    await until(slow.asked, 'the Review was not sent');
    const answer = command(h, '/newtopic');
    slow.release();
    expect(await running).toMatchObject({ ok: false });
    h.scripted.reviews.length = 0;
    h.scripted.reviews.push(noChange(RECORD));
    expect(await answer).toContain('The old topic is in memory.');
  });

  test('a window that opened with kept turns lets them go, with its record', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO', 'THREE');
    h.scripted.reviews.push(noChange(RECORD));
    await h.strategy.triggerMemoryReview();
    // The next window opens with the last turns, and nothing of its own was said yet but this turn.
    await h.turn('FOUR: a question.');
    expect(h.state().v1CarriedThrough).toBeNumber();
    h.save((raw) => { raw.reviewedThroughSequence = h.cm.getAllMessages().at(-1)!.sequence; raw.v1CarriedThrough = raw.reviewedThroughSequence; });
    expect(await command(h, '/newtopic')).toContain('no Memory Review was needed');
    await h.turn('FIVE: something else.');
    expect(last(h)).toContain('RECORD-OLD');
    expect(last(h)).not.toContain('FOUR: ');
  });

  test('with nothing said: no Review, and the words are stored', async () => {
    const { h } = await scene();
    // What the Host and the framework note by themselves is nothing said.
    h.cm.addMessage('user', text('Clock: 10:50 UTC'), { kind: 'clock' });
    h.cm.addMessage('user', text('The local time at the start of this session is fictional.'), { hostNote: 'session-start' });
    expect(await command(h, '/newtopic')).toContain('there is nothing to write');
    await topic(h, 'ONE');
    h.scripted.reviews.push(noChange(RECORD));
    await command(h, '/newtopic');
    expect(h.requests('review')).toHaveLength(1);
  });

  test('refused while a reply is being written, with nothing stored', async () => {
    const { h } = await scene();
    await topic(h, 'ONE');
    const slow = held(() => text('Slow answer.'));
    h.scripted.ordinary.push(slow.reply);
    h.push('TWO: a question.');
    await until(slow.asked, 'the turn did not start');
    expect(await command(h, '/newtopic WORDS')).toContain('/newtopic refused: a turn is in flight');
    slow.release();
    await until(() => h.row('Slow answer.') !== undefined && !h.coordinator.isTurnActiveOrParked(), 'the turn did not end');
    expect(h.row('WORDS')).toBeUndefined();
    expect(h.requests('review')).toHaveLength(0);
  });

  test('a restart between the command and the next message keeps the end of the topic', async () => {
    const { h, reopen } = await scene();
    await topic(h, 'ONE', 'TWO', 'THREE');
    h.scripted.reviews.push(noChange(RECORD));
    await command(h, '/newtopic WORDS');
    const again = await reopen(h);
    await again.turn('FOUR: something else.');
    expect(last(again)).toContain('RECORD-OLD');
    expect(last(again)).toContain('WORDS');
    expect(last(again)).not.toContain('THREE: ');
  });

  test('a stop in the middle of the Review loses nothing, and the same Review later ends the topic', async () => {
    const { h, reopen } = await scene();
    await topic(h, 'ONE', 'TWO', 'THREE');
    const slow = held(noChange(RECORD));
    h.scripted.reviews.push(slow.reply);
    const app = appOf(h);
    const answer = command(h, '/newtopic', app);
    await until(slow.asked, 'the Review was not sent');
    (app as { stopping?: boolean }).stopping = true;
    const opening = reopen(h);
    expect(await answer).toContain('The old topic was not written into memory: the host is stopping.');
    const again = await opening;
    expect(again.state().v1NewTopic).toBeNumber();
    for (const mark of ['ONE', 'TWO', 'THREE']) expect(again.row(`${mark}: `)).toBeDefined();
    again.scripted.reviews.push(noChange(RECORD));
    expect(await again.strategy.triggerMemoryReview()).toMatchObject({ ok: true });
    await again.turn('FOUR: something else.');
    expect(last(again)).toContain('RECORD-OLD');
    expect(last(again)).not.toContain('THREE: ');
  });

  test('a stop, more talk, then a Review: the turns since then are kept as after any Review', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO');
    h.scripted.reviews.push(json({ action: 'nonsense' }));
    await command(h, '/newtopic');
    h.scripted.reviews.length = 0;
    await topic(h, 'THREE', 'FOUR');
    h.scripted.reviews.push(noChange(RECORD));
    expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: true });
    await h.turn('FIVE: a question.');
    expect(last(h)).toContain('FOUR: ');
  });

  test('after /branchto the command ends the topic of the branch it is on', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO', 'THREE');
    const back = h.cm.getAllMessages().filter((m) => m.participant === 'PilotAgent')[1]!;
    await h.fw.rollbackToMessage('PilotAgent', { messageId: back.id });
    h.scripted.reviews.push(noChange(RECORD));
    expect(await command(h, '/newtopic WORDS')).toContain('The old topic is in memory.');
    expect(said(h.requests('review')[0]!)).not.toContain('THREE: ');
    await h.turn('FOUR: something else.');
    expect(last(h)).toContain('RECORD-OLD');
    expect(last(h)).toContain('WORDS');
    expect(last(h)).not.toContain('TWO: ');
  });
});
