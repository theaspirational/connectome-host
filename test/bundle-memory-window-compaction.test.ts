// nativeReview.compaction over the conversation itself (window-compaction.ts): a window whose Review does not fit one
// request. The real framework, Chronicle and strategy with a scripted provider: what is checked is what was sent.
// Each stored turn of a scene is a unit of its own. A reply allowance of 16_384 tokens stands in every request's measure.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { contextLengthError, MembraneError, type ProviderRequest } from '@animalabs/membrane';
import { compactWindow, planWindowParts, windowRoomFor, type WindowRoom } from '../extensions/bundle-memory/window-compaction.js';
import { clockedHost, closeHosts, gapFrom, noChange, prose, provenBundle, text, until, type Reply, type V1Host, type V1HostOptions } from './fixtures/v1-host.js';

afterEach(closeHosts);

const ASK = 'Summarize messages ';
const RECORD = 'Decided: RECORD-NEW.\nOpen: nothing.\nLast: the user was told.';
const REPLY = 16_384;
const sentText = (request: ProviderRequest) => JSON.stringify(request.messages);
const asks = (h: V1Host) => h.requests('review').filter((r) => sentText(r).includes(ASK));
const finals = (h: V1Host) => h.requests('review').filter((r) => !sentText(r).includes(ASK));
const says = (words: string): Reply => () => text(words);
const fails: Reply = () => { throw new Error('synthetic provider failure'); };
const size = (h: V1Host, request: ProviderRequest) => (h.strategy as unknown as { nativeRequestEstimator: (r: unknown) => number })
  .nativeRequestEstimator({ messages: (request as { extra?: { normalizedMessages?: unknown } }).extra?.normalizedMessages ?? request.messages });

/** A Host with no automatic start below 80%: the Review of a scene is asked for. */
const scene = (reviewCeilingTokens: number, more: V1HostOptions = {}) => clockedHost({ maxTokens: 16_384, ...more, nativeReview: {
  v1EarlyStartPercent: undefined, v1EarlyIdleMs: undefined, v1Snapshot: undefined, suffixReserveTokens: 500,
  cacheTtlMs: undefined, cacheTtlMarginMs: undefined, reviewCeilingTokens, ...more.nativeReview } });
const review = (h: V1Host) => h.strategy.triggerMemoryReview();
/** Turns of about `each` tokens, the first and the last of which carry words of the test. */
async function fill(h: V1Host, count: number, each: number, first = '', last = ''): Promise<void> {
  for (let i = 1; i <= count; i++) await h.turn(`T${i}: ${i === 1 ? first : i === count ? last : ''} ${prose(each)}`);
}
/** What went out never passed the ceiling, reply included. */
const within = (h: V1Host, ceiling: number) => {
  for (const r of h.requests('review')) expect(size(h, r) + REPLY).toBeLessThanOrEqual(ceiling);
};
const seen = (request: ProviderRequest) => [...sentText(request).matchAll(/User: T(\d): /g)].map((m) => Number(m[1]));

