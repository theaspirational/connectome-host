// The conversation goes back to an earlier message, and its memory with it (memory-branches.ts): a real framework and its own branch
// moves, a real Chronicle store, a real Git bundle and OKFy's real MCP adapter, a scripted provider. Fictional data only.
// Runs only with OKFY_PUBLICATION_PYTHON, as bundle-memory-git-publication.test.ts says. What needs no OKFy is in
// bundle-memory-memory-branches.test.ts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MainReads } from '../extensions/bundle-memory/main-reads.js';
import { memoryBranchRecordType } from '../extensions/bundle-memory/memory-branches.js';
import { boot as bootHost, bundle, dispose, git, later, page, passes, provision, reviews, root, until, type Host } from './fixtures/publication-pressure-host.js';

const HAS_OKFY = Boolean(process.env.OKFY_PUBLICATION_PYTHON);
const boot = () => bootHost({ v1TimelineFiles: true, v1Handoff: true, v1LatestTimelineEntry: true });
/** One Review that creates these pages, or changes core/rules. */
const writes = (h: Host, mark: string, ...ids: string[]) => h.adapter.plans.push(
  JSON.stringify({ action: 'lookup', queries: [{ text: 'meetings' }], shows: ids }),
  JSON.stringify({ action: 'plan', summary: `Summary of ${mark}`, candidates: ['a fact'], handoff: `RECORD-${mark}`,
    updates: ids.map(path => ({ path, mode: 'create', baseSha256: 'absent', content: page(`Fictional ${path}.`) })) }));
const reviewed = async (h: Host, mark: string, ...ids: string[]) => {
  await h.say(`${mark}: a question.`);
  writes(h, mark, ...ids);
  expect(await reviews(h)).toMatchObject({ ok: true });
};
const looks = async (h: Host) => { for (let i = 0; i < 2; i++) await h.strategy.releasePublications(); };
const quiet = async (h: Host) => { await passes(); await until(() => h.fw.getHostModeStatus().activeTurns === 0, 'nothing runs'); };
const head = () => git(['symbolic-ref', '--short', 'HEAD']);
/** What the agent's own reads answer for a note: that its text is there, or null. A core page is no note: then what is committed. */
const shows = async (id: string) => {
  if (id.startsWith('core/')) return git(['ls-tree', '--name-only', 'HEAD', `${id}.md`]) === '' ? null : true;
  const { text, isError } = await new MainReads(bundle).call('okfy_show', { concept_id: id }, async () => { throw new Error('no search here'); });
  return isError ? /there is no note/.test(text) ? null : text : text.includes(`Fictional ${id}.`);
};
/** What `/branchto` does: back to the answer of the turn with `mark`. */
const backTo = async (h: Host, mark: string) => {
  const rows = h.cm.getAllMessages();
  const at = rows.findIndex(m => JSON.stringify(m.content).includes(`${mark}: `));
  return await h.fw.rollbackToMessage('Synthetic', { messageId: rows[at + 1]!.id });
};
const propose = (name: string) => execFileSync(process.env.OKFY_PUBLICATION_PYTHON!, ['-B', join(import.meta.dir, 'fixtures/okfy-publication-stdio.py'), 'propose', bundle, name],
  { stdio: ['ignore', 'pipe', 'pipe'] });
const told = (h: Host) => h.coordinator.branchMemory!.told();
const core = (h: Host) => { const s = h.strategy.getState(); return (s.pendingGeneration ?? s.activeGeneration).coreSha256; };

beforeEach(() => {
  if (!HAS_OKFY) return;
  provision(false, true);
  const plan = join(bundle, 'meta/extraction-plan.md');
  writeFileSync(plan, readFileSync(plan, 'utf8').replace(/^types:[^]*?- Memory$/m, types => `${types}\n- timeline`));
  git(['commit', '--no-verify', '-qam', 'The type of the timeline pages']);
});
afterEach(async () => { if (HAS_OKFY) await dispose(); });

