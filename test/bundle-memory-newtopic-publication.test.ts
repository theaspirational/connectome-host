// /newtopic over a memory in Git (gitPublication): a Host that ends between the writes of its Review and their credit, and writes that
// are stopped. A real framework, Chronicle store and Git bundle, a scripted provider and OKFy child (fixtures/publication-pressure-host.ts).
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { boot, dispose, git, okfy, page, passes, provision, reviews, settles, until, type Host } from './fixtures/publication-pressure-host.js';

const FILES = { v1TimelineFiles: true, v1Handoff: true, v1LatestTimelineEntry: true, v1CarryTurnsPercent: 10 };
const writes = (h: Host, record: string, ...ids: string[]) => h.adapter.plans.push(
  JSON.stringify({ action: 'lookup', queries: [{ text: 'meetings' }], shows: ids }),
  JSON.stringify({ action: 'plan', summary: `Summary of ${record}`, candidates: ['a fact'], handoff: record,
    updates: ids.map(path => ({ path, mode: 'create', baseSha256: 'absent', content: page(`Fictional ${path}.`) })) }));
const quiet = async (h: Host) => { await passes(); await until(() => h.fw.getHostModeStatus().activeTurns === 0, 'nothing runs'); };
const last = (h: Host) => JSON.stringify(h.adapter.ordinary.at(-1)!.messages);
const talk = async (h: Host) => { for (const mark of ['ONE', 'TWO', 'THREE']) await h.say(`${mark}: a question.`); };
/** The command's words, as the Host stores them. */
const words = (h: Host, text: string) => ({ words: text, store: () => { const id = h.cm.addMessage('Context Manager', [{ type: 'text', text: `[Topic Transition]\n\n${text}` }], { ownRowOf: 'Synthetic', audience: ['Synthetic'] } as never);
  if (h.cm.windowMode() === 'presented') h.cm.presentRows([id]); } });

beforeEach(() => provision(true));
afterEach(dispose);

test('its writes and its record are in Git, and what was written is told', async () => {
  const h = await boot(FILES);
  await talk(h);
  writes(h, 'RECORD-ONE', 'notes/a', 'core/added');
  expect(await h.coordinator.endTopic!({})).toEqual({ lines: ['The old topic is in memory (new notes: 1, new core pages: 1).',
    'The new window opens with the next message: with the Timeline record of the old topic, and without the last messages of the old topic.'] });
  expect(git(['log', '-1', '--format=%s', 'main'])).toContain('manual');
  await h.say('FOUR: something else.');
  expect([last(h).includes('RECORD-ONE'), last(h).includes('THREE: ')]).toEqual([true, false]);
}, 60_000);

for (const command of [true, false]) {
  test(`the Host and OKFy end between the writes and the credit: ${command ? 'the next start ends the topic all the same' : 'without the command the last turns are kept'}`, async () => {
    let h = await boot(FILES);
    await talk(h);
    okfy.locked = true;
    okfy.faults = ['after-refs'];
    writes(h, 'RECORD-ONE', 'notes/a');
    if (command) {
      const end = await h.coordinator.endTopic!(words(h, 'WORDS of the command'));
      expect(end.failed).toBe('it is not known yet whether the last writes of a Memory Review reached the memory. The Host finds that out by itself.');
      expect(end.lines[0]).toBe('Nothing is lost: the conversation goes on in the same window, and your words are in it.');
    } else expect(await reviews(h)).toMatchObject({ ok: false, writeOutcome: 'unknown' });
    await h.stop();

    h = await boot(FILES);
    await settles(h);
    await quiet(h);
    expect([h.credited().length, h.gaps(), h.held()]).toEqual([1, [], false]);
    expect(h.strategy.getState().v1NewTopic).toBeUndefined();
    await h.say('FOUR: something else.');
    expect([last(h).includes('RECORD-ONE'), last(h).includes('THREE: '), last(h).includes('WORDS of the command'), okfy.writes]).toEqual([true, !command, command, 1]);
    expect(JSON.stringify(h.cm.getAllMessages())).toContain('THREE: ');
  }, 60_000);
}

test('while writes are stopped it says so and pays for no Review; afterwards it works', async () => {
  const h = await boot(FILES);
  await talk(h);
  okfy.locked = true;
  okfy.faults = ['before-refs'];
  writes(h, 'RECORD-ONE', 'notes/a');
  expect(await reviews(h)).toMatchObject({ ok: false });
  const rounds = h.adapter.reviews;
  const end = await h.coordinator.endTopic!(words(h, 'WORDS of the command'));
  expect(end.failed).toStartWith('it is not known yet whether the last writes');
  expect(end.lines[0]).toContain('and your words are in it');
  expect(end.lines[1]).toStartWith('Run /newtopic again');
  expect(h.adapter.reviews).toBe(rounds);
  await settles(h);
  await quiet(h);
  h.adapter.plans.length = 0;
  writes(h, 'RECORD-TWO', 'notes/b');
  expect((await h.coordinator.endTopic!({})).failed).toBeUndefined();
  await h.say('FOUR: something else.');
  expect([last(h).includes('RECORD-TWO'), last(h).includes('THREE: ')]).toEqual([true, false]);
}, 60_000);

test('while a turn is alive it only waits: the memory is not looked at again and again', async () => {
  const h = await boot(FILES);
  await talk(h);
  let alive = true;
  let looks = 0;
  const { isTurnActiveOrParked } = h.coordinator;
  h.coordinator.isTurnActiveOrParked = () => alive || isTurnActiveOrParked.call(h.coordinator);
  const inner = h.strategy as unknown as { releasePublications(): Promise<void> };
  const release = inner.releasePublications.bind(h.strategy);
  inner.releasePublications = () => { looks++; return release(); };
  writes(h, 'RECORD-ONE', 'notes/a');
  const end = h.coordinator.endTopic!({});
  await Bun.sleep(400);
  expect(looks).toBe(0);
  alive = false;
  expect((await end).failed).toBeUndefined();
  expect(looks).toBeLessThan(5);
}, 60_000);
