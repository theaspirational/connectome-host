// The memory folder follows the conversation from branch to branch (memory-branches.ts): a fictional bundle in a real Git repository,
// and of Chronicle only what is read there (plain records, and the branches with the points they part at).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BundleStore } from '../extensions/bundle-memory/bundle-store.js';
import { leftBehindText, MemoryBranches, obstacleText, partAt, type ConversationBranch } from '../extensions/bundle-memory/memory-branches.js';

const NS = 'synthetic';
let root: string;
let git: (...args: string[]) => string;
let chronicle: ReturnType<typeof fakeStore>;
let memory: MemoryBranches;
/** The operations that this conversation published, with where each attempt was opened. */
let published: Map<string, number>;
const ours = (operation: string) => published.get(operation) ?? null;

/** Records are read over all branches, and the store says which branch is in use. */
function fakeStore() {
  const records: Array<{ type: string; payload: Buffer; sequence: number }> = [];
  const branches: ConversationBranch[] = [{ id: '1', name: 'main' }];
  let current = branches[0]!;
  return {
    records, branches, syncs: 0,
    appendJson(type: string, value: unknown) { records.push({ type, payload: Buffer.from(JSON.stringify(value)), sequence: records.length + 1 }); return records.at(-1)!; },
    sync() { this.syncs++; },
    getRecordIdsByType: (type: string) => records.flatMap((one, i) => (one.type === type ? [String(i)] : [])),
    getRecords: (ids: string[]) => ids.map(id => records[Number(id)]!),
    currentBranch: () => current,
    listBranches: () => branches,
    /** As a rollback does: a new branch with the rows up to `through`, in use. */
    fork(name: string, through: number, from = current.name) {
      branches.push({ id: String(branches.length + 1), name, parentId: branches.find(one => one.name === from)!.id, branchPoint: through });
      current = branches.at(-1)!;
    },
    use(name: string) { current = branches.find(one => one.name === name)!; },
  };
}

const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
const read = (path: string) => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null);
const commit = (message: string) => { git('add', '--all'); git('commit', '--quiet', '-m', message); return git('rev-parse', 'HEAD'); };
let operation = 0;
/** A Review's commit as OKFy makes it: the rows it read are in the trailers. */
const review = (from: number, through: number, path = `notes/r${from}`, mark = 'Okfy-Span', opened = through + 1) => {
  write(`${path}.md`, `rows ${from} to ${through}\n`);
  write('meta/memory.jsonl', `${read('meta/memory.jsonl')}{"rows":"${from}-${through}"}\n`);
  const made = commit(`memory(${path}): publish\n\nOkfy-Operation: ${++operation}\nOkfy-Actor: memory-review/1\n${mark}: ${from}-${through}`);
  published.set(String(operation), opened);
  return made;
};
/** A start of the Host: what was only in the process is gone. */
const start = () => { memory = new MemoryBranches(chronicle as never, NS, new BundleStore({ bundlePath: root, dnaSha256: '' })); return memory.settle(true, ours); };
const head = () => git('symbolic-ref', '--short', 'HEAD');
const clean = () => git('status', '--porcelain') === '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bm-branches-'));
  git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.name', 'Synthetic');
  git('config', 'user.email', 'synthetic@example.invalid');
  for (const [path, text] of [['.gitignore', '.okfy-cache/\n'], ['dna/00.md', 'dna 1\n'], ['core/rules.md', 'rules 0\n'],
    ['meta/purpose.md', 'purpose 1\n'], ['meta/memory.jsonl', ''], ['log.md', 'log\n'], ['notes/first.md', 'first\n']] as const) write(path, text);
  commit('Initial bundle');
  published = new Map();
  chronicle = fakeStore();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the stretch two conversation branches share', () => {
  const branches: ConversationBranch[] = [
    { id: '1', name: 'main' }, { id: '2', name: 'a', parentId: '1', branchPoint: 50 }, { id: '3', name: 'b', parentId: '2', branchPoint: 80 },
    { id: '4', name: 'c', parentId: '1', branchPoint: 30 }, { id: '5', name: 'd', parentId: '2', branchPoint: 20 }, { id: '6', name: 'other' },
  ];
  test('parent, grandparent, siblings, and a cut before the parent began', () => {
    expect(partAt(branches, '1', '1')).toBe(Infinity);
    expect(partAt(branches, '1', '2')).toBe(50);
    expect(partAt(branches, '3', '1')).toBe(50);
    expect(partAt(branches, '3', '4')).toBe(30);
    expect(partAt(branches, '5', '1')).toBe(20);
    expect(partAt(branches, '5', '3')).toBe(20);
    expect(partAt(branches, '6', '3')).toBe(-Infinity);
  });
  test('it is the same both ways', () => {
    for (const a of branches) for (const b of branches) expect(partAt(branches, a.id, b.id)).toBe(partAt(branches, b.id, a.id));
  });
});

