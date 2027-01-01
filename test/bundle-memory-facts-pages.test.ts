/** Pages of facts, one for each subject (facts-write.ts, fact-id.ts), how they are read and kept (notes-scope.ts FactsKept), and memory--facts. Invented agents only. */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { factSlug } from '../extensions/bundle-memory/fact-id.js';
import { factRows, factsPage, holdsAt, readFacts, type Facts } from '../extensions/bundle-memory/facts.js';
import { factsAnswer, heldText } from '../extensions/bundle-memory/facts-read.js';
import { askFacts } from '../extensions/bundle-memory/facts-tool.js';
import { MAX_GIVEN_FACTS, MAX_GIVEN_NAMES, writeFacts, type GivenFact, type GivenName } from '../extensions/bundle-memory/facts-write.js';
import { MainReads } from '../extensions/bundle-memory/main-reads.js';
import { factsOnDisk, FactsKept, scopedRead } from '../extensions/bundle-memory/notes-scope.js';
import { FACTS_CALL_DEADLINE_MS, withFactsDeadline } from '../extensions/bundle-memory/okfy.js';
import { MAX_FACTS_WRITES } from '../extensions/bundle-memory/types.js';
import { bySubject, withFactsType } from '../extensions/bundle-memory/scripts/facts-by-subject.js';

type Pages = Array<{ id: string; text: string }>;
const HEAD = '| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n';
const row = (subject: string, property: string, value: string, from: string, more: Partial<GivenFact> = {}): GivenFact => ({ subject, property, value, from, to: '', basis: 'said Ada', ...more });
const put = (pages: Pages, facts: GivenFact[], names: GivenName[] = [], limit?: number, taken?: (id: string) => boolean): Pages => {
  const after = new Map(pages.map(({ id, text }) => [id, text]));
  for (const { id, mode, content } of writeFacts({ facts, names }, pages, 'UTC', { ...(taken ? { taken } : {}), ...(limit ? { limit } : {}) }).writes) {
    expect([id, mode]).toEqual([id, after.has(id) ? 'update' : 'create']);
    after.set(id, content);
  }
  return [...after].map(([id, text]) => ({ id, text }));
};
const ids = (pages: Pages): string[] => pages.map(({ id }) => id.replace('notes/facts/', '')).sort();
const now = (facts: Facts, subject: string, property: string): string | undefined => {
  const line = facts.lines.find(l => l.subjectNames.includes(subject) && l.propertyNames.includes(property));
  return line && heldText(holdsAt(line.rows, Date.parse('2027-06-01')));
};
const typed = (title: string, body: string, more = ''): string => `---\ntype: facts\ntitle: ${title}\ndescription: d\n${more}---\n${body}`;

