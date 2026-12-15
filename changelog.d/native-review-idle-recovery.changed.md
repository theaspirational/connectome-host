- **bundle-memory pilot, native Review:** the pass no longer stays silent
  once its start window was missed.
  - `nativeReview.idleDelayMs` (positive integer milliseconds; omitted, `0`
    or `false`: off, as before): below the start threshold the pass also
    begins once the resident has stored and selected nothing for that long
    and an unreviewed complete span exists. Same pass, holds and ceiling;
    one assessment per unchanged backlog. Refused with `pilotItinerary`.
  - A window that is over the ordinary budget with no safe cut (ordinary
    turns paused, nothing reviewed enough to cut) is now reviewed natively
    over its leading complete unreviewed units (whole messages and whole
    tool exchanges) that fit the Review ceiling, measured on the assembled
    request in at most three local assemblies. Such a pass names, proves and
    can be credited for exactly those units; later rows stay stored and
    unreviewed for the next pass, and reviewed rows before them are left out
    of the request, not cut. The rollover itself is unchanged: it happens at
    the next ordinary turn, only over reviewed material. The same bounded
    source is used when the window is under budget but its first round
    would exceed the ceiling, which was refused outright before.
  - If not even the first unreviewed unit fits, the start is refused once
    with the existing `start-exceeds-ceiling` notice (now also carrying
    `sourceUnits`, `sourceFromSequence`, `sourceThroughSequence` and
    `blocked`): nothing sent, written or credited, history and frontier
    preserved, ordinary turns still paused. An explicit
    `reviewCeilingTokens` above the configured limit lets a larger source be
    reviewed; it never changes the ordinary budget, so a single stored unit
    larger than that budget still cannot be rolled over.
  - A failed (not withdrawn) pass over such a blocked window is reassessed
    at most twice per backlog, after one and two minutes, unless a write
    outcome is in doubt or the refusal was a local ceiling or proof one;
    then it is marked attempted as before. Elsewhere a failed pass is still
    not repeated for the same backlog.
  - With `nativeReview.enabled` and `autoReviewOnBlockedRollover: false`,
    an explicit `triggerMemoryReview()` runs the native pass and reports why
    it could not start; it no longer runs the non-native Review instead.
    With `autoReviewOnBlockedRollover: true` the legacy Review keeps a
    blocked window, as before.
  - A pass over such a bounded source still requires the whole active
    window before it to stay valid: if an already reviewed row that the
    request does not carry becomes held, uncertain, incomplete or changes
    while the pass runs, nothing is credited, no write is dispatched, and a
    write already in flight is left unreconciled, exactly as for a pass over
    the whole window. Those rows are validated from the store; they are not
    sent, named or counted as exposed.
  - The bounded source and the active-generation pack belong to the one
    request assembly that asked for them. A debug preview, a wake or an
    ordinary compile running at the same time selects and gathers as it
    always does, and a Review's gather no longer replaces the pending pack
    an ordinary turn gathered for its rollover. Only one native assessment
    assembles at a time; a competing explicit request is told so.
