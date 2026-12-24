// Two witnesses of the Idle split of an oversized note (nativeReview.maxNoteBytes with v1IdleReview.fold) end to end: real Host,
// Chronicle, native Review runner, OKFy's MCP adapter over private stdio and Git (fixtures/publication-world.ts); only the model
// and the moment of the loss are scripted. Runs only with OKFY_PUBLICATION_PYTHON (see there). All data is fictional.
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { noteBytes } from '../extensions/bundle-memory/note-size.js';
import { doc, HAS_OKFY, HostLost, lines, makeWorld, type Host, type Seen, type World } from './fixtures/publication-world.js';

const PAGE = 'notes/harbor';
const TIDES = 'notes/harbor-tides';
/** A made-up word that the bundle holds in one line only, one that the split moves. */
const FACT = 'quillfennel';
const KEPT = ['# Harbor', 'The fictional harbor master is Ada Quill, who keeps the [tea page](tea.md).',
  ...Array.from({ length: 24 }, (_, n) => `Fictional berth record ${n + 1}: the skiff lies at post ${n + 3}.`)];
const MOVED = ['## Tides', 'High water at Pier Seven is at 06:10, per the [tide table](https://example.invalid/tides#am).',
  `The ${FACT} buoy marks the shallow channel, as [standing](../core/standing.md) says.`,
  ...Array.from({ length: 24 }, (_, n) => `Fictional tide record ${n + 1}: the water stood at ${n + 3} marks.`)];
const BEFORE_BODY = [...KEPT, '', ...MOVED].join('\n');
const KEPT_BODY = [...KEPT, '', 'Tides are on [their own page](harbor-tides.md).'].join('\n');
const BEFORE = doc('harbor', BEFORE_BODY);
const AFTER = doc('harbor', KEPT_BODY);
const NEW_PAGE = doc('harbor-tides', MOVED.join('\n'));
/** Both halves fit, also with the frontmatter the Host adds when it publishes them; the page as it is does not. */
const LIMIT = 2_400;
const SPLIT = [{ path: PAGE, content: AFTER }, { path: TIDES, content: NEW_PAGE }];

type Observed = Seen & { oversized: string[]; entries: Array<{ kind: string }> };

let w: World;
beforeEach(() => {
  if (!HAS_OKFY) return;
  w = makeWorld();
  const plan = w.read('meta/extraction-plan.md');
  if (!/^- timeline$/m.test(plan)) {
    const declared = plan.replace(/^types:\n/m, 'types:\n- timeline\n');
    expect(declared).not.toBe(plan);
    writeFileSync(join(w.bundle, 'meta/extraction-plan.md'), declared);
  }
  w.seed({ 'core/standing': 'The fictional crew meets on Tuesdays.', 'notes/tea': 'Fictional tea.',
    'notes/crew': 'The fictional crew reads the [harbor page](harbor.md).', [PAGE]: BEFORE_BODY });
  w.env.PUBLICATION_HOST_NATIVE = JSON.stringify({ v1Timeline: true, v1TimelineFiles: true, maxNoteBytes: LIMIT,
    v1IdleReview: { maxPlanUpdates: 8, fold: true } });
  expect(w.read(`${PAGE}.md`)).toBe(BEFORE);
  expect(Buffer.byteLength(BEFORE)).toBeGreaterThan(LIMIT);
});
afterEach(async () => { if (HAS_OKFY) await w.end(); });

/** OKFy's own search and link graph, asked by another OKFy client over the bundle. */
async function okfy(name: string, args: object) {
  const client = await w.client();
  const answer = await client.call(name, args);
  await client.end();
  expect(answer.error).toBeUndefined();
  return answer;
}
const found = async () => {
  const answer = await okfy('okfy_query', { text: FACT, expand: false, passages: true });
  console.log(`okfy_query ${FACT}: ${JSON.stringify(answer)}`);
  return (answer.results as Array<{ id: string }>).map(r => r.id);
};
const bodyLines = (text: string) => text.slice(text.indexOf('\n---\n') + 5).split('\n').filter(line => line.trim() !== '');
const calls = (name: string) => w.calls().filter(call => call === name).length;
/** Every file below `dir`. */
const tree = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? tree(join(dir, e.name)) : [join(dir, e.name)]);