describe('back to an earlier message', () => {
  test('the first start moves nothing and a second one adds nothing', () => {
    review(1, 80);
    expect(start()).toEqual({ status: 'here' });
    const kept = chronicle.records.length;
    expect(start()).toEqual({ status: 'here' });
    expect([head(), chronicle.records.length]).toEqual(['main', kept]);
  });

  test('what Reviews of the later rows wrote is gone from the memory, and stays on the old branch', () => {
    const kept = review(1, 80);
    start();
    write('core/rules.md', 'rules of row 120\n');
    const tip = review(81, 150);
    chronicle.fork('rollback-at-7-1', 100);
    expect(memory.settle(true, ours)).toEqual({ status: 'moved', ref: 'refs/heads/memory-rollback-at-7-1', left: { ref: 'main', reviews: 1, byHand: 0, pages: 2 } });
    expect([head(), git('rev-parse', 'HEAD'), read('core/rules.md'), read('notes/r81.md'), read('notes/r1.md')])
      .toEqual(['memory-rollback-at-7-1', kept, 'rules 0\n', null, 'rows 1 to 80\n']);
    expect(read('meta/memory.jsonl')).toBe('{"rows":"1-80"}\n');
    expect([git('rev-parse', 'main'), clean()]).toEqual([tip, true]);
  });

  test('back on the old branch the memory is as it was left, and each goes on for itself', () => {
    review(1, 80);
    start();
    review(81, 150);
    chronicle.fork('side', 100);
    memory.settle(true, ours);
    review(90, 130, 'notes/side');
    chronicle.use('main');
    expect(memory.settle(true, ours)).toEqual({ status: 'moved', ref: 'refs/heads/main', left: null });
    expect([read('notes/r81.md'), read('notes/side.md')]).toEqual(['rows 81 to 150\n', null]);
    review(151, 200);
    chronicle.use('side');
    expect(memory.settle(true, ours)).toMatchObject({ status: 'moved', ref: 'refs/heads/memory-side' });
    expect([read('notes/r81.md'), read('notes/r151.md'), read('notes/side.md')]).toEqual([null, null, 'rows 90 to 130\n']);
  });

  test('a cut in the middle of what one Review read leaves that Review behind', () => {
    const kept = review(1, 80);
    start();
    review(81, 150);
    chronicle.fork('side', 149);
    memory.settle(true, ours);
    expect(git('rev-parse', 'HEAD')).toBe(kept);
  });

  test('a cut at the last row a Review read keeps it, also where the row numbers have the older name', () => {
    review(1, 80);
    const kept = review(81, 150, 'notes/old', 'Okfy-Review-Seq');
    start();
    review(151, 160);
    chronicle.fork('side', 150);
    memory.settle(true, ours);
    expect(git('rev-parse', 'HEAD')).toBe(kept);
  });

  test('before the first Review: the memory the agent started with', () => {
    const first = git('rev-parse', 'HEAD');
    start();
    review(1, 80);
    review(81, 150);
    chronicle.fork('side', 10);
    expect(memory.settle(true, ours)).toMatchObject({ status: 'moved', left: { reviews: 2 } });
    expect([git('rev-parse', 'HEAD'), read('notes/first.md')]).toEqual([first, 'first\n']);
  });

  test('two in a row, the second from the new branch', () => {
    const one = review(1, 80);
    const two = review(81, 150);
    start();
    review(151, 200);
    chronicle.fork('a', 170);
    memory.settle(true, ours);
    expect(git('rev-parse', 'HEAD')).toBe(two);
    chronicle.fork('b', 100);
    expect(memory.settle(true, ours)).toMatchObject({ status: 'moved', ref: 'refs/heads/memory-b', left: { ref: 'memory-a', reviews: 1 } });
    expect(git('rev-parse', 'HEAD')).toBe(one);
  });

  test('a memory taken over from another conversation is kept whole, though its rows had higher numbers', () => {
    review(1, 9000, 'notes/taken-over');
    published.clear();
    start();
    const kept = review(1, 80);
    review(81, 150);
    chronicle.fork('side', 100);
    memory.settle(true, ours);
    expect([git('rev-parse', 'HEAD'), read('notes/taken-over.md')]).toEqual([kept, 'rows 1 to 9000\n']);
  });

  test('the history was rewritten since: a Review is known by its operation, not by its commit', () => {
    review(1, 80);
    start();
    review(81, 150);
    git('commit', '--quiet', '--amend', '--reset-author', '--no-edit', '--date=2001-01-01T00:00:00Z');
    chronicle.fork('side', 100);
    expect(memory.settle(true, ours)).toMatchObject({ status: 'moved', left: { reviews: 1 } });
    expect(read('notes/r81.md')).toBeNull();
  });

  test('a write that names no rows, or only the row where the reviewed stretch ends: by where it was opened', () => {
    const kept = review(1, 80);
    start();
    review(80, 80, 'notes/tidied', 'Okfy-Span', 130);
    chronicle.fork('a', 100);
    memory.settle(true, ours);
    expect(git('rev-parse', 'HEAD')).toBe(kept);
    chronicle.use('main'); memory.settle(true, ours);
    chronicle.fork('b', 130);
    expect(memory.settle(true, ours)).toEqual({ status: 'here' });
    chronicle.use('main'); memory.settle(true, ours);
    const tip = git('rev-parse', 'HEAD');
    review(1, 1, 'notes/unnamed', 'Something-Else', 140);
    chronicle.fork('c', 135);
    memory.settle(true, ours);
    expect(git('rev-parse', 'HEAD')).toBe(tip);
  });

  test("a person's change before that point stays in, a later one stays behind and is counted", () => {
    review(1, 80);
    write('notes/hand.md', 'early\n');
    const kept = commit('By hand');
    start();
    review(81, 150);
    write('notes/hand.md', 'late\n');
    commit('By hand again');
    chronicle.fork('side', 100);
    const moved = memory.settle(true, ours);
    expect(moved).toMatchObject({ left: { ref: 'main', reviews: 1, byHand: 1, pages: 2 } });
    expect([git('rev-parse', 'HEAD'), read('notes/hand.md')]).toEqual([kept, 'early\n']);
    expect(leftBehindText(moved.status === 'moved' ? moved.left : null)).toBe('The memory went back with it: 1 memory write and 1 change made by hand ' +
      '(2 pages of core and notes) stayed on the old branch, in Git as main.');
  });
});

