// /newtopic with Bundle Memory (extensions/bundle-memory/new-topic.ts), given as an operator gives it: the Host's own command over a
// real framework, Chronicle and strategy, with a scripted provider. Fictional data only.
import { afterEach, describe, expect, test } from 'bun:test';
import { handleCommand, createBranchState } from '../src/commands.js';
import { clockedHost, closeHosts, json, noChange, prose, text, until, type Reply, type V1Host, type V1HostOptions } from './fixtures/v1-host.js';
import type { ProviderRequest } from '@animalabs/membrane';
import { newTopicLines } from '../extensions/bundle-memory/new-topic.js';
import { DEFAULT_REVIEW_PROMPTS } from '../extensions/bundle-memory/review-prompts.js';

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
      'Writing the old topic into memory. This is a Memory Review and can take a few minutes. What is written meanwhile belongs to the new topic, and its answer can wait for the Review...',
      'The old topic is in memory.',
      'The new window opens with the next message: with the Timeline record of the old topic, and without the last messages of the old topic.',
    ].join('\n'));
    const review = said(h.requests('review')[0]!);
    expect(review).toContain('wrote the command /newtopic ended this topic');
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
    expect(answer).toContain('Run /newtopic again (without your words: they open the new window then too), or just write on: a later Memory Review covers all of it.');
    expect(h.state().v1NewTopic).toBeUndefined();
    await h.turn('THREE: a question.');
    for (const mark of ['ONE: ', 'TWO: ', 'WORDS', 'THREE: ']) expect(last(h)).toContain(mark);
    h.scripted.reviews.push(noChange(RECORD));
    expect(await command(h, '/newtopic')).toContain('The old topic is in memory.');
    await h.turn('FOUR: something else.');
    expect(last(h)).toContain('RECORD-OLD');
    for (const mark of ['ONE: ', 'TWO: ', 'WORDS', 'THREE: ']) expect(last(h)).not.toContain(mark);
  });

  test('after a failure the words need not be given again: the topic ends before them, and they open the new window', async () => {
    const { h, reopen } = await scene();
    await topic(h, 'ONE', 'TWO');
    h.scripted.reviews.push(json({ action: 'nonsense' }));
    expect(await command(h, '/newtopic WORDS')).toContain('not written into memory');
    const again = await reopen(h);
    again.scripted.reviews.length = 0;
    again.scripted.reviews.push(noChange(RECORD));
    expect(await command(again, '/newtopic')).toContain('with the Timeline record of the old topic and your words, and without');
    expect(said(again.requests('review')[0]!)).toContain('<words>\\nWORDS\\n</words>');
    expect(again.state().reviewedThroughSequence).toBeLessThan(again.row('WORDS')!.sequence);
    await again.turn('THREE: something else.');
    expect(last(again)).toContain('WORDS');
    expect(last(again)).not.toContain('TWO: ');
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

  test('a message that comes before the Review opened is of the new topic, whatever window answers it', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO');
    h.scripted.reviews.push(noChange(RECORD));
    const slow = held(() => text('Answer in between.'));
    h.scripted.ordinary.push(slow.reply);
    // Before the Review is opened: its turn goes first.
    const open = h.coordinator.privateMainRoundOpener!;
    let came = false;
    Object.defineProperty(h.coordinator, 'privateMainRoundOpener', { value: async (...args: Parameters<typeof open>) => {
      if (!came) {
        came = true;
        h.push('MEANWHILE: a question.');
        await until(slow.asked, 'the turn did not start');
      }
      return open(...args);
    } });
    const answer = command(h, '/newtopic WORDS');
    await until(slow.asked, 'the turn did not start');
    await Bun.sleep(150);
    expect(h.requests('review')).toHaveLength(0);
    slow.release();
    expect(await answer).toContain('The old topic is in memory.');
    const review = said(h.requests('review')[0]!);
    expect(review).toContain('TWO: ');
    for (const mark of ['MEANWHILE', 'Answer in between.', 'Topic Transition']) expect(review).not.toContain(mark);
    expect(h.state().reviewedThroughSequence).toBeLessThan(h.row('WORDS')!.sequence);
    await h.turn('THREE: something else.');
    const window = last(h);
    for (const mark of ['ONE: ', 'TWO: ']) expect(window).not.toContain(mark);
    const places = ['RECORD-OLD', 'WORDS', 'MEANWHILE', 'Answer in between.', 'THREE: '].map((mark) => window.indexOf(mark));
    expect(places.every((at, i) => at >= 0 && (i === 0 || at > places[i - 1]!))).toBe(true);
  });

  test('a message whose Review was paid meanwhile keeps the new topic in the window', async () => {
    const { h } = await scene();
    await topic(h, 'ALPHA', 'BETA');
    // As a full window's Review leaves it that began after the command: credited through a row of the new topic, its last turns kept.
    const inner = h.strategy as unknown as { v1LetKeptTurnsGo(ctx: unknown, through: number): unknown; lastStrategyCtx: unknown; v1WindowBoundary: number };
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    await topic(h, 'NEW-ONE', 'NEW-TWO');
    h.scripted.reviews.push(noChange(RECORD));
    await h.strategy.triggerMemoryReview();
    expect(inner.v1LetKeptTurnsGo(inner.lastStrategyCtx, through)).toEqual({ what: 'kept-turns', record: true });
    await h.turn('THREE: a question.');
    for (const mark of ['NEW-TWO: ', 'RECORD-OLD']) expect(last(h)).toContain(mark);
    for (const mark of ['ALPHA: ', 'BETA: ']) expect(last(h)).not.toContain(mark);
  });

  test('a message too long for the old window comes before the Review opened: its own Review makes room, and the command ends', async () => {
    const { h } = await scene();
    await topic(h, `ALPHA: ${prose(10_000)}`, 'BETA');
    const open = h.coordinator.privateMainRoundOpener!;
    let came = false;
    Object.defineProperty(h.coordinator, 'privateMainRoundOpener', { value: async (...args: Parameters<typeof open>) => {
      if (!came) {
        came = true;
        h.push(`LONG: ${prose(62_000)}`);
        await until(() => (h.strategy as unknown as { admissionPressure: unknown }).admissionPressure !== null, 'the turn was not held');
      }
      return open(...args);
    } });
    h.scripted.reviews.push(noChange(RECORD), noChange(RECORD));
    let answer: string | undefined;
    void command(h, '/newtopic WORDS').then((a) => { answer = a; });
    for (let i = 0; i < 60 && (answer === undefined || !h.sent('LONG: ')); i++) { await h.tick(); await Bun.sleep(20); }
    expect(answer).toMatch(/The old topic (is|was) in memory/u);
    expect(h.sent('LONG: ')).toBe(true);
    await h.turn('THREE: a question.');
    for (const mark of ['ALPHA: ', 'BETA: ']) expect(last(h)).not.toContain(mark);
    expect(last(h)).toContain('RECORD-OLD');
  });

  test('over a Review that asks for a wake: the Host wakes nobody while the command is at work', async () => {
    const { h, clock } = await scene({ nativeReview: { v1HandoffWake: 'hint' } });
    await topic(h, 'ONE', 'TWO');
    const slow = held(json({ action: 'no_change', handoff: 'RECORD-ONE', need_wake: true, summary: 'Nothing durable.' }));
    h.scripted.reviews.push(slow.reply);
    const running = h.strategy.triggerMemoryReview();
    await until(slow.asked, 'the Review was not sent');
    const answer = command(h, '/newtopic');
    slow.release();
    await running;
    expect(await answer).toContain('no Memory Review was needed');
    for (let i = 0; i < 4; i++) { clock.now += 600_000; await h.tick(); }
    expect(h.requests('stream')).toHaveLength(2);
    expect(h.requests('review')).toHaveLength(1);
  });

  test('a topic that two Reviews cover: the second is asked to say what the first recorded of it', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO');
    h.scripted.reviews.push(noChange('Decided: EARLIER-RECORD.\nOpen: nothing.\nLast: told.'));
    await h.strategy.triggerMemoryReview();
    await topic(h, 'THREE');
    h.scripted.reviews.push(noChange(RECORD));
    await command(h, '/newtopic');
    const review = said(h.requests('review')[1]!);
    expect(review).toContain('EARLIER-RECORD');
    expect(review).toContain('say in the record in a few words what the record before it holds of the topic');
  });

  test('an earlier Review of the same window left a record that opened no window yet: it is given to this Review, to begin its own with', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO');
    h.scripted.reviews.push(noChange('Decided: EARLIER-RECORD.\nOpen: nothing.\nLast: told.'));
    await h.strategy.triggerMemoryReview();
    // A row that the agent was sent after that Review began, as a turn beside it leaves one.
    h.cm.presentRows([h.cm.addMessage('User', text('THREE: said beside it.'))]);
    h.scripted.reviews.push(noChange(RECORD));
    expect(await command(h, '/newtopic')).toContain('The old topic is in memory.');
    const review = said(h.requests('review')[1]!);
    expect(review).toMatch(/An earlier Review read the first part of this same window.*<earlier_record>.*EARLIER-RECORD.*<\/earlier_record>/u);
    expect(review).not.toContain('what the record before it holds of the topic');
    await h.turn('FOUR: something else.');
    expect(last(h)).toContain('RECORD-OLD');
    expect(last(h)).not.toContain('THREE: ');
  });

  test('a stop in the middle of the Review, then more talk: the last turns are kept as after any Review', async () => {
    const { h, reopen } = await scene();
    await topic(h, 'ONE', 'TWO');
    const slow = held(noChange(RECORD));
    h.scripted.reviews.push(slow.reply);
    const answer = command(h, '/newtopic');
    await until(slow.asked, 'the Review was not sent');
    const opening = reopen(h);
    await answer;
    const again = await opening;
    expect(again.state().v1NewTopic).toBeNumber();
    await topic(again, 'THREE');
    expect(again.state().v1NewTopic).toBeUndefined();
  });

  test('a branch move while the command waits is told as one', async () => {
    const { h } = await scene();
    await topic(h, 'ONE', 'TWO');
    const back = h.cm.getAllMessages().filter((m) => m.participant === 'PilotAgent')[0]!;
    const open = h.coordinator.privateMainRoundOpener!;
    Object.defineProperty(h.coordinator, 'privateMainRoundOpener', { value: async (...args: Parameters<typeof open>) => {
      await h.fw.rollbackToMessage('PilotAgent', { messageId: back.id });
      return open(...args);
    } });
    const answer = await command(h, '/newtopic WORDS');
    expect(answer).toContain('the conversation moved to another branch meanwhile.\nNothing is lost: your words stay on the branch where they were written. Run /newtopic again on this branch');
    expect(answer).not.toContain('same window');
    expect(h.requests('review')).toHaveLength(0);
  });

  test('a last step that is not complete is named', async () => {
    const { h } = await scene();
    await topic(h, 'ONE');
    h.cm.presentRows([h.cm.addMessage('PilotAgent', [{ type: 'tool_use', id: 'toolu_open', name: 'memory--okfy_query', input: {} }])]);
    expect(await command(h, '/newtopic')).toContain('the last step of the conversation is not complete');
  });

  test('a full window whose Review fails takes the topic out first: told as a topic without a record', async () => {
    const { h } = await scene({ nativeReview: { v1CarryTurnsPercent: undefined } });
    await topic(h, 'ALPHA', 'BETA');
    const inner = h.strategy as unknown as { state: Record<string, unknown>; endingTopic: unknown };
    const through = h.cm.getAllMessages().at(-1)!.sequence;
    const open = h.coordinator.privateMainRoundOpener!;
    Object.defineProperty(h.coordinator, 'privateMainRoundOpener', { value: async (...args: Parameters<typeof open>) => {
      // As a pressure episode leaves it: a gap through the topic, and the window after it.
      h.cm.addMessage('User', text('NEW: a long message.'));
      const first = h.cm.getAllMessages()[0]!.sequence;
      inner.state = { ...inner.state, anchor: h.row('NEW: ')!.sequence,
        v1Gaps: [{ fromSequence: first, throughSequence: through, at: '2027-01-01T00:00:00.000Z', reason: 'review-failed', cause: 'x', attempts: 3 }] };
      return open(...args);
    } });
    const answer = await command(h, '/newtopic');
    expect(answer).toContain('not written into memory: the window was full first');
    expect(answer).toContain('Nothing is lost: its messages stay in the history.');
    expect(answer).not.toContain('there is nothing to write');
  });

  test('words cut for the Review are never cut within a character', () => {
    const lines = newTopicLines({ words: 'a'.repeat(1_999) + '\u{1F33F}' + 'b'.repeat(10) }, false, DEFAULT_REVIEW_PROMPTS).join('');
    expect(lines).toContain('a [...]');
    expect(lines.isWellFormed()).toBe(true);
  });

  test('/help speaks of the memory only where an extension keeps it', async () => {
    const { h } = await scene();
    expect(await command(h, '/help')).toContain('Write the old topic into memory and start a new window');
    expect(await command(h, '/help', appOf(h, { topicMemory: undefined }))).toContain('/newtopic [context]    Reset head window (auto-summarize if empty)\n');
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
    expect(h.row('WORDS')).toBeDefined();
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
