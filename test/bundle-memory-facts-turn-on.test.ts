// The options facts and rules turned on: what the first start with them puts into the memory, and what it leaves alone (facts-turn-on.ts).
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseDeclaredConceptTypes } from '../extensions/bundle-memory/bundle-store.js';
import { turnOn, turnOnFault } from '../extensions/bundle-memory/facts-turn-on.js';
import { GUIDE_CORE, GUIDE_NOTE } from '../extensions/bundle-memory/guides.js';
import { PROGRAMS } from './fixtures/programs.js';

setDefaultTimeout(60_000);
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
  test('an uncommitted edit of the plan is named and nothing is changed; a page of their own at a guide\'s place stays theirs', () => {
    const b = bundle();
    const text = `${plan('Memory, timeline')}Mine.\n`;
    b.put(PLAN, text);
    expect(() => turnOn(b.store, ['facts', 'rules'])).toThrow('are not committed');
    expect([b.commits(), readFileSync(join(b.root, PLAN), 'utf8')]).toEqual([1, text]);
    const other = bundle();
    other.put(GUIDES[1]!, 'Mine.\n');
    turnOn(other.store, ['facts', 'rules']);
    expect([other.changed(), readFileSync(join(other.root, GUIDES[1]!), 'utf8')]).toEqual([[GUIDES[0]!, PLAN].sort(), 'Mine.\n']);
  });
  test('a start that was cut: before the branch moved nothing was touched, and after it the next start lets the files follow', () => {
    const whole = bundle();
    turnOn(whole.store, ['facts', 'rules']);
    const texts = Object.fromEntries([...GUIDES, PLAN].map(path => [path, readFileSync(join(whole.root, path), 'utf8')]));
    const marker = (b: ReturnType<typeof bundle>) => join(b.root, '.git/connectome-turn-on.json');
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    for (const at of [-2, -1, 0, 1, 2, 3, 4]) {
      const b = bundle();
      const before = git(b.root, 'rev-parse', 'HEAD');
      turnOn(b.store, ['facts', 'rules']);
      const made = git(b.root, 'rev-parse', 'HEAD'), was: Record<string, string | null> = { [PLAN]: sha(plan('Memory, timeline')) };
      // As it was, and then as much of it as had been done.
      git(b.root, 'reset', '-q', '--hard', before);
      if (at === -2) writeFileSync(marker(b), '{"commit":"');
      else writeFileSync(marker(b), JSON.stringify({ commit: made, files: Object.fromEntries(Object.entries(texts).map(([path, text]) => [path, { was: was[path] ?? null, text }])) }));
      if (at >= 0) git(b.root, 'update-ref', 'refs/heads/main', made);
      for (const path of Object.keys(texts).slice(0, Math.max(0, at))) b.put(path, texts[path]!);
      if (at === 4) git(b.root, 'reset', '-q');
      expect(turnOnFault(b.store, ['facts', 'rules'])).toBeNull();
      if (at === 1) b.put(PLAN, 'Mine since.\n');
      turnOn(b.store, at === 2 ? [] : ['facts', 'rules']);
      expect([b.commits(), b.clean(), existsSync(marker(b))]).toEqual([2, at === 1 ? `M ${PLAN}` : '', false]);
      if (at === 1) expect(readFileSync(join(b.root, PLAN), 'utf8')).toBe('Mine since.\n');
      expect(b.store.declaredConceptTypes(true)).toEqual(['Memory', 'timeline', 'facts', 'rules']);
    }
  });
  test('a commit that Git refuses: the reason is told and the memory is as it was', () => {
    const b = bundle();
    b.put('.git/refs/heads/main.lock', '');
    utimesSync(join(b.root, '.git/refs/heads/main.lock'), new Date(), new Date(Date.now() - 60_000));
    const sleep = spyOn(Bun, 'sleepSync').mockImplementation(() => {}), clock = spyOn(performance, 'now');
    let now = 0;
    clock.mockImplementation(() => now += 1000);
    try { expect(() => turnOn(b.store, ['facts', 'rules'])).toThrow('main.lock'); } finally { sleep.mockRestore(); clock.mockRestore(); }
    expect([b.clean(), b.commits(), existsSync(join(b.root, GUIDES[0]!))]).toEqual(['', 1, false]);
    rmSync(join(b.root, '.git/refs/heads/main.lock'));
    expect(turnOn(b.store, ['facts', 'rules'])).toHaveLength(1);
  });
  test('the lock that a killed OKFy left goes, whatever its clock said, and pages of its cut publication are not in the way', () => {
    for (const stamp of [1, Date.now() / 1000 + 86_400]) {
      const b = bundle();
      // Published: the branch has the page, the index not yet.
      b.put('notes/facts/harbor.md', 'x\n');
      git(b.root, 'add', '-A'); git(b.root, 'commit', '-qm', 'Published'); git(b.root, 'rm', '-q', '--cached', 'notes/facts/harbor.md');
      b.put('.git/index.lock', 'okfy publication\n');
      utimesSync(join(b.root, '.git/index.lock'), stamp, stamp);
      turnOn(b.store, ['facts', 'rules']);
      expect([b.changed(), existsSync(join(b.root, '.git/index.lock')), git(b.root, 'ls-tree', '--name-only', 'HEAD', 'notes/facts/harbor.md'), git(b.root, 'status', '--porcelain', '--', 'core', 'meta', 'notes/memory')])
        .toEqual([[...GUIDES, PLAN].sort(), false, 'notes/facts/harbor.md', '']);
    }
  });
  test.skipIf(process.platform === 'win32')('a plan or a folder that is a link, another repository around it, and bytes that are no text are refused with nothing written', () => {
    const link = bundle(), outside = join(link.root, '..', `${basename(link.root)}-plan.md`), around = bundle(), bytes = bundle();
    roots.push(outside);
    writeFileSync(outside, plan('Memory, timeline'));
    rmSync(join(link.root, PLAN));
    symlinkSync(outside, join(link.root, PLAN));
    git(link.root, 'commit', '-qam', 'A link');
    expect(() => turnOn(link.store, ['facts'])).toThrow('is a link');
    expect(readFileSync(outside, 'utf8')).toBe(plan('Memory, timeline'));
    around.put(`inner/${PLAN}`, plan('Memory, timeline'));
    expect(() => turnOn({ rootPath: join(around.root, 'inner'), declaredConceptTypes: () => ['Memory'] }, ['facts'])).toThrow('no Git repository of its own'.replace('no ', 'is not a '));
    writeFileSync(join(bytes.root, PLAN), Buffer.concat([Buffer.from(plan('Memory, timeline')), Buffer.from([0xff, 0x0a])]));
    git(bytes.root, 'commit', '-qam', 'Bytes');
    expect(() => turnOn(bytes.store, ['facts'])).toThrow('can be read here');
    expect([around.commits(), bytes.commits()]).toEqual([1, 2]);
  });
  test('ignored folders, a declaration with a comment or a list, and CRLF are no hindrance', () => {
    for (const types of ['types: [Memory, timeline,] # mine', 'types:\n  - Memory\n  - timeline', 'types:\r\n- Memory\r\n- timeline\r']) {
      const b = bundle({ [PLAN]: `---\ntype: ExtractionPlan\n${types}\n---\nText.\n`, '.gitignore': 'core/memory/\nnotes/facts/\n' });
      turnOn(b.store, ['facts', 'rules']);
      expect([b.store.declaredConceptTypes(true)?.slice().sort(), b.changed(), b.clean()]).toEqual([['Memory', 'facts', 'rules', 'timeline'], [...GUIDES, PLAN].sort(), '']);
    }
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
    expect(turnOn(other.store, ['facts', 'rules'])[0]).toContain('were not added');
  });
  test('asked beforehand, it names what is in the way and changes nothing', () => {
    const [b, detached] = [bundle(), bundle()];
    expect([turnOnFault(b.store, ['facts', 'rules']), b.clean(), b.commits()]).toEqual([null, '', 1]);
    b.put(PLAN, `${plan('Memory, timeline')}Mine.\n`);
    expect(turnOnFault(b.store, ['facts', 'rules'])).toContain('are not committed');
    git(detached.root, 'checkout', '-q', '--detach');
    expect(turnOnFault(detached.store, ['facts'])).toContain('no branch is checked out');
    expect(() => turnOn(detached.store, ['facts'])).toThrow('no branch is checked out');
  });
  test('the tables of an earlier trial, and a page that Git does not have, are let be', () => {
    const b = bundle({ 'notes/facts/main.md': TRIAL, '.gitignore': 'notes/facts/other.md\n' });
    b.put('notes/facts/other.md', TRIAL);
    turnOn(b.store, ['facts', 'rules']);
    expect([b.changed(), ...['main', 'other'].map(name => readFileSync(join(b.root, `notes/facts/${name}.md`), 'utf8'))]).toEqual([[...GUIDES, PLAN].sort(), TRIAL, TRIAL]);
  });
});