describe('nothing is left behind', () => {
  test('the conversation in use keeps the branch that is checked out, and the old one gets its own only when somebody goes back to it', () => {
    const kept = review(1, 80);
    start();
    write('notes/draft.md', 'not committed\n');
    chronicle.fork('repair', 120);
    // No file is touched, so a change that nobody committed is no reason against it.
    expect(memory.settle(false, ours)).toEqual({ status: 'here' });
    expect([head(), git('branch', '--format=%(refname:short)')]).toEqual(['main', 'main']);
    review(81, 119, 'notes/draft');
    chronicle.use('main');
    expect(memory.settle(true, ours)).toEqual({ status: 'moved', ref: 'refs/heads/memory-main', left: null });
    expect([git('rev-parse', 'HEAD'), read('notes/draft.md')]).toEqual([kept, null]);
    chronicle.use('repair');
    expect(memory.settle(true, ours)).toMatchObject({ status: 'moved', ref: 'refs/heads/main' });
    expect(read('notes/draft.md')).toBe('rows 81 to 119\n');
  });

  test('and back again with no Review between: still no second branch', () => {
    review(1, 80);
    start();
    chronicle.fork('side', 120);
    memory.settle(true, ours);
    chronicle.use('main');
    expect(memory.settle(true, ours)).toEqual({ status: 'here' });
    expect([head(), git('branch', '--format=%(refname:short)')]).toEqual(['main', 'main']);
  });
});

