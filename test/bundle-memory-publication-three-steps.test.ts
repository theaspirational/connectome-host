// A4.6: one Review plan of three steps that rest on each other, interrupted after each step and at each point of its publication.
//
//   1. notes/harbor, which links to notes/tea, gets a new text that still links there;
//   2. notes/tea moves to notes/chai, which rewrites the link in notes/harbor: a second change of that page in one plan;
//   3. core/standing gets a new text.
//
// Whatever happens, the bundle and the Host's memory are the old ones whole or the new ones whole. Only an idle Review may
// move a note, so the Hosts that plan it run with the product's early start. Real Host, AF with its own timer, Chronicle,
// OKFy's MCP adapter and Git (fixtures/publication-world.ts); only the model and the moment of a fault are scripted.
//
// Runs only with OKFY_PUBLICATION_PYTHON (see there). All data is fictional. No provider, network or credentials.
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HAS_OKFY, HostLost, LEDGER, MAINTENANCE_MS, confirmed, doc, heldCodes, isHeld, lines, makeWorld, reopens,
  type Act, type Host, type Point, type Seen, type World,
} from './fixtures/publication-world.js';

let w: World;
beforeEach(() => {
  if (!HAS_OKFY) return;
  w = makeWorld();
  w.seed({ 'core/standing': 'The fictional crew meets on Tuesdays.', 'notes/harbor': 'An old harbor, see [tea](/notes/tea.md).', 'notes/tea': 'Fictional tea.',
    'notes/first': 'First.', 'notes/plain': 'Plain.', 'notes/draft': 'Draft.', 'notes/own': 'Own.' });
});
afterEach(async () => { if (HAS_OKFY) await w.end(); });

const HARBOR = 'A new harbor, see [tea](/notes/tea.md).';
const THREE = [{ path: 'notes/harbor', content: doc('harbor', HARBOR) }, { path: 'notes/tea', destination: 'notes/chai' },
  { path: 'core/standing', content: doc('standing', 'The fictional crew meets on Wednesdays.') }];
const PAGES = ['core/standing.md', 'notes/chai.md', 'notes/harbor.md', 'notes/tea.md'];
const change = (name: string, body: string) => [{ path: `notes/${name}`, content: doc(name, body) }];

/** One credited Review, the owner's drafts beside it, and a proposal of somebody else. */
async function begun(host?: Host) {
  host ??= await w.startHost({ idle: true });
  const from = w.tip();
  const before = await w.review(host, 'first', change('first', 'Fictional first.'));
  expect(before).toMatchObject({ outcomes: ['credited'], stop: null, outstanding: 0, reviewed: before.last });
  w.append('notes/draft.md', 'A staged draft.\n');
  w.git('add', 'notes/draft.md');
  w.append('notes/own.md', 'An unstaged draft.\n');
  w.write('notes/loose', 'Never added.');
  const rows = [await w.propose('idea-one')];
  return { host, from, before, rows, were: w.state(), epoch: w.epoch(), calls: w.calls().length };
}
type Begun = Awaited<ReturnType<typeof begun>>;

/** The Review about `three`, in a Host that is to be lost in it. */
async function lost({ host }: Begun, at: Point, act: Act = 'host') {
  w.arm(at, act, host.pid);
  await host.arm(THREE);
  await expect(host.say('three').then(() => host.reviewed(2))).rejects.toBeInstanceOf(HostLost);
  await host.exited;
  expect(await w.hit()).toBe(true);
}

/** What is there beside the plan's own pages, the log and the ledger: byte for byte, staged or not. */
function others(state: Begun['were']) {
  const own = new Set([...PAGES, 'log.md', LEDGER]);
  return { head: state.head, index: state.index.filter(l => !own.has(l.split('\t')[1]!)), tree: state.tree.filter(l => !own.has(l.split('\t')[1]!)),
    files: Object.fromEntries(Object.entries(state.files).filter(([f]) => !own.has(f))) };
}

/** The old state, whole: every byte, the refs, the index. `rows`: proposals filed since. */
function old({ were, before }: Begun, seen: Seen, later: string[] = [], files = {}) {
  const now = w.state();
  expect(now).toEqual({ ...were, files: { ...were.files, ...files, [LEDGER]: were.files[LEDGER] + later.map(row => `${row}\n`).join('') } });
  expect(seen).toMatchObject({ reviewed: before.reviewed, gaps: [] });
  expect(confirmed(seen)).toEqual(confirmed(before));
}

