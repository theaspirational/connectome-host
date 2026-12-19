/**
 * Host checks on the shape of the notes/ tree a Review plan writes: no "part 2" page, and (idle passes) no new
 * page that nothing links to. Pure functions over the plan; the Review runner supplies what exists.
 */
import { writableMemoryId } from './okfy.js';

/** OKFy's own inline link form (okfy validate.LINK_RE): `[label](target)`, the target without spaces or `)`. */
const LINK_RE = /\[[^\]]*\]\(([^)\s]+)\)/g;
/** RFC 3986 §3.1: a target with a scheme is external (okfy validate.SCHEME_RE). */
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/**
 * The core/ and notes/ concept IDs a page's text links to, as OKFy resolves them (validate.resolve_link): a
 * Markdown link to a `.md` file, root-relative with a leading `/` or relative to the page's own folder,
 * percent-decoded, with any `#fragment` dropped. External links, anchors, links that leave the bundle and links to
 * anything that is not a core/ or notes/ concept are not counted.
 */
export function linkedConceptIds(fromId: string, content: string): string[] {
  const out = new Set<string>();
  for (const match of content.matchAll(LINK_RE)) {
    let target = match[1]!.split('#', 1)[0]!;
    if (!target || SCHEME_RE.test(target) || !target.endsWith('.md')) continue;
    const rooted = target.startsWith('/');
    try {
      target = decodeURIComponent(target);
    } catch {
      continue;
    }
    const parts = rooted ? [] : fromId.split('/').slice(0, -1);
    let outside = false;
    for (const part of target.replace(/^\/+/, '').split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') {
        if (parts.length === 0) { outside = true; break; }
        parts.pop();
      } else parts.push(part);
    }
    if (outside || parts.length === 0) continue;
    const id = parts.join('/').slice(0, -'.md'.length);
    if (writableMemoryId.test(id)) out.add(id);
  }
  return [...out];
}

/** A last path segment that names a continuation of another page: "part-2", "pt3", "cont", "more", "extra-1" ... */
const CONTINUATION_WORD_RE = /(^|[-_])(part|pt|cont|continued|more|extra)[-_]?\d*$/;
/**
 * A short number suffix ("-2", "_3"): a continuation only beside the same ID without it. One to three digits, so
 * that a year or a longer number ("q3-2026") never counts.
 */
const NUMBER_SUFFIX_RE = /^(.*[a-z0-9])[-_](\d{1,3})$/;

/** The pages these checks judge: notes/ creates outside the Host's own timeline pages. */
const judged = (update: { path: string; mode: string }): boolean =>
  update.mode === 'create' && update.path.startsWith('notes/') && !update.path.startsWith('notes/timeline/');

/**
 * The first notes/ create of a plan that names a continuation of another page, as its index (-1: none). A last
 * segment matching CONTINUATION_WORD_RE always counts; a short number suffix counts only when the same ID
 * without it exists (`exists`) or is written by the same plan.
 */
export function continuationCreate(
  updates: ReadonlyArray<{ path: string; mode: string }>,
  exists: (id: string) => boolean,
): number {
  const planned = new Set(updates.map((u) => u.path));
  return updates.findIndex((update) => {
    if (!judged(update)) return false;
    const leaf = update.path.slice(update.path.lastIndexOf('/') + 1);
    if (CONTINUATION_WORD_RE.test(leaf)) return true;
    const base = NUMBER_SUFFIX_RE.exec(update.path)?.[1];
    return base !== undefined && base.includes('/') && (planned.has(base) || exists(base));
  });
}

/**
 * The first notes/ create of a plan that is linked neither way, as its index (-1: none): its own text links to no
 * other core/ or notes/ page, and no other page of the same plan links to it.
 */
export function unlinkedCreate(updates: ReadonlyArray<{ path: string; mode: string; content: string }>): number {
  const links = updates.map((u) => linkedConceptIds(u.path, u.content));
  return updates.findIndex((update, index) => judged(update) &&
    !links[index]!.some((id) => id !== update.path) &&
    !updates.some((other, j) => j !== index && other.path !== update.path && links[j]!.includes(update.path)));
}