describe("the agent's own files", () => {
  test('an older memory gets the DNA and the settings in use, in a commit of its own', () => {
    const kept = review(1, 80);
    start();
    review(81, 150);
    write('dna/00.md', 'dna 2\n');
    write('meta/purpose.md', 'purpose 2\n');
    write('protocols/memory.md', 'new\n');
    rmSync(join(root, '.gitignore'));
    commit('Update of the agent');
    chronicle.fork('side', 100);
    memory.settle(true, ours);
    expect([read('dna/00.md'), read('meta/purpose.md'), read('protocols/memory.md'), read('.gitignore')]).toEqual(['dna 2\n', 'purpose 2\n', 'new\n', null]);
    expect([read('notes/r81.md'), read('meta/memory.jsonl')]).toEqual([null, '{"rows":"1-80"}\n']);
    expect([git('rev-parse', 'HEAD^'), git('rev-list', '--count', 'HEAD^..HEAD'), git('log', '-1', '--format=%an'), clean()]).toEqual([kept, '1', 'Synthetic', true]);
    // Changed on the new branch, it goes back with the agent, and on top of what is there.
    write('dna/00.md', 'dna 3\n');
    commit('Another update');
    const old = git('rev-parse', 'main');
    chronicle.use('main');
    memory.settle(true, ours);
    expect([head(), read('dna/00.md'), read('notes/r81.md'), git('rev-parse', 'HEAD^')]).toEqual(['main', 'dna 3\n', 'rows 81 to 150\n', old]);
  });

  test('with an author the bundle does not name', () => {
    git('config', '--unset', 'user.name');
    git('config', '--unset', 'user.email');
    const as = (message: string) => { git('add', '--all'); git('-c', 'user.name=Else', '-c', 'user.email=else@example.invalid', 'commit', '--quiet', '-m', message); };
    start();
    write('notes/r1.md', 'x\n');
    as('memory(notes/r1): publish\n\nOkfy-Operation: 1\nOkfy-Actor: memory-review/1\nOkfy-Span: 1-80');
    published.set('1', 81);
    write('dna/00.md', 'dna 2\n');
    as('Update');
    chronicle.fork('side', 10);
    expect(memory.settle(true, ours)).toMatchObject({ status: 'moved' });
    expect([git('log', '-1', '--format=%an'), read('dna/00.md')]).toEqual(['Else', 'dna 2\n']);
  });
});

