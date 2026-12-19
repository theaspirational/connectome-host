bundle-memory: with `nativeReview.v1HandoffWake`, a Review pass that takes no hold on ordinary starts (the
early start) no longer owes a wake after its handoff when a row was stored after its boundary by the time of
its credit: an ordinary turn ran while the pass's write was in flight. The handoff is older than that row,
and the Host then started a turn of its own on it. A pass under the hold is unchanged.
