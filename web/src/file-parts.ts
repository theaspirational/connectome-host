/**
 * The file viewer shows a long file one part at a time: an answer is capped
 * in lines, and for the host's own files in bytes, and the next part starts after the last line it
 * really sent.
 */
import type { FileViewer } from './Files';

type Part = Pick<FileViewer, 'path' | 'totalLines' | 'fromLine' | 'toLine'>;

/** The line the next part starts at, or null where the file ends in this one. */
export function nextPartStart(part: Part): number | null {
  return part.toLine < part.totalLines ? part.toLine + 1 : null;
}

export function partRange(part: Part): string {
  // The file got shorter between two parts.
  if (part.fromLine > 1 && part.toLine < part.fromLine) {
    return `no line ${part.fromLine}: the file now has ${part.totalLines} line${part.totalLines === 1 ? '' : 's'}`;
  }
  return `lines ${part.fromLine}–${part.toLine} of ${part.totalLines}`;
}

/**
 * What an answer is to the viewer, which shows `shown` and waits for the part
 * from line `asked` (null: for none). A process of an older release ignores
 * the line and sends the first part again, which is not the next one.
 */
export function partAnswer(shown: Part | null, asked: number | null, answer: Part): 'show' | 'offset-ignored' | 'late' {
  if (asked === null) return answer.fromLine === 1 ? 'show' : 'late';
  if (answer.path !== shown?.path) return 'late';
  if (answer.fromLine === asked) return 'show';
  return answer.fromLine === 1 ? 'offset-ignored' : 'late';
}
