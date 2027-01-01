// Under gitPublication a Review's search, pages and listing are of the commit the checked-out branch names, never of
// files that are being replaced. The real OKFy over stdio, a fictional bundle, no provider or network.
import { PROGRAMS } from './fixtures/programs.js';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BundleStore } from '../extensions/bundle-memory/bundle-store.js';
import { digest, openReviewMemory, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';

const PYTHON = process.env.OKFY_PUBLICATION_PYTHON ?? '';
if (PYTHON && !existsSync(PYTHON)) throw new Error('OKFY_PUBLICATION_PYTHON names no file');

let root: string;
let bundle: string;
const open: ReviewMemory[] = [];
const env = { ...PROGRAMS, PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (...args: string[]) => execFileSync('git', ['-C', bundle, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env }).trim();
const page = (title: string, body: string) => `---\ntype: note\ntitle: ${title}\ndescription: d\n---\n${body}\n`;
const write = (id: string, text: string) => {
  mkdirSync(dirname(join(bundle, id)), { recursive: true });
  writeFileSync(join(bundle, `${id}.md`), text);
};
const commit = () => { git('add', '-A'); git('commit', '-q', '-m', 'x'); };
const review = async (withHead: boolean) => {
  const store = new BundleStore({ bundlePath: bundle, dnaSha256: '' });
  const scratch = join(root, 'scratch');
  mkdirSync(scratch, { recursive: true });
  chmodSync(scratch, 0o700);
  const memory = await openReviewMemory({ id: 'memory', command: PYTHON, args: ['-B', '-m', 'okfy_mcp', 'serve', bundle],
    env: { ...env, HOME: root, TMPDIR: root } }, { journal: () => null, scratch, ...(withHead ? { head: () => store.gitHead() } : {}) });
  open.push(memory);
  return memory;
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-review-commit-')));
  bundle = join(root, 'bundle');
  write('meta/purpose', '---\ntype: Purpose\ntitle: p\n---\np\n');
  write('core/rule', page('Rule', 'Roses are red.'));
  write('notes/a', page('First', 'Garden one.'));
  write('notes/b', page('Second', 'Garden one.'));
  git('init', '-q', '-b', 'main');
  commit();
});
afterEach(async () => {
  for (const memory of open.splice(0)) await memory.close();
  rmSync(root, { recursive: true, force: true });
});

test.skipIf(!PYTHON)('half of a new version on disk: every read is still the whole old one, and the next version is read once it is committed', async () => {
  const memory = await review(true);
  // As a publication or a checkout leaves the files on its way: one page new, one gone, one more, one not a page any more.
  const next = page('First', 'Orchard two.');
  write('notes/a', next);
  rmSync(join(bundle, 'notes/b.md'));
  write('notes/c', page('Third', 'Orchard two.'));
  write('core/rule', 'half of a fi');
  expect((await memory.query('garden')).results.map(hit => hit.id).sort()).toEqual(['notes/a', 'notes/b']);
  expect((await memory.query('orchard')).results).toEqual([]);
  const old = page('First', 'Garden one.');
  expect(await memory.show('notes/a')).toMatchObject({ exists: true, content: old, sha256: digest(old), truncated: false });
  expect(await memory.show('notes/b')).toMatchObject({ exists: true });
  expect(await memory.show('notes/c')).toEqual({ id: 'notes/c', exists: false, truncated: false });
  expect((await memory.show('core/rule')).content).toContain('Roses are red.');
  expect(await memory.list()).toEqual({ concepts: [{ id: 'core/rule', title: 'Rule' }, { id: 'notes/a', title: 'First' }, { id: 'notes/b', title: 'Second' }] });

  write('core/rule', page('Rule', 'Roses are red.'));
  commit();
  const shown = await memory.show('notes/a');
  expect([shown.sha256, shown.commit]).toEqual([digest(next), git('rev-parse', 'HEAD')]);
  // What a Gap Review is told of a page: when its file last changed in the version it was shown, whatever changed since.
  const store = new BundleStore({ bundlePath: bundle, dnaSha256: '' });
  git('commit', '-q', '--amend', '--no-edit', '--date', '2026-12-10T09:00:00+02:00');
  const { commit: read } = await memory.show('notes/a');
  write('notes/a', page('First', 'Later.'));
  commit();
  expect(store.pageWrittenAt(read!, 'notes/a')).toBe('2026-12-10T07:00:00.000Z');
  expect([store.pageWrittenAt(read!, 'notes/none'), store.pageWrittenAt('main', 'notes/a')]).toEqual([null, null]);
  write('notes/a', next);
  commit();
  expect((await memory.query('orchard')).results.map(hit => hit.id).sort()).toEqual(['notes/a', 'notes/c']);
  expect((await memory.list()).concepts.map(concept => concept.id)).toEqual(['core/rule', 'notes/a', 'notes/c']);
}, 60_000);

test.skipIf(!PYTHON)('without a commit to read (no gitPublication) the files are read, as before', async () => {
  const memory = await review(false);
  write('notes/a', page('First', 'Orchard two.'));
  expect((await memory.query('orchard')).results.map(hit => hit.id)).toEqual(['notes/a']);
  const shown = await memory.show('notes/a');
  expect(shown.content).toContain('Orchard two.');
  // No commit, so no date of one is said of what can be a draft.
  expect(shown.commit).toBeUndefined();
}, 60_000);
