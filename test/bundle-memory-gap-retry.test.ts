/** The history proof of a Gap Review retry (BundleStore.gapRetryProof), on fictional git bundles. */
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BundleStore } from '../extensions/bundle-memory/bundle-store.js';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

const RECORDED = Date.parse('2026-12-10T12:00:00Z');
const BEFORE = '2026-12-10T10:00:00Z';
const AFTER = '2026-12-11T10:00:00Z';
const PAGE = 'notes/timeline/2026-12/page.md';

function bundle() {
  const dir = mkdtempSync(join(tmpdir(), 'gap-proof-'));
  dirs.push(dir);
  const git = (at: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'synthetic@example.invalid', GIT_AUTHOR_DATE: at,
      GIT_COMMITTER_NAME: 'Synthetic', GIT_COMMITTER_EMAIL: 'synthetic@example.invalid', GIT_COMMITTER_DATE: at,
    },
  }).trim();
  git(BEFORE, 'init', '-q', '-b', 'main');
  let n = 0;
  const commit = (at: string, subject: string, path: string, trailers: { op?: boolean; seq?: string; span?: string; actor?: string } = {}) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), `change ${++n}\n`);
    git(at, 'add', '-A');
    const marks = [...(trailers.op ? [`Okfy-Operation: op-${n}`] : []), ...(trailers.seq ? [`Okfy-Review-Seq: ${trailers.seq}`] : []),
      ...(trailers.span ? [`Okfy-Span: ${trailers.span}`] : []), ...(trailers.actor ? [`Okfy-Actor: ${trailers.actor}`] : [])];
    git(at, 'commit', '-q', '-m', subject, ...(marks.length ? ['-m', marks.join('\n')] : []));
  };
  const history = (gap: number | undefined, from: number, through: number, root = dir, known = 1_000_000) =>
    new BundleStore({ bundlePath: root, dnaSha256: '0'.repeat(64) }).gapHistory(gap, from, through, RECORDED, known);
  const proof = (gap: number, from: number, through: number, root = dir) => history(gap, from, through, root) === 'clean';
  return { dir, git, commit, history, proof };
}

const review = (seq: string) => ({ op: true, seq });

test('a fully labelled history: gaps #87, #122, #167 and #172 are allowed, five gaps with a note change are denied', () => {
  const { commit, proof } = bundle();
  commit(BEFORE, 'memory(early): write: notes/a', 'notes/a.md', review('1-90'));
  commit(AFTER, 'a person tidies a page by hand', 'notes/a.md');
  // Timeline-only commits of an allowed gap, and ordinary later Reviews.
  commit(AFTER, 'memory(gap #87): write: page', PAGE, review('100-199'));
  commit(AFTER, 'memory(quiet): write: notes/a', 'notes/a.md', review('5000-5100'));
  const denied = [[11, 1000, 1099], [12, 1100, 1199], [13, 1200, 1299], [14, 1300, 1399], [15, 1400, 1499]] as const;
  for (const [gap, from, through] of denied.slice(0, 3)) commit(AFTER, `memory(gap #${gap}): write: notes/g`, `notes/g${gap}.md`, review(`${from}-${through}`));
  commit(AFTER, 'memory(manual): write: notes/g', 'notes/g14.md', review('1350-1360'));
  commit(AFTER, 'memory(context-full): write: core/x', 'core/x.md', review('1499-1600'));
  for (const [gap, from, through] of [[87, 100, 199], [122, 200, 299], [167, 300, 399], [172, 400, 499]] as const) {
    expect([gap, proof(gap, from, through)]).toEqual([gap, true]);
  }
  for (const [gap, from, through] of denied) expect([gap, proof(gap, from, through)]).toEqual([gap, false]);
});

test('the rows of a Review are read from Okfy-Span too, beside the trailer of older commits, and from no other writer\'s span', () => {
  const span = (rows: string, actor = 'memory-review/1') => ({ op: true, span: rows, actor });
  const { commit, history } = bundle();
  commit(BEFORE, 'memory(early): write: notes/a', 'notes/a.md', review('1-90'));
  commit(BEFORE, 'memory(cache-ttl): write: notes/a', 'notes/a.md', span('91-99'));
  commit(AFTER, 'memory(gap #87): write: page', PAGE, span('100-199'));
  commit(AFTER, 'memory(quiet): write: notes/a', 'notes/a.md', span('300-400'));
  expect(history(87, 100, 199)).toBe('clean');
  expect(history(88, 200, 299)).toBe('clean');
  // A Review that read the rows of the gap wrote a note.
  expect(history(89, 350, 360)).toBe('wrote');
  // Only new commits, and the first of them is the anchor.
  const fresh = bundle();
  fresh.commit(BEFORE, 'memory(early): write: notes/a', 'notes/a.md', span('1-90'));
  expect(fresh.history(3, 100, 199)).toBe('clean');
  fresh.commit(AFTER, 'memory(early): write: notes/a', 'notes/a.md', span('7'));
  expect(fresh.history(3, 100, 199)).toBe('unproven');
  // The span of another writer names rows of another source: its commit is one with no rows known.
  const other = bundle();
  other.commit(BEFORE, 'memory(early): write: notes/a', 'notes/a.md', span('1-90'));
  other.commit(AFTER, 'memory(nightly): write: notes/b', 'notes/b.md', span('100-199', 'importer/2'));
  expect(other.history(3, 100, 199)).toBe('unanchored');
});

