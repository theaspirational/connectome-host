- Bundle Memory: an owner's deliberate DNA or `core/` edit can be adopted at a
  stopped, single-writer start without resetting state, via the recipe's
  `bundle-memory.config.ownerAdoption`: a one-time grant naming the stored
  active `generation`, and per edited part the exact stored (`from`) and new
  (`to`) digests, and for core the bundle HEAD `commit`. Core is proved from
  the commit: the commit's core digest under the verified DNA must be `to`,
  and the complete raw `core/` inventory on disk (untracked, ignored, dot and
  DNA-copy files included) must equal the commit's. All inputs are checked
  again right before the one state write. Adopted DNA is used from that
  start; adopted core is staged as the next pending generation and activated
  at the next rollover. History, frontier, anchor and the active generation
  are unchanged, and the state records each adoption (`ownerAdoptions`,
  strictly validated). Refused with nothing saved: another generation, a
  pending generation, an owed v1 window move, a v1 pressure episode, a Review
  write hold, a stale `from`, a mismatched `to`, another HEAD, any difference
  in `core/`, an unnamed differing part, or a grant already adopted. A failed
  save is reported as indeterminate. Without `ownerAdoption` a mismatch is
  refused as before; the refusal now names the stored digests.
  `scripts/pilot/core-digest.ts <bundle> [<commit>]` prints the digests.