const bodyOf = (text: string) => text.slice(text.indexOf('\n---\n') + 5);
const frontOf = (text: string) => text.slice(4, text.indexOf('\n---\n')).split('\n');
/** A published page holds the planned body byte for byte and the planned frontmatter lines; the Host adds keys of its own. */
function holds(actual: string, planned: string) {
  expect(bodyOf(actual)).toBe(bodyOf(planned));
  for (const line of frontOf(planned)) expect(frontOf(actual)).toContain(line);
}

/** The bundle after a published split: one commit of one plan since `from`, nothing lost, links resolving, the fact on the new page. */
async function splitOnce(from: string) {
  const ops = w.operations(from);
  expect(ops).toHaveLength(1);
  expect(ops[0]).toMatch(/^[0-9a-f-]{36}$/);
  const changed = lines(w.git('diff-tree', '-r', '--name-status', from, 'master'));
  console.log(`one plan commit ${w.tip()} (parent ${w.git('rev-parse', 'master^')}), operation ${ops[0]}:\n${changed.join('\n')}`);
  expect(w.git('rev-parse', 'master^')).toBe(from);
  expect(changed).toContain(`M\t${PAGE}.md`);
  expect(changed).toContain(`A\t${TIDES}.md`);
  expect(changed.filter(c => c.includes('\tnotes/') && !c.includes('\tnotes/timeline/'))).toHaveLength(2);
  const [reduced, added] = [w.read(`${PAGE}.md`), w.read(`${TIDES}.md`)];
  holds(reduced, AFTER);
  holds(added, NEW_PAGE);
  expect([`${w.git('show', `master:${PAGE}.md`)}\n`, `${w.git('show', `master:${TIDES}.md`)}\n`]).toEqual([reduced, added]);
  expect(w.git('status', '--porcelain')).toBe('');
  const size = (text: string) => Buffer.byteLength(text);
  console.log(`bytes: original ${size(BEFORE)}, limit ${LIMIT}, reduced planned ${size(AFTER)} / on disk ${size(reduced)}, new planned ${size(NEW_PAGE)} / on disk ${size(added)}`);
  expect(size(reduced)).toBeLessThan(size(BEFORE));
  for (const text of [reduced, added]) expect(size(text)).toBeLessThanOrEqual(LIMIT);
  // Each body line of the old page is on exactly one of the two, once.
  const both = [...bodyLines(reduced), ...bodyLines(added)];
  for (const line of bodyLines(BEFORE)) expect(both.filter(l => l === line)).toHaveLength(1);
  // Each relative link of the pages involved names a file that is there.
  for (const id of [PAGE, TIDES, 'notes/crew']) {
    for (const [, target] of w.read(`${id}.md`).matchAll(/\]\(([^)#]+)[^)]*\)/g)) {
      if (!/^[a-z]+:/.test(target!)) expect(w.exists(posix.join(dirname(id), target!))).toBe(true);
    }
  }
  const [page, moved] = [await okfy('okfy_links', { concept_id: PAGE }), await okfy('okfy_links', { concept_id: TIDES })];
  console.log(`okfy_links: ${JSON.stringify({ [PAGE]: page, [TIDES]: moved })}`);
  expect(JSON.stringify(page)).toContain(TIDES);
  expect(JSON.stringify(page)).toContain('notes/tea');
  expect(JSON.stringify(page)).toContain('notes/crew');
  expect(JSON.stringify(moved)).toContain('core/standing');
  expect(await found()).toEqual([TIDES]);
  w.git('fsck', '--no-dangling');
  return ops[0]!;
}

describe.skipIf(!HAS_OKFY)('Idle split of an oversized note, real Host, Chronicle, OKFy MCP and Git', () => {
  test('the Idle Review is given the page as oversized and publishes its split as one plan commit', async () => {
    const host = await w.startHost({ idle: true });
    expect(await found()).toEqual([PAGE]);
    const from = w.tip();
    const seen = await w.review(host, 'harbor', SPLIT) as Observed;
    console.log(`task list: ${JSON.stringify(seen.oversized)}; outcomes ${JSON.stringify(seen.outcomes)}; publication calls ${JSON.stringify(w.calls())}`);
    expect(seen.oversized).toEqual([`- ${PAGE}: ${Buffer.byteLength(BEFORE)} bytes`]);
    expect(seen).toMatchObject({ outcomes: ['credited'], stop: null, planHeld: false, outstanding: 0, fault: null, reviewed: seen.last });
    expect([calls('begin'), calls('publish')]).toEqual([1, 1]);
    const op = await splitOnce(from);
    expect(seen.attempts.map(a => a.operationId)).toEqual([op]);
    await host.stop();
  }, 180_000);

  test('at a limit between the planned and the stored sizes, the next pass lists neither split page', async () => {
    const limit = 1_600;
    w.env.PUBLICATION_HOST_NATIVE = JSON.stringify({ ...JSON.parse(w.env.PUBLICATION_HOST_NATIVE!), maxNoteBytes: limit });
    const host = await w.startHost({ idle: true });
    let seen = await w.review(host, 'harbor', SPLIT) as Observed;
    expect(seen).toMatchObject({ outcomes: ['credited'], stop: null, planHeld: false });
    const stored = [w.read(`${PAGE}.md`), w.read(`${TIDES}.md`)].map(text => Buffer.byteLength(text));
    console.log(`limit ${limit}: planned ${Buffer.byteLength(AFTER)} and ${Buffer.byteLength(NEW_PAGE)}, on disk ${stored}`);
    for (const planned of [AFTER, NEW_PAGE]) expect(Buffer.byteLength(planned)).toBeLessThanOrEqual(limit);
    for (const bytes of stored) expect(bytes).toBeGreaterThan(limit);
    seen = await w.review(host, 'again', []) as Observed;
    expect(seen).toMatchObject({ outcomes: ['credited', 'credited'], stop: null, planHeld: false });
    expect(seen.oversized).toEqual([`- ${PAGE}: ${Buffer.byteLength(BEFORE)} bytes`]);
    await host.stop();
  }, 180_000);

  test('the Host lost after the first staged step: nothing of the split, no credit, and after the restart it lands once', async () => {
    let host: Host = await w.startHost({ idle: true });
    const ready = host.ready as Observed;
    const from = w.tip();
    const before = w.state();
    const index = w.git('ls-files', '-s');
    w.arm('step-1', 'host', host.pid);
    await host.arm(SPLIT);
    await host.say('harbor').catch(error => { if (!(error instanceof HostLost)) throw error; });
    expect(await w.hit(60_000)).toBe(true);
    console.log(`Host exit status ${await host.exited}; publication calls until then ${JSON.stringify(w.calls())}`);
    expect([calls('begin'), calls('publish')]).toEqual([1, 0]);

    // What is on disk with no Host running.
    const untouched = () => {
      expect(w.state()).toEqual(before);
      expect(w.tip()).toBe(from);
      expect(w.git('ls-files', '-s')).toBe(index);
      expect(w.git('status', '--porcelain')).toBe('');
      expect(w.git('for-each-ref', 'refs/okfy/epoch')).toBe('');
      expect(w.read(`${PAGE}.md`)).toBe(BEFORE);
      expect(w.exists(`${TIDES}.md`)).toBe(false);
    };
    untouched();
    // The first step, and only it, was staged in OKFy's private scratch clone.
    const staged = tree(w.scratch).filter(f => /\/notes\/harbor[a-z-]*\.md$/.test(f));
    console.log(`scratch notes after the loss: ${JSON.stringify(staged.map(f => [f.slice(w.scratch.length), bodyOf(readFileSync(f, 'utf8')) === bodyOf(AFTER) ? 'reduced' : bodyOf(readFileSync(f, 'utf8')) === bodyOf(BEFORE) ? 'original' : 'other']))}`);
    expect(staged).toHaveLength(1);
    holds(readFileSync(staged[0]!, 'utf8'), AFTER);

    host = await w.startHost({ idle: true });
    expect(host.ready.reviews).toBe(0);
    let seen = await host.settled() as Observed;
    console.log(`restarted: ${JSON.stringify({ outcomes: seen.outcomes, reviews: seen.reviews, reviewed: seen.reviewed, before: ready.reviewed, gaps: seen.gaps, attempts: seen.attempts, entries: seen.entries })}`);
    expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, fault: null, paused: false, reviews: 0, outcomes: [],
      reviewed: ready.reviewed, gaps: [] });
    expect(seen.entries.filter(e => e.kind === 'credited')).toEqual([]);
    // No publication attempt was stored: that happens when the whole plan is staged and announced.
    expect(seen.attempts).toEqual([]);
    const held = host.ready as Observed & { plan: unknown[] };
    console.log(`plan record at the new start ${JSON.stringify(held.plan)}, after settling ${JSON.stringify((seen as Observed & { plan: unknown[] }).plan)}; notices ${JSON.stringify(seen.notices)}; scratch clones ${JSON.stringify(w.clones())}`);
    expect((seen as Observed & { plan: unknown[] }).plan).toEqual([]);
    // The new start's one other plan is the client's clearing of the clone the lost process left: opened and discarded, never published.
    console.log(`publication calls after the restart ${JSON.stringify(w.calls())}`);
    expect([calls('begin'), calls('discard'), calls('publish')]).toEqual([2, 1, 0]);
    expect(w.clones()).toEqual([]);
    untouched();

    // The same split by the next pass: it lands once, under an operation of its own.
    seen = await w.review(host, 'again', SPLIT) as Observed;
    console.log(`next pass: outcomes ${JSON.stringify(seen.outcomes)}; publication calls in all ${JSON.stringify(w.calls())}`);
    expect(seen).toMatchObject({ outcomes: ['credited'], stop: null, planHeld: false, outstanding: 0, gaps: [], reviewed: seen.last });
    expect([calls('begin'), calls('discard'), calls('publish')]).toEqual([3, 1, 1]);
    const op = await splitOnce(from);
    expect(seen.attempts.map(a => a.operationId)).toEqual([op]);
    // One published operation in all of the repository's history: nothing of the lost plan was sent again.
    expect(lines(w.git('log', '--all', '--format=%(trailers:key=Okfy-Operation,valueonly)')).filter(Boolean)).toEqual([op]);
    await host.stop();
  }, 180_000);

  test('a split that fits only without the fields OKFy adds is not listed again, and its page can still be written', async () => {
    // Multibyte text, and body lines that look like the added fields: all of it is the pages' own.
    const extra = (name: string) => [`Fictional café — naïve 🦆 ${name} ledger.`, 'okf_id: 00000000-0000-4000-8000-000000000000',
      'generated:', '  by: memory-review/1', 'evidence:'];
    const moved = [...MOVED, ...extra('tide')];
    const before = [...KEPT, ...extra('berth'), '', ...moved].join('\n');
    const after = doc('harbor', [...KEPT, ...extra('berth'), '', 'Tides are on [their own page](harbor-tides.md).'].join('\n'));
    const added = doc('harbor-tides', moved.join('\n'));
    const limit = Math.max(Buffer.byteLength(after), Buffer.byteLength(added)) + 8;
    // The control: its own text is over the limit.
    const reef = 'notes/reef';
    w.seed({ [PAGE]: before, [reef]: Array.from({ length: 60 }, (_, n) => `Fictional reef record ${n + 1}: 🪸 ${extra('reef')[1]}`).join('\n') });
    w.env.PUBLICATION_HOST_NATIVE = JSON.stringify({ ...JSON.parse(w.env.PUBLICATION_HOST_NATIVE!), maxNoteBytes: limit });
    const listed = (id: string) => `- ${id}: ${Buffer.byteLength(w.read(`${id}.md`))} bytes`;
    const first = [listed(PAGE), listed(reef)].sort();

    const host = await w.startHost({ idle: true });
    let seen = await w.review(host, 'harbor', [{ path: PAGE, content: after }, { path: TIDES, content: added }]) as Observed;
    expect(seen).toMatchObject({ outcomes: ['credited'], stop: null, planHeld: false });
    expect([...seen.oversized].sort()).toEqual(first);
    const stored = [w.read(`${PAGE}.md`), w.read(`${TIDES}.md`)];
    holds(stored[0]!, after);
    holds(stored[1]!, added);
    console.log(`near limit ${limit}: planned ${Buffer.byteLength(after)} and ${Buffer.byteLength(added)}, on disk ${stored.map(t => Buffer.byteLength(t))}`);
    for (const text of stored) expect(Buffer.byteLength(text)).toBeGreaterThan(limit);

    // The next pass writes a split page back as it is stored, added fields and all, and says why the control stays.
    const changed = stored[1]!.replace('06:10', '06:20');
    await host.send('arm', { updates: [{ path: TIDES, content: changed }], skipped: { page: reef, reason: 'Synthetic control.' } });
    await host.say('again');
    await host.reviewed(2);
    seen = await host.settled() as Observed;
    console.log(`next pass: outcomes ${JSON.stringify(seen.outcomes)}; listed over both passes ${JSON.stringify(seen.oversized)}`);
    // Each line once: a second list naming a split page would have added a line.
    expect([...seen.oversized].sort()).toEqual(first);
    expect(seen).toMatchObject({ outcomes: ['credited', 'credited'], stop: null, planHeld: false });
    expect(bodyOf(w.read(`${TIDES}.md`))).toBe(bodyOf(changed));
    await host.stop();
  }, 180_000);

  test('a long description that OKFy folds over lines does not make the added fields count', async () => {
    // Plain one-line descriptions as planned; the fold puts a quote or a link at the start of the second stored line.
    const described = (name: string, then: string, body: string) =>
      doc(name, body).replace('description: Synthetic.', `description: ${`Fictional ${name} chart `.padEnd(70, 'x')} ${then} and no one else.`);
    const moved = MOVED.join('\n');
    const after = described('harbor', "'Pier Seven' by night", KEPT_BODY);
    const added = described('harbor-tides', '[Pier Seven](tea.md) by day', moved);
    const limit = Math.max(Buffer.byteLength(after), Buffer.byteLength(added)) + 90;
    // The control: its own text is over the limit, under a folded description too.
    const reef = 'notes/reef';
    w.seed({ [reef]: 'Fictional reef.' });
    writeFileSync(join(w.bundle, `${reef}.md`), described('reef', "'Pier Seven' at dusk",
      Array.from({ length: 80 }, (_, n) => `Fictional reef record ${n + 1}: 🪸 coral.`).join('\n')));
    w.git('commit', '--no-verify', '-qam', 'Synthetic reef');
    w.env.PUBLICATION_HOST_NATIVE = JSON.stringify({ ...JSON.parse(w.env.PUBLICATION_HOST_NATIVE!), maxNoteBytes: limit });
    const listed = (id: string) => `- ${id}: ${noteBytes(w.read(`${id}.md`))} bytes`;
    const first = [`- ${PAGE}: ${Buffer.byteLength(BEFORE)} bytes`, listed(reef)].sort();

    const host = await w.startHost({ idle: true });
    let seen = await w.review(host, 'harbor', [{ path: PAGE, content: after }, { path: TIDES, content: added }]) as Observed;
    expect(seen).toMatchObject({ outcomes: ['credited'], stop: null, planHeld: false });
    expect([...seen.oversized].sort()).toEqual(first);
    const stored = [w.read(`${PAGE}.md`), w.read(`${TIDES}.md`)];
    expect(stored[0]).toMatch(/^description: .*\n  'Pier Seven' by night/m);
    expect(stored[1]).toMatch(/^description: .*\n  \[Pier Seven\]\(tea\.md\) by day/m);
    console.log(`folded, limit ${limit}: planned ${[after, added].map(t => Buffer.byteLength(t))}, on disk ${stored.map(t => Buffer.byteLength(t))}, ` +
      `counted ${stored.map(noteBytes)}`);
    for (const text of stored) expect(Buffer.byteLength(text)).toBeGreaterThan(limit);
    // Counted: the planned page and the 2 bytes of its one fold.
    expect(stored.map(noteBytes)).toEqual([after, added].map(t => Buffer.byteLength(t) + 2));

    const changed = stored[1]!.replace('06:10', '06:20');
    await host.send('arm', { updates: [{ path: TIDES, content: changed }], skipped: { page: reef, reason: 'Synthetic control.' } });
    await host.say('again');
    await host.reviewed(2);
    seen = await host.settled() as Observed;
    console.log(`next pass: listed over both passes ${JSON.stringify(seen.oversized)}`);
    // The next list names the control again and neither split page: each line once.
    expect([...seen.oversized].sort()).toEqual(first);
    expect(seen).toMatchObject({ outcomes: ['credited', 'credited'], stop: null, planHeld: false });
    expect(bodyOf(w.read(`${TIDES}.md`))).toBe(bodyOf(changed));
    await host.stop();
  }, 180_000);
});