describe.skipIf(!HAS_OKFY)('the memory goes back with the conversation', () => {
  test('rules, notes and the timeline are of that point; both branches are written to, each for itself, also over a restart', async () => {
    let h = await boot();
    await reviewed(h, 'ONE', 'notes/one');
    const before = core(h);
    await reviewed(h, 'TWO', 'notes/two', 'core/two');
    const [old, tip, after] = [h.fw.getStore().currentBranch().name, git(['rev-parse', 'main']), core(h)];
    expect(after).not.toBe(before);

    expect(await h.coordinator.branchMemory!.refusal()).toBeNull();
    await backTo(h, 'ONE');
    expect(told(h)).toEqual(['The memory went back with it: 1 memory write (2 pages of core and notes) stayed on the old branch, in Git as main.']);
    expect(told(h)).toEqual([]);
    const side = head();
    expect(side).toStartWith('memory-');
    expect([await shows('notes/one'), await shows('notes/two'), await shows('core/two'), git(['rev-parse', 'main'])]).toEqual([true, null, null, tip]);
    await looks(h);
    expect([core(h), h.held(), h.gaps(), h.credited().length]).toEqual([before, false, [], 1]);
    expect(JSON.stringify(h.timeline())).not.toContain('TWO');

    await reviewed(h, 'OTHER', 'notes/other');
    expect([head(), await shows('notes/other'), git(['rev-parse', 'main'])]).toEqual([side, true, tip]);
    await h.stop();
    h = await boot();
    await looks(h);
    expect([head(), h.held(), await shows('notes/other'), h.credited().length]).toEqual([side, false, true, 2]);

    expect(await h.coordinator.branchMemory!.refusal(old)).toBeNull();
    await h.fw.switchBranch(old);
    expect(told(h)).toEqual(['The memory is the one of this branch again, in Git as main.']);
    expect([head(), await shows('notes/two'), await shows('core/two'), await shows('notes/other')]).toEqual(['main', true, true, null]);
    await looks(h);
    expect([core(h), h.held(), h.gaps(), h.credited().length]).toEqual([after, false, [], 2]);
    await reviewed(h, 'THREE', 'notes/three');
    expect([await shows('notes/three'), h.credited().length, h.errors]).toEqual([true, 3, []]);
  }, 120_000);

  test('to a point no Review has passed: the memory stays where it is, and nothing is told', async () => {
    const h = await boot();
    await reviewed(h, 'ONE', 'notes/one');
    await h.say('A: a question.');
    await h.say('B: a question.');
    await backTo(h, 'A');
    expect([head(), told(h)]).toEqual(['main', []]);
    await reviewed(h, 'C', 'notes/c');
    expect([head(), await shows('notes/c'), git(['branch', '--format=%(refname:short)'])]).toEqual(['main', true, 'main']);
  }, 120_000);

  test('to before the first Review: the memory the agent started with, and the next Review is its first', async () => {
    const h = await boot();
    await h.say('ZERO: a question.');
    await reviewed(h, 'ONE', 'notes/one', 'core/one');
    await backTo(h, 'ZERO');
    await looks(h);
    expect([await shows('notes/one'), await shows('core/one'), h.held(), h.credited()]).toEqual([null, null, false, []]);
    await reviewed(h, 'NEW', 'notes/new');
    expect([await shows('notes/new'), h.credited().length, h.errors]).toEqual([true, 1, []]);
  }, 120_000);
});

