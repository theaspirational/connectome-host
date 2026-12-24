/**
 * Idle split of an oversized page (nativeReview.maxNoteBytes with v1IdleReview.fold): what the Host can check of a
 * split before it is published. Pure functions over the pages as the pass read them and as its plan writes them.
 *
 * It compares text, not meaning. A split passes when every non-blank body line of the old page is still there, byte
 * for byte, in the page or in a page it was moved to (a Markdown link to a page file may be re-rooted, its target
 * may not change). It does not check the order of the lines, the heading a line now stands under, what a pronoun or
 * "see above" now points at, added lines, or links into the old page's #sections from elsewhere.
 */
import { linkedConceptIds } from './notes-structure.js';

/** One page of a plan. `before`: its text as this pass read it in full; null for a page the plan creates. */
export interface SplitPage {
  id: string;
  before: string | null;
  after: string;
}

/** Same link form and external-target rule as notes-structure.ts. */
const LINK_TARGET_RE = /(\[[^\]]*\]\()([^)\s]+)(\))/g;
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const DRAFT_RE = /^(?:draft:\s*true|status:\s*["']?draft["']?)\s*$/i;

/** A relative or rooted link to a page file, written from the bundle root: the same target from any folder. */
function rooted(fromId: string, line: string): string {
  return line.replace(LINK_TARGET_RE, (match, open: string, target: string, close: string) => {
    const hash = target.indexOf('#');
    const file = hash < 0 ? target : target.slice(0, hash);
    if (!file.endsWith('.md') || SCHEME_RE.test(file)) return match;
    const parts = file.startsWith('/') ? [] : fromId.split('/').slice(0, -1);
    for (const part of file.split('/')) {
      if (part === '' || part === '.') continue;
      if (part !== '..') parts.push(part);
      else if (parts.pop() === undefined) return match;
    }
    return `${open}/${parts.join('/')}${hash < 0 ? '' : target.slice(hash)}${close}`;
  });
}

function parts(id: string, text: string): { front: string[]; body: string[] } {
  const front = FRONTMATTER_RE.exec(text);
  return {
    front: front ? front[1]!.split(/\r?\n/) : [],
    body: text.slice(front ? front[0].length : 0).split(/\r?\n/).filter((l) => l.trim() !== '').map((l) => rooted(id, l)),
  };
}

/** The frontmatter lines a split keeps: all but `title` and `description`, which may name the narrower page. */
function keptFront(front: readonly string[]): string[] {
  let skipping = false;
  return front.filter((line) => {
    if (!/^\s/.test(line)) skipping = /^(?:title|description):/.test(line);
    return !skipping && line.trim() !== '';
  });
}

function counts(lines: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of lines) out.set(line, (out.get(line) ?? 0) + 1);
  return out;
}

/** The lines of `from`, each as often as `into` lacks it. */
function lacking(from: readonly string[], into: readonly string[]): string[] {
  const have = counts(into);
  return from.filter((line) => {
    const n = have.get(line) ?? 0;
    if (n > 0) have.set(line, n - 1);
    return n === 0;
  });
}

/**
 * The first fault of the plan's splits of `oversized` (listed pages the plan updates), or null. `written`: every
 * notes/ page outside the timeline that the plan creates or updates, the oversized ones included. The fault names page
 * IDs and counts, never page text.
 */
export function noteSplitFault(oversized: readonly SplitPage[], written: readonly SplitPage[]): string | null {
  // What each written page gained: a line moves to one place, and one added line stands for one lost line.
  const gained = new Map(written.map((page) => [page.id,
    counts(lacking(parts(page.id, page.after).body, page.before === null ? [] : parts(page.id, page.before).body))]));
  for (const page of oversized) {
    if (page.before === null) return `${page.id} was not read in full`;
    if (Buffer.byteLength(page.after, 'utf8') >= Buffer.byteLength(page.before, 'utf8')) return `${page.id} does not get smaller`;
    const before = parts(page.id, page.before);
    const after = parts(page.id, page.after);
    const front = lacking(keptFront(before.front), after.front).length;
    if (front > 0) return `${page.id} loses or changes ${front} frontmatter line(s) (only title and description may change)`;
    const moved = lacking(before.body, after.body);
    if (moved.length === 0) return `${page.id} moves no line to another page`;
    const receivers = new Set<SplitPage>();
    let lost = 0;
    for (const line of moved) {
      const to = written.find((other) => other.id !== page.id && (gained.get(other.id)!.get(line) ?? 0) > 0);
      if (!to) { lost++; continue; }
      gained.get(to.id)!.set(line, gained.get(to.id)!.get(line)! - 1);
      receivers.add(to);
    }
    if (lost > 0) return `${lost} line(s) of ${page.id} are on no page of the plan, byte for byte`;
    const links = linkedConceptIds(page.id, page.after);
    const drafts = before.front.filter((line) => DRAFT_RE.test(line));
    for (const to of receivers) {
      if (!links.includes(to.id)) return `${page.id} does not link to ${to.id}, which takes its lines`;
      const receiving = parts(to.id, to.after);
      if (lacking(drafts, receiving.front).length > 0) return `${to.id} takes lines of a draft and is not marked as a draft`;
      if (to.before !== null && !oversized.some((o) => o.id === to.id) &&
          lacking(parts(to.id, to.before).body, receiving.body).length > 0) {
        return `${to.id} takes lines of ${page.id} and loses lines of its own`;
      }
    }
  }
  return null;
}
