// The one list of what no Review has read (PersistedBundleStrategyState.v1Gaps with its accounts, v1Recovery.gaps): what is
// on it stays until a Review closed it, and each entry is tried again after a longer pause, whatever happened in between.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { digest } from '../extensions/bundle-memory/okfy.js';
import { V1_GAP_RETRY_MS } from '../extensions/bundle-memory/gap-retry.js';
import { clockedHost, closeHosts, gapFrom, json, noChange, prose, provenBundle, v1Host, type V1Host } from './fixtures/v1-host.js';

const copies: string[] = [];
afterEach(async () => {
  await closeHosts();
  for (const copy of copies.splice(0)) rmSync(copy, { recursive: true, force: true });
});

const DEBT = { nativeReview: { v1GapReview: true } };
const WRONG = json({ nonsense: true });
/** What the Review client of the fixture shows for notes/meetings. */
const NOTE = 'Synthetic note notes/meetings.';
const CLOSES = noChange('Decided: RECORD-GAP.');
/** The bundle as a repository with no write of OKFy's in it, as before the first Review. */
function freshRepository(h: V1Host): void {
  const git = (...args: string[]) => execFileSync('git', ['-C', join(h.dir, 'bundle'), '-c', 'user.name=S', '-c', 'user.email=s@example.invalid', ...args],
    { env: { PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'a new memory');
}
/** What a power cut at this moment leaves: the Host's directory as it is on disk now. */
function cutHere(h: V1Host): string {
  const copy = mkdtempSync(join(process.cwd(), 'tmp-v1-host-'));
  copies.push(copy);
  cpSync(h.dir, copy, { recursive: true });
  return copy;
}
/** A small window whose Reviews failed: the first gap, and the message after it answered. */
async function oneGap(opts = DEBT) {
  const { h, clock, reopen } = await clockedHost(opts);
  await h.turn('ONE: ' + prose(3_000));
  await gapFrom(h, clock, 'WAKE: ' + prose(66_000));
  return { h, clock, reopen, gap: h.strategy.getV1Gaps()[0]! };
}
const status = (h: V1Host) => h.strategy.getV1GapRetryStatus();
/** Ticks at `ms` from now; how many late requests that sent. */
async function after(h: V1Host, clock: { now: number }, ms: number): Promise<number> {
  const before = h.requests('late').length;
  clock.now += ms;
  await h.tick();
  return h.requests('late').length - before;
}

describe('the list of unreviewed windows', () => {
  test('a power cut in the middle of a Gap Review that had written nothing: the gap is tried again after a day and closed', async () => {
    const { h, clock, gap } = await oneGap();
    provenBundle(h, gap);
    let cut = '';
    h.scripted.late.push(() => { cut = cutHere(h); throw new Error('the process ends here'); });
    expect(await after(h, clock, 61_000)).toBe(1);
    const r = await v1Host({ ...DEBT, now: () => clock.now, reuseDir: cut });
    expect(r.state().v1Recovery.gaps).toMatchObject([{ throughSequence: gap.throughSequence, reason: 'started' }]);
    expect(status(r)).toMatchObject([{ gap: 0, held: false, dueAt: expect.any(Number) }]);
    expect(await after(r, clock, 3_600_000)).toBe(0);
    r.scripted.late.push(CLOSES);
    expect(await after(r, clock, V1_GAP_RETRY_MS)).toBe(1);
    expect(status(r)).toEqual([]);
    expect(r.strategy.getV1Timeline().at(-1)).toMatchObject({ kind: 'credited', late: { gap: 0 } });
  }, 60_000);

  test('a power cut once a write of the Gap Review was on its way: the gap stays on the list, held, and is not reviewed a second time', async () => {
    const { h, clock, gap } = await oneGap();
    provenBundle(h, gap);
    let cut = '';
    h.review.memory.write = async () => { cut = cutHere(h); throw new Error('the process ends here'); };
    h.scripted.late.push(json({ action: 'lookup', summary: 's', candidates: ['x'], queries: [{ text: 'meetings' }], shows: ['notes/meetings'] }),
      json({ action: 'plan', summary: 's', candidates: ['x'], handoff: 'Decided: x.',
        updates: [{ path: 'notes/meetings', mode: 'update', baseSha256: digest(NOTE), content: `${NOTE} One more fact.`, evidence: [gap.fromSequence] }] }));
    await after(h, clock, 61_000);
    expect(cut).not.toBe('');
    const r = await v1Host({ ...DEBT, now: () => clock.now, reuseDir: cut });
    expect(status(r)).toMatchObject([{ gap: 0, held: true, reason: 'interrupted' }]);
    for (let i = 0; i < 3; i++) expect(await after(r, clock, 10 * V1_GAP_RETRY_MS)).toBe(0);
    expect(r.strategy.getV1Gaps()).toHaveLength(1);
  }, 60_000);

  test('the first window of a new memory, before any Review wrote: its failed Gap Review is tried again too', async () => {
    const { h, clock } = await oneGap();
    freshRepository(h);
    h.scripted.late.push(WRONG, WRONG);
    expect(await after(h, clock, 61_000)).toBe(2);
    expect(status(h)).toMatchObject([{ gap: 0, held: false, reason: 'no-effect' }]);
    h.scripted.late.push(CLOSES);
    expect(await after(h, clock, V1_GAP_RETRY_MS)).toBe(1);
    expect(status(h)).toEqual([]);
  }, 60_000);

  test('a timeline that cannot be written: the gap is on the list and closed all the same, and its entries are owed', async () => {
    const append = JsStore.prototype.appendToStateJson;
    try {
      const { h, clock, reopen } = await clockedHost(DEBT);
      JsStore.prototype.appendToStateJson = function (this: JsStore, id: string, item: unknown) {
        if (id.endsWith('bundle-memory:v1-timeline')) throw new Error('synthetic: no space left');
        return append.call(this, id, item);
      };
      await h.turn('ONE: ' + prose(3_000));
      h.scripted.late.push(CLOSES);
      await gapFrom(h, clock, 'WAKE: ' + prose(66_000));
      for (let i = 0; i < 3 && status(h).length > 0; i++) await after(h, clock, 61_000);
      expect(h.requests('late')).toHaveLength(1);
      expect(status(h)).toEqual([]);
      expect(h.strategy.getV1TimelineStatus()).toMatchObject({ owed: 2, fault: { code: 'append-failed' } });
      JsStore.prototype.appendToStateJson = append;
      const r = await reopen(h);
      expect(r.strategy.getV1Timeline().map((e) => e.kind)).toEqual(['gap', 'credited']);
      expect(status(r)).toEqual([]);
    } finally {
      JsStore.prototype.appendToStateJson = append;
    }
  }, 60_000);

  test('hundreds of entries: none is thrown out or joined, also over a restart, and every one that is due is tried, one after another, with no limit for a day', async () => {
    const { h, clock, reopen } = await clockedHost(DEBT);
    await h.turn('HELLO: a first message.');
    const rows: number[] = [];
    for (let i = 0; i < 260; i++) {
      h.cm.addMessage('User', [{ type: 'text', text: `LINE-${i}: a short line.` }]);
      rows.push(h.cm.getAllMessages().at(-1)!.sequence);
    }
    provenBundle(h, { fromSequence: rows[0]!, at: new Date(clock.now).toISOString() });
    const at = clock.now;
    h.save((raw) => {
      raw.v1Gaps = rows.map((seq) => ({ fromSequence: seq, throughSequence: seq, reason: 'review-failed', cause: 'round-failed', at: new Date(at).toISOString(), attempts: 2 }));
      // The first 250 wrote notes and are held; the last ten failed and are due in a day.
      raw.v1Recovery = { gaps: rows.map((seq, i) => ({ throughSequence: seq, attempts: 1, at, reason: i < 250 ? 'notes-written' : 'no-effect' })) };
    });
    const r = await reopen(h);
    expect(r.strategy.getV1Gaps().map((gap) => gap.throughSequence)).toEqual(rows);
    expect(status(r).filter((one) => one.held)).toHaveLength(250);
    clock.now = at + V1_GAP_RETRY_MS;
    for (let i = 0; i < 10; i++) {
      r.scripted.late.push(CLOSES);
      expect(await after(r, clock, 61_000)).toBe(1);
    }
    expect(status(r)).toHaveLength(250);
    expect(r.strategy.getV1Gaps()).toHaveLength(260);
  }, 60_000);
});
