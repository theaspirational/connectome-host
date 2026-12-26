// Where the parts of one Memory Review meet: a record the store refuses beside what it leaves for the topic pages, a record
// too long for one page read, a page the task list names twice, a core somebody committed while a turn is held. Fictional data.
import './bundle-memory-host.js';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../extensions/bundle-memory/digests.js';
import { hasIdleWork, planIdleFoldTasks } from '../extensions/bundle-memory/review-runner.js';
import { timelineFoldState, timelineNeedsNotes } from '../extensions/bundle-memory/timeline-file.js';
import { page as corePage, provision, startHost } from './fixtures/publication-plan-host.js';
import { json, lookup, page, scene as open, type ReviewScene, type Scene } from './fixtures/review-pass.js';
import { clockedHost, closeHosts, json as reply, noChange, prose } from './fixtures/v1-host.js';

const scenes: ReviewScene[] = [];
const scene = (input?: Scene) => { const s = open(input); scenes.push(s); return s; };
const warn = spyOn(console, 'warn').mockImplementation(() => {});
afterEach(async () => { for (const s of scenes.splice(0)) s.close(); warn.mockClear(); await closeHosts(); });

const TOKEN = 'token-of-ada-1234';
const secret = (_id: string, content: string) => (content.includes(TOKEN) ? 'E_PROPOSAL_SECRET' : null);
const final = (over: Record<string, unknown>) => json({ action: 'no_change', summary: 'Meeting day.', candidates: [], ...over });

describe('the store refuses the words of a record that also holds something for the topic pages', () => {
  test('only what was left for the topic pages is refused: the record itself is kept, and is not owed', async () => {
    const s = scene({ refuse: secret });
    const reply = final({ handoff: 'Decided: Thursdays.', for_notes: `Ada gave ${TOKEN}.` });
    const { result } = await s.run('context-full', [reply, reply]);
    expect(result).toMatchObject({ ok: true, summary: 'Meeting day.', handoff: 'Decided: Thursdays.' });
    const text = s.text(s.timeline()[0]!)!;
    expect(text).toContain('Decided: Thursdays.');
    expect(text).toContain('For notes:\nThe memory store refused what this Review left here for the topic pages');
    expect(text).toContain('messages 1 to 2.');
    expect(text).not.toContain(TOKEN);
    expect(timelineFoldState(text)).toBe('unfolded');
  });

  test('only the record is refused: the facts for the topic pages stay on the page for Idle Review, and the record is owed', async () => {
    const s = scene({ refuse: secret });
    const reply = final({ handoff: `Decided: ${TOKEN}.`, for_notes: 'Ada: the lease ends in May (notes/lease).' });
    const { result } = await s.run('context-full', [reply, reply]);
    expect(result).toMatchObject({ ok: true, summary: '' });
    expect(result).not.toHaveProperty('handoff');
    const text = s.text(s.timeline()[0]!)!;
    expect(text).toContain('For notes:\nAda: the lease ends in May (notes/lease).');
    expect(text).toContain('The memory store refused the words of this Review\'s record');
    expect([timelineNeedsNotes(text), s.git('log', '-p').includes(TOKEN)]).toEqual([true, false]);
  });

  test('both are refused: a page of the Host\'s own, open', async () => {
    const s = scene({ refuse: secret });
    const reply = final({ handoff: `Decided: ${TOKEN}.`, for_notes: `Ada gave ${TOKEN}.` });
    const { result } = await s.run('context-full', [reply, reply]);
    expect(result).toMatchObject({ ok: true, summary: '' });
    expect(s.text(s.timeline()[0]!)).not.toContain(TOKEN);
    expect(timelineFoldState(s.text(s.timeline()[0]!)!)).toBe('unfolded');
  });

  test('a page left out of the plan puts the refused words there: the clean record does not go with them', async () => {
    const s = scene({ refuse: secret });
    const plan = json({ action: 'plan', summary: 'Keys.', candidates: [], handoff: 'Decided: Boris has the key.',
      updates: [{ path: 'notes/keys', mode: 'create', content: page(`Ada gave ${TOKEN}.`) }] });
    const { result } = await s.run('context-full', [plan, plan]);
    expect(result).toMatchObject({ ok: true, handoff: 'Decided: Boris has the key.' });
    expect(s.text(s.timeline()[0]!)).toContain('Decided: Boris has the key.');
  });
});