describe.skipIf(!HAS_OKFY)('it cannot go back now', () => {
  test('a change nobody committed: the command is refused first; a move made all the same waits, writes nothing, and ends by itself', async () => {
    let h = await boot();
    await reviewed(h, 'ONE', 'notes/one');
    await reviewed(h, 'TWO', 'notes/two');
    const tip = git(['rev-parse', 'main']);
    writeFileSync(join(bundle, 'notes/one.md'), page('By hand.'));
    expect(await h.coordinator.branchMemory!.refusal()).toBe('the memory folder has changes that nobody committed: "notes/one.md". Commit them or undo them, then try again.');
    // Back to where the memory is needs nothing of Git, whatever stands against it.
    expect(await h.coordinator.branchMemory!.refusal(h.fw.getStore().currentBranch().name)).toBeNull();
    expect(told(h)).toEqual([]);
    await backTo(h, 'ONE');
    expect(told(h)).toEqual([]);
    expect([head(), h.held()]).toEqual(['main', true]);
    await h.say('MEANWHILE: a question.');
    expect(await reviews(h)).toMatchObject({ ok: false, reason: expect.stringContaining('memory-branch') });
    // Over a restart too, and nothing of the other conversation is taken for this one's.
    await h.stop();
    h = await boot();
    await quiet(h);
    expect([head(), h.held(), git(['rev-parse', 'main']), h.credited(), h.gaps()]).toEqual(['main', true, tip, [], []]);
    await until(() => h.notices.some(n => n.kind === 'bundle-publication-held' && n.message.includes('(memory-branch)') && n.message.includes('"notes/one.md"')),
      'it was said', () => later(5_000));

    git(['commit', '--no-verify', '-qam', 'By hand']);
    await until(() => !h.held(), 'the memory followed', () => later(5_000));
    expect(h.notices.filter(n => n.kind === 'bundle-memory-branch').map(n => n.message)).toEqual([
      'The memory went back with it: 1 memory write and 1 change made by hand (2 pages of core and notes) stayed on the old branch, in Git as main.']);
    expect([head().startsWith('memory-'), await shows('notes/one'), await shows('notes/two')]).toEqual([true, true, null]);
    writes(h, 'LATER', 'notes/later');
    expect(await reviews(h)).toMatchObject({ ok: true });
    expect([await shows('notes/later'), h.errors]).toEqual([true, []]);
  }, 120_000);

  test('while it waits OKFy still repairs what a killed client left in the ledger, and then it goes', async () => {
    const h = await boot();
    await reviewed(h, 'ONE', 'notes/one');
    await reviewed(h, 'TWO', 'notes/two');
    const ledger = join(bundle, 'meta/memory.jsonl');
    const cut = () => { const rows = readFileSync(ledger, 'utf8').trimEnd().split('\n'); writeFileSync(ledger, `${rows.slice(0, -1).join('\n')}\n`); };
    cut();
    expect(await h.coordinator.branchMemory!.refusal()).toBeNull();
    told(h);
    cut();
    await backTo(h, 'ONE');
    await until(() => !h.held() && head() !== 'main', 'the memory followed', () => later(5_000));
    expect([await shows('notes/two'), git(['status', '--porcelain'])]).toEqual([null, '']);
  }, 120_000);

  test('a proposal that waits for a decision is named as one', async () => {
    const h = await boot();
    await reviewed(h, 'ONE', 'notes/one');
    propose('umbrella');
    expect(await h.coordinator.branchMemory!.refusal()).toBe(
      'the memory folder has proposals that nobody decided on: "proposals/notes-umbrella.md". Accept or reject them in OKFy, then try again.');
  }, 120_000);

  test('a first start while somebody looks at an old commit tells of no other conversation', async () => {
    git(['switch', '-q', '--detach']);
    const h = await boot();
    await until(() => h.notices.some(n => n.kind === 'bundle-publication-held'), 'it was said', () => later(5_000));
    expect(h.notices.map(n => n.message).join()).not.toContain('memory-branch');
    git(['switch', '-q', 'main']);
    await until(() => !h.held(), 'writes go on', () => later(5_000));
    await reviewed(h, 'ONE', 'notes/one');
    await h.say('A: a question.');
    await reviewed(h, 'TWO', 'notes/two');
    await backTo(h, 'A');
    expect(h.notices.filter(n => n.kind === 'bundle-memory-branch').map(n => n.message)).toEqual([
      'The memory went back with it: 1 memory write (1 page of core and notes) stayed on the old branch, in Git as main.']);
  }, 120_000);

  for (const where of ['after-refs', 'after-intent']) {
    test(`a publication cut off (${where}): it is settled where it belongs, and then the memory goes back`, async () => {
      const h = await boot();
      await reviewed(h, 'ONE', 'notes/one');
      await h.say('TWO: a question.');
      writeFileSync(join(root, 'fault'), where);
      writes(h, 'TWO', 'notes/two');
      expect(await reviews(h)).toMatchObject({ ok: false });
      const outstanding = h.journal.outstanding().length;
      await backTo(h, 'ONE');
      // Not under it: OKFy would settle it over the files of another commit.
      expect(head()).toBe('main');
      await until(() => !h.held(), 'the memory followed', () => later(5_000));
      const landed = where === 'after-refs';
      expect([outstanding, h.coordinator.publications!.last()!.intent!.outcome, await shows('notes/two'), git(['ls-tree', '--name-only', 'main', 'notes/two.md'])])
        .toEqual([1, landed ? 'published' : 'not-published', null, landed ? 'notes/two.md' : '']);
      // Nothing of it was left behind where it never landed: then the conversation in use keeps main.
      expect(head() === 'main').toBe(!landed);
      await reviewed(h, 'NEW', 'notes/new');
      expect([await shows('notes/new'), h.gaps(), h.errors]).toEqual([true, [], []]);
    }, 120_000);
  }

  test('killed between the record of the move and Git: the next start ends it', async () => {
    let h = await boot();
    await reviewed(h, 'ONE', 'notes/one');
    const kept = git(['rev-parse', 'main']);
    await reviewed(h, 'TWO', 'notes/two');
    const store = h.fw.getStore();
    const last = h.cm.getAllMessages().find(m => JSON.stringify(m.content).includes('TWO: '))!.sequence;
    const branch = store.createBranchAt('cut', store.currentBranch().name, last - 1);
    store.appendJson(memoryBranchRecordType('agents/Synthetic'), { kind: 'move', branch: { id: branch.id, name: 'cut' },
      from: { ref: 'refs/heads/main', commit: git(['rev-parse', 'main']) }, to: { ref: 'refs/heads/memory-cut', commit: kept } });
    git(['update-ref', 'refs/heads/memory-cut', kept]);
    git(['update-index', '--refresh']);
    git(['read-tree', '-u', '-m', 'HEAD', kept]);
    store.switchBranch('cut');
    await h.stop();
    h = await boot();
    await looks(h);
    expect([head(), git(['rev-parse', 'HEAD']), git(['status', '--porcelain']), h.held(), await shows('notes/two')]).toEqual(['memory-cut', kept, '', false, null]);
  }, 120_000);
});
