// The options facts and rules turned on: what the first start with them puts into the memory, and what it leaves alone (facts-turn-on.ts).
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseDeclaredConceptTypes } from '../extensions/bundle-memory/bundle-store.js';
import { turnOn } from '../extensions/bundle-memory/facts-turn-on.js';
import { GUIDE_CORE, GUIDE_NOTE, guidePages } from '../extensions/bundle-memory/guides.js';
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
  test('a start that was cut after any of its files is finished by the next one', () => {
    const files = [[PLAN, plan('Memory, timeline, facts, rules')], ...guidePages('Memory').map(({ id, text }) => [`${id}.md`, text])] as Array<[string, string]>;
    for (let n = 1; n <= files.length; n++) {
      const b = bundle();
      for (const [path, text] of files.slice(-n)) b.put(path, text);
      turnOn(b.store, ['facts', 'rules']);
      expect([b.commits(), b.clean(), b.changed()]).toEqual([2, '', [...GUIDES, PLAN].sort()]);
    }
  });
  test.skipIf(process.platform === 'win32')('a commit hook that refuses: the reason is told and the memory is as it was', () => {
    const b = bundle();
    writeFileSync(join(b.root, '.git/hooks/pre-commit'), '#!/bin/sh\necho "only the owner commits" >&2\nexit 1\n', { mode: 0o755 });
    expect(() => turnOn(b.store, ['facts', 'rules'])).toThrow('only the owner commits');
    expect([b.clean(), b.commits(), existsSync(join(b.root, GUIDES[0]!))]).toEqual(['', 1, false]);
  });
  test('the tables of an earlier trial go to their subjects in the same commit', () => {
    const old = '---\ntype: Memory\ntitle: Facts\ndescription: Values that change, a dated row for each change\n---\n| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n| Harbor | contact | Ihor | 2026-12-01 |  | said Ada |\n';
    const b = bundle({ 'notes/facts/main.md': old });
    turnOn(b.store, ['facts']);
    expect([b.changed(), b.clean()]).toEqual([['meta/extraction-plan.md', 'notes/facts/harbor.md', 'notes/facts/main.md'], '']);
  });
});