test('no proof: no anchor before the gap, an operation with no rows after it, a malformed mark, a shallow history', () => {
  const none = bundle();
  none.commit(BEFORE, 'baseline', 'notes/a.md');
  expect(none.proof(3, 100, 199)).toBe(false);
  none.commit(AFTER, 'memory(early): write: notes/a', 'notes/a.md', review('1-50'));
  expect(none.proof(3, 100, 199)).toBe(false); // made after the gap was recorded
  for (const trailers of [{ op: true }, { seq: '7' }]) {
    const b = bundle();
    b.commit(BEFORE, 'memory(early): write: notes/a', 'notes/a.md', review('1-50'));
    expect(b.proof(3, 100, 199)).toBe(true);
    b.commit(AFTER, 'write: notes/b', 'notes/b.md', trailers);
    expect(b.proof(3, 100, 199)).toBe(false);
  }
  const whole = bundle();
  whole.commit(BEFORE, 'memory(early): write: notes/a', 'notes/a.md', review('1-50'));
  whole.commit(BEFORE, 'memory(early): write: notes/a', 'notes/a.md', review('51-60'));
  const shallow = join(whole.dir, '..', `${whole.dir.split('/').at(-1)}-shallow`);
  dirs.push(shallow);
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${whole.dir}`, shallow], { env: { PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  expect(whole.proof(3, 100, 199)).toBe(true);
  expect(whole.proof(3, 100, 199, shallow)).toBe(false);
});

test('a matching commit is found anywhere in the history: before the anchor, on a merged side branch, by rows alone; no repository and an unknown-trigger commit give no anchor', () => {
  const early = bundle();
  early.commit(BEFORE, 'memory(gap #3): write: notes/g', 'notes/g.md', review('100-199'));
  early.commit(BEFORE, 'memory(early): write: notes/a', 'notes/a.md', review('1-50'));
  expect(early.history(3, 100, 199)).toBe('wrote');
  expect(early.history(undefined, 150, 160)).toBe('wrote');
  expect(early.history(undefined, 300, 399)).toBe('clean');

  const side = bundle();
  side.commit(BEFORE, 'memory(early): write: notes/a', 'notes/a.md', review('1-50'));
  side.git(AFTER, 'checkout', '-q', '-b', 'side');
  side.commit(BEFORE, 'memory(gap #3): write: notes/g', 'notes/g.md', review('100-199'));
  side.git(AFTER, 'checkout', '-q', 'main');
  side.commit(AFTER, 'a person writes', 'notes/p.md');
  side.git(AFTER, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
  expect(side.history(3, 100, 199)).toBe('wrote');

  const unknown = bundle();
  unknown.commit(BEFORE, 'memory(unknown): write: notes/a', 'notes/a.md', review('1-50'));
  // Every write of the history names its rows, and none is the gap's; one that names none takes that away.
  expect(unknown.history(3, 100, 199)).toBe('labelled');
  unknown.commit(BEFORE, 'write: notes/b', 'notes/b.md', { op: true });
  expect(unknown.history(3, 100, 199)).toBe('unanchored');

  const bare = mkdtempSync(join(tmpdir(), 'gap-none-'));
  dirs.push(bare);
  expect(unknown.history(3, 100, 199, bare)).toBe('no-repository');
});

test('a rollback sign and a write with no rows after the gap\'s anchor are needed together, for each gap by itself', () => {
  const { dir, commit, history } = bundle();
  commit(BEFORE, 'memory(early): write: notes/a', 'notes/a.md', review('1-50'));
  commit(AFTER, 'memory(quiet): write: notes/a', 'notes/a.md', review('5000-5100'));
  // A newer labelled commit alone: the Chronicle ends at row 300.
  expect(history(3, 100, 199, dir, 300)).toBe('clean');
  commit(AFTER, 'write: notes/b', 'notes/b.md', { op: true });
  expect(history(3, 100, 199, dir, 300)).toBe('ahead');
  // The same write with no newer rows: not that.
  expect(history(3, 100, 199, dir, 5100)).toBe('unanchored');
  // A gap whose anchor stands after the unlabelled write is not held by it.
  commit(AFTER.replace('12-11', '12-09'), 'memory(early): write: notes/a', 'notes/a.md', review('200-250'));
  expect(history(7, 260, 280, dir, 300)).toBe('clean');
  expect(history(3, 100, 199, dir, 300)).toBe('ahead');
  // No anchor before the gap: nothing to stand after.
  expect(history(9, 0, 0, dir, 300)).toBe('unanchored');
});
