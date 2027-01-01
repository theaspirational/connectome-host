/** The pages that say how facts and rules are used (guides.ts): their examples run on the engine, and they are shown only while the rules are on. */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { coreTextBytes, snapshot, withoutCorePage } from '../extensions/bundle-memory/bundle-store.js';
import { tableRows } from '../extensions/bundle-memory/facts.js';
import { GUIDE_CORE, GUIDE_NOTE, guidePages, hostPageType } from '../extensions/bundle-memory/guides.js';
import { MainReads } from '../extensions/bundle-memory/main-reads.js';
import { FactsKept, scopedRead, scopedSearch } from '../extensions/bundle-memory/notes-scope.js';
import { askRules } from '../extensions/bundle-memory/rules-read.js';
import { concludes, isEventHead } from '../extensions/bundle-memory/rules.js';
import { memoryOf } from './fixtures/rules-memory.js';

const [core, note] = guidePages().map(({ text }) => text) as [string, string];
const AS_OF = Date.parse('2026-12-16T12:00+02:00');
const facts = () => memoryOf([{ id: 'notes/facts/main', text: note.replace(/^type: .*$/m, 'type: facts') }, { id: 'notes/rules/main', text: note.replace(/^type: .*$/m, 'type: rules') }], 'Europe/Kyiv');
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function bundle(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'guides-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'x');
  return root;
}

describe('the examples of the note', () => {
  test('its rows and rules can all be used', () => {
    const own = facts();
    expect([own.lines.length, tableRows(note, isEventHead).length]).toEqual([3, 4]);
    const made = concludes(own, own.rules, AS_OF);
    expect([made.faults, made.silent, [...made.withheld]]).toEqual([[], [], []]);
    expect(made.reminders.map(({ at, tuple }) => [new Date(at).toISOString(), tuple.values[1]!.text])).toEqual([['2026-12-16T06:00:00.000Z', 'vitamin D']]);
  });
  test('each question gives the answer that stands beside it', () => {
    const asked = [...note.matchAll(/^- `(.+)` gives (.+)\.$/gm)];
    expect(asked).toHaveLength(6);
    for (const [, conditions, answer] of asked) {
      const { answers } = askRules(facts(), { conditions }, AS_OF) as { answers: string[] };
      expect([conditions, answers.map(one => one.split(' | ')[0])]).toEqual([conditions, [answer]]);
    }
  });
  test('the other rule in its text can be used once there is such an event', () => {
    const [rule] = /remind\("doctor", W\).*?on T\./.exec(note)!;
    const own = memoryOf([{ id: 'notes/facts/main', text: '---\ntype: facts\ntitle: dentist\n---\n| event | on | basis |\n| --- | --- | --- |\n| visit | 2026-12-17T10:00+02:00 | said Ola |\n' }, { id: 'notes/rules/main', text: `---\ntype: rules\n---\n\`\`\`prolog\n${rule}\n\`\`\`\n` }], 'Europe/Kyiv');
    const made = concludes(own, own.rules, AS_OF);
    expect([made.faults, made.reminders.map(({ at }) => new Date(at).toISOString())]).toEqual([[], ['2026-12-17T06:00:00.000Z']]);
  });
  test('the page of core is a few lines, and the note one page', () => {
    expect(core.split('---\n')[2]!.length).toBeLessThan(950);
    expect(Buffer.byteLength(note)).toBeLessThan(8 * 1024);
    expect([hostPageType(['Memory', 'timeline']), hostPageType(['timeline', 'facts', 'Concept', 'rules'])]).toEqual(['Memory', 'Concept']);
  });
});

