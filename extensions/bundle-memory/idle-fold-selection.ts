/**
 * v1IdleReview.fold: which open timeline pages one idle pass is asked to fold, and what may be said of how many are
 * open before and after it. Pure: no read, no cursor, no clock.
 *
 * The caller scans (a bounded number of page heads) and passes every page it read as open. It must collect them all
 * before it asks for a selection: a scan that stops at the tenth open page has already chosen by ID, and a page that
 * needs notes behind it is never seen.
 */
import type { ReviewWriteOpStatus } from './types.js';

/** The most open pages one pass is asked to fold. More than this many open is "over" (IdleFoldSelection.overLimit). */
export const IDLE_FOLD_SELECTION_LIMIT = 10;
/** Of those, the places kept for each class while it has pages for them; together they are the whole limit. */
export const IDLE_FOLD_NEEDS_NOTES_PLACES = 6;
export const IDLE_FOLD_ORDINARY_PLACES = 4;
/**
 * One in this many of a class's places (rounded down) stays with its oldest open pages; the others go round the rest.
 * A page that cannot be folded thus holds at most a place kept for the oldest, never all ten.
 */
export const IDLE_FOLD_OLDEST_SHARE = 3;
/** The most candidates one selection takes: the page heads one idle scan reads (IDLE_FOLD_TASK_MAX_READS). */
export const MAX_IDLE_FOLD_CANDIDATES = 200;

/** One timeline page whose head the scan read as open (timelineFoldState "unfolded"). */
export interface IdleFoldCandidate {
  id: string;
  /** The caller knows that notes must still be written from this page. Never inferred here. */
  needsNotes: boolean;
}

export interface IdleFoldScan {
  candidates: readonly IdleFoldCandidate[];
  /**
   * The scan read the head of every timeline page of a whole listing. False when a page was not visited, a head
   * could not be read, the listing said it is incomplete or the caller cannot certify a whole scan (rotation).
   */
  complete: boolean;
  /**
   * oldest-first: `candidates` is in that order (a scan that wrapped is not, until it is sorted again). unknown: the
   * order says nothing of age; it is kept all the same, so a selection is deterministic.
   */
  order: 'oldest-first' | 'unknown';
  /**
   * Whose turn it is in a class with more open pages than places. `after`: the pages that follow this ID; the
   * candidates must then be in ID order, and `resumeAfter` is the ID to give next time. `turn`: any number that differs
   * from pass to pass, for a scan that cannot spend its cursor on turns. Neither: the first pages in the scan's order.
   */
  rotation?: { after: string } | { turn: number };
}

export interface IdleFoldSelection {
  /** At most IDLE_FOLD_SELECTION_LIMIT pages: those that need notes, then the others, each class in the scan's order. */
  selected: readonly IdleFoldCandidate[];
  /**
   * The next `rotation.after`: every open page from the last one up to this ID was selected, in both classes, so none
   * loses its turn. Null when every open page was selected, or with a `turn`.
   */
  resumeAfter: string | null;
  /** Every distinct open page of the scan, in its order: what settleIdleFolds counts against. */
  openIds: readonly string[];
  /** `openIds` are all the open pages there were at the scan. False: they are only a lower bound. */
  complete: boolean;
  /** More than IDLE_FOLD_SELECTION_LIMIT open. "unknown": not that many seen, and the scan does not rule it out. */
  overLimit: 'over' | 'not-over' | 'unknown';
  /** What "oldest first" may be said of: all open pages, those scanned only, or nothing. */
  oldestOf: 'all-open' | 'scanned' | 'unknown';
  /** Pages given both with and without `needsNotes`: counted once, and taken as needing notes. */
  conflictingIds: readonly string[];
  /** Candidates that name no timeline page: left out, and the scan is then not taken as complete. */
  rejectedIds: readonly string[];
}

// As the runner's foldableTimelineId (okfy.ts writableMemoryId under notes/timeline/), without loading OKFy's client.
const TIMELINE_PAGE_ID_RE = /^notes\/timeline(?:\/[a-z0-9][a-z0-9_-]*)+$/;

/**
 * Choose the pages of one idle pass from everything its scan found. Each class first gets its own places (6 for
 * pages that need notes, 4 for the others); places a class cannot fill go to the other one. Throws a RangeError for
 * more than MAX_IDLE_FOLD_CANDIDATES candidates: cutting them here would choose before the classes are known.
 *
 * A class with more pages than places keeps a share of them (IDLE_FOLD_OLDEST_SHARE) for its oldest pages and gives
 * the others out in turn (`rotation`), whether or not anything was folded in between. With `after` the turns are
 * strict: each selection takes the cursor past all the turn places of at least one class, and past no page it left out.
 */