describe('what stops it, and what it goes on from', () => {
  const twoReviews = () => { review(1, 80); start(); review(81, 150); chronicle.fork('side', 100); };

  test('a change that nobody committed, a new file included, is never carried to another memory', () => {
    twoReviews();
    write('notes/first.md', 'by hand\n');
    write('notes/new page.md', 'by hand\n');
    const before = chronicle.records.length;
    expect(memory.settle(true, ours)).toEqual({ status: 'held', why: 'uncommitted', paths: ['notes/first.md', 'notes/new page.md'] });
    expect([head(), read('notes/first.md'), chronicle.records.length]).toEqual(['main', 'by hand\n', before]);
    commit('By hand');
    expect(memory.settle(true, ours)).toMatchObject({ status: 'moved', left: { byHand: 1 } });
  });

  test('proposals that wait for a decision are told as such, beside their rows in the ledger', () => {
    twoReviews();
    write('proposals/notes-tea.md', 'a proposal\n');
    write('meta/memory.jsonl', `${read('meta/memory.jsonl')}{"proposal":1}\n`);
    const held = memory.settle(true, ours);
    expect(held).toEqual({ status: 'held', why: 'proposals', paths: ['proposals/notes-tea.md'] });
    expect(obstacleText(held as never)).toBe('the memory folder has proposals that nobody decided on: "proposals/notes-tea.md"');
  });

  test('a file that .gitignore hides is not written over: Git refuses, in its own words, and another try leaves no second branch', () => {
    review(1, 80, 'notes/private');
    start();
    git('rm', '--quiet', '--cached', 'notes/private.md');
    write('.gitignore', '.okfy-cache/\nnotes/private.md\n');
    git('add', '.gitignore');
    git('commit', '--quiet', '-m', 'Private');
    review(81, 150);
    write('notes/private.md', 'mine alone\n');
    chronicle.fork('side', 100);
    // The commit of the first Review has it; the person's later one does not.
    published.set(String(operation), 81);
    chronicle.branches.at(-1)!.branchPoint = 80;
    git('update-ref', 'refs/heads/kept', 'main~2');
    chronicle.appendJson(`${NS}/bundle-memory:memory-branch`, { kind: 'bind', branch: { id: '2', name: 'side' }, ref: 'refs/heads/kept' });
    chronicle.appendJson(`${NS}/bundle-memory:memory-branch`, { kind: 'bind', branch: { id: '1', name: 'main' }, ref: 'refs/heads/main' });
    const first = start();
    expect(first).toMatchObject({ status: 'held', why: 'refused', said: expect.stringContaining('notes/private.md') });
    const kept = chronicle.records.length;
    expect(memory.settle(true, ours)).toEqual(first);
    expect([read('notes/private.md'), head(), chronicle.records.length]).toEqual(['mine alone\n', 'main', kept]);
  });

  test('a move that Git refused, and that nobody wants any more, is over: no later start takes a person\'s files for its own', () => {
    twoReviews();
    // Git does not check out a branch that another worktree has.
    git('branch', 'memory-side', 'main~1');
    git('worktree', 'add', '--quiet', join(root, '.git/elsewhere'), 'memory-side');
    expect(memory.settle(true, ours)).toMatchObject({ status: 'held', why: 'refused' });
    chronicle.use('main');
    expect(memory.settle(true, ours)).toEqual({ status: 'here' });
    rmSync(join(root, 'notes/r81.md'));
    expect(start()).toEqual({ status: 'here' });
    expect([read('notes/r81.md'), git('status', '--porcelain')]).toEqual([null, 'D notes/r81.md']);
  });

  test('the folder was put back without the branch: the memory is worked out again, not taken from the other conversation', () => {
    twoReviews();
    memory.settle(true, ours);
    git('switch', '--quiet', 'main');
    git('branch', '--quiet', '-D', 'memory-side');
    expect(start()).toMatchObject({ status: 'moved', ref: 'refs/heads/memory-side' });
    expect(read('notes/r81.md')).toBeNull();
    // Renamed by hand is not gone.
    git('branch', '--quiet', '-m', 'memory-side', 'mine');
    expect([start(), head()]).toEqual([{ status: 'here' }, 'mine']);
  });

  test('a first start with no branch checked out: nothing is held, and it is bound once there is one', () => {
    review(1, 80);
    git('switch', '--quiet', '--detach');
    expect([start(), memory.unbound, memory.elsewhere()]).toEqual([{ status: 'here' }, true, false]);
    git('switch', '--quiet', 'main');
    expect([memory.settle(true, ours), memory.unbound]).toEqual([{ status: 'here' }, false]);
  });

  test('a publication under way, and a git at work', () => {
    twoReviews();
    expect(memory.settle(false, ours)).toEqual({ status: 'held', why: 'publication' });
    writeFileSync(join(root, '.git/index.lock'), '');
    expect(memory.settle(true, ours)).toEqual({ status: 'held', why: 'git' });
    rmSync(join(root, '.git/index.lock'));
    expect(memory.settle(true, ours)).toMatchObject({ status: 'moved' });
  });

  test('somebody looks at an old commit: nothing is moved under them', () => {
    twoReviews();
    git('switch', '--quiet', '--detach', 'HEAD');
    expect(memory.settle(true, ours)).toEqual({ status: 'held', why: 'detached' });
    chronicle.use('main');
    expect(memory.settle(true, ours)).toEqual({ status: 'here' });
    git('switch', '--quiet', 'main');
    chronicle.use('side');
    expect(memory.settle(true, ours)).toMatchObject({ status: 'moved' });
  });

  test('a branch checked out by hand is where the memory of the conversation in use goes on', () => {
    review(1, 80);
    start();
    git('switch', '--quiet', '-c', 'mine');
    expect(start()).toEqual({ status: 'here' });
    expect(head()).toBe('mine');
    review(81, 150);
    chronicle.fork('side', 100);
    expect(memory.settle(true, ours)).toMatchObject({ left: { ref: 'mine' } });
    chronicle.use('main');
    expect(memory.settle(true, ours)).toMatchObject({ ref: 'refs/heads/mine' });
  });

  test('a Git branch that is gone is as if it had never been: the rows say again where the memory was', () => {
    const kept = review(1, 80);
    start();
    review(81, 150);
    chronicle.fork('side', 100);
    memory.settle(true, ours);
    chronicle.use('main');
    memory.settle(true, ours);
    git('branch', '-D', 'memory-side');
    chronicle.use('side');
    expect(start()).toMatchObject({ status: 'moved', ref: 'refs/heads/memory-side' });
    expect(git('rev-parse', 'HEAD')).toBe(kept);
  });

  test('a record that cannot be read is passed over', () => {
    twoReviews();
    for (const value of [null, 7, { kind: 'later' }, { kind: 'bind', branch: { id: '1', name: 'main' }, ref: 'refs/heads/a b' }]) chronicle.appendJson(`${NS}/bundle-memory:memory-branch`, value);
    expect(start()).toMatchObject({ status: 'moved' });
  });

  test('names that Git would refuse, that say nothing, and that are taken', () => {
    review(1, 80);
    start();
    review(81, 150);
    chronicle.fork('restore-до обіду..x.lock-1', 100);
    expect(memory.settle(true, ours)).toMatchObject({ ref: 'refs/heads/memory-restore-x-lock-1' });
    chronicle.use('main'); memory.settle(true, ours);
    chronicle.fork('обід', 100);
    expect(memory.settle(true, ours)).toMatchObject({ ref: 'refs/heads/memory-conversation' });
    chronicle.use('main'); memory.settle(true, ours);
    chronicle.fork('вечеря', 100);
    expect(memory.settle(true, ours)).toMatchObject({ ref: 'refs/heads/memory-conversation-2' });
  });
});

