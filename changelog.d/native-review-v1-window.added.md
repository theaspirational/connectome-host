- **bundle-memory pilot, native Review:** opt-in `nativeReview.v1Window`
  (boolean, default off; refused with `pilotItinerary`) gives the native
  private pass the v1 same-context Review window. Without it nothing changes.
  It needs an agent-framework companion whose `openPrivateMainRound` takes
  `holdOrdinaryStarts` (below); on one without it no v1 pass is started.
  Qualified offline only, against a local companion build: not yet for a
  live resident.
  - Only the whole ordinary request is a v1 window. Where the window is
    blocked, or the whole request's first round would exceed the Review
    ceiling, the pass is assembled over leading complete units instead: that
    stays the existing bounded recovery lane with its own exposure proof. It
    does not pause ordinary turns, use offered-boundary credit or start a next
    window.
  - Credit stands on the frozen offered context boundary. The version of the
    span to be reviewed (anchor through the boundary) is pinned before the
    request is assembled and checked when the assembly returns. An opening
    whose span changed meanwhile (a row edited in place) is dropped unsent and
    assessed again. The pass reviews only that pinned version and checks it
    again before every read, write and the credit. Every reviewed row must
    also:
    - be a complete raw body of the compile the frozen request was assembled
      from (same branch and sequence);
    - be compiled as exactly the stored version the pass reviews. A row
      edited and restored around the assembly (A, then B, then A again)
      compiled B, so the pass credits nothing;
    - survive into the assembled request: each compiled message naming the
      row is carried whole (the same blocks, only the framework's pricing
      stamp removed from a copy). The only blocks it may lack are the blank
      text blocks the framework's request sanitizer leaves out. A message
      the sanitizer drops whole is not offered. Any other change to those
      blocks means the pass credits nothing. This includes the
      transcript route for other agents' rounds (`setForeignRounds('transcript')`),
      which shortens a tool call or drops a signed block while keeping the
      message count. This checks that the reviewed body content survives,
      not that each message's envelope is unchanged: a change that keeps the
      blocks, such as presenting the resident's own turns under another
      participant name, is not detected.

    That request and compile must be unchanged since the pass opened, and
    every round must report its request untransformed: a reported
    transformation of the frozen context, such as a dropped signed-thinking
    block, credits nothing. No wire-form exposure proof is required, and
    none is made of what the provider attended to.
  - A stored reply carrying Anthropic signed `thinking` or `redacted_thinking`
    blocks is eligible for Review. Those blocks are sent intact as part of
    the frozen context and are never quoted to the Host.
  - The pass holds the resident's ordinary starts for its whole length
    (`openPrivateMainRound(agent, { holdOrdinaryStarts: { timeoutMs } })`).
    The hold is taken when the request is assembled and released when the
    pass settles: after its rounds, reads, plan writes and the saving of
    its credit. A wake that arrives meanwhile is stored at ingress, after
    the frozen boundary. It is kept for the next window and never credited
    by the pass. Its turn waits in the framework's scheduler, before
    provider admission, and starts once when the hold ends. It needs no
    further ingress and no error-policy retry. Every opening the pass does
    not use releases its hold at once (not due, refused, replaced by a
    smaller view, assessment only). After a pass during which input was
    stored, no new v1 pass opens before an ordinary turn has run.
    - `nativeReview.v1HoldTimeoutMs` (integer from 1 to 2147483647, default
      600000, only with `v1Window`) bounds the hold. Set it above a whole
      pass.
    - When the hold ends early (its timeout, or stop), the framework fences
      later sends and tries to cancel the round in flight. The pass starts
      no further round, read, write or credit. A late reply or read result
      is discarded, and the pass is reported withdrawn.
    - Neither the hold's end nor the cancel undoes an effect already
      started. A write already dispatched is not replayed and not credited.
      Its journal is kept and Review stops for reconciliation, as for any
      write whose credit could not be saved.
    - A select that bypasses the scheduler while the hold stands (a puppet or
      surgery reservation) is still refused ("Ordinary turn paused: private
      Memory Review in progress").
    - The parked wake lives in process memory only. It is not kept across a
      shutdown.
  - After a credited pass (`no_change` included), the next ordinary context
    selection starts a new window at the row right after the boundary that
    pass credited. A later bounded recovery pass does not move this start:
    rows only it reviewed stay in the new window. This needs that exact
    boundary to be a safe coherent cut under the current holds, uncertain
    effects and atomic units, and the tail to fit. The pending core
    generation (if any) then activates, and the window keeps the intact
    unreviewed tail and the queued input. Otherwise the window continues
    unchanged and the start stays due. Any rollover past that boundary (an
    ordinary pressure cut) clears it. Raw history is kept. A failed or
    withdrawn pass changes nothing, and the window continues. The pending
    new window is held in memory only, so after a restart the window
    continues until its ordinary rollover.
  - The same exact-cut check decides whether the pending core pack is
    gathered, also while ordinary turns are paused for another reason. A paused turn that
    cannot start the window, and is not over budget, gets the active pack.
    The request guard therefore does not refuse its pack and cost it a
    provider attempt.