describe('the file of a subject', () => {
  test('its name in Latin letters, as OKFy takes an ID', () => {
    const names: Array<[string, string]> = [['Oakley Vets', 'oakley-vets'], ['Олена (бухгалтер)', 'olena-bukhhalter'], ['Єва Їжак', 'yeva-yizhak'], ['Згурський', 'zghurskyi'], ["Мар'яна", 'mariana'], ['Ґалаґан', 'galagan'],
      ['Straße & Müller', 'strasse-muller'], ['  --A--  B ', 'a-b'], ['№ 5', 'no-5'], ['1047', '1047']];
    expect(names.map(([name]) => [name, factSlug(name)])).toEqual(names);
    for (const name of ['日本語', '🚀', '--', 'log', 'Index', 'names', '東京 5', 'x'.repeat(300), 'Дуже '.repeat(40), ...names.map(([one]) => one)]) {
      expect([name, factSlug(name)]).toEqual([name, expect.stringMatching(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)]);
      expect(factSlug(name).length).toBeLessThanOrEqual(70);
      expect(['index', 'log', 'names']).not.toContain(factSlug(name));
    }
    expect(factSlug('日本語')).not.toBe(factSlug('中文'));
  });
  test('two subjects of one file name get two pages, each with its own rows', () => {
    const subjects = ['C', 'C++', 'C#', 'Щербак', 'Шчербак'];
    let pages: Pages = [];
    for (const [i, subject] of subjects.entries()) pages = put(pages, [row(subject, 'limit', `v${i}`, '2026-12-01')]);
    pages = put(pages, subjects.map((subject, i) => row(subject, 'limit', `w${i}`, '2026-12-05')));
    expect(ids(pages)).toEqual(['c', 'c-2', 'c-3', 'shcherbak', 'shcherbak-2']);
    expect(subjects.map(subject => now(readFacts(pages, 'UTC'), subject, 'limit'))).toEqual(['w0', 'w1', 'w2', 'w3', 'w4']);
    for (const page of pages) expect(factsPage(page, 'UTC').rows).toHaveLength(2);
  });
  test('a title that YAML would read as something else comes back as it was', () => {
    for (const subject of ['true', 'Null', '1047', '2026-12-01', 'a: b', '#5', '"q" and \'r\'', '[x]', '- y', 'пам’ять | ніч', 'Ірина', 'a\\b', '*z', '& co', 'Yes']) {
      const pages = put(put([], [row(subject, 's', 'on', '2026-12-01')], [{ name: subject, also: ['no', '007', 'її "ім’я"'] }]), [row('007', 's', 'off', '2026-12-05')]);
      expect(pages).toHaveLength(1);
      expect([subject, factsPage(pages[0]!, 'UTC')]).toEqual([subject, expect.objectContaining({ title: subject, also: ['no', '007', 'її "ім’я"'], faults: [] })]);
      expect(now(readFacts(pages, 'UTC'), subject, 's')).toBe('off');
    }
  });
  test('a full page stays as it is; the rows of a year go beside it, and all are one history', () => {
    let pages: Pages = [];
    for (let n = 0; n < 60; n++) pages = put(pages, [row('Harbor', 'limit', `value ${n}`, new Date(Date.UTC(2026, 6 + n / 4, 1 + n % 28)).toISOString().slice(0, 10))], [], 1500);
    const [base] = [pages[0]!.text];
    expect(ids(pages)).toContain('harbor');
    expect(ids(pages).some(id => id.startsWith('harbor-2027'))).toBe(true);
    for (const { text } of pages) expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1500);
    pages = put(pages, [row('Harbor', 'limit', 'told late', '2025-03-01')], [], 1500);
    expect(pages[0]!.text).toBe(base);
    expect(pages.find(({ id }) => id === 'notes/facts/harbor-2025')!.text).toContain('title: Harbor\n');
    const { lines } = readFacts(pages, 'UTC');
    expect([lines.length, lines[0]!.rows.length]).toEqual([1, 61]);
    // A row that is on any of them is not written again, and goes from where it stands.
    expect(put(pages, [row('Harbor', 'limit', 'value 59', lines[0]!.rows.at(-1)!.from)], [], 1500)).toEqual(pages);
    expect(readFacts(put(pages, [row('Harbor', 'limit', 'told late', '2025-03-01', { remove: true })]), 'UTC').lines[0]!.rows).toHaveLength(60);
  });
  test('a subject whose name ends in a year is not taken for such a page', () => {
    let pages = put([], [row('Harbor 2027', 'plan', 'A', '2027-01-01')]);
    pages = put(pages, [row('Harbor', 'plan', 'x'.repeat(150), '2026-12-01')], [], 1000);
    for (let n = 1; n < 4; n++) pages = put(pages, [row('Harbor', 'plan', `${n}${'y'.repeat(150)}`, `2027-01-0${n}`)], [], 1000);
    expect(ids(pages)).toEqual(['harbor', 'harbor-2027', 'harbor-2027-2']);
    expect(factsPage(pages[0]!, 'UTC').rows).toHaveLength(1);
    expect(now(readFacts(pages, 'UTC'), 'Harbor', 'plan')).toStartWith('3y');
  });
  test('an ID at which another file stands is left alone', () => {
    expect(ids(put([], [row('Harbor', 's', 'on', '2026-12-01')], [], undefined, id => id === 'notes/facts/harbor'))).toEqual(['harbor-2']);
  });
});