describe('an update of an agent that had conversation branches already', () => {
  test('each goes on from the memory they had together, and from then on for itself', () => {
    chronicle.fork('older', 40);
    chronicle.use('main');
    review(1, 80);
    const together = review(35, 60, 'notes/older');
    start();
    review(81, 150);
    chronicle.use('older');
    expect(memory.settle(true, ours)).toEqual({ status: 'moved', ref: 'refs/heads/memory-older', left: null });
    expect([git('rev-parse', 'HEAD'), read('notes/older.md'), read('notes/r1.md')]).toEqual([together, 'rows 35 to 60\n', 'rows 1 to 80\n']);
  });
});

describe('killed on the way', () => {
  /** The files, index and HEAD as each step of a move leaves them. */
  const steps: Array<[string, (old: string, kept: string) => void]> = [
    ['recorded, Git not touched', () => {}],
    ['the branch is made', (_old, kept) => git('update-ref', 'refs/heads/memory-side', kept)],
    ['some of the files are written', (_old, kept) => { git('update-ref', 'refs/heads/memory-side', kept); rmSync(join(root, 'notes/r81.md')); }],
    ['all files and the index, not HEAD', (_old, kept) => { git('update-ref', 'refs/heads/memory-side', kept); git('read-tree', '-u', '-m', 'HEAD', kept); }],
    ['HEAD too, and it is not recorded', (_old, kept) => { git('update-ref', 'refs/heads/memory-side', kept); git('switch', '--quiet', 'memory-side'); }],
    ['HEAD, with a file still the old one', (old, kept) => {
      git('update-ref', 'refs/heads/memory-side', kept); git('switch', '--quiet', 'memory-side'); git('checkout', '--quiet', old, '--', 'notes/r81.md'); }],
  ];
  const interrupted = (): [string, string] => {
    const kept = review(1, 80);
    start();
    const old = review(81, 150);
    chronicle.fork('side', 100);
    chronicle.appendJson(`${NS}/bundle-memory:memory-branch`, { kind: 'move', branch: { id: '2', name: 'side' },
      from: { ref: 'refs/heads/main', commit: old }, to: { ref: 'refs/heads/memory-side', commit: kept } });
    return [old, kept];
  };
  for (const [name, step] of steps) {
    test(name, () => {
      const [old, kept] = interrupted();
      step(old, kept);
      start();
      expect([head(), git('rev-parse', 'HEAD'), git('rev-parse', 'main'), read('notes/r81.md'), clean()]).toEqual(['memory-side', kept, old, null, true]);
      expect(start()).toEqual({ status: 'here' });
      chronicle.use('main');
      expect(memory.settle(true, ours)).toMatchObject({ status: 'moved', ref: 'refs/heads/main' });
      expect([git('rev-parse', 'HEAD'), read('notes/r81.md')]).toEqual([old, 'rows 81 to 150\n']);
    });
  }

  test("a person's change among the half-written files is not touched", () => {
    const [old, kept] = interrupted();
    steps[2]![1](old, kept);
    write('notes/first.md', 'by hand\n');
    expect(start()).toEqual({ status: 'held', why: 'uncommitted', paths: ['notes/first.md', 'notes/r81.md'] });
    expect([read('notes/first.md'), read('notes/r81.md')]).toEqual(['by hand\n', null]);
  });

  test('killed on the way, then back on the old branch', () => {
    const [old, kept] = interrupted();
    steps[3]![1](old, kept);
    chronicle.use('main');
    expect(start()).toEqual({ status: 'here' });
    expect([head(), git('rev-parse', 'HEAD'), read('notes/r81.md'), clean()]).toEqual(['main', old, 'rows 81 to 150\n', true]);
  });
});