/** The new state, whole, by one commit on the old one; what the commit says is live, staged and nowhere twice. */
function landed({ were, from, rows }: Begun, seen: Seen, later: string[] = [], files = {}, commit = w.tip()) {
  const show = (rel: string, rev = commit) => `${w.git('show', `${rev}:${rel}`)}\n`;
  const parent = were.refs.find(ref => ref.startsWith('refs/heads/master '))!.split(' ')[1]!;
  expect(w.git('rev-parse', `${commit}^@`)).toBe(parent);
  expect(lines(w.git('diff', '--no-renames', '--name-only', parent, commit))).toEqual([...PAGES.slice(0, 1), 'log.md', LEDGER, ...PAGES.slice(1)].sort());
  // Step 2 worked on what step 1 left, and the reader finds the page behind the link.
  expect(show('notes/harbor.md')).toContain('A new harbor, see [tea](/notes/chai.md).');
  expect(show('notes/chai.md')).toContain('Fictional tea.');
  expect(show('core/standing.md')).toContain('Wednesdays');
  expect(w.git('ls-tree', '--name-only', commit, 'notes/tea.md')).toBe('');
  if (commit !== w.tip()) return;
  expect(w.exists('notes/tea.md')).toBe(false);
  for (const page of PAGES.filter(p => p !== 'notes/tea.md')) expect(w.read(page)).toBe(show(page));
  expect(w.git('diff', '--cached', '--name-only')).toBe('notes/draft.md');
  const now = w.state();
  const rest = others(were);
  expect(others(now)).toEqual({ ...rest, files: { ...rest.files, ...files } });

  // The rows of the plan: the harbor page twice, each from the version the one before left; then the proposals, each once.
  const committed = show(LEDGER);
  expect(committed.startsWith(show(LEDGER, parent))).toBe(true);
  const added = lines(committed.slice(show(LEDGER, parent).length).trimEnd()).map(row => JSON.parse(row) as Record<string, any>);
  expect(added.map(row => row.target)).toEqual(['notes/harbor', ...added.slice(1, 4).map(row => row.target), 'core/standing']);
  expect(added.slice(1, 4).map(row => row.target).sort()).toEqual(['notes/chai', 'notes/harbor', 'notes/tea']);
  const operation = w.operations(from).at(-1)!;
  expect(added.map(row => row.receipt.id)).toEqual(Array(5).fill(operation));
  expect(new Set(added.map(row => row.receipt.request)).size).toBe(3);
  const [one, two] = added.filter(row => row.target === 'notes/harbor');
  expect(two!.base_sha256).toBe(one!.receipt.sha256);
  expect(w.read(LEDGER)).toBe(committed + [...rows, ...later].map(row => `${row}\n`).join(''));
  for (const row of [...rows, ...later]) expect(committed).not.toContain(row);
  expect(w.epoch()).toMatchObject({ outcome: 'published', commit, attempt: seen.attempts.at(-1)!.attempt });
  expect(seen.attempts.at(-1)).toMatchObject({ operationId: operation, withdrawn: false, intent: { version: 2, old: parent, new: commit, phase: 'settled', outcome: 'published' } });
}

