/**
 * A credited Native Memory Review no_change whose evidence was incomplete
 * (extensions/bundle-memory: review-runner.ts `incompleteEvidence`,
 * coordinator.ts `recordNativeReviewPass`), told apart by its exact
 * `ops:alert` selector, for the service home.
 *
 * - kind `bundle-native-review-evidence-incomplete`: the pass was credited
 *   with no memory write while the latest read of data.truncatedReads
 *   concepts the Review itself requested was cut at the show cap
 *   (data.maxShowChars) and never read in full in that pass. One per such
 *   pass; it has no clear and is not an incident (best effort, not awaited).
 *   A read cut only in an earlier round and then read in full, a clamped
 *   search hit description, or a write plan are not reported here.
 *
 * Only the allowlisted positive integers are read: never the producer's
 * message, a concept ID, a query or retrieved content. The text states the
 * counts and that whether the cut changed the decision is not known; it
 * does not say why the Review decided as it did.
 */

export const REVIEW_EVIDENCE_INCOMPLETE_KIND = 'bundle-native-review-evidence-incomplete';

export interface ReviewEvidenceNotice {
  truncatedReads: number;
  maxShowChars?: number;
  /** The pass's local ordinal in its host process. */
  pass?: number;
}

const positive = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined;

/** Classify an `ops:alert` trace (or its kind/data). null = not this notice with a positive read count. */
export function reviewEvidenceNotice(kind: unknown, data: unknown): ReviewEvidenceNotice | null {
  if (kind !== REVIEW_EVIDENCE_INCOMPLETE_KIND || !data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  const truncatedReads = positive(d.truncatedReads);
  if (truncatedReads === undefined) return null;
  const maxShowChars = positive(d.maxShowChars);
  const pass = positive(d.pass);
  return { truncatedReads, ...(maxShowChars !== undefined ? { maxShowChars } : {}), ...(pass !== undefined ? { pass } : {}) };
}

/** Fixed text built only from the classified integers. */
export function reviewEvidenceText(notice: ReviewEvidenceNotice): string {
  const n = notice.truncatedReads;
  const cap = notice.maxShowChars !== undefined ? `the ${notice.maxShowChars}-character show limit` : 'the show limit';
  return `Native Memory Review${notice.pass !== undefined ? ` pass ${notice.pass}` : ''} was credited with no memory change ` +
    `while its evidence was incomplete: the latest read of ${n} memory concept${n === 1 ? '' : 's'} it requested was cut at ` +
    `${cap} and not read in full. Whether that changed the decision is not known. Nothing was written; the reviewed span ` +
    'is credited and is not reviewed again.';
}