describe('what a person does to the pages', () => {
  const start = put([], [row('Harbor', 'contact', 'Marta', '2026-09-01'), row('Oakley', 'contact', 'Ihor', '2026-09-01')]);
  test('a page that gets another title: the subject has the new name, and the old one as an alias', () => {
    const named = start.map(page => ({ ...page, text: page.text.replace('title: Harbor\n', 'title: Harbour Ltd\naliases: [Harbor]\n') }));
    const pages = put(named, [row('Harbour Ltd', 'contact', 'Olha', '2026-10-01'), row('harbor', 'plan', 'Pro', '2026-10-01')]);
    expect(ids(pages)).toEqual(['harbor', 'oakley']);
    const facts = readFacts(pages, 'UTC');
    expect(facts.lines.map(({ subject }) => subject)).toEqual(['Harbour Ltd', 'Oakley', 'Harbour Ltd']);
    expect(now(facts, 'Harbor', 'contact')).toBe('Olha');
  });
  test('two subjects that turn out to be one: both pages are read as one, and new rows go to the one of the main name', () => {
    const pages = put(start, [row('Oakley', 'contact', 'Olha', '2026-10-01')], [{ name: 'Harbor', also: ['Oakley'] }]);
    expect(pages.find(({ id }) => id.endsWith('harbor'))!.text).toContain('aliases:\n- Oakley\n---\n');
    expect(pages.find(({ id }) => id.endsWith('harbor'))!.text).toContain('| Oakley | contact | Olha |');
    expect(readFacts(pages, 'UTC').lines.map(({ subject, rows }) => [subject, rows.length])).toEqual([['Harbor', 3]]);
    // Taken apart again by taking the alias out; the rows say whose they are.
    const apart = pages.map(page => ({ ...page, text: page.text.replace('aliases:\n- Oakley\n', '') }));
    expect(readFacts(apart, 'UTC').lines.map(({ subject, rows }) => [subject, rows.length])).toEqual([['Harbor', 1], ['Oakley', 2]]);
  });
  test('a new main name for a page that has another title joins its aliases', () => {
    const pages = put(start, [row('Harbour Ltd', 'contact', 'Olha', '2026-10-01')], [{ name: 'Harbour Ltd', also: ['Harbor'] }]);
    expect(ids(pages)).toEqual(['harbor', 'oakley']);
    expect(pages[0]!.text).toContain('title: Harbor\n');
    expect(pages[0]!.text).toContain('aliases:\n- Harbour Ltd\n');
    expect(readFacts(pages, 'UTC').lines.map(({ rows }) => rows.length)).toEqual([2, 1]);
  });
  test('a row of another subject in a page of a wrong name counts, and the next row of that subject goes to its own page', () => {
    const wrong = start.map(page => page.id.endsWith('harbor') ? { ...page, text: `${page.text}| Pinegate | plan | Basic | 2026-09-05 | | seen |\n` } : page);
    expect(now(readFacts(wrong, 'UTC'), 'Pinegate', 'plan')).toBe('Basic');
    const pages = put(wrong, [row('Pinegate', 'plan', 'Pro', '2026-10-05'), row('Pinegate', 'plan', 'Basic', '2026-09-05')]);
    expect(ids(pages)).toEqual(['harbor', 'oakley', 'pinegate']);
    expect(readFacts(pages, 'UTC').lines.find(({ subject }) => subject === 'Pinegate')!.rows).toHaveLength(2);
    expect(now(readFacts(put(wrong, [row('Pinegate', 'plan', 'Basic', '2026-09-05', { remove: true })]), 'UTC'), 'Pinegate', 'plan')).toBeUndefined();
  });
  test('a table without the column speaks of the page\'s subject; without a title its rows are named as faults', () => {
    const table = '| property | value | from | basis |\n| --- | --- | --- | --- |\n| contact | Marta | 2026-09-01 | said |\n';
    const pages = put([{ id: 'notes/facts/kept-by-hand', text: typed('Harbor', table) }], [row('Harbor', 'contact', 'Ihor', '2026-10-01'), row('harbor', 'contact', 'Olha', '2026-12-24', { to: '2027-01-08' })]);
    expect(ids(pages)).toEqual(['kept-by-hand']);
    expect(pages[0]!.text).toContain('| contact | Ihor | 2026-10-01 | said Ada |\n');
    const facts = readFacts(pages, 'UTC');
    expect(facts.lines.map(({ subject, rows }) => [subject, rows.length])).toEqual([['Harbor', 3]]);
    expect(facts.faults).toEqual([]);
    expect(readFacts(put(pages, [row('Harbor', 'contact', 'Marta', '2026-09-01', { basis: 'said', remove: true })]), 'UTC').lines[0]!.rows).toHaveLength(2);
    expect(factRows('p', table, 'UTC').faults).toEqual([{ page: 'p', line: '| contact | Marta | 2026-09-01 | said |', fault: 'it has no subject' }]);
  });
  test('a page that OKFy would not take: its rows count and nothing is written on it; the news go beside it', () => {
    const body = `${HEAD}| Harbor | contact | Marta | 2026-09-01 | | said |\n`;
    const good = `---\ntype: facts\ntitle: "Harbor"\ndescription: d\n---\n${body}`;
    expect(factsPage({ id: 'notes/facts/harbor', text: good }, 'UTC').closed).toBeUndefined();
    for (const [why, text] of [['is not YAML', good.replace('description: d', 'aliases: "Harbour')], ['stands twice', good.replace('description: d', 'description: d\ntitle: H')], ['CR', good.replaceAll('\n', '\r\n')],
      ['no description', good.replace('description: d\n', '')], ['does not start', `\uFEFF${good}`], ['no title in words', good.replace('"Harbor"', '1047')], ['does not end', good.replace('\n---\n|', '\n--- \n|')]] as const) {
      const page = { id: 'notes/facts/harbor', text };
      expect([why, factsPage(page, 'UTC').closed]).toEqual([why, expect.stringContaining(why)]);
      const pages = put([page], [row('Harbor', 'contact', 'Ihor', '2026-10-01'), row('Harbor', 'contact', 'Marta', '2026-09-01')], [{ name: 'Harbor', also: ['HB'] }]);
      expect([why, ids(pages), pages[0]!.text === text]).toEqual([why, ['harbor', 'harbor-2'], true]);
      expect([why, readFacts(pages, 'UTC').lines.map(({ rows }) => rows.length)]).toEqual([why, [2]]);
      expect([why, now(readFacts(pages, 'UTC'), 'HB', 'contact')]).toEqual([why, 'Ihor']);
      // The next news go to the page beside it, not to a third.
      expect(ids(put(pages, [row('Harbor', 'contact', 'Olha', '2026-12-01')]))).toEqual(['harbor', 'harbor-2']);
    }
    const crlf = `---\r\ntype: facts\r\ntitle: Harbor # ours\r\naliases: "x\r\n---\r\n| property | value | from | basis |\r\n| --- | --- | --- | --- |\r\n| contact | Marta | 2026-09-01 | said |\r\n`;
    expect(readFacts([{ id: 'notes/facts/h', text: crlf }], 'UTC').lines.map(({ subject }) => subject)).toEqual(['Harbor']);
  });
  test('while a page is held by a person its rows and names count, and it is not changed', () => {
    const pages = put(start, [], [{ name: 'Harbor', also: ['Vets'] }, { name: 'contact', also: ['контакт'] }]);
    const still = new Set(['notes/facts/harbor', 'notes/facts/names']);
    const said = writeFacts({ facts: [row('Vets', 'контакт', 'Marta', '2026-09-01'), row('Vets', 'контакт', 'Ihor', '2026-10-01'), row('Harbor', 'contact', 'Marta', '2026-09-01', { remove: true })], names: [{ name: 'contact', also: ['who'] }] }, pages, 'UTC',
      { still, taken: id => still.has(id) });
    expect([said.known, said.added, said.removed, said.unusable, said.writes.map(({ id, mode }) => [id, mode])]).toEqual([1, 1, 0, 1, [['notes/facts/vets', 'create']]]);
    expect(readFacts([...pages, ...said.writes.map(({ id, content }) => ({ id, text: content }))], 'UTC').lines.find(({ subject }) => subject === 'Harbor')!.rows).toHaveLength(2);
  });
  test('what a person wrote among the aliases stays as it is; a form that cannot take a word sends it to the names page', () => {
    const withAliases = (block: string) => put([{ id: 'notes/facts/harbor', text: typed('Harbor', `${HEAD}| Harbor | s | a | 2026-09-01 | | said |\n`, block) }], [], [{ name: 'Harbor', also: ['Гавань', 'x: y'] }]);
    for (const [block, wanted] of [['aliases:\n  - 007 # old\n  - 1.50\nowner: Ada\n', 'aliases:\n  - 007 # old\n  - 1.50\n  - Гавань\n  - "x: y"\nowner: Ada\n'],
      ["aliases: ['a, b', c] # ours\n", "aliases: ['a, b', c, \"Гавань\", \"x: y\"] # ours\n"], ['aliases: []\n', 'aliases: ["Гавань", "x: y"]\n'], ['aliases:\nowner: Ada\n', 'aliases:\n- Гавань\n- "x: y"\nowner: Ada\n'], ['aliases: Old # one\n', 'aliases: ["Old", "Гавань", "x: y"] # one\n']] as const) {
      const pages = withAliases(block);
      expect([block, pages.length, pages[0]!.text.includes(wanted)]).toEqual([block, 1, true]);
      expect(now(readFacts(pages, 'UTC'), 'Гавань', 's')).toBe('a');
    }
    const single = put([{ id: 'notes/facts/harbor', text: typed('Harbor', `${HEAD}| Harbor | s | a | 2026-09-01 | | said |\n`, 'aliases: [Old,\n  Older]\n') }], [], [{ name: 'Harbor', also: ['Гавань'] }]);
    expect(ids(single)).toEqual(['harbor', 'names']);
    expect([now(readFacts(single, 'UTC'), 'Гавань', 's'), now(readFacts(single, 'UTC'), 'Old', 's')]).toEqual(['a', 'a']);
  });
  test('a word may be another name of a subject and a property of others', () => {
    const olena = { id: 'notes/facts/olena', text: typed('Olena', `${HEAD}| Olena | phone | 11 | 2026-09-01 | | said |\n`, 'aliases: [accountant, payroll]\n') };
    let pages = put([olena], [row('Harbor', 'accountant', 'Olena', '2026-01-05'), row('Harbor', 'payroll', 'Ihor', '2026-05-05'), row('Office', 'address', 'room 1', '2026-05-05')]);
    pages = put(pages, [], [{ name: 'accountant', also: ['бухгалтер'] }, { name: 'address', also: ['office'] }]);
    const facts = readFacts(pages, 'UTC');
    expect(facts.lines.map(({ subject, property }) => `${subject}/${property}`).sort()).toEqual(['Harbor/accountant', 'Harbor/payroll', 'Office/address', 'Olena/phone']);
    expect([now(facts, 'Harbor', 'бухгалтер'), now(facts, 'payroll', 'phone')]).toEqual(['Olena', '11']);
    expect(pages.find(({ id }) => id.endsWith('names'))!.text).toContain('- accountant: бухгалтер\n- address: office\n');
  });
  test('"remove" of a row that is not there takes no other away that reads alike without its bars', () => {
    const pages = put([], [row('Office', 'room 1', '12', '2026-09-01'), row('Office', 'room 11', '2', '2026-09-01')].slice(1));
    expect(writeFacts({ facts: [row('Office', 'room 1', '12', '2026-09-01', { remove: true })], names: [] }, pages, 'UTC').removed).toBe(0);
  });
  test('two pages that claim one word: the first by its ID keeps it, whatever the order they are read in', () => {
    const pages = [{ id: 'notes/facts/b', text: typed('B', `${HEAD}| B | s | b | 2026-09-01 | | said |\n`, 'aliases: [X]\n') }, { id: 'notes/facts/a', text: typed('A', `${HEAD}| A | s | a | 2026-09-01 | | said |\n`, 'aliases: [X]\n') }];
    for (const order of [pages, [...pages].reverse()]) expect(now(readFacts(order, 'UTC'), 'X', 's')).toBe('a');
  });
});

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function bundle(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'bm-facts-pages-'));
  dirs.push(root);
  const write = (id: string, text: string) => { mkdirSync(dirname(join(root, id)), { recursive: true }); writeFileSync(join(root, `${id}.md`), text); };
  for (const [id, text] of Object.entries(files)) write(id, text);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=S', '-c', 'user.email=s@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'x'); };
  git('init', '-q', '-b', 'main');
  commit();
  return { root, write, commit };
}
const harbor = typed('Harbor', `${HEAD}| Harbor | contact | Marta | 2026-09-01 | | said Olena |\n| Harbor | contact | Ihor | 2026-12-10 | | said Marta |\n`);
const NOTE = '---\ntype: Memory\ntitle: T\ndescription: d\n---\nText.\n';