/** An independent Review afterwards: credited once for its own write, with the rows of the lost one before it, unless that one was credited after all. */
async function goesOn(host: Host, world: Begun, seen: Seen, landedToo: boolean, later: string[] = []) {
  const [tip, count, was] = [w.tip(), seen.outcomes.length, w.state()];
  const credited = seen.reviewed > world.before.reviewed;
  seen = await w.review(host, 'plain', change('plain', 'Fictional plain.'));
  expect(seen.outcomes.slice(count)).toEqual(['credited']);
  expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, fault: null, gaps: [], reviewed: seen.last });
  expect(seen.reviewed).toBeGreaterThan(world.before.reviewed);
  expect(seen.asked.at(-1)!.filter(name => name !== 'notes/interruption')).toEqual(credited ? ['notes/plain'] : ['notes/three', 'notes/plain']);
  expect(w.git('rev-parse', `${w.tip()}^`)).toBe(tip);
  expect(lines(w.git('diff', '--name-only', tip, w.tip()))).toEqual(['log.md', LEDGER, 'notes/plain.md']);
  expect(w.read('notes/plain.md')).toContain('Fictional plain.');
  const now = w.state();
  for (const page of PAGES) expect(now.files[page]).toBe(was.files[page]!);
  // Every published operation once: the first Review's, the three steps' if they landed, this one's.
  const ops = w.operations(world.from).filter(op => op !== '');
  expect(ops).toHaveLength(landedToo ? 3 : 2);
  expect(ops).toEqual(seen.attempts.filter(a => a.intent?.outcome === 'published').map(a => a.operationId));
  const committed = `${w.git('show', `master:${LEDGER}`)}\n`;
  expect(w.read(LEDGER)).toBe(committed + [...world.rows, ...later].map(row => `${row}\n`).join(''));
  expect(w.clones()).toEqual([]);
  w.git('fsck', '--no-dangling');
  await host.stop();
  await reopens(w, seen);
}

const STEPS = ['step-1', 'step-2', 'step-3'] as const;
/** `intent`: OKFy's evidence is stored; without it nothing can have been published. */
const POINTS: Array<{ at: Point; intent: boolean; lands: boolean }> = [
  ...STEPS.map(at => ({ at, intent: false, lands: false })),
  { at: 'before-ready', intent: false, lands: false }, { at: 'after-ready', intent: false, lands: false },
  { at: 'after-intent', intent: true, lands: false }, { at: 'after-refs', intent: true, lands: true }, { at: 'page-forwarded', intent: true, lands: true },
  { at: 'files-forwarded', intent: true, lands: true }, { at: 'index-forwarded', intent: true, lands: true }, { at: 'after-outcome', intent: true, lands: true },
];

describe.skipIf(!HAS_OKFY)('three steps, lost', () => {
  for (const act of ['host', 'child'] as const) {
    for (const { at, intent, lands } of POINTS) {
      test(`${act === 'host' ? 'Host and OKFy' : 'OKFy alone'} ${at}: ${lands ? 'all three landed as one commit' : 'none of the three'}, no credit, and the next Review writes once`, async () => {
        const world = await begun();
        const { before, calls } = world;
        const attempts = at.startsWith('step-') || at === 'before-ready' ? 1 : 2;
        const later: string[] = [];
        let files = {};
        let host = world.host;
        let seen: Seen;
        if (act === 'host') {
          await lost(world, at);
          // Nothing is repaired by what others do meanwhile: a proposal is filed in front of files that are still old.
          later.push(await w.propose('idea-two'));
          files = Object.fromEntries(Object.entries(w.state().files).filter(([f]) => f.startsWith('proposals/')));
          host = await w.startHost();
          seen = await host.settled();
          expect(seen.reviews).toBe(0);
        } else {
          w.arm(at, 'child');
          await host.arm(THREE);
          await host.say('three');
          seen = await host.reviewed(2);
          expect(await w.hit()).toBe(true);
          expect(seen.outcomes[1]).toBe(intent ? 'write-unconfirmed' : 'write-refused');
          expect(seen.reviewed).toBe(before.reviewed);
          seen = await host.settled();
          expect(seen.outcomes).toHaveLength(2);
        }
        expect(seen).toMatchObject({ stop: null, planHeld: false, plan: [], outstanding: 0, fault: null, paused: false, reviewed: before.reviewed, gaps: [] });
        expect(seen.notices.join('\n')).not.toContain('writer-foreign');
        expect(seen.attempts).toHaveLength(attempts);
        // The settlement is OKFy's `recover` for the stored intent, by the Host itself and before any other Review; the plan is never sent again.
        // The clone the killed OKFy left is cleared by one empty plan of the Host, begun and discarded beside that: it publishes nothing.
        for (const end = Date.now() + 20_000; !w.calls().slice(calls).includes('discard') && Date.now() < end;) await Bun.sleep(20);
        const settling = w.calls().slice(calls);
        expect(settling.filter(call => call === 'begin' || call === 'discard')).toEqual(['begin', 'begin', 'discard']);
        expect(settling.filter(call => call === 'publish')).toHaveLength(at.startsWith('step-') ? 0 : 1);
        const recovers = settling.filter(call => call === 'recover').length;
        if (at === 'after-outcome') expect(recovers).toBe(0); // settled already, and stored as that
        else expect(recovers).toBe(intent ? 1 : 0);
        if (lands) {
          landed(world, seen, later, files);
          // The landed core is staged for the next rollover, from the frontier before. That is no credit.
          expect(seen.pending).toMatchObject({ gitCommit: w.tip(), reviewedThroughSequence: before.reviewed, provenance: [] });
        } else {
          old(world, seen, later, files);
          if (attempts === 2) expect(seen.attempts[1]).toMatchObject(intent ? { intent: { phase: 'fenced', outcome: 'not-published' } } : { withdrawn: true, because: 'lost', intent: null });
          expect(w.epoch()).toMatchObject(intent ? { outcome: 'not-published', commit: null, attempt: seen.attempts[1]!.attempt } : world.epoch);
        }
        await goesOn(host, world, seen, lands, later);
      }, 120_000);
    }
  }

  test('with no loss: the same plan is one commit, credited once and only when all of it is live', async () => {
    const world = await begun();
    w.arm('before-ready', 'wait');
    await world.host.arm(THREE);
    await world.host.say('three');
    expect(await w.hit()).toBe(true);
    // All three are staged and the commit exists: the bundle and what is confirmed are still the old ones.
    const during = await world.host.send('observe');
    old(world, during);
    expect(during.attempts).toEqual(world.before.attempts);
    w.go();
    await world.host.reviewed(2);
    const seen = await world.host.settled();
    expect(seen).toMatchObject({ outcomes: ['credited', 'credited'], stop: null, planHeld: false, outstanding: 0, gaps: [], reviewed: seen.last });
    landed(world, seen);
    expect(confirmed(seen)).toMatchObject({ gitCommit: w.tip(), reviewedThroughSequence: seen.reviewed });
    await goesOn(world.host, world, seen, true);
  }, 120_000);
});

