/**
 * Idle split of an oversized page (nativeReview.maxNoteBytes with v1IdleReview.fold): what the Host can check of a
 * split before it is published. Pure functions over the pages as the pass read them and as its plan writes them.
 *
 * It compares text, not meaning. A split passes when every non-blank body line of the old page is still there, byte
 * for byte, in the page or in a page of the same folder it was moved to (so a relative reference keeps its target).
 * A page with a reference definition or a link into its own sections is not split. It does not check the order of
 * the lines, blank lines or code fences, the heading a line now stands under, what a pronoun or "see above" now
 * points at, added lines, or links into the old page's #sections from other pages.
 */
import { noteBytes } from './note-size.js';
import { linkedConceptIds } from './notes-structure.js';

/** One page of a plan. `before`: its text as this pass read it in full; null for a page the plan creates. */
export interface SplitPage {
  id: string;
  before: string | null;
  after: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
/** The only draft marks known here: a whole frontmatter line `draft: true` or `status: draft`. */
const DRAFT_RE = /^(?:draft:\s*true|status:\s*["']?draft["']?)\s*$/i;
/** A Markdown reference or footnote definition, also in a quote or a list item. */
const DEFINITION_RE = /^(?:[\s>]|(?:[-*+]|\d+[.)])(?=\s))*\[(?:\\.|[^\]\\])+\]:/;

/**
 * Whether a line refers to a place on its own page: a target that begins with `#` or `?`, or the page's own file
 * with a `#fragment`. A line or the section it names could move away from the other.
 */
function selfReference(id: string, line: string): boolean {
  const file = `${id.slice(id.lastIndexOf('/') + 1)}.md`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:\\]\\(\\s*<?|(?:href|src)\\s*=\\s*["']?)(?:[#?]|(?:[^)<>"'\\s]*/)?${file}(?:\\?[^)#"'\\s]*)?#)`, 'i')
    .test(line);
}

const folder = (id: string): string => id.slice(0, id.lastIndexOf('/') + 1);

function parts(text: string): { front: string[]; body: string[] } {
  const front = FRONTMATTER_RE.exec(text);
  return {
    front: front ? front[1]!.split(/\r?\n/) : [],
    body: text.slice(front ? front[0].length : 0).split(/\r?\n/).filter((l) => l.trim() !== ''),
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
    counts(lacking(parts(page.after).body, page.before === null ? [] : parts(page.before).body))]));
  for (const page of oversized) {
    if (page.before === null) return `${page.id} was not read in full`;
    if (noteBytes(page.after) >= noteBytes(page.before)) return `${page.id} does not get smaller`;
    const before = parts(page.before);
    const after = parts(page.after);
    const front = lacking(keptFront(before.front), after.front).length;
    if (front > 0) return `${page.id} loses or changes ${front} frontmatter line(s) (only title and description may change)`;
    if (before.body.some((line) => DEFINITION_RE.test(line))) {
      return `${page.id} has a reference definition, which a split could part from its use`;
    }
    if (before.body.some((line) => selfReference(page.id, line))) {
      return `${page.id} links into its own sections, which a split could break`;
    }
    const moved = lacking(before.body, after.body);
    if (moved.length === 0) return `${page.id} moves no line to another page`;
    const receivers = new Set<SplitPage>();
    let lost = 0;
    for (const line of moved) {
      const takers = written.filter((other) => other.id !== page.id && (gained.get(other.id)!.get(line) ?? 0) > 0);
      const to = takers.find((other) => folder(other.id) === folder(page.id));
      if (!to && takers.length > 0) {
        return `lines of ${page.id} move to another folder (${takers[0]!.id}), where a relative reference could change its target`;
      }
      if (!to) { lost++; continue; }
      gained.get(to.id)!.set(line, gained.get(to.id)!.get(line)! - 1);
      receivers.add(to);
    }
    if (lost > 0) return `${lost} line(s) of ${page.id} are on no page of the plan, byte for byte`;
    const links = linkedConceptIds(page.id, page.after);
    const drafts = before.front.filter((line) => DRAFT_RE.test(line));
    for (const to of receivers) {
      if (!links.includes(to.id)) return `${page.id} does not link to ${to.id}, which takes its lines`;
      const receiving = parts(to.after);
      if (lacking(drafts, receiving.front).length > 0) return `${to.id} takes lines of a draft and is not marked as a draft`;
      // A listed page is held to the same by its own turn in this loop.
      if (to.before === null || oversized.some((o) => o.id === to.id)) continue;
      const had = parts(to.before);
      const dropped = lacking(keptFront(had.front), receiving.front).length;
      if (dropped > 0) return `${to.id} takes lines of ${page.id} and loses or changes ${dropped} frontmatter line(s) of its own`;
      if (lacking(had.body, receiving.body).length > 0) return `${to.id} takes lines of ${page.id} and loses lines of its own`;
    }
  }
  return null;
}