export function selectIdleFolds(scan: IdleFoldScan): IdleFoldSelection {
  if (scan.candidates.length > MAX_IDLE_FOLD_CANDIDATES) {
    throw new RangeError(`An idle fold selection takes at most ${MAX_IDLE_FOLD_CANDIDATES} candidates`);
  }
  const open = new Map<string, boolean>();
  const conflicting = new Set<string>();
  const rejected = new Set<string>();
  for (const { id, needsNotes } of scan.candidates) {
    if (!TIMELINE_PAGE_ID_RE.test(id)) {
      rejected.add(id);
      continue;
    }
    const before = open.get(id);
    if (before !== undefined && before !== needsNotes) conflicting.add(id);
    // A Map keeps the place of the first occurrence.
    open.set(id, before === true || needsNotes);
  }

  const pages = [...open].map(([id, needsNotes]) => ({ id, needsNotes }));
  const needing = pages.filter((page) => page.needsNotes);
  const ordinary = pages.filter((page) => !page.needsNotes);
  const ordinaryPlaces = Math.max(IDLE_FOLD_ORDINARY_PLACES, IDLE_FOLD_SELECTION_LIMIT - needing.length);
  const needingPlaces = Math.max(IDLE_FOLD_NEEDS_NOTES_PLACES, IDLE_FOLD_SELECTION_LIMIT - ordinary.length);

  const rotation = scan.rotation ?? { turn: 0 };
  const classes = [takeTurns(needing, needingPlaces, rotation), takeTurns(ordinary, ordinaryPlaces, rotation)];
  let resumeAfter: string | null = null;
  if ('after' in rotation) {
    // Going round from `after`, the end that comes first: past it the other class still has pages waiting.
    const ends = classes.flatMap(({ last }) => (last === null ? [] : [last])).sort();
    resumeAfter = ends.find((id) => id > rotation.after) ?? ends[0] ?? null;
  }

  const complete = scan.complete && rejected.size === 0;
  return {
    selected: classes.flatMap(({ taken }) => taken),
    resumeAfter,
    openIds: pages.map((page) => page.id),
    complete,
    overLimit: pages.length > IDLE_FOLD_SELECTION_LIMIT ? 'over' : complete ? 'not-over' : 'unknown',
    oldestOf: scan.order === 'unknown' ? 'unknown' : complete ? 'all-open' : 'scanned',
    conflictingIds: [...conflicting],
    rejectedIds: [...rejected],
  };
}

/** One class's places: its oldest pages, then turns among the rest. `last`: the last page given a turn, if any wait. */
function takeTurns(
  pages: readonly IdleFoldCandidate[], places: number, rotation: { after: string } | { turn: number },
): { taken: IdleFoldCandidate[]; last: string | null } {
  if (pages.length <= places) return { taken: [...pages], last: null };
  const oldest = Math.floor(places / IDLE_FOLD_OLDEST_SHARE);
  const turns = places - oldest;
  const waiting = pages.length - oldest;
  // No page after the cursor (-1): the round starts again at the first one that waits.
  const start = 'after' in rotation
    ? Math.max(0, pages.slice(oldest).findIndex((page) => page.id > rotation.after))
    : rotation.turn % waiting;
  const inTurn = (index: number) => index >= oldest && (index - oldest - start + waiting) % waiting < turns;
  return {
    taken: pages.filter((_, index) => index < oldest || inTurn(index)),
    last: pages[oldest + (start + turns - 1) % waiting]!.id,
  };
}

/** How one fold of the pass ended: the page and its write's last status (ReviewWriteJournalOp of mode "fold"). */
export interface IdleFoldOutcome {
  id: string;
  status: ReviewWriteOpStatus;
}

export interface IdleFoldSettlement {
  /** Open pages of the scan whose fold is confirmed, once each, in the scan's order. Only these are subtracted. */
  foldedIds: readonly string[];
  /**
   * Of the pages open at the scan, how many are still open. Null: unknown, because the scan was not complete. A page
   * written after the scan (the pass's own timeline page) is in neither number.
   */
  remaining: number | null;
  /** Confirmed folds of pages the scan did not give as open: not subtracted. */
  unmatchedIds: readonly string[];
  /** Pages reported both confirmed and not: not subtracted. */
  conflictingIds: readonly string[];
}

/**
 * Count what is left after a pass. An idle plan may fold open pages it was not asked to, so outcomes are matched
 * against every open page of the scan, not only the selected ones. Anything but one consistent "confirmed" for a
 * page (planned, in-flight, refused, uncertain, or a mix) leaves it open.
 */
export function settleIdleFolds(
  selection: Pick<IdleFoldSelection, 'openIds' | 'complete'>,
  outcomes: readonly IdleFoldOutcome[],
): IdleFoldSettlement {
  const confirmed = new Set<string>();
  const unconfirmed = new Set<string>();
  for (const { id, status } of outcomes) (status === 'confirmed' ? confirmed : unconfirmed).add(id);
  const conflictingIds = [...confirmed].filter((id) => unconfirmed.has(id));
  for (const id of conflictingIds) confirmed.delete(id);

  const open = new Set(selection.openIds);
  const foldedIds = [...open].filter((id) => confirmed.has(id));
  return {
    foldedIds,
    remaining: selection.complete ? open.size - foldedIds.length : null,
    unmatchedIds: [...confirmed].filter((id) => !open.has(id)),
    conflictingIds,
  };
}