describe.skipIf(!HAS_OKFY)('three steps, and something else comes first', () => {
  for (const at of ['step-2', 'before-ready', 'after-ready', 'after-intent'] as const) {
    // Nothing of the plan was published: OKFy refuses it whole, and the Host sends it once more. From the intent on only the attempt says.
    const again = at !== 'after-intent';
    test(`the owner commits to the branch ${at}: that commit stays, ${again ? 'and the three land on top of it, once' : 'none of the three lands, no credit, and the next Review writes once on top'}`, async () => {
      const world = await begun();
      const { host, before, from } = world;
      w.arm(at, 'wait');
      await host.arm(THREE);
      await host.say('three');
      expect(await w.hit()).toBe(true);
      // A commit of one file, whatever is staged beside it, as an owner makes it by hand.
      w.write('notes/theirs', 'The owner wrote this.');
      w.git('add', '--', 'notes/theirs.md');
      w.git('commit', '-q', '--no-verify', '-m', 'By the owner', '--only', '--', 'notes/theirs.md');
      const [theirs, tip] = [w.state(), w.tip()];
      w.go();
      let seen = await host.reviewed(2);
      if (again) {
        seen = await host.settled();
        expect(seen).toMatchObject({ outcomes: ['credited', 'credited'], stop: null, planHeld: false, outstanding: 0, gaps: [], reviewed: seen.last });
        expect(w.git('rev-parse', 'HEAD^')).toBe(tip);
        expect(w.git('show', 'HEAD:notes/theirs.md')).toContain('The owner wrote this.');
        expect(w.operations(tip)).toHaveLength(1);
        expect(confirmed(seen)).toMatchObject({ gitCommit: w.tip(), reviewedThroughSequence: seen.reviewed });
        await goesOn(host, world, seen, true);
        return;
      }
      expect(seen.outcomes[1]).not.toBe('credited');
      seen = await host.settled();
      expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, fault: null, gaps: [], reviewed: before.reviewed });
      expect(w.state()).toEqual(theirs);
      expect(confirmed(seen)).toEqual(confirmed(before));
      expect(seen.attempts).toHaveLength(2);
      expect(seen.attempts.slice(1).every(a => a.withdrawn || a.intent?.outcome === 'not-published')).toBe(true);
      expect(w.operations(from)).toEqual([before.attempts[0]!.operationId, '']);
      await goesOn(host, world, seen, false);
    }, 120_000);
  }

  for (const at of ['step-1', 'before-ready'] as const) {
    test(`the resident is spoken to ${at}: the Review is withdrawn without an attempt, nothing is live, and a later one writes once`, async () => {
      const world = await begun();
      const { host, before } = world;
      w.arm(at, 'wait');
      await host.arm(THREE);
      await host.say('three');
      expect(await w.hit()).toBe(true);
      const ordinary = (await host.send('observe')).ordinary;
      await host.say('interruption');
      w.go();
      let seen = await host.reviewed(2);
      expect(seen.outcomes[1]).not.toBe('credited');
      seen = await host.settled();
      expect(seen).toMatchObject({ stop: null, planHeld: false, plan: [], outstanding: 0, ordinary: ordinary + 1 });
      // Asked before the attempt: there is none, and no epoch of one.
      expect(seen.attempts).toEqual(before.attempts);
      expect(w.epoch()).toEqual(world.epoch);
      old(world, seen);
      await goesOn(host, world, seen, false);
    }, 120_000);
  }

  test('the live core is another one when the answer comes: published, and not credited; once the owner put exactly it back, the Host lifts the stop with no operator', async () => {
    const world = await begun();
    const { host, before, calls } = world;
    w.arm('after-outcome', 'wait');
    await host.arm(THREE);
    await host.say('three');
    expect(await w.hit()).toBe(true);
    const published = w.read('core/standing.md');
    expect(published).toContain('Wednesdays');
    writeFileSync(join(w.bundle, 'core/standing.md'), doc('standing', 'Somebody edited this just now.'));
    w.go();
    let seen = await host.reviewed(2);
    expect(seen.outcomes[1]).toBe('write-unconfirmed');
    await Bun.sleep(4 * MAINTENANCE_MS);
    seen = await host.send('observe');
    // Settled in Git, and still held, as long as the other core is there: neither the Host nor an operator lifts it.
    expect(seen).toMatchObject({ planHeld: true, outstanding: 0, reviewed: before.reviewed, gaps: [], stop: { cause: 'credit-not-finalized', durable: true } });
    expect(seen.attempts[1]).toMatchObject({ intent: { phase: 'settled', outcome: 'published', new: w.tip() } });
    expect(confirmed(seen)).toEqual(confirmed(before));
    expect(await host.send<{ resolved: boolean; code: string }>('reconcile')).toMatchObject({ resolved: false });
    expect(w.read('core/standing.md')).toContain('Somebody edited this just now.');
    writeFileSync(join(w.bundle, 'core/standing.md'), published);
    // No command but `observe` from here on: AF's timer does it.
    seen = await host.settled();
    expect(seen).toMatchObject({ stop: null, planHeld: false, plan: [], outstanding: 0, fault: null, reviewed: before.reviewed, gaps: [] });
    // Not credited, asked of the model or sent again. The published core is staged for the next rollover, from the frontier before.
    expect([seen.outcomes, seen.attempts.length]).toEqual([['credited', 'write-unconfirmed'], 2]);
    expect(w.calls().slice(calls).filter(call => call === 'publish' || call === 'recover')).toEqual(['publish']);
    expect(seen.pending).toMatchObject({ gitCommit: w.tip(), reviewedThroughSequence: before.reviewed, provenance: [] });
    landed(world, seen);
    await goesOn(host, world, seen, true);
  }, 120_000);
});

