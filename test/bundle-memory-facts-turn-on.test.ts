// The options facts and rules turned on: what the first start with them puts into the memory, and what it leaves alone (facts-turn-on.ts).
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseDeclaredConceptTypes } from '../extensions/bundle-memory/bundle-store.js';
import { turnOn, turnOnFault } from '../extensions/bundle-memory/facts-turn-on.js';
import { GUIDE_CORE, GUIDE_NOTE } from '../extensions/bundle-memory/guides.js';
import { prepareBundle } from '../extensions/bundle-memory/scripts/facts-by-subject.js';
import { PROGRAMS } from './fixtures/programs.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...PROGRAMS, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
const PLAN = 'meta/extraction-plan.md', plan = (types: string) => `---\ntype: ExtractionPlan\ntypes: [${types}]\n---\nText.\n`;
function bundle(files: Record<string, string> = {}, named = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-turn-on-')));
  roots.push(root);
  const put = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  git(root, 'init', '-q', '-b', 'main');
  for (const [path, text] of Object.entries({ [PLAN]: plan('Memory, timeline'), 'notes/b.md': '---\ntype: Memory\n---\nB.\n', ...files })) put(path, text);
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Harbor', '-c', 'user.email=harbor@example.invalid', 'commit', '-qm', 'First');
  if (named) { git(root, 'config', 'user.name', 'Agent'); git(root, 'config', 'user.email', 'agent@example.invalid'); }
  const store = { rootPath: root, declaredConceptTypes: (committed = false) => parseDeclaredConceptTypes(committed ? `${git(root, 'show', `HEAD:${PLAN}`)}\n` : readFileSync(join(root, PLAN), 'utf8')) };
  const commits = () => Number(git(root, 'rev-list', '--count', 'HEAD'));
  return { root, put, store, commits, clean: () => git(root, 'status', '--porcelain'), changed: () => git(root, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort() };
}
const TRIAL = '---\ntype: Memory\ntitle: Facts\ndescription: Values that change, a dated row for each change\n---\n| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n| Harbor | contact | Ihor | 2026-12-01 |  | said Ada |\n';
const GUIDES = [`${GUIDE_CORE}.md`, `${GUIDE_NOTE}.md`];

describe('facts and rules turned on', () => {
  test('one commit with the types and the two pages, by the memory\'s own author, and nothing at the next start', () => {
    const b = bundle();
    expect(turnOn(b.store, ['facts', 'rules'])).toHaveLength(1);
    expect([b.commits(), b.clean(), b.changed(), b.store.declaredConceptTypes(true), git(b.root, 'log', '-1', '--format=%an %s')])
      .toEqual([2, '', [...GUIDES, PLAN].sort(), ['Memory', 'timeline', 'facts', 'rules'], 'Agent Turn facts and rules on']);
    expect([turnOn(b.store, ['facts', 'rules']), turnOn(b.store, ['facts']), b.commits()]).toEqual([[], [], 2]);
  });
  test('facts alone: the type and no page; rules later: the rest. Without a name in its Git settings the last author commits', () => {
    const b = bundle({}, false);
    turnOn(b.store, ['facts']);
    expect([b.changed(), git(b.root, 'log', '-1', '--format=%an')]).toEqual([[PLAN], 'Harbor']);
    turnOn(b.store, ['facts', 'rules']);
    expect([b.changed(), b.commits(), b.clean()]).toEqual([[...GUIDES, PLAN].sort(), 3, '']);
  });
  test('a page that somebody took out is not put back when the option is turned on again', () => {
    const b = bundle();
    turnOn(b.store, ['facts', 'rules']);
    git(b.root, 'rm', '-q', GUIDES[0]!);
    b.put(PLAN, plan('Memory, timeline'));
    git(b.root, 'commit', '-qam', 'Mine');
    turnOn(b.store, ['facts', 'rules']);
    expect([existsSync(join(b.root, GUIDES[0]!)), b.changed(), b.clean()]).toEqual([false, [PLAN], '']);
  });
  test('other work that is not committed stays as it was, staged or not', () => {
    const b = bundle();
    b.put('notes/b.md', 'mine\n');
    b.put('notes/new.md', 'new\n');
    git(b.root, 'add', 'notes/new.md');
    const before = b.clean();
    turnOn(b.store, ['facts', 'rules']);
    expect([b.clean(), b.changed()]).toEqual([before, [...GUIDES, PLAN].sort()]);
  });
  test('an uncommitted edit of the plan, or a page of another text at a guide\'s place, is named and nothing is changed', () => {
    for (const [path, text] of [[PLAN, `${plan('Memory, timeline')}Mine.\n`], [GUIDES[1]!, 'Mine.\n']] as const) {
      const b = bundle();
      b.put(path, text);
      const before = b.clean();
      expect(() => turnOn(b.store, ['facts', 'rules'])).toThrow(`are not committed: ${path}`);
      expect([b.clean(), b.commits(), readFileSync(join(b.root, path), 'utf8')]).toEqual([before, 1, text]);
    }
  });
  test('a start that was cut at any point is finished by the next one; what a person changed since is theirs', () => {
    const old = { 'notes/facts/main.md': TRIAL };
    const files = [...prepareBundle(bundle(old).root, true).files];
    expect(files).toHaveLength(5);
    for (let n = 0; n <= files.length; n++) for (const staged of [false, true]) {
      const b = bundle(old);
      const hash = (text: string) => createHash('sha256').update(text).digest('hex');
      writeFileSync(join(b.root, '.git/connectome-turn-on.json'), JSON.stringify(Object.fromEntries(files.map(([path, text]) => [path, text === null ? null : hash(text)]))));
      for (const [path, text] of files.slice(0, n)) { if (text === null) rmSync(join(b.root, path)); else b.put(path, text); }
      if (staged) git(b.root, 'add', '-A');
      expect(turnOnFault(b.store, ['facts', 'rules'])).toBeNull();
      turnOn(b.store, ['facts', 'rules']);
      expect([b.commits(), b.clean(), b.changed(), existsSync(join(b.root, '.git/connectome-turn-on.json'))]).toEqual([2, '', files.map(([path]) => path).sort(), false]);
      if (n !== files.length || staged) continue;
      const edited = bundle(old);
      writeFileSync(join(edited.root, '.git/connectome-turn-on.json'), JSON.stringify({ [PLAN]: hash(plan('Memory, timeline, facts, rules')) }));
      edited.put(PLAN, `${plan('Memory, timeline, facts, rules')}Mine.\n`);
      expect(() => turnOn(edited.store, ['facts', 'rules'])).toThrow(`are not committed: ${PLAN}`);
      expect(readFileSync(join(edited.root, PLAN), 'utf8')).toEndWith('Mine.\n');
    }
  });
  test('a commit that Git refuses: the reason is told and the memory is as it was', () => {
    const b = bundle({ 'notes/facts/main.md': TRIAL });
    b.put('.git/refs/heads/main.lock', '');
    expect(() => turnOn(b.store, ['facts', 'rules'])).toThrow('main.lock');
    expect([b.clean(), b.commits(), existsSync(join(b.root, GUIDES[0]!)), readFileSync(join(b.root, 'notes/facts/main.md'), 'utf8')]).toEqual(['', 1, false, TRIAL]);
    rmSync(join(b.root, '.git/refs/heads/main.lock'));
    expect(turnOn(b.store, ['facts', 'rules'])).toHaveLength(1);
  });
  test('the lock that a killed OKFy left goes, and pages of its cut publication are not in the way', () => {
    const b = bundle();
    // Published: the branch has the page, the index not yet.
    b.put('notes/facts/harbor.md', 'x\n');
    git(b.root, 'add', '-A'); git(b.root, 'commit', '-qm', 'Published'); git(b.root, 'rm', '-q', '--cached', 'notes/facts/harbor.md');
    b.put('.git/index.lock', 'okfy publication\n');
    utimesSync(join(b.root, '.git/index.lock'), 1, 1);
    turnOn(b.store, ['facts', 'rules']);
    expect([b.changed(), existsSync(join(b.root, '.git/index.lock')), git(b.root, 'ls-tree', '--name-only', 'HEAD', 'notes/facts/harbor.md')]).toEqual([[...GUIDES, PLAN].sort(), false, 'notes/facts/harbor.md']);
  });
  test('the owner\'s commit hook is not asked', () => {
    const b = bundle();
    writeFileSync(join(b.root, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(turnOn(b.store, ['facts'])).toHaveLength(1);
  });
  test('a branch of the memory that has the types and never had the pages gets them', () => {
    const b = bundle({ [PLAN]: plan('Memory, timeline, facts, rules') });
    expect(turnOn(b.store, ['facts'])).toEqual([]);
    expect(turnOn(b.store, ['facts', 'rules'])).toHaveLength(1);
    expect([b.changed(), turnOn(b.store, ['facts', 'rules'])]).toEqual([[...GUIDES].sort(), []]);
    // And no start is refused for their sake.
    const other = bundle({ [PLAN]: plan('Memory, timeline, facts, rules') });
    other.put(PLAN, `${plan('Memory, timeline, facts, rules')}Mine.\n`);
    expect(turnOn(other.store, ['facts', 'rules'])[0]).toContain(`were not added: these changes in ${other.root} are not committed: ${PLAN}`);
  });
  test('asked beforehand, it names what is in the way and changes nothing', () => {
    const [b, detached] = [bundle(), bundle()];
    expect([turnOnFault(b.store, ['facts', 'rules']), b.clean(), b.commits()]).toEqual([null, '', 1]);
    b.put(PLAN, `${plan('Memory, timeline')}Mine.\n`);
    expect(turnOnFault(b.store, ['facts', 'rules'])).toContain(`are not committed: ${PLAN}`);
    git(detached.root, 'checkout', '-q', '--detach');
    expect(turnOnFault(detached.store, ['facts'])).toContain('no branch is checked out');
    expect(() => turnOn(detached.store, ['facts'])).toThrow('no branch is checked out');
  });
  test('the tables of an earlier trial go to their subjects in the same commit', () => {
    const b = bundle({ 'notes/facts/main.md': TRIAL });
    turnOn(b.store, ['facts']);
    expect([b.changed(), b.clean()]).toEqual([['meta/extraction-plan.md', 'notes/facts/harbor.md', 'notes/facts/main.md'], '']);
  });
});