describe('they are shown only while the rules are on', () => {
  const files = { [`${GUIDE_CORE}.md`]: core, 'core/a.md': '---\ntype: Memory\n---\nA rule.\n', [`${GUIDE_NOTE}.md`]: note, 'notes/b.md': '---\ntype: Memory\ntitle: B\n---\nFacts.\n' };
  test('in the text of core; what names the version stays that of all files', () => {
    const all = snapshot([{ relativePath: 'core/a.md', content: files['core/a.md']! }, { relativePath: `${GUIDE_CORE}.md`, content: core }]);
    const shown = withoutCorePage(all, GUIDE_CORE);
    expect([shown.text, shown.sha256 === all.sha256, coreTextBytes(shown) < coreTextBytes(all)]).toEqual(['## core/a.md\nA rule.', true, true]);
    expect(withoutCorePage(shown, GUIDE_CORE)).toBe(shown);
  });
  test('in a list, a tree, a read and a search, of the files and of the commit', async () => {
    const root = bundle(files);
    const hits = async (input: Record<string, unknown>) => ({ prefix: input.prefix, commit: input.commit, results: [{ id: GUIDE_NOTE, score: 2 }, { id: 'notes/b', score: 1 }] });
    for (const [option, shown] of [[undefined, false], [{ timeZone: 'UTC' }, false], [{ timeZone: 'UTC', rules: true as const }, true]] as const) {
      const ids = [...(shown ? [] : ['notes/b']), ...(shown ? ['notes/b', GUIDE_NOTE] : [])];
      expect((scopedRead(root, 'okfy_overview', {}, option) as { concepts: Array<{ id: string }> }).concepts.map(({ id }) => id)).toEqual(ids);
      const read = (): unknown => scopedRead(root, 'okfy_show', { concept_id: GUIDE_NOTE }, option);
      if (shown) expect(read()).toBeUndefined(); else expect(read).toThrow('the setting for them is off');
      const main = new MainReads(root, option);
      const answer = async (tool: string, input: object) => main.call(tool, input as Record<string, unknown>, hits);
      expect(JSON.parse((await answer('okfy_overview', { depth: 3 })).text).pages).toBe(ids.length);
      expect((await answer('okfy_show', { concept_id: GUIDE_NOTE })).text.includes('conditions')).toBe(shown);
      const found = [JSON.parse((await answer('okfy_query', { text: 'facts' })).text), await scopedSearch(root, { text: 'facts' }, hits, false, option && new FactsKept(option))] as Array<{ results: Array<{ id: string }> }>;
      for (const { results } of found) expect(results.map(({ id }) => id).sort()).toEqual(ids);
    }
  });
});

describe('scripts/facts-by-subject.ts --rules', () => {
  test('a new page for a subject is in that commit too', () => {
    const old = '---\ntype: Memory\ntitle: Facts\ndescription: Values that change, a dated row for each change\n---\n| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n| Harbor | contact | Ihor | 2026-12-01 |  | said Ada |\n';
    const root = bundle({ ...PLAN, 'notes/facts/main.md': old });
    run(root, '--rules', '--write');
    git(root, 'commit', '-qam', 'x');
    expect(git(root, 'status', '--porcelain')).toBe('');
    expect(git(root, 'show', 'HEAD:notes/facts/harbor.md')).toContain('| contact | Ihor |');
  });
  const PLAN = { 'meta/extraction-plan.md': '---\ntype: ExtractionPlan\ntypes: [Memory, timeline]\n---\nText.\n', 'notes/b.md': '---\ntype: Memory\n---\nB.\n' };
  const run = (root: string, ...args: string[]) => execFileSync('bun', [join(import.meta.dir, '../extensions/bundle-memory/scripts/facts-by-subject.ts'), root, ...args], { encoding: 'utf8' });
  const path = (root: string, id: string) => join(root, `${id}.md`);
  test('adds them for the commit that declares the types, and never again', () => {
    const root = bundle(PLAN);
    expect(run(root, '--write')).not.toContain(GUIDE_CORE);
    expect(run(root, '--rules')).toContain(`${GUIDE_CORE}, ${GUIDE_NOTE}`);
    expect(existsSync(path(root, GUIDE_CORE))).toBe(false);
    run(root, '--rules', '--write');
    git(root, 'commit', '-qam', 'Turn rules on');
    expect(git(root, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort()).toEqual([`${GUIDE_CORE}.md`, 'meta/extraction-plan.md', `${GUIDE_NOTE}.md`].sort());
    writeFileSync(path(root, GUIDE_NOTE), `${note}\nMine.\n`);
    git(root, 'rm', '-q', `${GUIDE_CORE}.md`);
    git(root, 'commit', '-qam', 'Mine');
    expect(run(root, '--rules', '--write')).not.toContain(GUIDE_CORE);
    // Where git says nothing of the past they are not taken for new.
    const bare = bundle(PLAN);
    rmSync(join(bare, '.git'), { recursive: true });
    run(bare, '--rules', '--write');
    expect(existsSync(path(bare, GUIDE_CORE))).toBe(false);
    expect([existsSync(path(root, GUIDE_CORE)), readFileSync(path(root, GUIDE_NOTE), 'utf8').endsWith('Mine.\n'), git(root, 'status', '--porcelain')]).toEqual([false, true, '']);
  });
});