describe('step 2 of an Idle Review', () => {
  const tidy = { idleReview: { maxPlanUpdates: 8, fold: true } as never, tidy: { tasks: { listed: [], text: '' } as never } };
  const FACT = 'Ada, 16 December: we meet on Thursdays, not Tuesdays (notes/meetings).';
  const carry = (id: string, folded: string[] = [id]) => json({ action: 'plan', summary: 'Carried.', candidates: [], folded, updates: [
    { path: 'notes/meetings', mode: 'create', content: page(`Thursdays.\n\nSource: [record](/${id}.md)`) },
    { path: 'notes/index', mode: 'create', content: page('[Meetings](/notes/meetings.md)') }] });

  test('a record of any length is read whole and folded: "for_notes" is never cut', async () => {
    const s = scene();
    await s.run('context-full', [final({ handoff: 'Decided.', for_notes: `${FACT}\n`.repeat(600) })]);
    const [id] = s.timeline();
    expect(s.text(id!)!.length).toBeGreaterThan(32_000);
    const { result } = await s.run('quiet', [lookup(['meeting day'], [id!]), carry(id!), carry(id!)], { timelineFile: undefined }, tidy);
    expect(result).toMatchObject({ ok: true, confirmedWrites: { timelineFolded: 1 } });
  });

  test('a record there is no room to read whole, in a recipe that reads less of a page: the refusal does not ask to read it again, and the rest of the plan is written', async () => {
    const s = scene();
    Object.assign(s.coordinator.config.readBeforeWrite, { maxShowChars: 8000 });
    await s.run('context-full', [final({ handoff: 'Decided.', for_notes: `${FACT}\n`.repeat(600) })]);
    const [id] = s.timeline();
    const { result, said } = await s.run('quiet', [lookup(['meeting day'], [id!]), carry(id!), carry(id!, [])], { timelineFile: undefined }, { ...tidy,
      ceiling: { ok: true, ceilingTokens: 20_000, configuredLimitTokens: 20_000, overrideActive: false } as never,
      estimateRequestTokens: (request) => JSON.stringify(request).length / 2 } );
    expect(said[2]).toContain(`"folded" lists ${id}, and "shows" returned only its beginning`);
    expect(said[2]).not.toContain('read it with "shows" first');
    expect(result).toMatchObject({ ok: true, confirmedWrites: { notesCreated: 2 } });
  });

  test('a long record whose links a move of the same plan rewrites is folded as it is then', async () => {
    const s = scene({ pages: { 'notes/old': page('Rooms.') } });
    await s.run('context-full', [final({ handoff: 'Decided.', for_notes: `${FACT} See /notes/old.md\n`.repeat(600) })]);
    const id = s.timeline()[0]!;
    const memory = s.coordinator.reviewMemory!;
    const open = memory.openPlan!.bind(memory);
    const moveBases = async (path: string, base: string, to: string) => ({ [path]: base, [to]: 'absent', [id]: s.sha(id) });
    Object.assign(memory, { takesMove: async () => true, moveBases, move: async () => {}, async openPlan(...args: Parameters<typeof open>) {
      const plan = await open(...args);
      let record: string | undefined;
      const { version, write } = plan;
      return Object.assign(plan, { moveBases,
        move: async () => { record = s.text(id)!.replaceAll('/notes/old.md', '/notes/rooms.md'); return true; },
        version: (one: string) => (one === id && record !== undefined ? digest(record) : version(one)),
        show: async (_id: string, { maxChars }: { maxChars: number }) =>
          ({ id, exists: true, content: record!.slice(0, maxChars), sha256: digest(record!), truncated: record!.length > maxChars }),
        write: (one: string, content: string, base: string, ...rest: never[]) => {
          if (one === id) expect(base).toBe(digest(record!));
          return (write as (...a: unknown[]) => Promise<boolean>)(one, content, one === id ? s.sha(id) : base, ...rest);
        },
      });
    } });
    const plan = JSON.parse(carry(id)) as { updates: unknown[] };
    plan.updates.push({ path: 'notes/old', mode: 'move', destination: 'notes/rooms', baseSha256: s.sha('notes/old') });
    const { result } = await s.run('quiet', [lookup(['meeting day'], [id, 'notes/old', 'notes/rooms']), json(plan)], { timelineFile: undefined }, tidy);
    expect(result).toMatchObject({ ok: true, confirmedWrites: { timelineFolded: 1, notesMoved: 1 } });
    expect(s.text(id)).toContain('/notes/rooms.md');
  });

  test('a page over its size is not also listed as past its date: a split keeps that line, so nobody could do both', () => {
    const listing = { concepts: [{ id: 'notes/big', title: 'Big', bytes: 9_000 }, { id: 'notes/small', title: 'Small', bytes: 100 }] };
    const head = () => '---\ntype: Memory\nexpires: 2026-01-01\n---\n';
    const plan = planIdleFoldTasks(listing, head, 6_000, undefined, { now: Date.parse('2026-12-26') });
    expect([plan.listed, plan.expired]).toEqual([['notes/big'], ['notes/small']]);
    // A store that cannot split may not change it at all: no paid pass for it.
    expect(hasIdleWork(planIdleFoldTasks({ concepts: listing.concepts.slice(0, 1) }, head, 6_000, undefined, { now: Date.parse('2026-12-26') }), false)).toBe(false);
  });
});

