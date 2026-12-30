/**
 * Closed vocabularies for the outward projections of Native Memory Review
 * notices (Service Home, WebUI ops strip): the exposure stop of a
 * `credit-unproven` budget notice and the specific `detail` of a failed
 * pressure episode. Membership is exact: a value that merely has the shape
 * of a code token (lowercase, hyphenated) but is not one of the values below
 * is never echoed. These sets mirror Host-side literals in
 * extensions/bundle-memory (native-review.ts NativeExposureStop,
 * review-runner.ts NativeReviewFailureCode and its stage details, strategy.ts
 * v1 pressure gap causes and revalidation codes). A producer value missing
 * here degrades to its known category or to no detail; it never becomes
 * text.
 */

/** native-review.ts `NativeExposureStop`, exactly (test/review-budget-notices.test.ts checks the union). */
export const NATIVE_EXPOSURE_STOP_CODES = [
  'no-compile', 'branch-mismatch', 'fidelity-unknown', 'not-carried', 'incomplete', 'changed', 'ambiguous',
  'altered', 'mutated', 'unverified-form', 'assembly-loss',
] as const;
export type ExposureStopCode = typeof NATIVE_EXPOSURE_STOP_CODES[number];

/** The member equal to `value`, or undefined: never the input itself. */
function member<T extends string>(set: readonly T[], value: unknown): T | undefined {
  return typeof value === 'string' ? set.find((m) => m === value) : undefined;
}

export function knownExposureStop(value: unknown): ExposureStopCode | undefined {
  return member(NATIVE_EXPOSURE_STOP_CODES, value);
}

/** native-review.ts `NativeExposureLoss`, exactly (test/review-budget-notices.test.ts checks the union). */
export const NATIVE_EXPOSURE_LOSS_CODES = ['no-blocks', 'shared-blocks', 'stamped-only', 'no-block-in-request'] as const;
export type ExposureLossCode = typeof NATIVE_EXPOSURE_LOSS_CODES[number];

export function knownExposureLoss(value: unknown): ExposureLossCode | undefined {
  return member(NATIVE_EXPOSURE_LOSS_CODES, value);
}

/**
 * Known OKFy explicit write-refusal codes, as the Host maps them
 * (review-runner.ts okfyRefusalDetail). Any other code-form value maps to
 * `okfy-other`; the original code stays only in the private reconciliation
 * state of the refused write.
 */
export const OKFY_WRITE_REFUSAL_DETAILS = [
  'okfy-e-unknown-type', 'okfy-e-frontmatter', 'okfy-e-proposal-truncated', 'okfy-e-direct-retype',
  'okfy-e-direct-owner-field', 'okfy-e-direct-invalid', 'okfy-e-write-base-moved',
  'okfy-e-proposal-injection', 'okfy-e-proposal-secret', 'okfy-e-proposal-source', 'okfy-other',
] as const;

/**
 * Categories a gap cause (or its prefix) may be: native pass failure codes,
 * strategy pass codes and v1 pressure assessment/attempt causes.
 */
const CATEGORIES = [
  // review-runner.ts NativeReviewFailureCode (with NativeReviewRoundRefusal codes)
  'completion-unproven', 'answer-shape-refused', 'input-accounting-refused', 'round-failed', 'window-compaction-failed', 'tool-refused',
  'dna-unavailable', 'invalid-decision', 'reply-empty', 'itinerary-decision-refused', 'lookup-limit',
  'lookup-unavailable', 'lookup-failed', 'lookup-repeated', 'revalidation-refused', 'candidate-search-required', 'plan-scope-refused',
  'plan-read-context-unproven', 'plan-search-required', 'plan-target-unread', 'plan-target-truncated',
  'plan-base-mismatch', 'plan-read-evicted', 'plan-write-preflight-failed', 'write-refused',
  // strategy.ts pass codes and v1 pressure causes
  'credit-unproven', 'withdrawn', 'round-exceeds-ceiling', 'pass-failed', 'credit-revalidation-refused',
  'persistence-failed', 'attempt-limit', 'write-not-credited', 'start-exceeds-ceiling', 'timeline-context-missing', 'not-eligible', 'configured-limit-unknown',
  'shared-round-unavailable', 'shared-round-declined', 'private-view-unsupported', 'assembly-failed',
  'below-start-threshold', 'incomplete-write-plan', 'uncertain-write', 'held-input-skipped', 'unknown',
  // strategy.ts, gitPublication: why no Review could cover the stretch (PUBLICATION_HOLD_TEXT)
  'publication-unsettled', 'epoch-stale', 'adapter-unsupported', 'adapter-unknown', 'review-client-lost', 'git-locked', 'memory-branch',
  'okfy-uncertain', 'publication-repeated',
] as const;
/** Prefixes that only ever appear with a detail (strategy.ts `revalidation-${code}`). */
const DETAIL_ONLY_PREFIXES = ['revalidation'] as const;

