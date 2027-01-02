/**
 * gitPublication: what the agent is told of its own memory, so that it can tell its person where they talk: an edit in the memory's
 * folder that nobody committed, which it can't see otherwise, DNA that came into use, and DNA that can't be used. Each is one stored
 * message with no turn of its own: it is read with the next one, and it has the agent tell its person. What still waits for the person
 * as another window begins is told again there. It names files and never holds what is in them.
 */
import type { BundleStore } from './bundle-store.js';

/** The module's own event: there is a note to store. */
export const MEMORY_NOTE_EVENT = 'bundle-memory:note';
/** `metadata.kind` of the stored row; `metadata.about` says of what it is, one key for each thing. */
export const MEMORY_NOTE_KIND = 'bundle-memory-note';
/** What a person or a program outside said: then the folder is looked at. */
export const INCOMING_EVENTS: ReadonlySet<string> = new Set(['external-message', 'api:message', 'mcpl:channel-incoming', 'mcpl:push-event']);
/** The notice for the operator, which hangs on no model: pages of core/ or notes/ that nobody committed. That of DNA is DNA_UNCOMMITTED_KIND. */
export const MEMORY_UNCOMMITTED_KIND = 'bundle-memory-uncommitted';
/** What its person has to settle: told again in each window. */
export const waits = (about: string): boolean => about.startsWith('edit:') || about.startsWith('dna-unusable:');
const MAX_NAMED = 8;

export interface AgentNote { about: string[]; text: string }

/** Each file of dna/, core/ and notes/ on disk that is not as it is committed, with whether it was deleted. Throws where Git does not answer. */
export function uncommittedEdits(store: BundleStore): Map<string, boolean> {
  const { status, stdout } = store.gitAnswer(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=all', '--', 'dna', 'core', 'notes']);
  if (status !== 0) throw new Error('git status failed in the bundle repository');
  const edits = new Map<string, boolean>();
  for (const row of stdout.toString('utf8').split('\0')) {
    const path = row.slice(3);
    // Names with a dot in front are no memory (bundle-store.ts), and a file beside the pages is none either.
    if (path.endsWith('.md') && !path.split('/').some(part => part.startsWith('.'))) edits.set(path, row[1] === 'D' || (row[0] === 'D' && row[1] === ' '));
  }
  return edits;
}

/** One line, without what could pass for another one. */
export const plainLine = (text: string, max = 400): string => {
  const line = text.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

/** The files for the note, those that hold the most up first: core, then DNA. */
export function editsListed(edits: ReadonlyMap<string, boolean>): string {
  const rank = (path: string) => path.startsWith('core/') ? 0 : path.startsWith('dna/') ? 1 : 2;
  const all = [...edits].sort(([a], [b]) => rank(a) - rank(b) || (a < b ? -1 : 1));
  const named = all.slice(0, MAX_NAMED).map(([path, gone]) => `${plainLine(path, 120)}${gone ? ' (deleted)' : ''}`);
  return named.join(', ') + (all.length > MAX_NAMED ? ` and ${all.length - MAX_NAMED} more` : '');
}