describe('the facts of a memory, kept as they were read', () => {
  test('every page of the type counts, wherever it stands; a page of another type in the folder does not', () => {
    const { root, write } = bundle({ 'notes/facts/harbor': harbor, 'notes/facts/old': harbor.replace('type: facts', 'type: Memory').replaceAll('Harbor', 'Old'), 'notes/a': NOTE });
    const kept = new FactsKept({ timeZone: 'UTC' });
    const subjects = () => factsOnDisk(root, kept).lines.map(({ subject }) => subject);
    expect(subjects()).toEqual(['Harbor']);
    const before = factsOnDisk(root, kept);
    expect(factsOnDisk(root, kept)).toBe(before);
    write('notes/a', `${NOTE}More.\n`);
    expect(factsOnDisk(root, kept)).toBe(before);
    write('notes/clients/oakley', harbor.replaceAll('Harbor', 'Oakley').replace('type: facts', "type: 'facts'"));
    expect(subjects()).toEqual(['Oakley', 'Harbor']);
    expect([kept.has('notes/clients/oakley'), kept.has('notes/facts/old'), kept.has('notes/a')]).toEqual([true, false, false]);
    renameSync(join(root, 'notes/clients/oakley.md'), join(root, 'notes/oak.md'));
    expect(factsOnDisk(root, kept).lines.map(({ rows }) => rows[0]!.page)).toEqual(['notes/facts/harbor', 'notes/oak']);
    unlinkSync(join(root, 'notes/facts/harbor.md'));
    expect(subjects()).toEqual(['Oakley']);
  });
  test('with gitPublication: of the commit, not of the files; memory--facts and the lists', async () => {
    const { root, write, commit } = bundle({ 'notes/facts/harbor': harbor, 'notes/a': NOTE });
    const reads = new MainReads(root, { timeZone: 'UTC' });
    const never = async () => { throw new Error('no search'); };
    const ask = async (input: Record<string, unknown>, tool = 'facts') => JSON.parse((await reads.call(tool, input, never)).text);
    const asked = { subject: 'harbor', property: 'contact', on: '2026-11-01' };
    const first = await ask(asked);
    expect(first.facts).toEqual([{ fact: 'Harbor | contact | Marta', may_have_changed_by_then: undefined, history: ['Marta | from 2026-09-01 | said Olena', 'Ihor | from 2026-12-10 | said Marta'] }].map(({ may_have_changed_by_then: _, ...one }) => one));
    write('notes/facts/harbor', harbor.replace('Marta | 2026-09-01', 'Olha | 2026-09-01'));
    expect(await ask(asked)).toEqual(first);
    commit();
    expect((await ask(asked)).facts[0].fact).toBe('Harbor | contact | Olha');
    expect(await reads.call('facts', { on: 'soon', subject: 'x' }, never)).toMatchObject({ isError: true, text: expect.stringContaining('is not a date') });
    const list = await ask({ listing: true }, 'okfy_overview');
    expect([list.concepts, list.notice]).toEqual([[{ id: 'notes/a' }], expect.stringContaining('Facts (notes/facts/, a page for each subject) are left out')]);
    expect((await ask({ prefix: 'notes' }, 'okfy_overview')).entries).toEqual([expect.objectContaining({ path: 'notes/a' })]);
    expect((await ask({ prefix: 'notes/facts' }, 'okfy_overview')).entries).toEqual([expect.objectContaining({ path: 'notes/facts/harbor' })]);
    // With the option off they are pages like any other.
    const off = JSON.parse((await new MainReads(root).call('okfy_overview', { listing: true }, never)).text);
    expect([off.concepts, off.notice]).toEqual([[{ id: 'notes/a' }, { id: 'notes/facts/harbor' }], undefined]);
    expect((scopedRead(root, 'okfy_overview', { listing: true }, true) as { total: number }).total).toBe(1);
    expect(await new MainReads(root).call('facts', asked, never)).toMatchObject({ isError: true });
  });
  test('a search names the tool that has the history', () => {
    const facts = readFacts([{ id: 'notes/facts/harbor', text: harbor }], 'UTC');
    expect(factsAnswer(facts, 'Harbor contact', { timeZone: 'UTC' }, Date.parse('2026-12-20'), undefined, true)).toMatchObject({ facts_notice: expect.stringContaining('memory--facts gives every value') });
    expect(factsAnswer(facts, 'Harbor contact', { timeZone: 'UTC' }, Date.parse('2026-12-20'))).toMatchObject({ facts_notice: expect.stringContaining('is on notes/facts/harbor') });
  });
});