/** Specific stage details the Host attaches under a category. */
const DETAILS = [
  // ReviewDecisionRefusalCode, and the Host's own unclassified fallback
  'no-json-object', 'multiple-decisions', 'not-object', 'action-missing', 'action-unsupported', 'unsupported-keys',
  'conflicting-fields', 'field-invalid', 'path-refused', 'too-many-updates', 'mode-unsupported', 'content-invalid',
  'base-invalid', 'lookup-empty', 'unclassified',
  // reply-empty
  'no-text', 'thinking-only',
  // window-compaction-failed (window-compaction.ts); its other details are those of the round and the proof
  'over-ceiling', 'tool-call',
  // dna-unavailable
  'missing', 'link', 'layout', 'empty', 'hash-mismatch', 'unreadable',
  // PlanScopeRefusalDetail, create checks
  'update-count', 'path-outside-scope', 'duplicate-path', 'duplicate-body', 'core-embeds-dna', 'create-target-exists', 'note-too-large',
  // idle splits of oversized pages (note-split.ts)
  'split-missing', 'split-unsafe', 'split-unsupported',
  'patch-refused', 'continuation-page', 'note-unlinked', 'frontmatter-date', 'facts-page', 'timeline-reserved', 'create-base-not-absent',
  // idle folds (v1IdleReview.fold)
  'fold-unavailable', 'fold-unread', 'fold-folded', 'fold-unlinked',
  // the Host's own timeline page, admitted before the plan's first write (v1TimelineFiles)
  'timeline-id-invalid', 'timeline-type-undeclared', 'timeline-target-exists',
  // lookup-failed, and lookup-limit of an earlier Host (kept state may name it)
  'max-rounds', 'max-read-calls', 'max-reads-per-lookup', 'query-failed', 'show-failed',
  // pre-loop and fence checks
  'source-fence-missing', 'opening-span-missing', 'opening-span-changed', 'rbw-disabled',
  'assistant-participant-missing', 'no-reviewable-prefix', 'confirmed-core-unavailable',
  // strategy.ts revalidation codes
  'already-running', 'ancestry-changed', 'branch-changed', 'credit-source-missing', 'fence-moved', 'frontier-changed',
  'hold-ended', 'host-quiesced', 'module-stopped', 'ordinary-priority', 'review-client-closed', 'store-detached',
  'store-unreadable', 'write-latched', 'prefix-frontier-moved', 'prefix-content-changed', 'prefix-changed',
  'state-changed',
  ...OKFY_WRITE_REFUSAL_DETAILS,
  ...NATIVE_EXPOSURE_STOP_CODES,
] as const;

const PREFIXES: readonly string[] = [...CATEGORIES, ...DETAIL_ONLY_PREFIXES].sort((a, b) => b.length - a.length);

/**
 * A failed episode's specific cause, by closed membership: a known category,
 * or a known prefix joined to a known detail. A known category with an
 * unknown detail (for example a provider stage) degrades to the category
 * alone; anything else is no detail. The result is built from the sets
 * above, never from the input.
 */
export function knownEpisodeDetail(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const exact = member(CATEGORIES, value);
  if (exact) return exact;
  for (const prefix of PREFIXES) {
    if (!value.startsWith(`${prefix}-`)) continue;
    const detail = member(DETAILS, value.slice(prefix.length + 1));
    if (detail) return `${prefix}-${detail}`;
    return member(CATEGORIES, prefix);
  }
  return undefined;
}