describe('the parts of a window (planWindowParts)', () => {
  const room = (sizes: number[], ceilingTokens: number, over: Partial<WindowRoom> = {}): WindowRoom => ({
    units: sizes.map((tokens, i) => ({ startSeq: i, endSeq: i, tokens })), ceilingTokens, spareTokens: 0, besideTokens: 20, noteTokens: 5, replyTokens: 32_000,
    startTokens: 20 + sizes.reduce((a, b) => a + b, 0), ...over,
  });
  test('the smallest first part that makes the Review fit; more only where one request cannot hold it; the last unit never', () => {
    expect(planWindowParts(room([10, 10, 10, 10], 55))).toEqual([1]);
    expect(planWindowParts(room([10, 10, 10, 10], 50))).toEqual([2]);
    // 60 beside 20 is over 50: a part holds three units at most, and the rest must fit with both notes.
    expect(planWindowParts(room([10, 10, 10, 10, 10, 10], 50))).toEqual([3, 4]);
    expect(planWindowParts(room([10, 10, 10, 10, 10, 10, 10, 10, 10], 50))).toEqual([3, 5, 7, 8]);
    // The notes themselves leave no room for one more unit.
    expect(planWindowParts(room(Array(20).fill(10), 50))).toBeNull();
    expect(planWindowParts(room([10, 60], 50))).toBeNull();
    expect(planWindowParts(room([60, 10], 50))).toBeNull();
    expect(planWindowParts(room([80], 50))).toBeNull();
  });
  test('spare room is left where the parts allow it, else the Review only has to start', () => {
    const units = [10_000, 10_000, 10_000, 10_000];
    const at = (sizes: number[], ceilingTokens: number, over: Partial<WindowRoom> = {}) => room(sizes, ceilingTokens,
      { besideTokens: 20_000, noteTokens: 5_000, startTokens: 20_000 + sizes.reduce((a, b) => a + b, 0), ...over });
    expect(windowRoomFor(at(units, 55_000, { spareTokens: 10_000 }))).toMatchObject({ spareTokens: 10_000, noteTokens: 5_000 });
    expect(planWindowParts(at(units, 55_000, { spareTokens: 10_000 }))).toEqual([2]);
    expect(windowRoomFor(at(units, 55_000, { spareTokens: 100_000 }))).toMatchObject({ spareTokens: 0 });
    expect(windowRoomFor(at([80_000], 50_000))).toBeNull();
    // Long notes only where the ceiling has the room for them, and no part more is made for their sake.
    expect(windowRoomFor(at(Array(8).fill(10_000), 90_000, { noteTokens: 16_000 }))).toMatchObject({ noteTokens: 16_000 });
    expect(windowRoomFor(at([...units, 10_000], 45_000, { noteTokens: 16_000 }))).toMatchObject({ noteTokens: 4_000 });
    // Never more than half of what the reply can hold: one that is cut at its end is no use.
    expect(windowRoomFor(at(Array(8).fill(10_000), 90_000, { noteTokens: 16_000, replyTokens: 16_384 }))).toMatchObject({ noteTokens: 8_192 });
    expect(windowRoomFor(at(Array(8).fill(10_000), 90_000, { noteTokens: 16_000, replyTokens: 4_096 }))).toMatchObject({ noteTokens: 2_048 });
  });
  test('a note longer than planned takes the spare room instead of ending the Review', async () => {
    const asked: Array<[number, number]> = [];
    const done = await compactWindow<string, string>(room([10, 10, 10, 10, 10], 55, { spareTokens: 15 }), {
      compact: async (_, from, to) => { asked.push([from, to]); return { ok: true, part: { fromSequence: from, throughSequence: to - 1, note: 'N' }, tokens: 12 }; },
      assemble: async (parts, from) => ({ ok: true, review: 'REVIEW', startTokens: 20 + parts.length * 12 + (5 - from) * 10 }),
      tooLong: () => 'too long',
    });
    expect(done).toMatchObject({ ok: true, review: 'REVIEW' });
    expect(asked.map(([from]) => from)).toEqual([0, ...asked.slice(0, -1).map(([, to]) => to)]);
  });
});