describe('memory--facts', () => {
  const facts = readFacts([
    { id: 'notes/facts/harbor', text: typed('Harbor', `${HEAD}| Harbor | contact | Marta | 2026-09-01 | | said Olena |\n| Harbor | contact | Ihor | 2026-12-24 | 2027-01-08 | said Marta |\n| Harbor | plan | Basic | 2026-09-01 | | seen |\n| Harbor | plan | Pro | ≤2026-12-10 | | seen |\n| Harbor | regions | + EU | 2026-09-01 | | seen |\n| Harbor | regions | + US | 2026-10-01 | | seen |\n`, 'aliases: [Гавань]\n') },
    { id: 'notes/facts/oakley', text: typed('Oakley', `${HEAD}| Oakley | contact | Marta | 2026-10-01 | | said |\n`) },
    { id: 'notes/facts/names', text: '---\ntype: facts\n---\n- contact: контакт\n' },
  ], 'UTC');
  const ask = (input: Record<string, unknown>) => askFacts(facts, input, Date.parse('2026-12-28T12:00Z')) as { facts: Array<Record<string, unknown>>; known?: string[]; near_subjects?: string[] };
  test('by any name, now and on a day, with the whole history of one property', () => {
    expect(ask({ subject: 'гавань', property: 'Контакт' }).facts).toMatchObject([{ fact: expect.stringMatching(/^Harbor \| contact \| Ihor since 2026-12-24, until 2027-01-08/), history: ['Marta | from 2026-09-01 | said Olena', 'Ihor | from 2026-12-24 to 2027-01-08 | said Marta'] }]);
    expect(ask({ subject: 'Harbor', on: '2027-02-01' }).facts.map(({ fact }) => fact)).toEqual(['Harbor | contact | Marta', 'Harbor | plan | Pro', 'Harbor | regions | EU, US']);
    expect(ask({ subject: 'Harbor', property: 'contact', on: '2026-12-24' }).facts[0]).toMatchObject({ until_that_day: 'Marta' });
    expect(ask({ subject: 'Harbor', property: 'plan', on: '2026-11-01' }).facts[0]!.may_have_changed_by_then).toContain('no later than 2026-12-10');
  });
  test('a value alone finds who has it on that day, or ever', () => {
    expect(ask({ value: 'marta' }).facts.map(({ fact }) => String(fact).split(' |')[0])).toEqual(['Oakley']);
    expect(ask({ value: 'marta', history: true }).facts).toHaveLength(2);
    expect(ask({ value: 'EU', property: 'regions' }).facts).toHaveLength(1);
  });
  test('what is not there is said so, with what is near; a wrong argument is named', () => {
    expect(ask({ subject: 'Harbor', property: 'contact', value: 'Petro' }).known).toHaveLength(1);
    expect(ask({ subject: 'the Harbor' })).toMatchObject({ facts: [], near_subjects: ['Harbor'] });
    expect([ask({}), ask({ who: 'x' }), ask({ subject: 5 }), ask({ subject: 'x', on: 'soon' })]).toEqual(['give a subject, a property or a value', 'unknown argument "who"', 'subject must be text in quotes', expect.stringContaining('on: "soon" is not a date')] as never);
  });
});