describe.skipIf(!HAS_OKFY)('what a loss leaves for others to see', () => {
  /** Kills Git itself, the child that moves the refs, by a hook of the repository in `phase` of its transaction on the branch. */
  function killGit(phase: 'prepared' | 'committed') {
    const hook = join(w.bundle, '.git/hooks/reference-transaction');
    const hit = join(w.root, 'git-killed');
    mkdirSync(join(w.bundle, '.git/hooks'), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nrefs=$(cat)\n[ "$1" = ${phase} ] || exit 0\ncase "$refs" in *refs/okfy/epoch*refs/heads/master*) ;; *) exit 0 ;; esac\n` +
      `[ -e '${hit}' ] && exit 0\n: > '${hit}'\nkill -9 $PPID\n`);
    chmodSync(hook, 0o755);
    return () => existsSync(hit);
  }

  test('Git is killed with the refs locked: named as unsettled with its locks, by OKFy and across a start; nothing is removed, and once its owner took the locks away it is fenced', async () => {
    const world = await begun();
    const killed = killGit('prepared');
    await world.host.arm(THREE);
    await world.host.say('three');
    let seen = await world.host.reviewed(2);
    expect(killed()).toBe(true);
    expect(seen.outcomes[1]).toBe('write-unconfirmed');
    seen = await world.host.until(s => heldCodes(s).includes('publication-unsettled'), 10_000);
    const locks = ['.git/HEAD.lock', '.git/refs/heads/master.lock', '.git/refs/okfy/epoch.lock'];
    expect(locks.map(w.exists)).toEqual([true, true, true]);
    await world.host.stop();
    const host = await w.startHost();
    seen = await host.until(s => heldCodes(s).length > 0, 10_000);
    expect(heldCodes(seen)).toContain('publication-unsettled');
    expect(seen.notices.join('\n')).toContain('Git lock files are left: HEAD.lock, refs/heads/master.lock, refs/okfy/epoch.lock; only their owner may remove them');
    expect(seen).toMatchObject({ outstanding: 1, planHeld: true, reviews: 0, reviewed: world.before.reviewed, gaps: [] });
    expect(seen.attempts[1]!.intent).toMatchObject({ phase: 'intent', outcome: 'unknown' });
    expect(locks.map(w.exists)).toEqual([true, true, true]);
    old(world, seen);
    // Two of three are not enough: the next look, after 15 s, names the one that is left.
    for (const lock of locks.slice(1)) rmSync(join(w.bundle, lock));
    seen = await host.until(s => s.notices.some(n => n.includes('Git lock files are left: HEAD.lock;')), 25_000);
    expect(seen.notices.at(-1)).toContain('Git lock files are left: HEAD.lock;');
    expect(seen).toMatchObject({ outstanding: 1, planHeld: true, reviews: 0 });
    old(world, seen);
    rmSync(join(w.bundle, locks[0]!));
    seen = await host.settled();
    expect(seen.attempts[1]!.intent).toMatchObject({ phase: 'fenced', outcome: 'not-published' });
    expect(isHeld(seen)).toBe(false);
    old(world, seen);
    await goesOn(host, world, seen, false);
  }, 150_000);

  test('Git is killed just after the refs moved: OKFy reads the refs and not Git\'s exit, and all three are published and credited once', async () => {
    const world = await begun();
    const killed = killGit('committed');
    await world.host.arm(THREE);
    await world.host.say('three');
    await world.host.reviewed(2);
    const seen = await world.host.settled();
    expect(killed()).toBe(true);
    expect(seen).toMatchObject({ outcomes: ['credited', 'credited'], stop: null, outstanding: 0, gaps: [], reviewed: seen.last });
    landed(world, seen);
    await goesOn(world.host, world, seen, true);
  }, 120_000);

  test('the epoch says published, the branch lacks the commit: held and shown as mixed, nothing live or credited; with the branch back all three are settled', async () => {
    const world = await begun();
    await lost(world, 'after-refs');
    const published = w.tip();
    const was = world.were.refs.find(ref => ref.startsWith('refs/heads/master '))!.split(' ')[1]!;
    w.git('update-ref', 'refs/heads/master', was);
    const host = await w.startHost();
    let seen = await host.until(s => heldCodes(s).length > 0, 10_000);
    await Bun.sleep(4 * MAINTENANCE_MS);
    seen = await host.send('observe');
    expect(heldCodes(seen)).toContain('publication-unsettled');
    expect(seen.notices.join('\n')).toContain('contradicts itself');
    expect(seen).toMatchObject({ outstanding: 1, planHeld: true, reviews: 0, reviewed: world.before.reviewed, gaps: [] });
    expect(seen.attempts[1]!.intent!.phase).not.toBe('settled');
    old(world, seen);
    w.git('update-ref', 'refs/heads/master', published);
    seen = await host.settled();
    expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, reviewed: world.before.reviewed });
    landed(world, seen);
    await goesOn(host, world, seen, true);
  }, 150_000);

  test('the clone of a killed OKFy is removed by the next plan of this bundle; one that is in use, and one of another bundle, are not', async () => {
    const world = await begun();
    await lost(world, 'step-2');
    const [dead, ...more] = w.clones();
    expect(more).toEqual([]);
    expect(dead).toMatch(/^okfy-plan-[0-9a-f]{32}$/);
    // The same clone under a name of its own, as another bundle would have left it: everything fits but whose it is.
    const foreign = `okfy-plan-${'f'.repeat(32)}`;
    cpSync(join(w.scratch, dead!), join(w.scratch, foreign), { recursive: true });
    chmodSync(join(w.scratch, foreign), 0o700);
    const marker = JSON.parse(readFileSync(join(w.scratch, foreign, 'owner'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(w.scratch, foreign, 'owner'), JSON.stringify({ ...marker, name: foreign, bundle: '0'.repeat(64) }));
    // A second OKFy over the same bundle and directory, with a plan open. Opening it is what clears the dead one.
    const okfy = await w.client({ OKFY_PUBLICATION_SCRATCH: w.scratch });
    const plan_id = crypto.randomUUID();
    expect(await okfy.call('okfy_plan_begin', { plan_id, actor: 'fixture/1' })).toMatchObject({ effect: 'open', plan_id });
    const live = w.clones().filter(name => name !== foreign);
    expect(live).toHaveLength(1);
    expect(live[0]).not.toBe(dead);
    const host = await w.startHost();
    let seen = await host.settled();
    old(world, seen);
    seen = await w.review(host, 'plain', change('plain', 'Fictional plain.'));
    expect(seen).toMatchObject({ outcomes: ['credited'], stop: null, outstanding: 0 });
    expect(w.clones()).toEqual([live[0]!, foreign].sort());
    expect(w.scratchMode()).toBe(0o700);
    // It is still whole: its own plan reads from it, and ends it.
    expect(await okfy.call('okfy_show', { concept_id: 'notes/tea', plan_id })).toMatchObject({ content: expect.stringContaining('Fictional tea.') });
    expect(await okfy.call('okfy_plan_discard', { plan_id })).toMatchObject({ effect: 'discarded' });
    await okfy.end();
    expect(w.clones()).toEqual([foreign]);
    await host.stop();
  }, 120_000);

  test('an open intent of the experimental version 1 is refused as that by the Host and by OKFy: not sent, settled or converted, and no Review starts', async () => {
    const world = await begun();
    const [attempt, operationId] = [crypto.randomUUID(), crypto.randomUUID()];
    const last = world.before.attempts[0]!.intent!;
    const intent = { ...last, version: 1, attempt, operation_id: operationId, old: w.tip(), new: '2'.repeat(40), epoch: { old: last.epoch.new, new: '3'.repeat(40) }, phase: 'intent', outcome: 'unknown' };
    await world.host.send('forge', { records: [{ kind: 'open', attempt, operationId }, { kind: 'intent', intent }] });
    await world.host.stop();
    const calls = w.calls().length;
    const host = await w.startHost();
    let seen = await host.until(s => heldCodes(s).length > 0, 10_000);
    await host.arm(change('plain', 'Fictional plain.'));
    await host.say('plain');
    await Bun.sleep(6 * MAINTENANCE_MS);
    seen = await host.send('observe');
    expect(seen).toMatchObject({ outstanding: 1, reviews: 0, ordinary: 1, paused: false, reviewed: world.before.reviewed, gaps: [] });
    expect(seen.stop).not.toBeNull();
    expect(seen.notices.join('\n')).toContain(`Attempt ${attempt}: it was announced by an older experimental version (intent version 1)`);
    expect(seen.attempts[1]).toMatchObject({ withdrawn: false, intent });
    expect(w.calls().slice(calls)).toEqual([]);
    old(world, seen);
    await host.stop();
    // OKFy, asked directly, refuses it too, and changes nothing.
    const okfy = await w.client({ OKFY_PUBLICATION_SCRATCH: w.scratch });
    for (const tool of ['okfy_publication_recover', 'okfy_publication_status']) {
      const answer = await okfy.call(tool, { intent });
      expect(answer).toMatchObject({ error: expect.any(String), message: expect.stringContaining('not a publication intent this version wrote') });
      expect(answer.effect).not.toBe('committed');
    }
    await okfy.end();
    old(world, seen);
    expect(w.epoch()).toEqual(world.epoch);
  }, 120_000);
});