describe('a window too long for one Review request', () => {
  test('one part is enough: the model reads it whole, the Review holds its summary and the rest word for word, and the next window opens with the record', async () => {
    const { h } = await scene(50_000);
    await fill(h, 4, 11_000, 'RULE: never deploy on Fridays.', 'EXCEPTION: except a hotfix Ada approved.');
    h.scripted.reviews.push(says('SUMMARY-ONE: Vasyl said: never deploy on Fridays.'), noChange(RECORD));
    expect(await review(h)).toMatchObject({ ok: true });
    expect(h.strategy.getLastNativeAssessment()).toMatchObject({ due: true, windowCompaction: true });
    expect(asks(h)).toHaveLength(1);
    expect(finals(h)).toHaveLength(1);
    expect(seen(asks(h)[0]!)).toEqual([1, 2]);
    expect(sentText(asks(h)[0]!)).toContain('RULE: never deploy on Fridays. ' + prose(11_000));
    expect(seen(finals(h)[0]!)).toEqual([3, 4]);
    expect(sentText(finals(h)[0]!)).toContain('SUMMARY-ONE: Vasyl said: never deploy on Fridays.');
    expect(sentText(finals(h)[0]!)).toContain('EXCEPTION: except a hotfix Ada approved. ' + prose(11_000));
    within(h, 50_000);
    // Nothing of the parts is stored, and no row of the conversation is one of them.
    expect(JSON.stringify(h.state())).not.toContain('SUMMARY-ONE');
    expect(h.row('SUMMARY-ONE')).toBeUndefined();
    expect(h.strategy.getV1Gaps()).toEqual([]);

    // The window after it: its record is in every request, whole, beside the correction.
    await fill(h, 3, 11_000, 'CORRECTION: Fridays are fine from now on.');
    const before = h.requests('review').length;
    h.scripted.reviews.push(says('SUMMARY-TWO: Fridays are fine now.'), noChange('Decided: RECORD-THREE.'));
    expect(await review(h)).toMatchObject({ ok: true });
    const next = h.requests('review').slice(before);
    expect(next).toHaveLength(2);
    for (const request of next) expect(sentText(request)).toContain(JSON.stringify(RECORD).slice(1, -1));
    expect(sentText(next[0]!)).toContain('CORRECTION: Fridays are fine from now on. ' + prose(11_000));
    expect(sentText(next[1]!)).toContain('SUMMARY-TWO: Fridays are fine now.');
    expect(sentText(next[1]!)).not.toContain('SUMMARY-ONE');
  }, 60_000);

  test('two parts: the second is read with the summary of the first before it, and the Review holds both and the newest part', async () => {
    const { h } = await scene(48_000);
    await fill(h, 6, 10_000, 'RULE: never deploy on Fridays.', 'EXCEPTION: except a hotfix.');
    h.scripted.reviews.push(says('SUMMARY-ONE'), says('SUMMARY-TWO'), noChange(RECORD));
    expect(await review(h)).toMatchObject({ ok: true });
    const [one, two] = asks(h);
    expect(asks(h)).toHaveLength(2);
    expect(seen(one!)).toEqual([1, 2]);
    expect(sentText(two!)).toContain('SUMMARY-ONE');
    expect(seen(two!)[0]).toBe(3);
    const last = sentText(finals(h)[0]!);
    expect(last.indexOf('SUMMARY-ONE')).toBeGreaterThan(0);
    expect(last.indexOf('SUMMARY-TWO')).toBeGreaterThan(last.indexOf('SUMMARY-ONE'));
    expect(last).toContain('EXCEPTION: except a hotfix. ' + prose(10_000));
    // Every message went to the model once, whole, in one request or another, in order.
    expect([...seen(one!), ...seen(two!), ...seen(finals(h)[0]!)]).toEqual([1, 2, 3, 4, 5, 6]);
    within(h, 48_000);
  }, 60_000);

  test('a first summary too long for the plan: the second part is asked for, and only then the Review', async () => {
    const { h } = await scene(50_000);
    await fill(h, 4, 11_000);
    h.scripted.reviews.push(says('LONG-SUMMARY ' + prose(9_000)), says('SUMMARY-TWO'), noChange(RECORD));
    expect(await review(h)).toMatchObject({ ok: true });
    expect(asks(h).map(seen)).toEqual([[1, 2], [3]]);
    expect(seen(finals(h)[0]!)).toEqual([4]);
    within(h, 50_000);
  }, 60_000);

  test('still too long with both parts: nothing is credited, the reason has its own code, and the agent goes on answering', async () => {
    const { h } = await scene(50_000);
    await fill(h, 4, 11_000);
    h.scripted.reviews.push(says(prose(16_000)), says(prose(16_000)));
    expect(await review(h)).toMatchObject({ ok: false, nativeFailureCode: 'window-compaction-failed', nativeFailureDetail: 'over-ceiling' });
    expect(finals(h)).toHaveLength(0);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    await h.turn('NEXT: are you there?');
    expect(h.inferenceErrors).toEqual([]);
  }, 60_000);

  test('a window of many requests: each part is read with every summary before it, and the Review holds them all', async () => {
    const { h } = await scene(45_000);
    await fill(h, 8, 7_800);
    let n = 0;
    h.scripted.reviews.push(...Array.from({ length: 9 }, (): Reply => (request) =>
      sentText(request).includes(ASK) ? text(`SUMMARY-${++n} ${prose(3_600)}`) : noChange(RECORD)(request)));
    expect(await review(h)).toMatchObject({ ok: true });
    const parts = asks(h);
    expect(parts.length).toBeGreaterThan(2);
    expect([...parts, finals(h)[0]!].flatMap(seen)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    [...parts, finals(h)[0]!].forEach((request, i) => {
      for (let k = 1; k <= i; k++) expect(sentText(request)).toContain(`SUMMARY-${k}`);
    });
    within(h, 45_000);
  }, 60_000);

  test('no parts could make it fit (no room for one exchange, or one message larger than a request): nothing is sent, as before', async () => {
    for (const [count, each, ceiling] of [[6, 10_500, 30_000], [1, 40_000, 45_000]] as const) {
      const { h } = await scene(ceiling);
      await fill(h, count, each);
      expect(await review(h)).toMatchObject({ ok: false });
      expect(h.strategy.getLastNativeAssessment()).toMatchObject({ due: false, reason: 'start-exceeds-ceiling' });
      expect(h.requests('review')).toHaveLength(0);
      expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    }
  }, 60_000);

  test('a window that fits is sent byte for byte as without compaction, and with compaction off or without a model a window over the ceiling is refused', async () => {
    const sent: string[] = [];
    for (const compaction of [undefined, { mode: 'ledger' }, { enabled: false }]) {
      const { h } = await scene(70_000, { nativeReview: { ...(compaction ? { compaction } : {}) } });
      await fill(h, 4, 11_000);
      h.scripted.reviews.push(noChange(RECORD));
      expect(await review(h)).toMatchObject({ ok: true });
      expect(h.requests('review')).toHaveLength(1);
      sent.push(JSON.stringify([h.requests('review')[0]!.messages, h.requests('review')[0]!.system]));
      if (!compaction) continue;
      const over = (await scene(50_000, { nativeReview: { compaction } })).h;
      await fill(over, 4, 11_000);
      expect(await review(over)).toMatchObject({ ok: false });
      expect(over.strategy.getLastNativeAssessment()).toMatchObject({ reason: 'start-exceeds-ceiling' });
      expect(over.requests('review')).toHaveLength(0);
    }
    expect(new Set(sent).size).toBe(1);
  }, 60_000);

  test('a window that fits the ceiling and that the provider refuses as too long: the parts are sized below the refused request, and the pass goes on under that size', async () => {
    const { h } = await scene(1_000_000);
    await fill(h, 5, 11_000, 'RULE: never deploy on Fridays.');
    h.scripted.reviews.push(() => { throw contextLengthError('synthetic: prompt is too long'); }, says('SUMMARY-ONE'), noChange(RECORD));
    expect(await review(h)).toMatchObject({ ok: true });
    const [whole, ask, final] = h.requests('review') as [ProviderRequest, ProviderRequest, ProviderRequest];
    expect(h.requests('review')).toHaveLength(3);
    expect(seen(whole)).toEqual([1, 2, 3, 4, 5]);
    expect(sentText(ask)).toContain(ASK);
    expect([...seen(ask), ...seen(final)]).toEqual([1, 2, 3, 4, 5]);
    for (const r of [ask, final]) expect(size(h, r) + REPLY).toBeLessThanOrEqual((size(h, whole) + REPLY + 2_000) * 0.85);
    expect(sentText(final)).toContain('SUMMARY-ONE');
  }, 60_000);

  test('replies with signed reasoning are read and credited like any other, in a summarized part and in the rest', async () => {
    const { h } = await scene(50_000);
    for (const i of [1, 2, 3, 4]) {
      h.scripted.ordinary.push(() => [{ type: 'thinking', thinking: `THOUGHT-${i}`, signature: `synthetic-signature-${i}` }, { type: 'text', text: `ANSWER-${i}` }] as never);
      await h.turn(`T${i}: ` + prose(11_000));
    }
    h.scripted.reviews.push(says('SUMMARY-ONE'), noChange(RECORD));
    expect(await review(h)).toMatchObject({ ok: true });
    const [ask, final] = h.requests('review').map(sentText) as [string, string];
    for (const i of [1, 2, 3, 4]) expect([ask, final].filter((r) => r.includes(`ANSWER-${i}`))).toHaveLength(1);
    expect(h.strategy.getReviewedThroughSequence()).toBeGreaterThanOrEqual(h.row('ANSWER-4')!.sequence);
  }, 60_000);

  test('a tool call and its result are always in one request, also where a cut would fall between them', async () => {
    const { h } = await scene(50_000);
    await h.turn('T1: ' + prose(9_000));
    h.scripted.ordinary.push(() => [{ type: 'text', text: 'CALLING ' + prose(8_000) }, { type: 'tool_use', id: 'call-1', name: 'memory--okfy_query', input: { query: 'x' } }]);
    await h.turn('T2: look it up. ');
    await h.turn('T3: ' + prose(14_000));
    await h.turn('T4: ' + prose(9_000));
    h.scripted.reviews.push(says('SUMMARY-ONE'), noChange(RECORD));
    expect(await review(h)).toMatchObject({ ok: true });
    const both = h.requests('review').map(sentText);
    expect(both.filter((r) => r.includes('"tool_use"'))).toHaveLength(1);
    for (const r of both) expect(r.includes('"tool_use"')).toBe(r.includes('synthetic note text'));
  }, 60_000);
});

describe('no credit without the whole window', () => {
  /** The assembled request of the `n`th opening of a pass, changed after the framework made it. */
  function spoil(h: V1Host, n: number, change: (opening: any) => any): void {
    const hooks = (h.coordinator as unknown as { runtimeHooks: { openPrivateMainRound: (o?: unknown) => Promise<any> } }).runtimeHooks;
    const open = hooks.openPrivateMainRound;
    let opened = 0;
    hooks.openPrivateMainRound = async (options) => {
      const opening = await open(options);
      return ++opened === n && opening.ok ? change(opening) : opening;
    };
  }
  const without = (opening: any, marker: string) => ({ ...opening, base: { ...opening.base, messages: opening.base.messages.map((m: any) =>
    ({ ...m, content: m.content.map((b: any) => (b.type === 'text' && b.text.includes(marker) ? { ...b, text: b.text.slice(0, 200) } : b)) })) } });

  test('a message cut on its way into the summary request: the summary does not stand for it', async () => {
    const { h } = await scene(50_000);
    await fill(h, 4, 11_000);
    spoil(h, 2, (opening) => without(opening, 'T1: '));
    h.scripted.reviews.push(says('SUMMARY-ONE'));
    expect(await review(h)).toMatchObject({ ok: false, nativeFailureCode: 'window-compaction-failed', nativeFailureDetail: 'assembly-loss' });
    expect(finals(h)).toHaveLength(0);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
  }, 60_000);

  test('a summary, or a later message, that did not reach the Review whole: nothing is credited', async () => {
    for (const [marker, code] of [['SUMMARY-ONE', 'not-carried'], ['T3: ', 'assembly-loss']] as const) {
      const { h } = await scene(50_000);
      await fill(h, 4, 11_000);
      // The summary note is longer than what is left of it.
      spoil(h, 3, (opening) => without(opening, marker));
      h.scripted.reviews.push(says(prose(200) + 'SUMMARY-ONE'), noChange(RECORD));
      expect(await review(h)).toMatchObject({ ok: false, nativeCreditWithheld: { exposure: { stop: { code } } } });
      expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    }
  }, 60_000);

  test('a tool call, an empty reply or a provider failure instead of a summary: no Host text stands in for it', async () => {
    for (const [reply, detail] of [
      [() => [{ type: 'tool_use', id: 'x', name: 'memory--okfy_query', input: {} }], 'tool-call'], [says('  '), 'no-text'], [fails, /^provider|^round/],
    ] as Array<[Reply, string | RegExp]>) {
      const { h } = await scene(50_000);
      await fill(h, 4, 11_000);
      h.scripted.reviews.push(reply);
      const outcome = await review(h) as { nativeFailureCode?: string; nativeFailureDetail?: string };
      expect(outcome.nativeFailureCode).toBe('window-compaction-failed');
      expect(outcome.nativeFailureDetail).toMatch(detail);
      expect(h.requests('review')).toHaveLength(1);
      expect(h.review.writes).toEqual([]);
      expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    }
  }, 60_000);
});

test('a transient provider failure of a summary request: sent again as a round of the Review is, twice at most in a pass', async () => {
  const down: Reply = () => { throw new MembraneError({ type: 'server', httpStatus: 503, retryable: true, message: 'synthetic outage', rawError: undefined }); };
  for (const failures of [2, 3]) {
    const { h } = await scene(50_000);
    h.coordinator.reviewRetry = { retryDelayMs: 1 };
    await fill(h, 4, 11_000);
    h.scripted.reviews.push(...Array.from({ length: failures }, () => down), says('SUMMARY-ONE'), noChange(RECORD));
    expect(await review(h)).toMatchObject(failures === 2 ? { ok: true } : { ok: false, nativeFailureCode: 'window-compaction-failed' });
    expect(asks(h).map(seen)).toEqual([[1, 2], [1, 2], [1, 2]]);
    expect(finals(h)).toHaveLength(failures === 2 ? 1 : 0);
  }
}, 60_000);

describe('every start of a Review', () => {
  const waits = (h: V1Host) => until(() => h.strategy.getV1PressureRecovery() !== null, 'the message was not held');
  /** Ticks until `done`, a minute at a time. */
  const ticks = async (h: V1Host, clock: { now: number }, done: () => boolean, failed: string) => {
    for (let i = 0; i < 40 && !done(); i++) {
      await h.tick();
      await new Promise((r) => setTimeout(r, 10));
      clock.now += 61_000;
    }
    await until(done, failed);
  };

  test('a held message (Pressure Review): the first try fails between the two parts, the next one begins with the first part again and is credited, and the message is answered', async () => {
    const { h, clock } = await scene(48_000);
    await fill(h, 6, 10_000, 'RULE: never deploy on Fridays.');
    h.scripted.reviews.push(says('SUMMARY-FAILED'), fails, says('SUMMARY-ONE'), says('SUMMARY-TWO'), noChange(RECORD));
    h.push('WAITING: ' + prose(12_000));
    await waits(h);
    await ticks(h, clock, () => h.sent('WAITING: '), 'the held message was not answered');
    expect(asks(h).map((r) => seen(r)[0])).toEqual([1, 3, 1, 3]);
    expect(finals(h)).toHaveLength(1);
    // Nothing of the first try is in the second: parts live only in a pass.
    expect(h.requests('review').slice(2).map(sentText).join()).not.toContain('SUMMARY-FAILED');
    expect(sentText(h.requests('stream').at(-1)!)).toContain('RECORD-NEW');
    expect(h.strategy.getV1Gaps()).toEqual([]);
    expect(h.inferenceErrors).toEqual([]);
  }, 60_000);

  test('a held message whose Reviews all fail at the summary: its window is recorded as unreviewed with that reason, and the message is answered', async () => {
    const { h, clock } = await scene(48_000);
    await fill(h, 6, 10_000);
    h.scripted.reviews.push(says('SUMMARY-FAILED'), fails, fails);
    h.push('WAITING: ' + prose(12_000));
    await waits(h);
    await ticks(h, clock, () => h.sent('WAITING: '), 'the held message was not answered');
    const [gap] = h.strategy.getV1Gaps();
    expect(gap).toMatchObject({ reason: 'review-failed', attempts: 2 });
    expect(gap!.cause).toMatch(/^window-compaction-failed/);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect(h.notices.some((n) => n.message.includes('window-compaction-failed'))).toBe(true);
  }, 60_000);

  for (const v1SnapshotBeside of [false, true]) test(`the background Pressure Review: a turn beside the summary is answered at once and stays for the next window (v1SnapshotBeside ${v1SnapshotBeside})`, async () => {
    const { h } = await clockedHost({ nativeReview: { reviewCeilingTokens: 60_000, suffixReserveTokens: 500, v1SnapshotBeside } });
    await fill(h, 5, 10_500);
    let beside!: ProviderRequest;
    h.scripted.reviews.push(async () => {
      beside = await h.turn('BESIDE: still there?');
      return text('SUMMARY-ONE');
    }, noChange(RECORD));
    await h.fw.maintenanceTick();
    await until(() => h.strategy.getReviewedThroughSequence() > 0, 'the background Review was not credited');
    expect(sentText(beside)).toContain('T1: ');
    expect(asks(h)).toHaveLength(1);
    expect(h.strategy.getReviewedThroughSequence()).toBeLessThan(h.row('BESIDE: ')!.sequence);
    for (const r of h.requests('review')) expect(sentText(r)).not.toContain('BESIDE: ');
    within(h, 60_000);
    const next = sentText(await h.turn('NEXT: thanks.'));
    expect(next).toContain('RECORD-NEW');
    expect(next).toContain('BESIDE: still there?');
    expect(next).not.toContain('SUMMARY-ONE');
  }, 60_000);

  test('an Idle Review: step 1 shortens a window that is too long for it like any other', async () => {
    const dir = mkdtempSync(join(process.cwd(), 'tmp-v1-host-'));
    for (const sub of ['dna', 'core', 'notes', 'meta']) mkdirSync(join(dir, 'bundle', sub), { recursive: true });
    writeFileSync(join(dir, 'bundle/dna/10-fixture.md'), 'Synthetic DNA.\n');
    writeFileSync(join(dir, 'bundle/core/standing.md'), '---\ntype: Memory\ntitle: Standing context\ndescription: Synthetic core.\n---\nSynthetic core.\n');
    writeFileSync(join(dir, 'bundle/meta/extraction-plan.md'), '---\ntype: ExtractionPlan\ntypes: [Memory, timeline]\n---\nSynthetic plan.\n');
    const { h, clock } = await scene(48_000, { reuseDir: dir, nativeReview: { v1IdleReview: { fold: true, quietAfterMs: 7_200_000 }, v1TimelineFiles: true } });
    await fill(h, 5, 9_500);
    h.scripted.reviews.push(says('SUMMARY-ONE'), noChange(RECORD));
    clock.now += 7_300_000;
    await h.fw.maintenanceTick();
    await until(() => h.strategy.getReviewedThroughSequence() > 0, 'the Idle Review was not credited');
    expect(asks(h)).toHaveLength(1);
    expect(sentText(finals(h)[0]!)).toContain('SUMMARY-ONE');
    expect(sentText(finals(h)[0]!)).toContain('This is step 1 of an Idle Review');
    within(h, 48_000);
  }, 60_000);

  test('a restart between the two parts: nothing of the pass was kept, and the next one begins with the first part', async () => {
    const { h, reopen } = await scene(48_000);
    await fill(h, 6, 10_000);
    let began = false;
    h.scripted.reviews.push(says('SUMMARY-ONE'), () => { began = true; return new Promise(() => {}); });
    const cut = review(h);
    await until(() => began, 'the second part was not asked for');
    const r = await reopen(h);
    expect(await cut).toMatchObject({ ok: false });
    expect(JSON.stringify(r.state())).not.toContain('SUMMARY-ONE');
    expect(r.strategy.getReviewedThroughSequence()).toBe(0);
    await r.turn('AGAIN: hello.');
    r.scripted.reviews.push(says('SUMMARY-A'), says('SUMMARY-B'), noChange(RECORD));
    expect(await review(r)).toMatchObject({ ok: true });
    expect(asks(r).map((q) => seen(q)[0])).toEqual([1, 3]);
    expect(sentText(r.requests('review').at(-1)!)).toContain('SUMMARY-A');
  }, 60_000);
});

describe('a Gap Review of a stretch too long for its route', () => {
  const late = (h: V1Host) => h.requests('late');
  /** A window of several turns whose Reviews all failed. A message of 12_000 characters or less is not cut in a Gap Review's source. */
  async function gap(ceiling: number, more: V1HostOptions = {}, turns = (h: V1Host) => fill(h, 9, 4_000, 'RULE: never deploy on Fridays.', 'EXCEPTION: except a hotfix.')) {
    const { h, clock } = await scene(400_000, { ...more, nativeReview: { v1GapReview: true, v1GapReviewCeilingTokens: ceiling, v1CarryTurnsPercent: undefined } });
    h.scripted.ordinary.push(() => [{ type: 'tool_use', id: 'call-1', name: 'memory--okfy_overview', input: {} }],
      () => text('LONG-ANSWER ' + prose(4_000)));
    await turns(h);
    await gapFrom(h, clock, 'WAKE: ' + prose(more.contextBudgetTokens ? 110_000 : 40_000));
    provenBundle(h, h.strategy.getV1Gaps()[0]!);
    return { h, clock };
  }
  const tick = async (h: V1Host, clock: { now: number }, ms: number) => { clock.now += ms; await h.tick(); };
  const closed = (h: V1Host) => {
    expect(h.strategy.getV1Timeline().at(-1)).toMatchObject({ kind: 'credited', late: { gap: h.strategy.getV1Timeline().find((one) => one.kind === 'gap')!.ordinal } });
    expect(h.strategy.getV1Timeline().at(-1)).not.toHaveProperty('late.incomplete');
  };

  test('its oldest part is read uncut and stands as a summary before the rest, and the gap is closed', async () => {
    const { h, clock } = await gap(56_000, {}, async (host) => {
      host.scripted.ordinary.length = 0;
      await host.turn('EARLIER: hello.');
      host.scripted.reviews.push(noChange(RECORD));
      expect(await review(host)).toMatchObject({ ok: true });
      await fill(host, 9, 4_300, 'RULE: never deploy on Fridays.', 'EXCEPTION: except a hotfix.');
    });
    h.scripted.late.push(says('SUMMARY-ONE: never deploy on Fridays.'), noChange('Decided: RECORD-GAP.'));
    await tick(h, clock, 61_000);
    expect(late(h)).toHaveLength(2);
    const [ask, final] = late(h).map(sentText) as [string, string];
    // The record of the window before it is in both, whole.
    for (const r of [ask, final]) expect(r).toContain(JSON.stringify(RECORD).slice(1, -1));
    expect(ask).toContain(ASK);
    expect(ask).toContain('RULE: never deploy on Fridays. ' + prose(4_300));
    expect(final).toContain('SUMMARY-ONE: never deploy on Fridays.');
    expect(final).not.toContain('RULE: never deploy on Fridays. ' + prose(4_300));
    expect(final).toContain('EXCEPTION: except a hotfix. ' + prose(4_300));
    // Each message of the stretch is in one of the two, whole.
    for (let i = 1; i <= 9; i++) expect([ask, final].filter((r) => new RegExp(`T${i}: [^"]{9000}`).test(r)), `T${i}`).toHaveLength(1);
    closed(h);
  }, 60_000);

  test('a stretch that fits is sent once, as before', async () => {
    const { h, clock } = await gap(100_000);
    h.scripted.late.push(noChange('Decided: RECORD-GAP.'));
    await tick(h, clock, 61_000);
    expect(late(h)).toHaveLength(1);
    expect(sentText(late(h)[0]!)).not.toContain('[Memory Review: summary]');
    closed(h);
  }, 60_000);

  test('a stretch that fits its ceiling and that the provider refuses as too long: the same pass reads it in parts below that size, and the gap is closed', async () => {
    const { h, clock } = await gap(200_000);
    h.scripted.late.push(() => { throw contextLengthError('synthetic: prompt is too long'); }, says('SUMMARY-ONE'), noChange('Decided: RECORD-GAP.'));
    await tick(h, clock, 61_000);
    const [whole, ask, final] = late(h) as [ProviderRequest, ProviderRequest, ProviderRequest];
    expect(late(h)).toHaveLength(3);
    expect(sentText(ask)).toContain(ASK);
    expect(sentText(final)).toContain('SUMMARY-ONE');
    expect(size(h, final)).toBeLessThan(size(h, whole) * 0.9);
    for (let i = 1; i <= 9; i++) expect([ask, final].map(sentText).filter((r) => new RegExp(`T${i}: `).test(r)).length, `T${i}`).toBeGreaterThan(0);
    closed(h);
  }, 60_000);

  test('no whole summary: the gap stays open, is tried again after a day, and is closed then', async () => {
    const { h, clock } = await gap(56_000);
    h.scripted.late.push(() => [{ type: 'tool_use', id: 'x', name: 'memory--okfy_query', input: {} }]);
    await tick(h, clock, 61_000);
    expect(late(h)).toHaveLength(1);
    expect(h.strategy.getV1LateReviewStatus().last).toMatchObject({ outcome: 'failed', code: 'late-window-compaction-tool-call' });
    expect(h.state().v1Recovery.gaps).toMatchObject([{ reason: 'no-effect' }]);
    await tick(h, clock, 3_600_000);
    expect(late(h)).toHaveLength(1);
    h.scripted.late.push(says('SUMMARY-ONE'), noChange('Decided: RECORD-GAP.'));
    await tick(h, clock, 24 * 3_600_000);
    expect(late(h)).toHaveLength(3);
    closed(h);
  }, 60_000);

  test('no parts make it fit: nothing is sent, and the gap stays open with its reason', async () => {
    const { h, clock } = await gap(27_000);
    await tick(h, clock, 61_000);
    expect(late(h)).toHaveLength(0);
    expect(h.strategy.getV1LateReviewStatus().last).toMatchObject({ outcome: 'failed', code: 'late-source-over-ceiling' });
    expect(h.strategy.getV1Gaps()).toHaveLength(1);
  }, 60_000);

  test('one message longer than a pass may read on of a cut source: the stretch is sent uncut where that fits, and the gap is closed', async () => {
    const { h, clock } = await gap(130_000, { contextBudgetTokens: 200_000 }, async (host) => {
      await host.turn('T1: ' + prose(76_000));
      await host.turn('T2: ' + prose(1_000));
    });
    h.scripted.late.push(noChange('Decided: RECORD-GAP.'));
    await tick(h, clock, 61_000);
    expect(late(h)).toHaveLength(1);
    expect(sentText(late(h)[0]!)).toContain('T1: ' + prose(76_000));
    closed(h);
  }, 60_000);
});