describe('scripts/facts-by-subject.ts', () => {
  const old = (title: string, rows: string) => `---\ntype: Memory\ntitle: ${title}\ndescription: Values that change, a dated row for each change\n---\nOf one subject and property, the row with the latest \`from\` that has come holds now; a row with a \`to\` holds only through that day. A change is a new row, so older rows are history.\n\n${HEAD}${rows}`;
  const pages: Pages = [
    { id: 'notes/facts/main', text: old('Facts', '| Harbor | contact | Marta | 2026-09-01 |  | said |\n| Oakley | contact | Ihor | soon |  | said |\n| Harbor | contact | Ihor | 2026-12-01 |  | said |\n') },
    { id: 'notes/facts/page-2', text: old('Facts 2', '| Гавань | plan | Pro | 2026-12-01 |  | seen |\n| Harbor | contact | Ihor | 2026-12-01 |  | said Ada |\n') },
    { id: 'notes/facts/page-3', text: `${old('Facts 3', '| Pinegate | plan | Pro | 2026-12-01 |  | seen |\n')}\nAsk Ada before you change this.\n` },
    { id: 'notes/facts/names', text: '---\ntype: Memory\ntitle: Names in facts\ndescription: d\n---\nOne line for each name: the first is the one the tables use, the others mean the same.\n\n- Harbor: Гавань\n- contact: контакт\n' },
  ];
  test('every row of the old pages is on the page of its subject, and says the same', () => {
    const { writes, gone, kept, ...counts } = bySubject(pages);
    expect(writes.map(({ id }) => id).sort()).toEqual(['notes/facts/harbor', 'notes/facts/names', 'notes/facts/page-3', 'notes/facts/unread']);
    expect([gone, kept, counts]).toEqual([['notes/facts/main', 'notes/facts/page-2'], ['notes/facts/page-3', 'notes/facts/names'], { byHand: [], rows: 4, double: 0, unread: 1 }]);
    const [was, is] = [readFacts(pages, 'UTC'), readFacts(writes, 'UTC')];
    const told = (facts: Facts) => facts.lines.map(({ subject, property, rows }) => [subject, property, rows.length, heldText(holdsAt(rows, Date.parse('2027-01-01')))]).sort();
    expect(told(is)).toEqual(told(was).map(([s, p, n, held]) => [s, p, n, held] as never));
    expect(is.faults.map(({ page, line }) => [page, line])).toEqual([['notes/facts/unread', '| Oakley | contact | Ihor | soon |  | said |']]);
    // The page of names keeps every line it had.
    expect(writes.find(({ id }) => id.endsWith('names'))!.text).toBe(pages[3]!.text.replace('type: Memory', 'type: facts'));
    expect(writes.find(({ id }) => id.endsWith('page-3'))!.text).toContain('type: facts\n');
    // Run again, there is nothing to do.
    expect(bySubject(writes)).toEqual({ writes: [], gone: [], kept: [], byHand: [], rows: 0, double: 0, unread: 0 });
  });
  test('nothing is lost that is odd: long names, a subject "Unread", other columns, a person\'s frontmatter, CRLF, a file in the way', () => {
    const page = (id: string, text: string) => ({ id: `notes/facts/${id}`, text });
    const long = 'x'.repeat(250);
    const all = [page('main', old('Facts', `| Unread | s | a | 2026-09-01 |  | said |\n| ${long} | s | b | 2026-09-01 |  | said |\n| A | s | c | soon |  | said |\n`)),
      page('unread', typed('Rows that cannot be read', `${HEAD}| Z | s | z | later |  | said |\n`)),
      page('page-2', old('Facts 2', '').replace(HEAD, '| value | property | subject | from | basis |\n|---|---|---|---|---|\n| v | p | B | 2026-09-01 | said |\n| w | p | B | soon | said |\n')),
      page('page-3', old('Facts 3', '| C | s | c | 2026-09-01 |  | said |\n').replace('title: Facts 3', 'title: Facts 3\nowner: Ada')),
      page('names', pages[3]!.text.replaceAll('\n', '\r\n'))];
    const done = bySubject(all, id => id === 'notes/facts/unread-2');
    expect([done.gone, done.kept, done.byHand, done.unread]).toEqual([['notes/facts/main'], ['notes/facts/page-2', 'notes/facts/page-3', 'notes/facts/names'], [], 2]);
    const after = [...all.filter(({ id }) => !done.gone.includes(id) && !done.writes.some(one => one.id === id)), ...done.writes];
    expect(ids(after)).toEqual(['names', 'page-2', 'page-3', 'unread', 'unread-3', 'unread-4']);
    const text = after.map(one => one.text).join('');
    for (const piece of ['| Unread | s | a |', `| ${long} |`, '| A | s | c | soon |', '| Z | s | z | later |', '| w | p | B | soon | said |', 'owner: Ada', '- Harbor: Гавань\r\n']) expect([piece.slice(0, 30), text.includes(piece)]).toEqual([piece.slice(0, 30), true]);
    expect(now(readFacts(after, 'UTC'), 'B', 'p')).toBe('v');
    expect(bySubject([page('main', 'type: Memory\nno frontmatter\n')]).byHand).toEqual(['notes/facts/main']);
  });
  test('the type is declared in either form, once; a declaration that cannot be read is left', () => {
    expect(withFactsType('---\ntype: P\ntypes: [Memory, timeline]\n---\n')).toBe('---\ntype: P\ntypes: [Memory, timeline, facts]\n---\n');
    expect(withFactsType('---\ntypes:\n- Memory\n- timeline\nx: 1\n---\n')).toBe('---\ntypes:\n- facts\n- Memory\n- timeline\nx: 1\n---\n');
    expect(withFactsType('---\ntypes: [Memory, facts]\n---\n')).toBe('---\ntypes: [Memory, facts]\n---\n');
    expect(withFactsType('---\ntype: P\n---\n')).toBeNull();
  });
  test('without --write nothing changes; with it the files do, and no commit is made', () => {
    const { root } = bundle({ ...Object.fromEntries(pages.map(({ id, text }) => [id, text])), 'meta/extraction-plan': '---\ntype: P\ntypes: [Memory, timeline]\n---\nPlan.\n' });
    const run = (...args: string[]) => execFileSync('bun', [join(import.meta.dir, '../extensions/bundle-memory/scripts/facts-by-subject.ts'), root, ...args], { encoding: 'utf8' });
    const status = () => execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).split('\n').filter(Boolean).length;
    expect(run()).toContain('nothing was changed');
    expect(status()).toBe(0);
    expect(run('--write')).toContain('4 rows to pages of their subjects (4 pages to write)');
    expect(status()).toBeGreaterThan(4);
    expect(readFileSync(join(root, 'meta/extraction-plan.md'), 'utf8')).toContain('types: [Memory, timeline, facts]');
    expect(factsOnDisk(root, new FactsKept({ timeZone: 'UTC' })).lines).toHaveLength(3);
  });
});

