- **Recipe authors (bundle-memory):** the extension now runs one Review: the
  native Read-Before-Write pass in the v1 window with its automatic start
  (`readBeforeWrite.enabled`, and `nativeReview` with `enabled`, `v1Window`
  and `v1AutoStart` all `true`), or the headless Pilot's single pass
  (`pilotItinerary`). A recipe that asks for anything else is refused when the
  extension loads and by the preflight. Removed with the old modes:
  - the plain rollover cut (an over-budget window now always takes the v1
    pressure hold and its Review, or stays paused where no v1 move exists),
    `RolloverBlockedError` and the Review of a blocked rollover;
  - the one-shot Review used without Read-Before-Write, and its prompt texts
    `legacyOneShot` and `legacyPriorNote`;
  - the under-budget proactive Review (`proactiveReview`);
  - the Gap Review of core (`nativeReview.v1GapCoreReview`, late-core.ts) and
    its prompt texts (`lateCore.*`, `gap.coreDecision`, `gap.handoffCore`,
    `gap.deferQuestion`, `results.noticeCore`, `corrections.lateCoreIdRule`);
  - the signed-thinking wire witness (`nativeReview.signedThinkingWitness`);
  - the fraction forms `nativeReview.v1EarlyStartFraction` and
    `v1CarryTurnsFraction` (write `v1EarlyStartPercent` and
    `v1CarryTurnsPercent`);
  - `dnaPath`, `coreDir` and `notesDir` (always `dna`, `core`, `notes`).

  An older recipe keeps loading where a removed option still holds its old
  off or default value, which is then ignored: `proactiveReview` false, null
  or not enabled; `autoReviewOnBlockedRollover: false`;
  `rolloverKeepRatio: 0.5`; `rolloverAlertKind: "bundle-rollover-blocked"`;
  `nativeReview.signedThinkingWitness: false`; `nativeReview.v1GapCoreReview`
  false or null; either fraction form as null; `dnaPath`, `coreDir` and
  `notesDir` as their fixed directories; and recipe texts for the removed
  prompt keys. Any other value is refused with the reason and, for a fraction,
  the percent to write instead.
