/**
 * note-split.ts: what the Host checks of an idle split of an oversized page. Pure; fictional pages only.
 */
import { describe, expect, test } from 'bun:test';
import { noteSplitFault, type SplitPage } from '../extensions/bundle-memory/note-split.js';

const front = (...lines: string[]) => `---\n${['type: Memory', 'title: Harbor', ...lines].join('\n')}\n---\n`;
const LINES = ['Café Ünal opens at six.', 'See [tea](tea.md#cups) and [the map](https://example.invalid/m?x=1#pier).'];
const before = front() + ['Keeper line.', ...LINES].join('\n') + '\n';
const kept: SplitPage = { id: 'notes/harbor', before, after: front() + 'Keeper line.\n[Hours](harbor-hours.md)\n' };
const moved = (lines: string[], head = front(), was: string | null = null): SplitPage =>
  ({ id: 'notes/harbor-hours', before: was, after: head + lines.join('\n') + '\n' });
const fault = (page: SplitPage, ...others: SplitPage[]) => noteSplitFault([page], [page, ...others]);
/** A split of a page that also holds `extra`, which moves with the other lines to a page `to`. */
const splitWith = (extra: string[], to = 'notes/harbor-hours') => fault(
  { id: kept.id, before: `${before}${extra.join('\n')}\n`, after: front() + `Keeper line.\n[Hours](/${to}.md)\n` },
  { id: to, before: null, after: moved([...LINES, ...extra]).after });
/** Relative references whose meaning depends on the folder of the page they stand on. */
const RELATIVE = ['[tea](tea.md "Tea")', '![map](img/map.png)', '[cups](<tea.md>)', '[boats](ferry/)', '[menu](tea.md?x=1)',
  '<img src="img/map.png">'];

describe('a split keeps the text', () => {
  test('every line on a linked page of the same folder passes; CRLF is a line end', () => {
    expect(fault(kept, moved(LINES))).toBeNull();
    expect(fault(kept, moved(LINES.map((l) => `${l}\r`)))).toBeNull();
    for (const line of RELATIVE) expect(splitWith([line])).toBeNull();
  });

  test('a line moves only within its folder, so that no relative reference changes its target', () => {
    for (const line of RELATIVE) expect(splitWith([line], 'notes/places/tides')).toContain('another folder');
    expect(splitWith(['No reference at all.'], 'notes/places/tides')).toContain('another folder');
  });

  test('a rewritten link, target or fragment, is a lost line', () => {
    for (const [from, to] of [['tea.md', '/notes/tea.md'], ['#cups', '#pots'], ['x=1', 'x=2']]) {
      expect(fault(kept, moved([LINES[0]!, LINES[1]!.replace(from!, to!)]))).toContain('1 line(s) of notes/harbor are on no page');
    }
  });

  test('a page with a reference definition is not split: the definition and its use can part', () => {
    for (const line of ['[tea]: tea.md', '  [Tea]: <tea.md> "Tea"', '> [tea]: /notes/tea.md', '- [tea]: tea.md', '[^1]: A footnote.']) {
      expect(splitWith([line])).toContain('reference definition');
    }
    // A long run of list markers is read in one way only.
    expect(splitWith([`${'-    '.repeat(200)}x`])).toBeNull();
  });

  test('a page that links into its own sections is not split', () => {
    for (const line of ['[up](#tides)', '[up](<#tides>)', '[again](?x=1)', '<a href="#tides">up</a>', '[up](harbor.md#tides)',
      '[up](./harbor.md?x=1#tides "Tides")', '[up](/notes/harbor.md#tides)']) {
      expect(splitWith([line])).toContain('its own sections');
    }
    // Its own file without a fragment, and a fragment of another page, keep their targets.
    for (const line of ['[self](harbor.md)', '[cups](tea.md#cups)', '[quay](old-harbor.md#tides)']) {
      expect(splitWith([line])).toBeNull();
    }
  });

  test('bytes, not looks: a decomposed accent is not the same line', () => {
    expect(LINES[0]!.normalize('NFD')).not.toBe(LINES[0]);
    expect(fault(kept, moved([LINES[0]!.normalize('NFD'), LINES[1]!]))).toContain('1 line(s)');
  });

  test('no truncation: dropped lines, a repeated line kept once, and a plan with no receiving page are refused', () => {
    expect(fault(kept)).toContain('2 line(s)');
    expect(fault(kept, moved([LINES[0]!]))).toContain('1 line(s)');
    const twice: SplitPage = { ...kept, before: `${before}${LINES[0]}\n` };
    expect(fault(twice, moved(LINES))).toContain('1 line(s)');
  });

  test('a line a receiving page already had does not stand for a moved one; a receiver loses none of its own', () => {
    const had = front() + `${LINES[0]}\n`;
    expect(fault(kept, moved(LINES, front(), had))).toContain('1 line(s)');
    expect(fault(kept, moved([...LINES, LINES[0]!], front(), had))).toBeNull();
    expect(fault(kept, moved(LINES, front(), front() + 'An older fact.\n'))).toContain('loses lines of its own');
  });

  test('an existing receiving page keeps its frontmatter but for title and description', () => {
    for (const mark of [['status: draft'], ['sources:', '  - fictional-log']]) {
      const had = front(...mark) + 'An older fact.\n';
      const lines = ['An older fact.', ...LINES];
      expect(fault(kept, moved(lines, front(), had))).toContain('frontmatter');
      expect(fault(kept, moved(lines, front(...mark).replace('title: Harbor', 'title: Harbor hours'), had))).toBeNull();
    }
  });

  test('the old page keeps its frontmatter, gets smaller, links to the receivers', () => {
    const marked = { ...kept, before: before.replace('type: Memory', 'type: Memory\nsources:\n  - fictional-log') };
    expect(fault(marked, moved(LINES))).toContain('frontmatter');
    expect(fault({ ...kept, after: kept.after.replace('title: Harbor', 'title: Harbor index') }, moved(LINES))).toBeNull();
    expect(fault({ ...kept, after: kept.after + 'padding '.repeat(60) + '\n' }, moved(LINES))).toContain('does not get smaller');
    expect(fault({ ...kept, after: front() + 'Keeper line.\n' }, moved(LINES))).toContain('does not link to notes/harbor-hours');
  });

  test('a draft stays a draft where its lines go', () => {
    for (const mark of ['status: draft', 'draft: true']) {
      const draft = { id: kept.id, before: before.replace('type: Memory', `type: Memory\n${mark}`), after: kept.after.replace('type: Memory', `type: Memory\n${mark}`) };
      expect(fault(draft, moved(LINES))).toContain('not marked as a draft');
      expect(fault(draft, moved(LINES, front(mark)))).toBeNull();
    }
  });

  test('two split pages cannot both count one added line', () => {
    const other: SplitPage = { ...kept, id: 'notes/quay', after: kept.after };
    expect(noteSplitFault([kept, other], [kept, other, moved(LINES)])).toContain('line(s) of notes/quay');
  });
});