test('with facts a call of the Review\'s own client may take five minutes; a longer time of the recipe, and none, stand', () => {
  const server = { id: 'memory', command: 'okfy' };
  expect([undefined, 1000, 0, 900_000].map(ms => withFactsDeadline({ ...server, ...(ms === undefined ? {} : { requestTimeoutMs: ms }) }).requestTimeoutMs))
    .toEqual([FACTS_CALL_DEADLINE_MS, FACTS_CALL_DEADLINE_MS, 0, 900_000]);
});

test('a name that is a word for OKFy and a number for the reader here is a word; a number for both closes the page', () => {
  const at = (front: string) => readFacts([{ id: 'notes/facts/x', text: `---\ntype: facts\n${front}\ndescription: D.\n---\n` }], 'UTC').pages[0]!;
  for (const word of ['7e3', '12e4567', '0o17', '1.5.2', '0x']) expect([at(`title: ${word}`).title, at(`title: ${word}`).closed, at(`title: A\naliases:\n- ${word}\n- B`).also, at(`title: A\naliases: [${word}, B]`).also]).toEqual([word, undefined, [word, 'B'], [word, 'B']]);
  for (const number of ['73', '1.5', '0x1F', '2026-01-02']) expect([number, typeof at(`title: ${number}`).closed]).toEqual([number, number === '2026-01-02' ? 'undefined' : 'string']);
});

test('the journal of a plan has room for a page for every row and every name of a Review', () => {
  expect(MAX_FACTS_WRITES).toBeGreaterThanOrEqual(MAX_GIVEN_FACTS + MAX_GIVEN_NAMES + 1);
});
