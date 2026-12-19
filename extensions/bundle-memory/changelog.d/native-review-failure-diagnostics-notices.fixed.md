- **bundle-memory, native Review: bounded fixed-enum failure diagnostics,
  Home/WebUI `credit-unproven` notice text, and confirmed-effect counts on
  `bundle-native-review-finished`.**
  - **Failure-boundary diagnostics:** remaining native refusal boundaries in
    `runMemoryReview` and `runReadBeforeWriteReview` (`notes/` blind creates
    of existing concepts and non-absent create bases, pre-loop DNA/opening-span/
    prefix/confirmed-core checks, loop fallthrough, `plan-scope-refused`
    sub-reasons, `lookup-failed` query vs show, and `revalidation-refused` /
    `credit-revalidation-refused` codes) now emit bounded fixed lowercase
    codes and details without note/operation IDs or content instead of
    falling through to unclassified `pass-failed` or omitting detail. The
    non-native Review lane keeps its pre-existing reasons and no native
    codes.
  - **`credit-unproven` notice presentation:** `bundle-native-review-budget`
    with `code: "credit-unproven"` is now classified by `reviewBudgetNotice`
    and rendered as a fixed-text warning in both the service home
    (`review-credit-unproven`, cleared by `bundle-native-review-budget-clear`)
    and the WebUI ops strip instead of `Unrecognized warning`, using only
    allowlisted integers and the fixed lowercase exposure stop token.
    Semantic exposure proof rules are unchanged.
  - **Review-finished confirmed counts:** `bundle-native-review-finished`
    now reports `notesCreated`, `notesUpdated`, `coreCreated`, and
    `coreUpdated` (and renders `confirmed memory writes: ...` or
    `no memory writes`) only when actual confirmed OKFy writes (verified
    direct receipts, matching disk core, and persisted credit) are tracked
    for every credited pass in the reported scope (saved atomically with
    credit on `v1Pressure` across restarts). Offered/refused/uncertain
    writes are never counted, and unknown scopes (historical credit with
    `attempts: 0`, legacy persisted `v1Pressure` with `attempts > 0` and no
    `confirmedEffects`, or legacy/partial notice payloads) omit counts
    rather than guessing. WebUI episode traces (`withReviewEpisodeText`)
    sanitize start/finished/failed notices to fixed text and allowlisted
    fields only.
