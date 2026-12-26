/**
 * The frontmatter fields of a page that are not the Review's to decide, filled by the Host in a page a plan writes, so
 * that nothing is refused for them. On an update the present page has the answer: its type and the fields an owner's
 * decision writes stay as they are, and a type, title or description the new text leaves out is kept. A new page has none
 * of the owner's fields. A `verified_at` that is no date says that the page was checked now.
 *
 * Works on lines, never on a parsed copy: every line it does not own stays byte for byte. A block it cannot read whole
 * is left as it is, and the store judges it.
 */
import { pageDateFault } from './frontmatter-dates.js';

/** What OKFy's direct write keeps from the page and refuses to change (E_DIRECT_OWNER_FIELD), and the page's identity. */
const OWNER_FIELDS = ['okf_id', 'verified', 'generated', 'supersedes', 'superseded_by', 'path_scope', 'stale', 'stale_reason', 'stale_since'];
/** Kept from the present page where an update leaves them out, in this order at the head of the block. */
const KEPT_FIELDS = ['type', 'title', 'description'];

/** The top-level fields of a frontmatter block, each with its lines, and what follows the block; null: not readable as such. */
function readBlock(text: string): { fields: Map<string, string[]>; rest: string } | null {
  if (!text.startsWith('---\n') || text.includes('\r')) return null;
  const close = /\n---[ \t]*(?:\n|$)/.exec(text.slice(3));
  if (!close) return null;
  const fields = new Map<string, string[]>();
  let last: string[] | undefined;
  const inner = close.index === 0 ? [] : text.slice(4, 3 + close.index).split('\n');
  for (const line of inner) {
    const key = /^([A-Za-z_][\w-]*):(?:[ \t]|$)/.exec(line)?.[1];
    if (key !== undefined) {
      if (fields.has(key)) return null;
      last = [line];
      fields.set(key, last);
    } else if (last && /^(?:[ \t#]|-(?:[ \t]|$)|$)/.test(line)) last.push(line);
    else return null;
  }
  return { fields, rest: text.slice(3 + close.index) };
}

/**
 * The text of a page a plan writes, with the fields above filled. `before`: the present page, whole; absent for a new
 * one. `today`: the ISO date a `verified_at` without a date gets; absent: it is left to be refused.
 */
export function withServiceFields(content: string, before: string | undefined, today?: string): string {
  const was = before === undefined ? undefined : readBlock(before);
  if (was === null) return content;
  // An update that is a body alone: the page's own block stands.
  if (was && !content.trimStart().startsWith('---')) {
    return `${before!.slice(0, before!.length - was.rest.length)}\n---\n${content.startsWith('\n') ? '' : '\n'}${content}`;
  }
  const now = readBlock(content);
  if (!now) return content;
  const { fields } = now;
  for (const key of OWNER_FIELDS) {
    const kept = was?.fields.get(key);
    if (kept) fields.set(key, kept);
    else fields.delete(key);
  }
  if (was?.fields.has('type')) fields.set('type', was.fields.get('type')!);
  if (today !== undefined && pageDateFault(content, before)?.field === 'verified_at') fields.set('verified_at', [`verified_at: ${today}`]);
  const missing = KEPT_FIELDS.filter((key) => !now.fields.has(key) && was?.fields.has(key)).map((key) => was!.fields.get(key)!);
  const typeFirst = fields.has('type') ? [fields.get('type')!] : [];
  fields.delete('type');
  return `---\n${[...typeFirst, ...missing, ...fields.values()].flat().join('\n')}${now.rest}`;
}