test('a core that somebody committed is taken also while a turn is held for its Review, but not once its window is to open', async () => {
  const w = provision(realpathSync(mkdtempSync(join(tmpdir(), 'bm-merged-'))));
  const h = await startHost(w);
  try {
    const inner = h.strategy as unknown as { state: Record<string, unknown> };
    const held = { boundary: 0, attempts: 0, actualTokens: 90, capTokens: 80, limitTokens: 100, startedAt: new Date().toISOString() };
    writeFileSync(join(w.bundle, 'core/standing.md'), corePage('Words of the owner.'));
    w.git('commit', '-qam', 'owner');
    inner.state = { ...inner.state, v1Pressure: { ...held, moveThrough: 0 } };
    await h.look();
    expect(h.strategy.getState().pendingGeneration).toBeNull();
    expect(() => h.coordinator.confirmedDiskCore()).toThrow('Memory pack unavailable');
    inner.state = { ...inner.state, v1Pressure: held };
    await h.look();
    expect(h.strategy.getState().pendingGeneration).toMatchObject({ gitCommit: w.head() });
    expect(h.coordinator.confirmedDiskCore().text).toContain('Words of the owner.');
  } finally {
    await h.stop();
    rmSync(w.root, { recursive: true, force: true });
  }
}, 60_000);

test('a record recovered before the window opens: the window opens with it', async () => {
  const messages = (request: { messages: unknown }) => JSON.stringify(request.messages);
  const { h, clock } = await clockedHost();
  await h.turn('OLD: ' + prose(52_000));
  h.scripted.reviews.push(noChange());
  h.scripted.late.push(reply({ handoff: 'Decided: RECOVERED-ONE.' }));
  await h.tick(3);
  clock.now += 61_000;
  await h.tick(2);
  const next = messages(await h.turn('NEXT: hi.'));
  expect(next).not.toContain('OLD: ');
  expect(next).toContain('RECOVERED-ONE');
  // reviewed with it before it, once
  await h.turn('MORE: ' + prose(52_000));
  h.scripted.reviews.push(noChange('Decided: TWO.'));
  await h.tick(2);
  expect(messages(h.requests('review').at(-1)!).split('RECOVERED-ONE').length).toBe(2);
}, 60_000);
