/**
 * The ops alerts about the DNA of an agent with gitPublication (dna-in-use.ts), for the host's service home: a DNA that came
 * into use, a commit whose DNA can't be used, and an edit of it, or of another page of the memory, that nobody committed. What Git and the files give (an author's
 * name, a path) is shown in code spans, and only where it is of the form expected.
 */
import { DNA_TAKEN_KIND, DNA_UNCOMMITTED_KIND, DNA_UNUSABLE_KIND, dnaTakenText, type DnaTaken } from '../dna-in-use.js';
import { MEMORY_UNCOMMITTED_KIND } from '../memory-edits.js';
import type { NoticeHomeClass, NoticeHomeDetail } from '../host-api.js';

const text = (value: unknown, most: number): value is string => typeof value === 'string' && value.length <= most && !/[\p{C}`]/u.test(value);
const texts = (value: unknown, count: number, most: number): string[] => (Array.isArray(value) ? value.slice(0, count).filter((one) => text(one, most)) : []);

/** The change as its alert has it, or null. */
function takenOf(data: Record<string, unknown> | undefined): DnaTaken | null {
  const { commit, commits, authors, files } = data ?? {};
  if (typeof commit !== 'string' || !/^[0-9a-f]{40,64}$/.test(commit) || !Number.isSafeInteger(commits) || !Array.isArray(files)) return null;
  return { commit, commits: commits as number, authors: texts(authors, 4, 80),
    files: (files as Array<Partial<DnaTaken['files'][number]> | null>).slice(0, 20).flatMap((file) => (
      file && text(file.path, 200) && (file.change === 'new' || file.change === 'changed' || file.change === 'removed') ? [{ path: file.path, change: file.change }] : [])) };
}

const takenClass: NoticeHomeClass = {
  classify({ data }) {
    const taken = takenOf(data);
    return taken ? { name: 'memory-dna-taken', mode: 'announcement', identity: taken.commit, detail: taken as unknown as NoticeHomeDetail } : null;
  },
  text: ({ detail }) => `**The agent's DNA changed**\n\n\`${dnaTakenText(detail as unknown as DnaTaken)}\``,
};

const incident = (name: string, warning: string, cleared: string, detailOf: (data: Record<string, unknown> | undefined) => string[]): NoticeHomeClass => ({
  classify: ({ data }) => ({ name, mode: 'incident', detail: detailOf(data) }),
  clear: () => ({ closes: '*' }),
  text: ({ phase, detail }) => (phase === 'recovery-observed' ? `**Warning cleared:** ${cleared}`
    : `**Warning: ${warning}**${(detail as string[] | undefined)?.map((one) => `\n\n\`${one}\``).join('') ?? ''}`),
});

/** Every class of an alert about the DNA, by the kind it is registered for. */
export function dnaHomeClasses(): Map<string, NoticeHomeClass> {
  return new Map<string, NoticeHomeClass>([
    [DNA_TAKEN_KIND, takenClass],
    [DNA_UNUSABLE_KIND, incident('memory-dna-unusable', 'The committed DNA can\'t be used, so the agent goes on with the DNA that it has. Correct the file and commit it',
      'the committed DNA can be used again.', (data) => texts(data?.faults, 5, 500))],
    [DNA_UNCOMMITTED_KIND, incident('memory-dna-uncommitted', 'The DNA on disk is not the committed one. The agent does not read it until it is committed',
      'the DNA on disk is the committed one.', (data) => texts([data?.file], 1, 300))],
    [MEMORY_UNCOMMITTED_KIND, incident('memory-uncommitted', 'The agent\'s memory has edits that nobody has committed. The agent does not read them until they are committed',
      'no page of the memory waits for a commit.', (data) => texts([data?.files], 1, 1200))],
  ]);
}
