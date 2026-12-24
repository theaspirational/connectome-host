/**
 * note-split.ts: what the Host checks of an idle split of an oversized page. Pure; fictional pages only.
 */
import { describe, expect, test } from 'bun:test';
import { noteSplitFault, type SplitPage } from '../extensions/bundle-memory/note-split.js';

const front = (...lines: string[]) => `---\n${['type: Memory', 'title: Harbor', ...lines].join('\n')}\n---\n`;
const LINES = ['Café Ünal opens at six.', 'See [tea](tea.md#cups) and [the map](https://example.invalid/m?x=1).'];
const before = front() + ['Keeper line.', ...LINES].join('\n') + '\n';
const kept: SplitPage = { id: 'notes/harbor', before, after: front() + 'Keeper line.\n[Hours](places/hours.md)\n' };
const moved = (lines: string[], head = front(), was: string | null = null): SplitPage =>
  ({ id: 'notes/places/hours', before: was, after: head + lines.join('\n') + '\n' });
const fault = (page: SplitPage, ...others: SplitPage[]) => noteSplitFault([page], [page, ...others]);
/** The same link, written from the root: the page it stands on is in another folder now. */
const ROOTED = [LINES[0]!, LINES[1]!.replace('tea.md', '/notes/tea.md')];

describe('a split keeps the text', () => {
  test('every line on a linked page passes; a relative link re-rooted is the same link; CRLF is a line end', () => {
    expect(fault(kept, moved(ROOTED))).toBeNull();
    expect(fault(kept, moved(ROOTED.map((l) => `${l}\r`)))).toBeNull();
  });

  test('a link left relative from another folder, a changed target or fragment, is a lost line', () => {
    for (const line of [LINES[1]!, ROOTED[1]!.replace('#cups', '#pots'), ROOTED[1]!.replace('x=1', 'x=2')]) {
      expect(fault(kept, moved([LINES[0]!, line]))).toContain('1 line(s) of notes/harbor are on no page');
    }
  });

  test('bytes, not looks: a decomposed accent is not the same line', () => {
    expect(LINES[0]!.normalize('NFD')).not.toBe(LINES[0]);
    expect(fault(kept, moved([LINES[0]!.normalize('NFD'), ROOTED[1]!]))).toContain('1 line(s)');
  });

  test('no truncation: dropped lines, a repeated line kept once, and a plan with no receiving page are refused', () => {
    expect(fault(kept)).toContain('2 line(s)');
    expect(fault(kept, moved([ROOTED[0]!]))).toContain('1 line(s)');
    const twice: SplitPage = { ...kept, before: `${before}${LINES[0]}\n` };
    expect(fault(twice, moved(ROOTED))).toContain('1 line(s)');
  });

  test('a line a receiving page already had does not stand for a moved one; a receiver loses none of its own', () => {
    const had = front() + `${ROOTED[0]}\n`;
    expect(fault(kept, moved(ROOTED, front(), had))).toContain('1 line(s)');
    expect(fault(kept, moved([...ROOTED, ROOTED[0]!], front(), had))).toBeNull();
    expect(fault(kept, moved(ROOTED, front(), front() + 'An older fact.\n'))).toContain('loses lines of its own');
  });

  test('the old page keeps its frontmatter, gets smaller, links to the receivers', () => {
    const marked = { ...kept, before: before.replace('type: Memory', 'type: Memory\nsources:\n  - fictional-log') };
    expect(fault(marked, moved(ROOTED))).toContain('frontmatter');
    expect(fault({ ...kept, after: kept.after.replace('title: Harbor', 'title: Harbor index') }, moved(ROOTED))).toBeNull();
    expect(fault({ ...kept, after: kept.after + 'padding '.repeat(60) + '\n' }, moved(ROOTED))).toContain('does not get smaller');
    expect(fault({ ...kept, after: front() + 'Keeper line.\n' }, moved(ROOTED))).toContain('does not link to notes/places/hours');
  });

  test('a draft stays a draft where its lines go', () => {
    for (const mark of ['status: draft', 'draft: true']) {
      const draft = { id: kept.id, before: before.replace('type: Memory', `type: Memory\n${mark}`), after: kept.after.replace('type: Memory', `type: Memory\n${mark}`) };
      expect(fault(draft, moved(ROOTED))).toContain('not marked as a draft');
      expect(fault(draft, moved(ROOTED, front(mark)))).toBeNull();
    }
  });

  test('two split pages cannot both count one added line', () => {
    const other: SplitPage = { ...kept, id: 'notes/quay', after: kept.after };
    expect(noteSplitFault([kept, other], [kept, other, moved(ROOTED)])).toContain('line(s) of notes/quay');
  });
});
