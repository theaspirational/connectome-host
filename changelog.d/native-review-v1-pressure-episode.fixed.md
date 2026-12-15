- **bundle-memory pilot, native Review: a v1 pressure hold no longer stays
  held for good.** Under `nativeReview.v1AutoStart`, Review no longer needs
  per-row proof that an input was answered before it may start, credit or
  move the window; that in-memory evidence, lost on every restart, left a
  live resident's turn held indefinitely (no viable Review, zero attempts).
  - **Trigger.** The start and the ordinary admission measure the last
    ordinary provider call's reported input (fresh + cache write + cache
    read, per call, through AF `reportRealInputTokens`) plus the estimate of
    rows stored after that call's request, while that reading belongs to the
    current window (same anchor and branch). Before such a reading (new
    window, restart) the assembled estimate is used as before.
  - **Boundary B.** The first refused start captures B: the end of the last
    complete unit with the resident's own reply. Rows after it, the held
    incoming input and anything arriving later, are never reviewed, credited
    or cut by the episode.
  - **Review.** The pass reuses the same private opener over the assembled
    ordinary context from the anchor through B (plus the Host instruction),
    under the v1 hold on ordinary starts. If that does not fit the Review
    ceiling, leading units are reviewed and the rest counts as not started.
  - **Outcome.** Success credits through B and the next ordinary select
    starts the window right after B; the held turn then runs once. Failure,
    refusal, timeout, withdrawal or no start: bounded attempts
    (`v1PressureMaxAttempts`); then a gap `{fromSequence, throughSequence,
    reason, cause, at, attempts}` is persisted and the window moves past B
    without credit. `reason` tells no model start (`review-not-started`)
    from a failed model round (`review-failed`) and from an unconfirmed
    write (`write-unconfirmed`, never retried; the window moves its anchor
    only and the write stays for reconciliation). A gap is not Review
    credit: `reviewedThroughSequence` is unchanged. No row is deleted.
  - **Store order.** Every v1AutoStart computation (B, the Review
    frontier and its pinned span, the pass's revalidation, the window start
    and cuts) reads the active rows in sequence order. A listing out of
    sequence order (seen live: sequence 29 listed before 23) no longer
    refuses every Review or moves the window past held input.
  - **Named failures.** Each revalidation refusal carries a fixed code
    (e.g. `prefix-content-changed`, `fence-moved`, `hold-ended`). A failed
    attempt logs it, the gap's `cause` keeps it
    (`revalidation-prefix-content-changed`), and the Home failed notice shows
    it as a code, never content.
  - **Honest holds.** With no complete exchange before the held input, B
    not a coherent cut, or the held input alone over the cap after the
    move, the turn stays held and the specific reason is reported.
  - **Restart.** The episode (B, attempts, figures) and a settled pending
    move are saved in the strategy state, so a restart mid-hold resumes and
    the next message runs in the moved window.
  - **Notices.** Besides the existing start notice, the service Home posts
    `bundle-native-review-finished` and `bundle-native-review-failed`
    (`gap` or `held`) with fixed text, a fixed cause and safe integers only.
  - Legacy (non-v1, or v1 without `v1AutoStart`) behaviour is unchanged.
    Checked offline with AF tree `85122764` only; not qualified for a live
    resident.
